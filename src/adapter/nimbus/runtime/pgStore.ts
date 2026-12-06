// M1 store on PostgreSQL: the only module that talks to the event store.

import { Event, Exception } from '@nimbus-cqrs/core';
import { metrics, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { lookup } from 'node:dns/promises';
import process from 'node:process';
import type { PendingQuery, Row, TransactionSql } from 'postgres';
import { ensureEventStoreSchema, getEngineSql, getSql, jsonb, setupEventStore } from './db.ts';
import { rowToStoreEvent, StoreEvent, subjectToStream } from './events.ts';
import { doesNotResolve, Misconfigured } from '../shared/errors.ts';

export { type StoreEvent, storeEventToNimbusEvent } from './events.ts';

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
const APPEND_LOCK = 4711;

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

const checkPreconditions = async (
    tx: TransactionSql,
    preconditions: Precondition[],
): Promise<void> => {
    for (const precondition of preconditions) {
        const { aggregate, aggregateId } = subjectToStream(
            precondition.subject,
        );
        const [row] = await tx`
            SELECT COALESCE(MAX(playhead), 0) AS playhead
            FROM eventstore
            WHERE aggregate = ${aggregate}
                AND aggregate_id = ${aggregateId}
        `;
        const playhead = Number(row.playhead);

        if (precondition.type === 'isSubjectPristine' && playhead > 0) {
            throw conflict('SUBJECT_NOT_PRISTINE', precondition.subject);
        }
        if (precondition.type === 'isSubjectPopulated' && playhead === 0) {
            throw conflict('SUBJECT_NOT_POPULATED', precondition.subject);
        }
        if (precondition.type === 'isSubjectOnPlayhead' && playhead !== precondition.playhead) {
            throw conflict('CONCURRENCY_CONFLICT', precondition.subject);
        }
        if (precondition.type === 'isInstanceUnchangedSince') {
            const [moved] = await tx`
                SELECT 1 FROM eventstore s, jsonb_array_elements(${jsonb(precondition.clauses)}::jsonb) c
                WHERE s.id > ${precondition.position ?? 0}
                    AND s.event = c->>'type' AND s.payload @> (c->'data')
                LIMIT 1
            `;
            if (moved !== undefined) {
                throw conflict('CONCURRENCY_CONFLICT', 'a consistency boundary');
            }
        }
    }
};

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
        const [row] = await withinDeadline(
            getSql()`
            SELECT eventstore_append_batch(
                ${jsonb(batch.map(appendItem))}::jsonb,
                ${APPEND_LOCK}::bigint
            ) AS results
        `,
            WRITE_DEADLINE_MS,
        );
        const results = row.results as ({ state: string; message: string; detail: string | null } | null)[];
        batch.forEach((item, i) => results[i] === null ? item.resolve() : item.reject(refusalOf(results[i]!)));
    } catch (error) {
        if (batch.length === 1) {
            batch[0].reject(error);
            return;
        }
        // The statement as a whole failed (a payload the store refuses): each append answers for itself.
        for (const item of batch) await appendBatch([item]);
    }
};

// One batch in flight: whatever queues meanwhile goes into the next one, so writers share the WAL flush.
const flushQueue = async (): Promise<void> => {
    flushing = true;
    try {
        while (queued.length > 0) {
            const batch = queued.slice(0, APPEND_BATCH);
            queued = queued.slice(APPEND_BATCH);
            await appendBatch(batch);
        }
    } finally {
        flushing = false;
    }
};

// HTTP isolates hand their appends to the main isolate, so every writer of the process shares its commits.
type Failure = {
    exception?: { name: string; message: string; details?: Record<string, unknown>; statusCode?: number };
    error?: { message: string; code?: string; detail?: string };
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
    return { error: { message: String(e?.message ?? error), code: e?.code, detail: e?.detail } };
};

const errorOf = (failure: Failure): unknown =>
    failure.exception !== undefined
        ? new Exception(
            failure.exception.name,
            failure.exception.message,
            failure.exception.details,
            failure.exception.statusCode,
        )
        : Object.assign(new Error(failure.error?.message), {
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

export const writeEvents = async (
    events: Event[],
    preconditions: Precondition[] = [],
    // Runs under the append lock, so a check that reads the store sees every committed event.
    guard?: (tx: TransactionSql) => Promise<void>,
): Promise<void> => {
    if (guard === undefined) {
        // One round trip that may carry other appends: lock, preconditions, inserts and notify run in the database.
        return new Promise((resolve, reject) => {
            if (delegated) {
                const id = ++delegatedId;
                awaiting.set(id, { resolve, reject });
                postToMain({ append: { id, preconditions, events } });
                return;
            }
            queued.push({ preconditions, events, resolve, reject });
            if (!flushing) flushQueue();
        });
    }

    const committed = getSql().begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${APPEND_LOCK})`;
        await checkPreconditions(tx, preconditions);
        await guard(tx);
        await tx`
            SELECT eventstore_append(
                '[]'::jsonb,
                ${jsonb(appendRows(events))}::jsonb,
                ${APPEND_LOCK}::bigint
            )
        `;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failure = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
            () => reject(new ReadTimeout(`the event store gave no answer within ${WRITE_DEADLINE_MS} ms`)),
            WRITE_DEADLINE_MS,
        );
    });
    try {
        await Promise.race([committed, failure]);
    } finally {
        clearTimeout(timer);
    }
};

export async function* readEvents(
    subject: string,
    _options: { recursive: boolean } = { recursive: false },
): AsyncGenerator<StoreEvent, void, void> {
    const sql = getSql();
    const { aggregate, aggregateId } = subjectToStream(subject);

    let position = 0n;
    while (true) {
        const rows = await withinDeadline(
            sql`
            SELECT *
            FROM eventstore
            WHERE id > ${position.toString()}
                ${aggregate === '' ? sql`` : sql`AND aggregate = ${aggregate}`}
                ${aggregateId === '' ? sql`` : sql`AND aggregate_id = ${aggregateId}`}
            ORDER BY id
            LIMIT 200
        `,
            READ_DEADLINE_MS,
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
export type FeedItem<E> = { connected: true } | { position: number; event: E | null };

const FEED_PAGE = 100;
const POLL_INTERVAL_MS = 2000;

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

/** A feed read that got no answer in time: transient, the feed retries it at its cursor. */
export class ReadTimeout extends Error {
    override name = 'ReadTimeout';
}

// While the store is gone a read waits behind every other feed's connection attempt on the shared pool; a bound
// turns that silence into a failed read, so each feed shows `retrying` at its cursor instead of `running`.
// The append bound is wider: a busy event loop can hold a healthy write past the read bound, and a store that
// truly never answers must still release the queue as transient well inside the command's stall budget.
const READ_DEADLINE_MS = 10_000;
const WRITE_DEADLINE_MS = 20_000;

const withinDeadline = <T extends readonly Row[]>(query: PendingQuery<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        // Not cancelled: a cancel opens its own connection, and its failure would surface as an unhandled rejection.
        timer = setTimeout(
            () => reject(new ReadTimeout(`the event store gave no answer within ${ms} ms`)),
            ms,
        );
    });
    return Promise.race([Promise.resolve(query), deadline]).finally(() => clearTimeout(timer));
};

const listen = (): void => {
    listening ??= getEngineSql().listen('eventstore', wake).catch(() => {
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
    const sql = getEngineSql();
    const { aggregate } = subjectToStream(filter.subject);
    listen();
    let position = after ?? 0;
    let connected = false;
    while (!signal.aborted) {
        const seen = generation;
        const rows = await withinDeadline(
            sql`
            SELECT head.id AS head, page.*
            FROM (SELECT COALESCE(MAX(id), 0) AS id FROM eventstore) head
            LEFT JOIN LATERAL (
                SELECT *
                FROM eventstore
                WHERE id > ${position}
                    AND id <= head.id
                    ${aggregate === '' ? sql`` : sql`AND aggregate = ${aggregate}`}
                    ${filter.types.length === 0 ? sql`AND false` : sql`AND event IN ${sql([...filter.types])}`}
                ORDER BY id
                LIMIT ${FEED_PAGE}
            ) page ON true
        `,
            READ_DEADLINE_MS,
        );
        // Open only once a read went through: a reconnect that fails again keeps the feed retrying and counting.
        if (!connected) {
            connected = true;
            yield { connected: true };
        }
        const events = rows.filter((row) => row.id !== null);
        for (const row of events) {
            position = Number(row.id);
            yield { position, event: rowToStoreEvent(row) };
        }
        const head = Number(rows[0].head);
        if (events.length < FEED_PAGE) {
            if (head > position) {
                position = head;
                yield { position, event: null };
            }
            listen();
            await waitForWake(POLL_INTERVAL_MS, seen, signal);
        }
    }
}

/** M1 head: the position of the newest event, null for an empty store. */
/** M1 query (0007): the events of the given types whose payload holds the given fields, oldest first. */
export const query = async (
    clauses: readonly { type: string; data: Record<string, unknown> }[],
): Promise<{ type: string; data: Record<string, unknown> }[]> => {
    if (clauses.length === 0) return [];
    const sql = getSql();
    const where = clauses
        .map((clause) => sql`(event = ${clause.type} AND payload @> ${jsonb(clause.data)})`)
        .reduce((a, b) => sql`${a} OR ${b}`);
    const rows = await withinDeadline(
        sql`SELECT event, payload FROM eventstore WHERE ${where} ORDER BY id`,
        READ_DEADLINE_MS,
    );
    return rows.map((row) => ({ type: String(row.event), data: row.payload as Record<string, unknown> }));
};

export const head = async (): Promise<number | null> => {
    const [row] = await withinDeadline(
        getSql()`SELECT MAX(id) AS id FROM eventstore`,
        READ_DEADLINE_MS,
    );
    return row.id === null ? null : Number(row.id);
};

const settings = (): URL => {
    const url = process.env.POSTGRES_URL;
    if (url === undefined || url === '') throw new Misconfigured('POSTGRES_URL must be set');
    return new URL(url);
};

/** Opens the connection pools; the schema is made by the first probe that reaches the store. */
export const connect = (connections?: number): void => {
    setupEventStore(settings().href, connections);
};

export { closeEventStore as close } from './db.ts';

let schemaReady = false;

/** M1 probe: the host resolves, the app's user may read the event table; a store set up wrong throws. */
export const probe = async (): Promise<void> => {
    const url = settings();
    try {
        await lookup(url.hostname);
    } catch (error) {
        if (doesNotResolve(error)) {
            throw new Misconfigured(`PostgreSQL host ${url.hostname} does not resolve`, { cause: error });
        }
        throw error;
    }
    if (!schemaReady) {
        await ensureEventStoreSchema();
        schemaReady = true;
    }
    await getSql()`SELECT 1 FROM eventstore LIMIT 1`;
};

// The driver's own codes: the connection was refused, lost or never made, or the name did not resolve.
const DRIVER_TRANSIENT =
    /^(CONNECTION_(CLOSED|ENDED|DESTROYED)|CONNECT_TIMEOUT|E(CONNREFUSED|CONNRESET|TIMEDOUT|PIPE|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH))$/;
// Class 08 (connection) except a protocol violation, 57P01 to 57P03 (going down or starting), 53300 (too
// many connections), 40001 and 40P01 (a lost transaction).
const SQLSTATE_TRANSIENT = /^(08(?!P01)[0-9A-Z]{3}|57P0[123]|53300|40001|40P01)$/;
// Class 28 (credentials), a missing database or table, 42501 (a role without the rights the app needs).
// 42P07 and 42710: the schema holds a table, index or object of the name the app's schema creates.
const SQLSTATE_MISCONFIGURED = /^(28[0-9A-Z]{3}|3D000|42501|42P01|42P07|42710)$/;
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

/** M1 recent: the newest events in the uniform 0004 row shape. */
export const recent = async (count: number): Promise<DevEventRow[]> => {
    const rows = await getSql()`
        SELECT id, aggregate, aggregate_id, playhead, event, payload, recorded_on
        FROM eventstore
        ORDER BY id DESC
        LIMIT ${count}
    `;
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
