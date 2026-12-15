// M1 store on EventSourcingDB: the only module that talks to the event store, over its HTTP API v2.

import { createEvent, type CreateEventInput, type Event } from '@nimbus-cqrs/core';
import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { ulid } from '@std/ulid';
import { Buffer } from 'node:buffer';
import { lookup } from 'node:dns/promises';
import process from 'node:process';
import { CAUSE_DEPTH, doesNotResolve } from '../shared/errors.ts';
import { currentVersion, upcast } from '../shared/upcast.ts'; // @v06

/** An event as the store holds it; Nimbus keeps the payload beside its own metadata in `data`. */
export type StoreEvent = {
    readonly specversion: string;
    readonly id: string;
    readonly time: string;
    readonly source: string;
    readonly subject: string;
    readonly type: string;
    readonly datacontenttype?: string;
    readonly data: Record<string, unknown>;
    readonly hash?: string;
    readonly predecessorhash?: string;
    readonly traceparent?: string | null;
    readonly tracestate?: string | null;
};

export type Precondition =
    | { type: 'isSubjectPristine'; payload: { subject: string } }
    | { type: 'isSubjectPopulated'; payload: { subject: string } }
    | { type: 'isSubjectOnEventId'; payload: { subject: string; eventId: string } }
    | { type: 'isEventQlQueryTrue'; payload: { query: string } }
    | { type: 'isLookupUnchanged'; payload: { checks: LookupCheck[] } };

/** A keyed hash a boundary read in `personal_lookup` and the outbox ids it found for it (R15-59). */
export type LookupCheck = { scope: string; hash: string; seen: string[] };

export const isSubjectPristine = (subject: string): Precondition => ({
    type: 'isSubjectPristine',
    payload: { subject },
});

export const isSubjectPopulated = (subject: string): Precondition => ({
    type: 'isSubjectPopulated',
    payload: { subject },
});

export const isSubjectOnEventId = (subject: string, eventId: string): Precondition => ({
    type: 'isSubjectOnEventId',
    payload: { subject, eventId },
});

export const isEventQlQueryTrue = (query: string): Precondition => ({ type: 'isEventQlQueryTrue', payload: { query } });

/** Checked in PostgreSQL when the outbox row is written: no other row holds one of the hashes; never sent here. */
export const isLookupUnchanged = (checks: LookupCheck[]): Precondition => ({
    type: 'isLookupUnchanged',
    payload: { checks },
});

/** The preconditions EventSourcingDB checks itself. */
export const storePreconditions = (preconditions: readonly Precondition[]): Precondition[] =>
    preconditions.filter((p) => p.type !== 'isLookupUnchanged');

/** One step of a feed: the stream is open, or the next position with its event (null: only the position moved). */
export type FeedItem<E> =
    | { connected: true }
    | { position: number; hash: string | null; event: E | null; bytes: number };

export type FailureKind = 'unreachable' | 'misconfigured' | 'conflict' | 'refused';

/** What the store answered: out of reach, set up wrong, a failed precondition, or a refusal of the request. */
export class StoreFailure extends Error {
    constructor(readonly kind: FailureKind, message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'StoreFailure';
    }
}

/** M1 classify: transient (out of reach, a lost race), misconfigured, fatal, or null for an error not of the store. */
export const classify = (error: unknown): 'transient' | 'misconfigured' | 'fatal' | null => {
    if (!(error instanceof StoreFailure)) return null;
    if (error.kind === 'unreachable' || error.kind === 'conflict') return 'transient';
    return error.kind === 'misconfigured' ? 'misconfigured' : 'fatal';
};

// Silence longer than this before an answer or on an open stream means the connection is gone (heartbeat every second).
export const STALL_MS = 10_000;

const settings = () => {
    const url = process.env.ESDB_URL;
    const token = process.env.ESDB_API_TOKEN;
    if (url === undefined || url === '' || token === undefined || token === '') {
        throw new StoreFailure('misconfigured', 'ESDB_URL and ESDB_API_TOKEN must be set');
    }
    if (!URL.canParse(url)) throw new StoreFailure('misconfigured', 'ESDB_URL is no URL');
    return { url: new URL(url), token };
};

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// What the HTTP client says after its last "): ": a failed TLS handshake (certificate, version) or an answer
// outside HTTP counts. A peer that closes or resets a connection, TLS or not, is the transport: an outage.
const PROTOCOL_OR_HANDSHAKE =
    /certificate|handshake(?! eof)|protocol ?version|received corrupt message|alert.*(HandshakeFailure|Certificate|UnknownCA|DecryptError|IllegalParameter|InsufficientSecurity)|invalid HTTP|invalid (status|header|chunk)|parse error/i;

/** The text of an error, or null when it or a link of its cause chain cannot be read. */
const readable = (error: unknown): string | null => {
    try {
        const chain: string[] = [];
        for (let e = error; e != null && chain.length < CAUSE_DEPTH; e = (e as { cause?: unknown }).cause) {
            chain.push(describe(e));
        }
        return chain[0] ?? describe(error);
    } catch {
        return null;
    }
};

/** A failed call or body read: fatal for a protocol violation, a failed handshake or an unreadable error. */
const broken = (error: unknown, what: string): StoreFailure => {
    const text = readable(error);
    if (text === null) return new StoreFailure('refused', 'EventSourcingDB call failed with an unreadable error');
    const detail = text.slice(text.lastIndexOf('): ') + 1);
    return PROTOCOL_OR_HANDSHAKE.test(detail)
        ? new StoreFailure('refused', 'EventSourcingDB answered outside the protocol: ' + text, { cause: error })
        : new StoreFailure('unreachable', what + text, { cause: error });
};

const silence = (): StoreFailure => new StoreFailure('unreachable', `EventSourcingDB sent nothing for ${STALL_MS} ms`);

/** Aborts after STALL_MS: every call gives up before a silent store can hang a request. */
const deadline = (): { signal: AbortSignal; clear: () => void } => {
    const silent = new AbortController();
    const timer = setTimeout(() => silent.abort(silence()), STALL_MS);
    return { signal: silent.signal, clear: () => clearTimeout(timer) };
};

const send = async (method: string, path: string, body: unknown, signal: AbortSignal): Promise<Response> => {
    const { url, token } = settings();
    const text = JSON.stringify(body);
    let response: Response;
    try {
        response = await fetch(new URL(path, url), {
            method,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            // Deno sends a text a second time when the connection breaks before the answer, a Blob never.
            body: method === 'POST' ? new Blob([text]) : text,
            signal,
        });
    } catch (error) {
        throw signal.aborted ? signal.reason : broken(error, 'EventSourcingDB is out of reach: ');
    }
    if (response.status === 200) return response;
    const said = (await response.text().catch(() => '')).trim();
    const answer = `EventSourcingDB answered ${response.status} to ${path}: ${said}`;
    if (response.status === 401 || response.status === 403) throw new StoreFailure('misconfigured', answer);
    if (response.status >= 500 || response.status === 429) throw new StoreFailure('unreachable', answer);
    // A 413 is a query with the key of a boundary; the event would hold that key too.
    throw Object.assign(new StoreFailure('refused', answer), { eventTooLarge: response.status === 413 });
};

/** A read: its answer begins within STALL_MS, and the caller reads the stream. */
const call = async (path: string, body: unknown, signal?: AbortSignal): Promise<Response> => {
    const silent = deadline();
    try {
        const either = signal === undefined ? silent.signal : AbortSignal.any([signal, silent.signal]);
        return await send('QUERY', path, body, either);
    } finally {
        silent.clear();
    }
};

/** A call whose whole answer comes within STALL_MS. */
const post = async (path: string, body: unknown): Promise<string> => {
    const silent = deadline();
    try {
        const response = await send('POST', path, body, silent.signal);
        return await response.text().catch((error) => {
            throw silent.signal.aborted
                ? silent.signal.reason
                : broken(error, 'EventSourcingDB closed the connection: ');
        });
    } finally {
        silent.clear();
    }
};

/** The lines of an NDJSON answer; a pause longer than STALL_MS while waiting for one is a lost connection. */
async function* lines(response: Response): AsyncGenerator<string, void, void> {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
        for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const stalled = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(silence()), STALL_MS);
            });
            let chunk: ReadableStreamReadResult<string>;
            try {
                chunk = await Promise.race([reader.read(), stalled]);
            } catch (error) {
                if (error instanceof StoreFailure) throw error;
                throw broken(error, 'EventSourcingDB closed the connection: ');
            } finally {
                clearTimeout(timer);
            }
            if (chunk.done) break;
            buffer += chunk.value;
            for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
                const line = buffer.slice(0, end).trim();
                buffer = buffer.slice(end + 1);
                if (line !== '') yield line;
            }
        }
        // Every line the store sends ends in a newline: a rest without one is a body that ended early.
        if (buffer.trim() !== '') throw new StoreFailure('unreachable', 'EventSourcingDB ended the body mid-line');
    } finally {
        await reader.cancel().catch(() => {});
    }
}

type Item = { type: string; data: Record<string, unknown> };

const parse = (line: string): Item => {
    try {
        return JSON.parse(line) as Item;
    } catch (error) {
        throw new StoreFailure('refused', 'EventSourcingDB sent a line that is not JSON: ' + line.slice(0, 200), {
            cause: error,
        });
    }
};

/** The last part of the code of an `error` item; every other code is a refusal. */
const CODES = new Map<string, FailureKind>([
    ['precondition-violated', 'conflict'],
    ['server-shutting-down', 'unreachable'],
    ['store-read-only', 'unreachable'],
    ['disk-full', 'unreachable'],
    ['restore-in-progress', 'unreachable'],
    ['store-failed', 'unreachable'],
    ['indexes-rebuilding', 'unreachable'],
    ['license-invalid', 'misconfigured'],
    ['capacity-exceeded', 'misconfigured'],
]);

const failureOf = ({ data }: Item): StoreFailure => {
    const code = String(data?.code).split('/').at(-1)!;
    const answer = `EventSourcingDB answered ${code}: ${String(data?.description)}`;
    return Object.assign(new StoreFailure(CODES.get(code) ?? 'refused', answer), {
        // The query of a precondition holds the key of a boundary, which the event would hold too.
        eventTooLarge: code === 'event-too-large' || code === 'query-too-long',
    });
};

const unknownItem = (item: Item): StoreFailure =>
    new StoreFailure('refused', 'EventSourcingDB sent an item of unknown type ' + item.type);

const cutOff = (): StoreFailure =>
    new StoreFailure('unreachable', 'EventSourcingDB ended the answer before its end item');

/** The events, rows and heartbeats of an answer. Its body is read to the end, so the connection can be used again. */
async function* items(response: Response): AsyncGenerator<{ item: Item; text: string }, void, void> {
    let end: StoreFailure | 'end' | null = null;
    try {
        for await (const text of lines(response)) {
            const item = parse(text);
            if (item.type === 'event' || item.type === 'row' || item.type === 'heartbeat') yield { item, text };
            else if (item.type === 'error') end ??= failureOf(item);
            else if (item.type === 'end') end ??= 'end';
            else throw unknownItem(item);
        }
    } catch (error) {
        // What breaks after the store has said how it ended changes nothing.
        if (end === null) throw error;
    }
    if (end === null) throw cutOff();
    if (end !== 'end') throw end;
}

async function* events(response: Response): AsyncGenerator<StoreEvent, void, void> {
    for await (const { item } of items(response)) if (item.type === 'event') yield item.data as unknown as StoreEvent;
}

const EVENT_ITEM = '{"type":"event",';

/** Throws unless the store has taken the write: a refusal is an `error` item in an answer 200. */
const requireStored = (answer: string): void => {
    let ended = false;
    // A rest without a newline is a body that ended early.
    for (const line of answer.slice(0, answer.lastIndexOf('\n') + 1).split('\n')) {
        if (line === '' || line.startsWith(EVENT_ITEM)) continue;
        const item = parse(line);
        if (item.type === 'error') throw failureOf(item);
        if (item.type === 'end') ended = true;
        else if (item.type !== 'event' && item.type !== 'heartbeat') throw unknownItem(item);
    }
    if (!ended) throw cutOff();
};

/** Checks the settings; the store keeps no connection between calls. */
export const connect = (_connections?: number): void => {
    settings();
};

export const close = (): Promise<void> => Promise.resolve();

/** EventSourcingDB keeps and checks its own hash chain. */
export const verify: (() => Promise<{ intact: boolean }>) | null = null;

/** M1 load: the events of one subject, oldest first. */
export async function* load(subject: string): AsyncGenerator<StoreEvent, void, void> {
    yield* events(await call('/api/v2/data/read-events', { subject, options: { recursive: false } }));
}

const tracer = trace.getTracer('nimbus');
const meter = metrics.getMeter('nimbus');
const operations = meter.createCounter('eventsourcingdb_operation_total', {
    description: 'Total number of EventSourcingDB operations',
});
const operationDuration = meter.createHistogram('eventsourcingdb_operation_duration_seconds', {
    description: 'Duration of EventSourcingDB operations in seconds',
    unit: 's',
});
const eventSize = meter.createHistogram('eventsourcingdb_event_size_bytes', {
    description: 'Size of events written to EventSourcingDB in bytes',
    unit: 'By',
});
const encoder = new TextEncoder();

const causationOf = (event: Event): string | null => {
    const causation = (event as { causationid?: unknown }).causationid;

    return typeof causation === 'string' ? causation : null;
};

/** Beside the events of a write: the outbox row it was taken from (0003 section 6), so a relay finds it again. */
export type AppendExtra = { outbox?: string };

/**
 * M1 append: the events in one write under the preconditions; the reaction that caused them, the caller (R15-12) and
 * the outbox row are stored with them.
 */
export const append = (events: Event[], preconditions: Precondition[] = [], extra: AppendExtra = {}): Promise<void> =>
    tracer.startActiveSpan(
        'eventsourcingdb.writeEvents',
        { kind: SpanKind.CLIENT, attributes: { 'db.system': 'eventsourcingdb', 'db.operation': 'writeEvents' } },
        async (span) => {
            const started = performance.now();
            let status = 'success';
            try {
                const carrier: Record<string, string> = {};
                propagation.inject(context.active(), carrier);
                const candidates = events.map((event) => {
                    eventSize.record(encoder.encode(JSON.stringify(event)).length);
                    const causation = causationOf(event);
                    const caller = (event as { caller?: unknown }).caller;
                    return {
                        source: event.source,
                        subject: event.subject,
                        type: event.type,
                        data: {
                            payload: event.data,
                            // R15-64: the envelope of 0003 section 4 only; PostgreSQL keeps no dataschema either.
                            nimbusMeta: {
                                ...(event.correlationid == null ? {} : { correlationid: event.correlationid }),
                                ...(causation === null ? {} : { causationid: causation }),
                                ...(caller == null ? {} : { caller }),
                                ...versionPart(event.type), // @v06
                                ...(extra.outbox === undefined ? {} : { outbox: extra.outbox }),
                            },
                        },
                        ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
                        ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
                    };
                });
                requireStored(
                    await post('/api/v2/data/write-events', {
                        events: candidates,
                        preconditions: storePreconditions(preconditions),
                    }),
                );
            } catch (error) {
                status = 'error';
                span.setStatus({ code: SpanStatusCode.ERROR, message: describe(error) });
                span.recordException(error instanceof Error ? error : new Error(describe(error)));
                throw error;
            } finally {
                operations.add(1, { operation: 'writeEvents', status });
                operationDuration.record((performance.now() - started) / 1000, { operation: 'writeEvents' });
                span.end();
            }
        },
    );

// @v06 {
/** R17-92: the version part of the envelope; version 1 is left out, so every older event keeps its bytes. */
const versionPart = (type: string): { version?: number } => {
    const version = currentVersion(type);
    return version > 1 ? { version } : {};
};

// @v06 }
/** M1 observe: every event under the subject after the position, then new ones as they are written; never ends. */
export async function* observe(
    after: number | null,
    filter: { subject: string; types: readonly string[] },
    signal: AbortSignal,
): AsyncGenerator<FeedItem<StoreEvent>, void, void> {
    const response = await call('/api/v2/data/observe-events', {
        subject: filter.subject,
        options: {
            recursive: true,
            ...(after === null ? {} : { lowerBound: { id: String(after), type: 'exclusive' } }),
        },
    }, signal);
    // The status line proves nothing: a stream that opens and fails again must go on counting and waiting.
    const opened = performance.now();
    let connected = false;
    for await (const { item, text } of items(response)) {
        if (!connected && (item.type === 'event' || performance.now() - opened >= STALL_MS)) {
            connected = true;
            yield { connected: true };
        }
        if (item.type !== 'event') continue;
        const event = item.data as unknown as StoreEvent;
        yield { position: Number(event.id), hash: event.hash ?? null, event, bytes: Buffer.byteLength(text) };
    }
    // The feed has no end: the caller reconnects from its cursor.
    throw new StoreFailure('unreachable', 'EventSourcingDB closed the event stream');
}

/** M1 head: the position of the newest event, null for an empty store. */
export const head = (): Promise<number | null> => newestUnder('/');

const newestUnder = async (subject: string): Promise<number | null> => {
    const abort = new AbortController();
    const response = await call('/api/v2/data/read-events', {
        subject,
        options: { recursive: true, order: 'antichronological' },
    }, abort.signal);
    try {
        for await (const event of events(response)) return Number(event.id);
        return null;
    } finally {
        abort.abort();
    }
};

/** M1 newest: the position a feed under this subject reaches with what is stored now; null when it has no event. */
export const newest = (filter: { subject: string }): Promise<number | null> => newestUnder(filter.subject);

/** M1 hash_at: the hash of the event at a position, null when there is none. */
export const hashAt = async (position: number): Promise<string | null> => {
    const bound = { id: String(position), type: 'inclusive' };
    const response = await call('/api/v2/data/read-events', {
        subject: '/',
        options: { recursive: true, lowerBound: bound, upperBound: bound },
    });
    let hash: string | null = null;
    for await (const event of events(response)) hash = event.hash ?? null;
    return hash;
};

/** M1 query: the rows of an EventQL query (0007 boundary reads). */
export async function* query(eventQl: string): AsyncGenerator<Record<string, unknown>, void, void> {
    const response = await call('/api/v2/data/run-eventql-query', { query: eventQl });
    for await (const { item } of items(response)) {
        if (item.type === 'row') yield item.data.value as Record<string, unknown>;
    }
}

/** EventSourcingDB has no schema to make. */
export const prepare = (): Promise<void> => Promise.resolve();

/** M1 probe: the host resolves and the token is accepted; a store set up wrong throws a misconfigured failure. */
export const probe = async (): Promise<void> => {
    const { url } = settings();
    try {
        await lookup(url.hostname);
    } catch (error) {
        throw new StoreFailure(
            doesNotResolve(error) ? 'misconfigured' : 'unreachable',
            `EventSourcingDB host ${url.hostname} does not resolve (${String((error as { code?: unknown }).code)})`,
            { cause: error },
        );
    }
    // Every EventSourcingDB SDK reads this answer to its token; anything else at the URL is not the store.
    const text = await post('/api/v2/system/verify-token', {});
    let item: Item | null;
    try {
        item = JSON.parse(text) as Item | null;
    } catch (_error) {
        item = null;
    }
    if (item?.type === 'error' && typeof item.data?.code === 'string') throw failureOf(item);
    if (item?.data?.type !== TOKEN_VERIFIED) {
        throw new StoreFailure('misconfigured', `${url.origin} is not an EventSourcingDB: ${text.slice(0, 200)}`);
    }
};

const TOKEN_VERIFIED = 'io.eventsourcingdb.api.token-verified';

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

/** M1 recent: the newest events in the uniform 1003 row shape; EventSourcingDB keeps no playhead per subject. */
export const recent = async (count: number): Promise<DevEventRow[]> => {
    const abort = new AbortController();
    const response = await call('/api/v2/data/read-events', {
        subject: '/',
        options: { recursive: true, order: 'antichronological' },
    }, abort.signal);
    const rows: DevEventRow[] = [];
    try {
        for await (const event of events(response)) {
            const segments = event.subject.split('/');
            rows.push({
                id: event.id,
                aggregate: segments[1] ?? '',
                aggregate_id: segments[segments.length - 1] ?? '',
                playhead: null,
                event: event.type,
                payload: nimbusData(event.data)?.payload ?? event.data,
                recorded_on: new Date(event.time).toISOString(),
                ...metadataOf(nimbusData(event.data)?.nimbusMeta ?? {}),
            });
            if (rows.length >= count) break;
        }
    } finally {
        abort.abort();
    }
    return rows;
};

const nimbusData = (
    data: unknown,
): { payload: unknown; nimbusMeta: Record<string, unknown> } | null => {
    const value = data as { payload?: unknown; nimbusMeta?: unknown } | null;
    return value !== null && typeof value === 'object' && 'payload' in value &&
            typeof value.nimbusMeta === 'object' && value.nimbusMeta !== null
        ? value as { payload: unknown; nimbusMeta: Record<string, unknown> }
        : null;
};

/** The reaction whose command appended a stored event, null for a caller's own command. */
export const causedBy = (event: StoreEvent): string | null => {
    const causation = nimbusData(event.data)?.nimbusMeta.causationid;

    return typeof causation === 'string' ? causation : null;
};

/** Who wrote a stored event (R15-12); null for an event of an older release or another writer. */
export const calledBy = (event: StoreEvent): Record<string, unknown> | null => {
    const caller = nimbusData(event.data)?.nimbusMeta.caller;
    return caller !== null && typeof caller === 'object' ? caller as Record<string, unknown> : null;
};

/** The outbox row a stored event was written from (0003 section 6), null for one written without. */
export const outboxOf = (event: StoreEvent): string | null => {
    const outbox = nimbusData(event.data)?.nimbusMeta.outbox;
    return typeof outbox === 'string' ? outbox : null;
};

// @v06 {
/** R17-92: the version an event was stored at; one without a version part is version 1. */
export const storedVersion = (event: StoreEvent): number => {
    const version = nimbusData(event.data)?.nimbusMeta.version;
    return typeof version === 'number' && Number.isInteger(version) && version > 1 ? version : 1;
};

/** R17-98: `ops versions`, every stored event counted per stored type and version (a scan of the store). */
export const versionCounts = async (): Promise<Record<string, Record<string, number>>> => {
    const counts: Record<string, Record<string, number>> = {};
    const response = await call('/api/v2/data/read-events', { subject: '/', options: { recursive: true } });
    for await (const event of events(response)) {
        const byVersion = counts[event.type] ??= {};
        const version = String(storedVersion(event));
        byVersion[version] = (byVersion[version] ?? 0) + 1;
    }
    return counts;
};

// @v06 }
/** A stored event as a Nimbus event; data written by another writer is taken as the payload itself. */
export const storeEventToNimbusEvent = <TEvent extends Event>(event: StoreEvent): TEvent => {
    const wrapped = nimbusData(event.data);
    const dataschema = wrapped?.nimbusMeta.dataschema;
    const caller = calledBy(event);
    // @v06 {
    const payload = (wrapped === null ? event.data : wrapped.payload) as Record<string, unknown>;
    const shape = upcast(event.type, storedVersion(event), payload, event.id);
    // @v06 }
    const created = createEvent({
        id: event.id,
        time: new Date(event.time).toISOString(),
        source: event.source,
        subject: event.subject,
        // @v05only {
        // type: event.type,
        // @v05only }
        type: shape.type, // @v06
        correlationid: typeof wrapped?.nimbusMeta.correlationid === 'string'
            ? wrapped.nimbusMeta.correlationid
            : ulid(),
        // @v05only {
        // data: wrapped === null ? event.data : wrapped.payload,
        // @v05only }
        data: shape.data, // @v06
        ...(typeof dataschema === 'string' ? { dataschema } : {}),
    } as CreateEventInput<TEvent>);
    return caller === null ? created : { ...created, caller };
};
