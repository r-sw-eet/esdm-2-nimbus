// The stream door of 0016 (R17-67 to R17-76): `GET /events/stream`, Server-Sent Events of the deliverable events after
// they are stored, in store order, filtered per connection by type, record, tenant and the `stream-access` rule.

import { Exception, getLogger, InvalidInputException } from '@nimbus-cqrs/core';
import type { Context, Hono } from 'hono';
import type { Caller } from './caller.ts';
import { clockNow, clockNowS } from './clock.ts';
import { doorMarks } from './doorChecks.ts';
import { bearer, callerOfToken, clientAddress, type DoorSpec, gate } from './gate.ts';
import {
    closeStream,
    listen,
    openStream,
    STREAM_BUFFER_EVENTS,
    STREAM_KEEPALIVE_MS,
    STREAM_MAX_PER_CALLER,
    STREAM_REPLAY_MAX,
    STREAM_RETRY_MS,
    type StreamItem,
    streamSource,
    streamType,
} from './streamHub.ts';
import { adjust, count, type HeldSpan, holdSpan } from './telemetry.ts';
import { decodeJwt } from './token.ts';

/** The door name of rate limits (R16-5) and custom roles. */
export const STREAM_DOOR = 'events-stream';
export const STREAM_PATH = '/events/stream';
const PARAMETERS = new Set(['types', 'subject', 'after']);
/** How often a stream looks at its token's `exp` on the app clock, and at most how often it asks the full check. */
const TOKEN_TICK_MS = 1_000;

type End = 'token' | 'shutdown' | 'slow';
/** R17-82: why a stream ended, on its HTTP span; `client` is a client that left. */
type Ended = End | 'client';

const spec = (actors: readonly string[] | null): DoorSpec => ({
    name: STREAM_DOOR,
    path: STREAM_DOOR,
    actors,
    refusesActingAs: false,
    needsConfirmed: false,
    ...doorMarks(STREAM_DOOR),
});

/** R17-69: 400 INVALID_PARAMETER with the parameter named. */
export const badParameter = (parameter: string): Exception =>
    new InvalidInputException(`${parameter} is no parameter of the stream, or its value is not valid`, {
        errorCode: 'INVALID_PARAMETER',
        query: STREAM_DOOR,
        parameter,
    });

const retryAfter = (c: Context): void => c.header('Retry-After', String(Math.ceil(STREAM_RETRY_MS / 1000)));

/** What a stream reads of its request: the types it sends, the record filter and the resume id. */
export interface StreamRequest {
    types: Set<string>;
    subject: string | null;
    resume: string | null;
}

/** R17-69: the parameters of a stream; throws the 400 of the first bad one. */
export const streamRequest = (url: URL, lastEventId: string | undefined, known: readonly string[]): StreamRequest => {
    const seen = new Set<string>();
    for (const key of url.searchParams.keys()) {
        if (!PARAMETERS.has(key) || seen.has(key)) throw badParameter(key);
        seen.add(key);
    }
    const typesText = url.searchParams.get('types');
    let types = new Set(known);
    if (typesText !== null) {
        const names = typesText.split(',').map((name) => name.trim());
        for (const name of names) {
            if (!known.includes(name) && streamType(name) === undefined) throw badParameter('types');
        }
        types = new Set(names);
    }
    const subject = url.searchParams.get('subject');
    if (subject === '') throw badParameter('subject');
    const after = url.searchParams.get('after');
    const header = lastEventId === undefined || lastEventId === '' ? null : lastEventId;
    if (after !== null && header !== null && after !== header) throw badParameter('after');
    return { types, subject, resume: after ?? header };
};

/**
 * R17-72: where a stream starts. `replay` is the id after which it reads the stored events up to `head` first; `lost`
 * says to send `resume-lost` first (an id that is no whole number, above the head, or too far back).
 */
export const startOf = (
    resume: string | null,
    head: number | null,
): { replay: number | null; lost: boolean } => {
    if (resume === null) return { replay: null, lost: false };
    const top = head ?? -1;
    const id = /^\d{1,15}$/.test(resume) ? Number(resume) : NaN;
    if (Number.isNaN(id) || id > top || top - id > STREAM_REPLAY_MAX) return { replay: null, lost: true };
    return { replay: id < top ? id : null, lost: false };
};

/** One SSE message; a data line never holds a line break. */
const message = (fields: { id?: string; event?: string; data: string }): string =>
    (fields.event === undefined ? '' : `event: ${fields.event}\n`) +
    (fields.id === undefined ? '' : `id: ${fields.id}\n`) +
    fields.data.split(/\r\n|\r|\n/).map((line) => `data: ${line}\n`).join('') + '\n';

/** Whether the token still holds: `exp` on the app clock first, then the checks of the gate (R16-45, R16-47). */
const tokenCheck = (token: string | null) => {
    if (token === null) return { expired: () => false, alive: () => Promise.resolve(true) };
    let exp: number | null = null;
    try {
        const claim = decodeJwt(token).payload['exp'];
        exp = typeof claim === 'number' ? claim : null;
    } catch { /* the gate has read it already */ }
    let checked = clockNow();
    const expired = () => exp !== null && clockNowS() >= exp;
    return {
        expired,
        alive: async (force = false): Promise<boolean> => {
            if (expired()) return false;
            if (!force && clockNow() - checked < TOKEN_TICK_MS) return true;
            checked = clockNow();
            try {
                await callerOfToken(token);
                return true;
            } catch (error) {
                // A refusal ends the stream; a store that does not answer now does not.
                const status = (error as { statusCode?: number }).statusCode;
                return !(error instanceof Exception) || (status !== 401 && status !== 403);
            }
        },
    };
};

/** Whether a connection of this caller and request may see the item (R17-69, R17-73, R17-38). */
const visibleTo = (request: StreamRequest, caller: Caller, warn: (text: string) => void) => (item: StreamItem) => {
    if (!request.types.has(item.type)) return false;
    if (request.subject !== null && item.subject !== request.subject) return false;
    const reserved = streamType(item.type);
    if (reserved !== undefined) return reserved.visible(item, caller);
    if (item.tenant !== caller.tenant) return false;
    const access = streamSource().access;
    if (access === null) return true;
    try {
        const answer = access(JSON.parse(item.data), caller);
        if (typeof answer !== 'boolean') warn(`stream-access answered no boolean for ${item.type}`);
        return answer === true;
    } catch (error) {
        warn(`stream-access failed for ${item.type}: ${(error as Error).message}`);
        return false;
    }
};

const open = async (c: Context, actors: readonly string[] | null): Promise<Response> => {
    // R17-68: every refusal is a JSON answer, before the first byte of a stream.
    const caller = await gate(c, spec(actors));
    const source = streamSource();
    const request = streamRequest(new URL(c.req.url), c.req.header('last-event-id'), source.types);
    const key = caller.subject ?? `address:${clientAddress(c)}`;
    const opened = await openStream(key);
    if (!opened.ok) {
        retryAfter(c);
        if (opened.full === 'caller') {
            throw new Exception('TOO_MANY_REQUESTS', `At most ${STREAM_MAX_PER_CALLER} open streams per caller`, {
                errorCode: 'TOO_MANY_STREAMS',
                limit: STREAM_MAX_PER_CALLER,
            }, 429);
        }
        throw new Exception('SERVICE_UNAVAILABLE', 'This process serves as many streams as it can', {
            errorCode: 'BUSY',
        }, 503);
    }
    adjust('esdm_streams_open', 1);

    const encoder = new TextEncoder();
    const token = tokenCheck(bearer(c));
    const replayAbort = new AbortController();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let live = false;
    let waiting = 0;
    let chain = Promise.resolve();
    let keepAlive: ReturnType<typeof setTimeout> | undefined;
    let warned = false;
    let sent = 0;
    let held: HeldSpan | null = null;
    const pending: StreamItem[] = [];
    const visible = visibleTo(request, caller, (text) => {
        if (warned) return;
        warned = true;
        getLogger().warn({ category: 'Stream', message: text });
    });

    const finish = (reason: Ended = 'client') => {
        if (closed) return;
        closed = true;
        clearTimeout(keepAlive);
        clearInterval(ticker);
        unlisten();
        replayAbort.abort();
        c.req.raw.signal.removeEventListener('abort', left);
        closeStream(key).catch(() => {});
        adjust('esdm_streams_open', -1);
        held?.set({ 'esdm.stream.sent': sent, 'esdm.stream.end': reason });
        held?.end();
        try {
            controller.close();
        } catch { /* the client closed it */ }
    };
    const left = () => finish('client');
    const write = (text: string): boolean => {
        if (closed) return false;
        try {
            controller.enqueue(encoder.encode(text));
        } catch {
            finish();
            return false;
        }
        clearTimeout(keepAlive);
        keepAlive = setTimeout(beat, STREAM_KEEPALIVE_MS);
        return true;
    };
    const end = (reason: End) => {
        if (closed) return;
        write(message({ event: 'end', data: JSON.stringify({ reason }) }));
        finish(reason);
    };
    // R17-70, R17-74: the comment after a quiet while, and the token checked with it.
    const beat = () => {
        chain = chain.then(async () => {
            if (closed) return;
            if (!await token.alive(true)) return end('token');
            write(': keep-alive\n\n');
        });
    };
    const backlog = () => waiting + Math.max(0, -(controller.desiredSize ?? 0));
    let lastId = -1;
    const send = (item: StreamItem) => {
        if (closed) return;
        if (item.id !== null) {
            if (Number(item.id) <= lastId) return;
            lastId = Number(item.id);
        }
        if (!visible(item)) return;
        // R17-76: a connection that does not read what it gets is ended.
        if (backlog() >= STREAM_BUFFER_EVENTS) return end('slow');
        waiting++;
        chain = chain.then(async () => {
            waiting--;
            if (closed) return;
            if (!await token.alive()) return end('token');
            const reserved = streamType(item.type);
            const written = write(
                reserved === undefined
                    ? message({ id: item.id ?? undefined, data: item.data })
                    : message({ event: reserved.event, data: item.data }),
            );
            if (!written) return;
            sent++;
            count('esdm_stream_events_total');
        });
    };
    const stream = new ReadableStream<Uint8Array>({
        start: (given) => void (controller = given),
        // R17-75: a client that leaves ends the stream; nothing is stored or counted.
        cancel: () => finish('client'),
    }, new CountQueuingStrategy({ highWaterMark: 1 }));
    const ticker = setInterval(() => {
        if (token.expired()) end('token');
    }, TOKEN_TICK_MS);
    const unlisten = listen({
        offer: (item) => {
            if (live) return send(item);
            if (pending.length >= STREAM_BUFFER_EVENTS) return end('slow');
            pending.push(item);
        },
        end,
    });
    c.req.raw.signal.addEventListener('abort', left);

    try {
        // Registered before the head is read: a live event after the head is never missed.
        const head = source.types.length === 0 ? null : await source.head();
        const start = startOf(request.resume, head);
        write(`retry: ${STREAM_RETRY_MS}\n\n`);
        if (start.lost) write(message({ event: 'resume-lost', data: JSON.stringify({ after: request.resume }) }));
        lastId = start.replay ?? head ?? -1;
        void (async () => {
            if (start.replay !== null && head !== null) {
                for await (const step of source.feed(start.replay, replayAbort.signal)) {
                    if (closed) return;
                    if (!('position' in step)) continue;
                    if (step.event !== null && step.position <= head) {
                        const item = await source.item(step.event);
                        if (item !== null) send(item);
                    }
                    if (step.position >= head) break;
                }
                replayAbort.abort();
                lastId = Math.max(lastId, head);
            }
            live = true;
            for (const item of pending.splice(0)) send(item);
        })().catch((error) => {
            if (closed) return;
            getLogger().warn({ category: 'Stream', message: `a stream could not replay: ${(error as Error).message}` });
            finish('shutdown');
        });
    } catch (error) {
        finish();
        throw error;
    }
    // R17-82: the HTTP span ends with the connection, not with this answer.
    if (!closed) held = holdSpan();
    return new Response(stream, {
        status: 200,
        headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Accel-Buffering': 'no',
        },
    });
};

/** Mounts the stream door; `actors` null makes it public (`stream-actors: anonymous`). */
export const streamRoutes = (app: Hono, actors: readonly string[] | null): void => {
    app.get(STREAM_PATH, (c: Context) => open(c, actors));
};
