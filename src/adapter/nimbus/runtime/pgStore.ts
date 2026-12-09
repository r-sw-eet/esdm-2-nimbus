// M1 store on PostgreSQL: the only module that talks to the event store.

import { Event, Exception } from '@nimbus-cqrs/core';
import { metrics, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { lookup } from 'node:dns/promises';
import process from 'node:process';
import {
    appends,
    ensureEventStoreSchema,
    feeds,
    jsonb,
    listener,
    onRenewed,
    read,
    READ_DEADLINE_MS,
    READ_ONLY,
    ReadTimeout,
    renew,
    setupEventStore,
    WRITE_DEADLINE_MS,
} from './db.ts';
import { EVENT_COLUMNS, rowToStoreEvent, StoreEvent, subjectToStream } from './events.ts';
import { doesNotResolve, Misconfigured, OTHER_STORE } from '../shared/errors.ts';

export { type StoreEvent, storeEventToNimbusEvent } from './events.ts';
export { READ_DEADLINE_MS, ReadTimeout, WRITE_DEADLINE_MS };

export type Precondition = {
    type: 'isSubjectPristine' | 'isSubjectPopulated' | 'isSubjectOnPlayhead' | 'isInstanceUnchangedSince';
    subject: string;
    playhead?: number;
    clauses?: { type: string; data: Record<string, unknown> }[];
    position?: number;
};

export const isSubjectPristine = (subject: string): Precondition => {
    return { type: 'isSubjectPristine', subject };
};

export const isSubjectPopulated = (subject: string): Precondition => {
    return { type: 'isSubjectPopulated', subject };
};

/** The subject's newest event is still the one the decision read: optimistic concurrency. */
export const isSubjectOnPlayhead = (subject: string, playhead: number): Precondition => {
    return { type: 'isSubjectOnPlayhead', subject, playhead };
};

/** No event of a 0007 boundary instance was appended after `position`, the head its check read. */
export const isInstanceUnchangedSince = (
    clauses: { type: string; data: Record<string, unknown> }[],
    position: number,
): Precondition => {
    return { type: 'isInstanceUnchangedSince', subject: '', clauses, position };
};

// Serializes appends so rows become visible in id order - the subscription
// engine tails `id > position` and must never see a gap fill in later.
export const APPEND_LOCK = 4711;

const MESSAGES: Record<string, string> = {
    SUBJECT_NOT_PRISTINE: 'already has events',
    SUBJECT_NOT_POPULATED: 'has no events',
    CONCURRENCY_CONFLICT: 'moved on since it was read',
};

const conflict = (code: string, subject: string): Exception =>
    new Exception(
        'CONFLICT',
        `Subject ${subject} ${MESSAGES[code] ?? code}`,
        { errorCode: code },
        409,
    );

const streamOf = (subject: string) => ({ subject, ...subjectToStream(subject) });

const causationOf = (event: Event): string | null => {
    const causation = (event as { causationid?: unknown }).causationid;

    return typeof causation === 'string' ? causation : null;
};

const appendRows = (events: Event[]) =>
    events.map((event) => ({
        ...subjectToStream(event.subject),
        type: event.type,
        source: event.source,
        correlationId: event.correlationid,
        causationId: causationOf(event),
        payload: event.data ?? null,
    }));

interface QueuedAppend {
    readonly preconditions: Precondition[];
    readonly events: Event[];
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
    /** When its caller stops waiting, the time in the queue included. */
    readonly until: number;
}

/** Appends sharing one commit at most; PostgreSQL keeps 64 subtransactions per transaction in memory. */
export const APPEND_BATCH = 32;

let queued: QueuedAppend[] = [];
let flushing = false;

const appendItem = (item: QueuedAppend) => ({
    preconditions: item.preconditions.map((p) => ({
        type: p.type,
        playhead: p.playhead ?? null,
        clauses: p.clauses ?? null,
        position: p.position ?? null,
        ...streamOf(p.subject),
    })),
    events: appendRows(item.events),
});

const refusalOf = (failure: { state: string; message: string; detail: string | null }): unknown => {
    if (failure.state === 'ES409') return conflict(failure.message, String(failure.detail));
    return Object.assign(new Error(failure.message), { code: failure.state, detail: failure.detail });
};

const appendBatch = async (batch: QueuedAppend[]): Promise<void> => {
    try {
        const [row] = await appends().call(
            (sql) =>
                sql`
            SELECT eventstore_append_batch_v1(
                ${jsonb(sql, batch.map(appendItem))}::jsonb,
                ${APPEND_LOCK}::bigint
            ) AS results
        `,
            Math.max(1, ...batch.map((item) => item.until - performance.now())),
        );
        const results = row.results as ({ state: string; message: string; detail: string | null } | null)[];
        if (results.some((result) => result?.state === READ_ONLY)) renew();
        batch.forEach((item, i) => results[i] === null ? item.resolve() : item.reject(refusalOf(results[i]!)));
    } catch (error) {
        // After a lost connection nobody knows whether the batch is stored: sent again, it would refuse itself.
        if (batch.length === 1 || classify(error) === 'transient') {
            for (const item of batch) item.reject(error);
            return;
        }
        // The statement as a whole failed (a payload the store refuses): each append answers for itself.
        for (const item of batch) if (item.until > performance.now()) await appendBatch([item]);
    }
};

// One batch in flight: whatever queues meanwhile goes into the next one, so writers share the WAL flush.
const flushQueue = async (): Promise<void> => {
    flushing = true;
    try {
        while (queued.length > 0) {
            // What nobody waits for any more leaves the queue meanwhile, so it is never sent.
            if (appends().full) await appends().room();
            const batch = queued.slice(0, APPEND_BATCH);
            queued = queued.slice(APPEND_BATCH);
            if (batch.length > 0) await appendBatch(batch);
        }
    } finally {
        flushing = false;
    }
};

// HTTP isolates hand their appends to the main isolate, so every writer of the process shares its commits.
type Failure = {
    exception?: { name: string; message: string; details?: Record<string, unknown>; statusCode?: number };
    error?: { message: string; code?: string; detail?: string; timeout?: boolean };
};

let delegated = false;
let delegatedId = 0;
const awaiting = new Map<number, { resolve: () => void; reject: (error: unknown) => void }>();
const workerScope = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};
const postToMain = (message: unknown) => workerScope.postMessage(message);

const failureOf = (error: unknown): Failure => {
    if (error instanceof Exception) {
        return {
            exception: {
                name: error.name,
                message: error.message,
                details: error.details,
                statusCode: error.statusCode,
            },
        };
    }
    const e = error as { message?: string; code?: string; detail?: string };
    return {
        error: {
            message: String(e?.message ?? error),
            code: e?.code,
            detail: e?.detail,
            // A class is lost on the way to another isolate, and with it that the command may be tried again.
            timeout: error instanceof ReadTimeout,
        },
    };
};

const errorOf = (failure: Failure): unknown =>
    failure.exception !== undefined
        ? new Exception(
            failure.exception.name,
            failure.exception.message,
            failure.exception.details,
            failure.exception.statusCode,
        )
        : Object.assign(new (failure.error?.timeout ? ReadTimeout : Error)(failure.error?.message), {
            code: failure.error?.code,
            detail: failure.error?.detail,
        });

/** In an HTTP worker: appends travel to the main isolate and their answers come back. */
export const delegateAppends = (): void => {
    delegated = true;
    workerScope.addEventListener('message', (event: MessageEvent) => {
        const answer = event.data?.appended as ({ id: number } & Failure) | undefined;
        if (answer === undefined) return;
        const waiting = awaiting.get(answer.id);
        awaiting.delete(answer.id);
        if (answer.exception === undefined && answer.error === undefined) waiting?.resolve();
        else waiting?.reject(errorOf(answer));
    });
};

/** In the main isolate: appends one worker hands over, through the shared queue. */
export const serveAppends = (worker: Worker): void => {
    worker.addEventListener('message', (event: MessageEvent) => {
        const request = event.data?.append as
            | { id: number; preconditions: Precondition[]; events: Event[] }
            | undefined;
        if (request === undefined) return;
        writeEvents(request.events, request.preconditions).then(
            () => worker.postMessage({ appended: { id: request.id } }),
            (error) => worker.postMessage({ appended: { id: request.id, ...failureOf(error) } }),
        );
    });
};

export const writeEvents = (
    events: Event[],
    preconditions: Precondition[] = [],
): Promise<void> =>
    // One round trip that may carry other appends: lock, preconditions, inserts and notify run in the database.
    new Promise((resolve, reject) => {
        if (delegated) {
            const id = ++delegatedId;
            awaiting.set(id, { resolve, reject });
            postToMain({ append: { id, preconditions, events } });
            return;
        }
        const timer = setTimeout(() => {
            // Still in the queue: it is taken out, so it is never sent after its caller was told.
            queued = queued.filter((waiting) => waiting !== item);
            reject(new ReadTimeout(`the event store gave no answer within ${WRITE_DEADLINE_MS} ms`));
        }, WRITE_DEADLINE_MS);
        const item: QueuedAppend = {
            preconditions,
            events,
            until: performance.now() + WRITE_DEADLINE_MS,
            resolve: () => {
                clearTimeout(timer);
                resolve();
            },
            reject: (error) => {
                clearTimeout(timer);
                reject(error);
            },
        };
        queued.push(item);
        if (!flushing) void flushQueue();
    });

export async function* readEvents(
    subject: string,
    _options: { recursive: boolean } = { recursive: false },
): AsyncGenerator<StoreEvent, void, void> {
    const { aggregate, aggregateId } = subjectToStream(subject);

    let position = 0n;
    while (true) {
        const rows = await read((sql) =>
            sql`
            SELECT ${sql(EVENT_COLUMNS)}
            FROM eventstore
            WHERE id > ${position.toString()}
                ${aggregate === '' ? sql`` : sql`AND aggregate = ${aggregate}`}
                ${aggregateId === '' ? sql`` : sql`AND aggregate_id = ${aggregateId}`}
            ORDER BY id
            LIMIT 200
        `
        );
        if (rows.length === 0) {
            return;
        }
        for (const row of rows) {
            yield rowToStoreEvent(row);
        }
        position = BigInt(String(rows[rows.length - 1].id));
    }
}

/** M1 load: the events of one subject, oldest first. */
export const load = (subject: string): AsyncGenerator<StoreEvent, void, void> => readEvents(subject);

// The same span and metrics as the EventSourcingDB store's, named for this store.
const tracer = trace.getTracer('nimbus');
const meter = metrics.getMeter('nimbus');
const operations = meter.createCounter('postgresql_operation_total', {
    description: 'Total number of PostgreSQL event store operations',
});
const operationDuration = meter.createHistogram('postgresql_operation_duration_seconds', {
    description: 'Duration of PostgreSQL event store operations in seconds',
    unit: 's',
});
const eventSize = meter.createHistogram('postgresql_event_size_bytes', {
    description: 'Size of events written to the PostgreSQL event store in bytes',
    unit: 'By',
});
const encoder = new TextEncoder();

/** M1 append: the events in one write under the preconditions. */
export const append = (events: Event[], preconditions: Precondition[] = []): Promise<void> =>
    tracer.startActiveSpan(
        'postgresql.writeEvents',
        { kind: SpanKind.CLIENT, attributes: { 'db.system': 'postgresql', 'db.operation': 'writeEvents' } },
        async (span) => {
            const started = performance.now();
            let status = 'success';
            try {
                for (const event of events) eventSize.record(encoder.encode(JSON.stringify(event)).length);
                await writeEvents(events, preconditions);
            } catch (error) {
                status = 'error';
                const failure = error instanceof Error ? error : new Error(String(error));
                span.setStatus({ code: SpanStatusCode.ERROR, message: failure.message });
                span.recordException(failure);
                throw error;
            } finally {
                operations.add(1, { operation: 'writeEvents', status });
                operationDuration.record((performance.now() - started) / 1000, { operation: 'writeEvents' });
                span.end();
            }
        },
    );

/** The reaction whose command appended a stored event, null for a caller's own command. */
export const causedBy = (event: StoreEvent): string | null => event.causationId;

/** One step of a feed: the stream is open, or the next position with its event (null: only the position moved). */
export type FeedItem<E> =
    | { connected: true }
    | { position: number; hash: string | null; event: E | null; bytes: number };

export const FEED_PAGE = 100;
/** A page ends with the event that brings its payloads to this size, so old large events do not fill the memory. */
export const FEED_PAGE_BYTES = 8_388_608;
export const POLL_INTERVAL_MS = 2000;

let waiters: (() => void)[] = [];
// Counts NOTIFYs, so a wake that lands while a page is read is never slept through.
let generation = 0;
let listening: Promise<unknown> | null = null;

const wake = (): void => {
    generation++;
    for (const resolve of waiters.splice(0)) resolve();
};

// NOTIFY wakes every feed; the timeout is the fallback poll, also while LISTEN is down.
const waitForWake = (timeoutMs: number, seen: number, signal: AbortSignal): Promise<void> => {
    if (generation !== seen || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            waiters = waiters.filter((waiter) => waiter !== done);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        waiters.push(done);
        signal.addEventListener('abort', done);
    });
};

onRenewed(() => {
    listening = null;
});

const listen = (): void => {
    listening ??= listener().listen('eventstore', wake).catch(() => {
        listening = null;
    });
};

/**
 * M1 observe: every event under the subject after the position, then new ones as they are written; never ends.
 * Ids up to the head are all committed (appends draw them under the lock), so a page that ends early may move
 * the position to the head even when the filter left the events in between out.
 */
export async function* observe(
    after: number | null,
    filter: { subject: string; types: readonly string[] },
    signal: AbortSignal,
): AsyncGenerator<FeedItem<StoreEvent>, void, void> {
    const { aggregate } = subjectToStream(filter.subject);
    listen();
    let position = after ?? 0;
    let connected = false;
    while (!signal.aborted) {
        const seen = generation;
        const rows = await feeds().call(
            // The ids in one scan, then one size after the other: those behind the end of the page are never read.
            (sql) =>
                sql`
            WITH RECURSIVE head AS (
                SELECT COALESCE(MAX(id), 0) AS id, (SELECT hash FROM eventstore ORDER BY id DESC LIMIT 1) AS hash
                FROM eventstore
            ),
            ids AS MATERIALIZED (
                SELECT id, row_number() OVER (ORDER BY id) AS n
                FROM (
                    SELECT id
                    FROM eventstore
                    WHERE id > ${position} AND id <= (SELECT id FROM head)
                        ${aggregate === '' ? sql`` : sql`AND aggregate = ${aggregate}`}
                        ${filter.types.length === 0 ? sql`AND false` : sql`AND event IN ${sql([...filter.types])}`}
                    ORDER BY id
                    LIMIT ${FEED_PAGE}
                ) next
            ),
            page AS (
                SELECT ${position}::bigint AS id, 0::bigint AS n, 0::bigint AS bytes
                UNION ALL
                SELECT ids.id, ids.n,
                    page.bytes + (SELECT octet_length(payload::text) FROM eventstore WHERE eventstore.id = ids.id)
                FROM page JOIN ids ON ids.n = page.n + 1
                WHERE page.bytes < ${FEED_PAGE_BYTES}
            )
            SELECT (SELECT id FROM head) AS head, (SELECT hash FROM head) AS head_hash, page.n, page.bytes,
                e.hash, ${sql(EVENT_COLUMNS.map((c) => 'e.' + c))}
            FROM page LEFT JOIN eventstore e ON e.id = page.id AND page.n > 0
            ORDER BY page.n
        `,
            READ_DEADLINE_MS,
        );
        // A restore may be over between two pages, without a call that failed.
        if (Number(rows[0].head) < position) {
            throw new Misconfigured(
                `${OTHER_STORE}: the feed is at ${position}, and the newest event is ${rows[0].head}`,
            );
        }
        // The first row only opens the page, and the size of each row holds those before it.
        const events = rows.slice(1).map((row, before) => ({
            position: Number(row.id),
            hash: row.hash as string | null,
            event: rowToStoreEvent(row),
            bytes: Number(row.bytes) - Number(rows[before].bytes),
        }));
        // Open only once a page was read whole: a reconnect that fails again keeps the feed retrying and counting.
        if (!connected) {
            connected = true;
            yield { connected: true };
        }
        for (const item of events) {
            position = item.position;
            yield item;
        }
        const head = Number(rows[0].head);
        if (events.length < FEED_PAGE && Number(rows[rows.length - 1].bytes) < FEED_PAGE_BYTES) {
            if (head > position) {
                position = head;
                yield { position, hash: rows[0].head_hash as string | null, event: null, bytes: 0 };
            }
            listen();
            await waitForWake(POLL_INTERVAL_MS, seen, signal);
        }
    }
}

/** M1 query (0007): the events of the given types whose payload holds the given fields, oldest first. */
export const query = async (
    clauses: readonly { type: string; data: Record<string, unknown> }[],
): Promise<{ type: string; data: Record<string, unknown> }[]> => {
    if (clauses.length === 0) return [];
    const rows = await read((sql) => {
        const where = clauses
            .map((clause) => sql`(event = ${clause.type} AND payload @> ${jsonb(sql, clause.data)})`)
            .reduce((a, b) => sql`${a} OR ${b}`);
        return sql`SELECT event, payload FROM eventstore WHERE ${where} ORDER BY id`;
    });
    return rows.map((row) => ({ type: String(row.event), data: row.payload as Record<string, unknown> }));
};

/** M1 head: the position of the newest event, null for an empty store. */
export const head = async (): Promise<number | null> => {
    const [row] = await read((sql) => sql`SELECT MAX(id) AS id FROM eventstore`);
    return row.id === null ? null : Number(row.id);
};

/** M1 newest: the position a feed reaches with what is stored now: it passes over the events it does not take. */
export const newest = (_filter: { subject: string }): Promise<number | null> => head();

/** M1 hash_at: the hash of the event at a position, null when there is none. */
export const hashAt = async (position: number): Promise<string | null> => {
    const [row] = await read((sql) => sql`SELECT hash FROM eventstore WHERE id = ${position}`);
    return (row?.hash as string | null | undefined) ?? null;
};

const settings = (): URL => {
    const url = process.env.POSTGRES_URL;
    if (url === undefined || url === '') throw new Misconfigured('POSTGRES_URL must be set');
    if (!URL.canParse(url)) throw new Misconfigured('POSTGRES_URL is no URL');
    const parsed = new URL(url);
    // A server on an older volume, or one that asks for none, would take the login all the same.
    if (parsed.password === '') throw new Misconfigured('POSTGRES_URL must have a password');
    return parsed;
};

/** Sets the connections up, `reads` of them for commands beside the one that appends; `prepare` makes the schema. */
export const connect = (reads?: number): void => {
    setupEventStore(settings().href, reads);
};

export { closeEventStore as close, verifyEventChain as verify } from './db.ts';

const resolves = async (): Promise<void> => {
    const url = settings();
    try {
        await lookup(url.hostname);
    } catch (error) {
        if (doesNotResolve(error)) {
            throw new Misconfigured(`PostgreSQL host ${url.hostname} does not resolve`, { cause: error });
        }
        throw error;
    }
};

/** Once at boot, before the first probe: brings the schema of an empty or older store up to this release. */
export const prepare = async (): Promise<void> => {
    await resolves();
    await ensureEventStoreSchema();
};

/** M1 probe: the host resolves, the app's user may read the event table; a store set up wrong throws. */
export const probe = async (): Promise<void> => {
    await resolves();
    await read((sql) => sql`SELECT 1 FROM eventstore LIMIT 1`);
};

// The driver's own codes: the connection was refused, lost or never made, or the name did not resolve.
const DRIVER_TRANSIENT =
    /^(CONNECTION_(CLOSED|ENDED|DESTROYED)|CONNECT_TIMEOUT|E(CONNREFUSED|CONNRESET|TIMEDOUT|PIPE|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH))$/;
// Class 08 (connection) except a protocol violation, 57014 (the statement_timeout of the connection), 57P01 to 57P03 (going down or starting), 53300 (too
// many connections), 40001 and 40P01 (a lost transaction), 55P03 (a lock not given within its timeout),
// 25P03 (a transaction ended by the server for doing nothing), 53100 and 53200 (disk or memory full),
// 25006 (a standby, or a server that takes no writes at the moment).
const SQLSTATE_TRANSIENT = /^(08(?!P01)[0-9A-Z]{3}|57014|57P0[123]|53[123]00|40001|40P01|55P03|25P03|25006)$/;
// Class 28 (credentials), a missing database or table, 42501 (a role without the rights the app needs).
// 42P07 and 42710: the schema holds a table, index or object of the name the app's schema creates.
const SQLSTATE_MISCONFIGURED = /^(28[0-9A-Z]{3}|3D000|42501|42703|42P01|42P07|42710)$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** M1 classify: transient, misconfigured, fatal, or null for an error not of the store. */
export const classify = (error: unknown): 'transient' | 'misconfigured' | 'fatal' | null => {
    if (error instanceof Misconfigured) return 'misconfigured';
    if (error instanceof ReadTimeout) return 'transient';
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== 'string') return null;
    if (DRIVER_TRANSIENT.test(code) || SQLSTATE_TRANSIENT.test(code)) return 'transient';
    if (SQLSTATE_MISCONFIGURED.test(code)) return 'misconfigured';
    return SQLSTATE.test(code) ? 'fatal' : null;
};

export type DevEventRow = {
    readonly id: string;
    readonly aggregate: string;
    readonly aggregate_id: string;
    readonly playhead: number | null;
    readonly event: string;
    readonly payload: unknown;
    readonly recorded_on: string;
};

/** M1 recent: the newest events in the uniform 1003 row shape. */
export const recent = async (count: number): Promise<DevEventRow[]> => {
    const rows = await read((sql) =>
        sql`
        SELECT id, aggregate, aggregate_id, playhead, event, payload, recorded_on
        FROM eventstore
        ORDER BY id DESC
        LIMIT ${count}
    `
    );
    return rows.map((row) => ({
        id: String(row.id),
        aggregate: String(row.aggregate),
        aggregate_id: String(row.aggregate_id),
        playhead: Number(row.playhead),
        event: String(row.event),
        payload: row.payload,
        recorded_on: new Date(row.recorded_on as Date).toISOString(),
    }));
};
