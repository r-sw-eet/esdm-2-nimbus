// M1 store on PostgreSQL: the only module that talks to the event store.

import { Event, Exception } from '@nimbus-cqrs/core';
import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { lookup } from 'node:dns/promises';
import process from 'node:process';
import {
    appends,
    classifyPostgres,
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
import { currentVersion } from '../shared/upcast.ts'; // @v06

export { type StoreEvent, storeEventToNimbusEvent } from './events.ts';
export { READ_DEADLINE_MS, ReadTimeout, WRITE_DEADLINE_MS };

export type Precondition = {
    type: 'isSubjectPristine' | 'isSubjectPopulated' | 'isSubjectOnPlayhead' | 'isInstanceUnchangedSince';
    subject: string;
    playhead?: number;
    clauses?: Clause[];
    position?: number;
};

/** The events of one type whose payload holds `data`; `personal` names, per field, the hash in `personal_lookup`. */
export type Clause = { type: string; data: Record<string, unknown>; personal?: Record<string, string> };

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
    clauses: Clause[],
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

const callerOf = (event: Event): unknown => (event as { caller?: unknown }).caller ?? null;

const appendRows = (events: Event[], trace: Trace = {}) =>
    events.map((event) => ({
        ...subjectToStream(event.subject),
        type: event.type,
        source: event.source,
        correlationId: event.correlationid,
        causationId: causationOf(event),
        payload: event.data ?? null,
        caller: callerOf(event),
        traceparent: trace.traceparent ?? null,
        tracestate: trace.tracestate ?? null,
        version: currentVersion(event.type) > 1 ? currentVersion(event.type) : null, // @v06
    }));

/** The trace context of a write, stored with its events and personal rows (0003 section 4). */
export type Trace = { traceparent?: string; tracestate?: string };

/** One personal value set of an event (`event` is its index in the write), on the chain of `subject` (0003). */
export type PersonalRow = { event: number; subject: string; type: string; source: string; data: unknown };
/** The keyed hash of a personal value a boundary compares (R15-59), erased with the chain of `subject`. */
export type LookupRow = { event: number; scope: string; hash: string; subject: string };
/** A secret as stored: the hash, or the encrypted value with its nonce (R15-34). */
export type SealedSecret = { key: string; kind: 'hash' | 'encrypt'; value: string; nonce: string | null };
/** A chain to delete, with the custom field index tables that hold its rows. */
export type Erasure = { subject: string; tables: string[] };

/** What one write stores beside its events, in the same transaction. */
export type AppendExtra = {
    personal?: PersonalRow[];
    lookups?: LookupRow[];
    secrets?: SealedSecret[];
    forget?: Erasure[];
    erase?: Erasure[];
    trace?: Trace;
};

interface QueuedAppend {
    readonly preconditions: Precondition[];
    readonly events: Event[];
    readonly extra: AppendExtra;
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
    events: appendRows(item.events, item.extra.trace),
    personal: (item.extra.personal ?? []).map((row) => ({ ...row, ...item.extra.trace })),
    lookups: item.extra.lookups ?? [],
    secrets: item.extra.secrets ?? [],
    forget: item.extra.forget ?? [],
    erase: item.extra.erase ?? [],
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
// @v04 {
//             SELECT eventstore_append_batch_v2(
// @v04 }
// @v05only {
//             SELECT eventstore_append_batch_v3( // @v05
// @v05only }
            SELECT eventstore_append_batch_v4( // @v06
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
            | { id: number; preconditions: Precondition[]; events: Event[]; extra?: AppendExtra }
            | undefined;
        if (request === undefined) return;
        writeEvents(request.events, request.preconditions, request.extra).then(
            () => worker.postMessage({ appended: { id: request.id } }),
            (error) => worker.postMessage({ appended: { id: request.id, ...failureOf(error) } }),
        );
    });
};

export const writeEvents = (
    events: Event[],
    preconditions: Precondition[] = [],
    extra: AppendExtra = {},
): Promise<void> =>
    // One round trip that may carry other appends: lock, preconditions, inserts and notify run in the database.
    new Promise((resolve, reject) => {
        if (delegated) {
            const id = ++delegatedId;
            awaiting.set(id, { resolve, reject });
            postToMain({ append: { id, preconditions, events, extra } });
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
            extra,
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

/** M1 append: the events in one write under the preconditions, and what the write stores beside them (0003). */
export const append = (events: Event[], preconditions: Precondition[] = [], extra: AppendExtra = {}): Promise<void> =>
    tracer.startActiveSpan(
        'postgresql.writeEvents',
        { kind: SpanKind.CLIENT, attributes: { 'db.system': 'postgresql', 'db.operation': 'writeEvents' } },
        async (span) => {
            const started = performance.now();
            let status = 'success';
            try {
                for (const event of events) eventSize.record(encoder.encode(JSON.stringify(event)).length);
                const carrier: Record<string, string> = {};
                propagation.inject(context.active(), carrier);
                const trace = {
                    ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
                    ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
                };
                await writeEvents(events, preconditions, { ...extra, trace });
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

/** Who wrote a stored event (R15-12); null for an event of an older release. */
export const calledBy = (event: StoreEvent): Record<string, unknown> | null => event.caller;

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
    clauses: readonly Clause[],
): Promise<{ id: string; type: string; data: Record<string, unknown> }[]> => {
    if (clauses.length === 0) return [];
    const rows = await read((sql) => {
        const where = clauses
            .map((clause) => {
                const looked = Object.entries(clause.personal ?? {}).map(([field, hash]) =>
                    sql` AND EXISTS (SELECT 1 FROM personal_lookup l WHERE l.event_id = eventstore.id::text
                        AND l.scope = ${clause.type + '/' + field} AND l.hash = ${hash})`
                );
                return sql`(event = ${clause.type} AND payload @> ${jsonb(sql, clause.data)}${
                    looked.reduce((a, b) => sql`${a}${b}`, sql``)
                })`;
            })
            .reduce((a, b) => sql`${a} OR ${b}`);
        // @v05only {
        // return sql`SELECT id, event, payload FROM eventstore WHERE ${where} ORDER BY id`;
        // @v05only }
        return sql`SELECT id, event, payload, event_version FROM eventstore WHERE ${where} ORDER BY id`; // @v06
    });
    return rows.map((row) => ({
        id: String(row.id),
        type: String(row.event),
        data: row.payload as Record<string, unknown>,
        version: Number(row.event_version ?? 1), // @v06
    }));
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

/** M1 classify: transient, misconfigured, fatal, or null for an error not of the store. */
export const classify = classifyPostgres;

export type DevEventRow = {
    readonly id: string;
    readonly aggregate: string;
    readonly aggregate_id: string;
    readonly playhead: number | null;
    readonly event: string;
    readonly payload: unknown;
    readonly recorded_on: string;
    /** R15-83: the metadata the event carries (correlationid, causationid, caller), absent when it has none. */
    readonly metadata?: Record<string, unknown>;
};

/** The set parts of an event's metadata, or nothing when no part is set. */
const metadataOf = (parts: Record<string, unknown>): { metadata?: Record<string, unknown> } => {
    const set = Object.fromEntries(Object.entries(parts).filter(([, value]) => value !== null && value !== undefined));
    return Object.keys(set).length === 0 ? {} : { metadata: set };
};

/** M1 recent: the newest events in the uniform 1003 row shape. */
export const recent = async (count: number): Promise<DevEventRow[]> => {
    const rows = await read((sql) =>
        sql`
// @v05only {
//         SELECT id, aggregate, aggregate_id, playhead, event, payload, recorded_on, correlation_id, causation_id, caller
// @v05only }
        SELECT id, aggregate, aggregate_id, playhead, event, payload, recorded_on, correlation_id, causation_id, caller, event_version // @v06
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
        // @v05only {
        // ...metadataOf({ correlationid: row.correlation_id, causationid: row.causation_id, caller: row.caller }),
        // @v05only }
        ...metadataOf({ ...metaOf(row), version: row.event_version }), // @v06
    }));
};
// @v06 {

const metaOf = (row: Record<string, unknown>) => ({
    correlationid: row.correlation_id,
    causationid: row.causation_id,
    caller: row.caller,
});

/** R17-98: `ops versions`, every stored event counted per stored type and version. */
export const versionCounts = async (): Promise<Record<string, Record<string, number>>> => {
    const rows = await read((sql) =>
        sql`SELECT event, COALESCE(event_version, 1) AS version, count(*)::int AS n FROM eventstore
            GROUP BY event, COALESCE(event_version, 1) ORDER BY event, 2`
    );
    const counts: Record<string, Record<string, number>> = {};
    for (const row of rows) (counts[String(row.event)] ??= {})[String(row.version)] = Number(row.n);
    return counts;
};
// @v06 }
