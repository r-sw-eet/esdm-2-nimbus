// M1 store on EventSourcingDB: the only module that talks to the event store, over its HTTP API.

import { createEvent, type CreateEventInput, type Event } from '@nimbus-cqrs/core';
import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { ulid } from '@std/ulid';
import { lookup } from 'node:dns/promises';
import process from 'node:process';
import { doesNotResolve } from '../shared/errors.ts';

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
    readonly traceparent?: string;
    readonly tracestate?: string;
};

export type Precondition =
    | { type: 'isSubjectPristine'; payload: { subject: string } }
    | { type: 'isSubjectPopulated'; payload: { subject: string } }
    | { type: 'isSubjectOnEventId'; payload: { subject: string; eventId: string } }
    | { type: 'isEventQlQueryTrue'; payload: { query: string } };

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

/** One step of a feed: the stream is open, or the next position with its event (null: only the position moved). */
export type FeedItem<E> = { connected: true } | { position: number; event: E | null };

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
const STALL_MS = 10_000;

const settings = () => {
    const url = process.env.ESDB_URL;
    const token = process.env.ESDB_API_TOKEN;
    if (url === undefined || url === '' || token === undefined || token === '') {
        throw new StoreFailure('misconfigured', 'ESDB_URL and ESDB_API_TOKEN must be set');
    }
    return { url: new URL(url), token };
};

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// What the HTTP client says after its last "): ": a failed TLS handshake (certificate, version) or an answer
// outside HTTP counts. A peer that closes or resets a connection, TLS or not, is the transport: an outage.
const PROTOCOL_OR_HANDSHAKE =
    /certificate|handshake|protocol ?version|received corrupt message|alert.*(HandshakeFailure|Certificate|UnknownCA|DecryptError|IllegalParameter|InsufficientSecurity)|invalid HTTP|invalid (status|header|chunk)|parse error/i;

/** The text of an error, or null when it or a link of its cause chain cannot be read. */
const readable = (error: unknown): string | null => {
    try {
        const chain: string[] = [];
        for (let e = error; e != null && chain.length < 8; e = (e as { cause?: unknown }).cause) {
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

const call = async (path: string, body: unknown, signal?: AbortSignal): Promise<Response> => {
    const { url, token } = settings();
    // Command calls use the same 10 s deadline as reads: every call gives up before a silent store can hang a request.
    const silent = new AbortController();
    const timer = setTimeout(() => silent.abort(), STALL_MS);
    let response: Response;
    try {
        response = await fetch(new URL(path, url), {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: signal === undefined ? silent.signal : AbortSignal.any([signal, silent.signal]),
        });
    } catch (error) {
        clearTimeout(timer);
        if (signal?.aborted === true) throw error;
        if (silent.signal.aborted) {
            throw new StoreFailure('unreachable', `EventSourcingDB sent nothing for ${STALL_MS} ms`);
        }
        throw broken(error, 'EventSourcingDB is out of reach: ');
    }
    if (response.status === 200) {
        clearTimeout(timer);
        return response;
    }
    const text = (await response.text().catch(() => '').finally(() => clearTimeout(timer))).trim();
    const answer = `EventSourcingDB answered ${response.status} to ${path}: ${text}`;
    if (response.status === 401 || response.status === 403) throw new StoreFailure('misconfigured', answer);
    // A failed precondition and a schema violation share 409; the body names which one it was.
    if (response.status === 409) {
        throw new StoreFailure(text.startsWith('state conflict:') ? 'conflict' : 'refused', answer);
    }
    if (response.status >= 500 || response.status === 429) throw new StoreFailure('unreachable', answer);
    throw new StoreFailure('refused', answer);
};

/** The lines of an NDJSON answer; a pause longer than STALL_MS while waiting for one is a lost connection. */
async function* lines(response: Response): AsyncGenerator<string, void, void> {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
        for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const stalled = new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new StoreFailure('unreachable', `EventSourcingDB sent nothing for ${STALL_MS} ms`)),
                    STALL_MS,
                );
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

type Line = { type: string; payload: Record<string, unknown> };

const parse = (line: string): Line => {
    try {
        return JSON.parse(line) as Line;
    } catch (error) {
        throw new StoreFailure('refused', 'EventSourcingDB sent a line that is not JSON: ' + line.slice(0, 200), {
            cause: error,
        });
    }
};

/** The events of an NDJSON stream; an error line is the store giving up on the request (it is going down). */
async function* events(response: Response): AsyncGenerator<StoreEvent, void, void> {
    for await (const text of lines(response)) {
        const line = parse(text);
        if (line.type === 'event') yield line.payload as unknown as StoreEvent;
        else if (line.type === 'error') {
            throw new StoreFailure('unreachable', 'EventSourcingDB ended the stream: ' + String(line.payload?.error));
        } else if (line.type !== 'heartbeat') {
            throw new StoreFailure('refused', 'EventSourcingDB sent a line of unknown type ' + line.type);
        }
    }
}

/** Checks the settings; the store keeps no connection between calls. */
export const connect = (_connections?: number): void => {
    settings();
};

export const close = (): Promise<void> => Promise.resolve();

/** M1 load: the events of one subject, oldest first. */
export async function* load(subject: string): AsyncGenerator<StoreEvent, void, void> {
    yield* events(await call('/api/v1/read-events', { subject, options: { recursive: false } }));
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

/** M1 append: the events in one write under the preconditions; the reaction that caused them is stored with them. */
export const append = (events: Event[], preconditions: Precondition[] = []): Promise<void> =>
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
                    return {
                        source: event.source,
                        subject: event.subject,
                        type: event.type,
                        data: {
                            payload: event.data,
                            nimbusMeta: {
                                correlationid: event.correlationid,
                                ...(event.dataschema ? { dataschema: event.dataschema } : {}),
                                ...(causation === null ? {} : { causationid: causation }),
                            },
                        },
                        ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
                        ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
                    };
                });
                const response = await call('/api/v1/write-events', { events: candidates, preconditions });
                await response.body?.cancel();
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

/** M1 observe: every event under the subject after the position, then new ones as they are written; never ends. */
export async function* observe(
    after: number | null,
    filter: { subject: string; types: readonly string[] },
    signal: AbortSignal,
): AsyncGenerator<FeedItem<StoreEvent>, void, void> {
    const response = await call('/api/v1/observe-events', {
        subject: filter.subject,
        options: {
            recursive: true,
            ...(after === null ? {} : { lowerBound: { id: String(after), type: 'exclusive' } }),
        },
    }, signal);
    yield { connected: true };
    for await (const event of events(response)) {
        yield { position: Number(event.id), event };
    }
    // A clean end is the store closing the stream (a restart): the caller reconnects from its cursor.
    throw new StoreFailure('unreachable', 'EventSourcingDB closed the event stream');
}

/** M1 head: the position of the newest event, null for an empty store. */
export const head = async (): Promise<number | null> => {
    const abort = new AbortController();
    const response = await call('/api/v1/read-events', {
        subject: '/',
        options: { recursive: true, order: 'antichronological' },
    }, abort.signal);
    try {
        for await (const event of events(response)) return Number(event.id);
        return null;
    } finally {
        abort.abort();
    }
};

/** M1 query: the rows of an EventQL query (0007 boundary reads). */
export async function* query(eventQl: string): AsyncGenerator<Record<string, unknown>, void, void> {
    const response = await call('/api/v1/run-eventql-query', { query: eventQl });
    for await (const text of lines(response)) {
        const line = parse(text);
        if (line.type === 'row') yield line.payload as Record<string, unknown>;
        else if (line.type === 'error') {
            throw new StoreFailure('refused', 'EventSourcingDB refused the query: ' + String(line.payload?.error));
        }
    }
}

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
    // Every EventSourcingDB SDK's verifyApiToken reads this answer; anything else at the URL is not the store.
    const silent = new AbortController();
    const timer = setTimeout(() => silent.abort(), STALL_MS);
    let text: string;
    try {
        text = await (await call('/api/v1/verify-api-token', {}, silent.signal)).text();
    } catch (error) {
        if (!silent.signal.aborted) throw error;
        throw new StoreFailure('unreachable', `EventSourcingDB sent nothing for ${STALL_MS} ms`, { cause: error });
    } finally {
        clearTimeout(timer);
    }
    let type: unknown;
    try {
        type = (JSON.parse(text) as { type?: unknown }).type;
    } catch (_error) {
        type = undefined;
    }
    if (type !== TOKEN_VERIFIED) {
        throw new StoreFailure('misconfigured', `${url.origin} is not an EventSourcingDB: ${text.slice(0, 200)}`);
    }
};

const TOKEN_VERIFIED = 'io.eventsourcingdb.api.api-token-verified';

export type DevEventRow = {
    readonly id: string;
    readonly aggregate: string;
    readonly aggregate_id: string;
    readonly playhead: number | null;
    readonly event: string;
    readonly payload: unknown;
    readonly recorded_on: string;
};

/** M1 recent: the newest events in the uniform 0004 row shape; EventSourcingDB keeps no playhead per subject. */
export const recent = async (count: number): Promise<DevEventRow[]> => {
    const abort = new AbortController();
    const response = await call('/api/v1/read-events', {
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
): { payload: Record<string, unknown>; nimbusMeta: Record<string, unknown> } | null => {
    const value = data as { payload?: unknown; nimbusMeta?: unknown } | null;
    return value !== null && typeof value === 'object' && typeof value.payload === 'object' &&
            value.payload !== null && typeof value.nimbusMeta === 'object' && value.nimbusMeta !== null
        ? value as { payload: Record<string, unknown>; nimbusMeta: Record<string, unknown> }
        : null;
};

/** The reaction whose command appended a stored event, null for a caller's own command. */
export const causedBy = (event: StoreEvent): string | null => {
    const causation = nimbusData(event.data)?.nimbusMeta.causationid;

    return typeof causation === 'string' ? causation : null;
};

/** A stored event as a Nimbus event; data written by another writer is taken as the payload itself. */
export const storeEventToNimbusEvent = <TEvent extends Event>(event: StoreEvent): TEvent => {
    const wrapped = nimbusData(event.data);
    const dataschema = wrapped?.nimbusMeta.dataschema;
    return createEvent({
        id: event.id,
        time: new Date(event.time).toISOString(),
        source: event.source,
        subject: event.subject,
        type: event.type,
        correlationid: typeof wrapped?.nimbusMeta.correlationid === 'string'
            ? wrapped.nimbusMeta.correlationid
            : ulid(),
        data: wrapped?.payload ?? event.data,
        ...(typeof dataschema === 'string' ? { dataschema } : {}),
    } as CreateEventInput<TEvent>);
};
