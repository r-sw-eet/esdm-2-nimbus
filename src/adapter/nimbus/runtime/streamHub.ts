// The hub of the live event stream (0016, R17-71, R17-76): one store feed per API process in its main isolate, fanned
// out to the connections of every HTTP isolate, the stream limits counted once per process, and the reserved stream
// types of later proposals (0020 `notifications`, R17-38), which bring their own feed.

import { getLogger } from '@nimbus-cqrs/core';
import type { Caller } from './caller.ts';
import { envelope, type EnvelopeEvent } from './envelope.ts';
import { delay, describe, sleep } from './failure.ts';
import { askMain, castAll, handleMain, onCast } from './mainIsolate.ts';

export const STREAM_KEEPALIVE_MS = 15_000;
export const STREAM_RETRY_MS = 3_000;
export const STREAM_REPLAY_MAX = 1_000;
export const STREAM_MAX_PER_PROCESS = 1_000;
export const STREAM_MAX_PER_CALLER = 5;
export const STREAM_BUFFER_EVENTS = 1_000;

/** One message of the stream as it crosses isolates: a store event, or an item of a reserved type. */
export interface StreamItem {
    /** The stored type of a store event (current version), or the name of a reserved type. */
    type: string;
    /** The store event id (the SSE `id:`), null for an item of a reserved type. */
    id: string | null;
    /** The envelope's `subject` (the record id) for the `subject` filter; null when the item has none. */
    subject: string | null;
    /** The record tenant of a store event (R17-73); null for a record without one. */
    tenant: string | null;
    /** The one `data:` line: the envelope bytes of R17-59, or the JSON of a reserved type's item. */
    data: string;
    /** What a reserved type reads in `visible`, such as the recipient of an inbox item. */
    audience?: unknown;
}

/** One step of a store feed, as `observe` of the store module yields it. */
export type StreamFeedItem = { connected: true } | { position: number; event: unknown | null };

/** What the generated `src/streamModel.ts` hands the hub: the deliverable types and how to read them. */
export interface StreamSource {
    /** The stored types the stream sends by default (R17-69), current names. */
    types: readonly string[];
    /** The position of the newest store event, null for an empty store. */
    head(): Promise<number | null>;
    /** Every store event of the deliverable types after the position, then new ones; never ends. */
    feed(after: number | null, signal: AbortSignal): AsyncIterable<StreamFeedItem>;
    /** The message of a stored event, null when it is no deliverable event. */
    item(stored: unknown): Promise<StreamItem | null>;
    /** The `stream-access` rule (R17-73): its raw FEEL answer; null without a rule. */
    access: ((event: Record<string, unknown>, caller: Caller) => unknown) | null;
}

/** A reserved stream type of a later proposal, such as `notifications` of 0020. */
export interface StreamType {
    /** The SSE `event:` name of its messages. */
    event: string;
    /** Whether an item may go to a connection of this caller; runs in the connection's isolate. */
    visible(item: StreamItem, caller: Caller): boolean;
    /** Its items as they are committed, read once per API process in the main isolate while the hub runs. */
    feed?(signal: AbortSignal): AsyncIterable<Omit<StreamItem, 'type'>>;
}

/** The message of a deliverable event: its envelope (R17-59) with the record id as `subject`, and the record tenant. */
export const deliverableItem = (
    event: EnvelopeEvent,
    version: number,
    hidden: readonly string[],
    tenant: string | null,
): StreamItem => ({
    type: event.type,
    id: String(event.id),
    subject: event.subject,
    tenant,
    data: envelope(event, version, hidden),
});

let source: StreamSource | null = null;
const reserved = new Map<string, StreamType>();

/** Called by the generated stream model at import, in every isolate. */
export const configureStream = (given: StreamSource): void => void (source = given);

/** The configured source; the stream door exists only when one is. */
export const streamSource = (): StreamSource => {
    if (source === null) throw new Error('the stream has no source; src/streamModel.ts is not imported');
    return source;
};

/**
 * Adds a reserved type (R17-69: `types` accepts it; it is never in the default set). Call it at import in every
 * isolate, so the door knows it everywhere and the main isolate runs its feed.
 */
export const registerStreamType = (name: string, type: StreamType): void => {
    if (reserved.has(name)) throw new Error(`the stream type ${name} is registered twice`);
    reserved.set(name, type);
};

/** A reserved type by name, undefined for any other. */
export const streamType = (name: string): StreamType | undefined => reserved.get(name);

/** Sends one item of a reserved type to every open stream of this process, from any isolate. */
export const publishStream = (type: string, item: Omit<StreamItem, 'type'>): Promise<void> =>
    askMain<void>('stream.publish', { ...item, type });

// ---- the connections of this isolate -------------------------------------

/** One open stream in this isolate: it takes items and the end of the process. */
export interface StreamListener {
    offer(item: StreamItem): void;
    end(reason: 'shutdown'): void;
}

const listeners = new Set<StreamListener>();

/** Registers a connection before it reads its floor, so no live item between the two is missed. */
export const listen = (listener: StreamListener): () => void => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
};

onCast('stream.items', (body) => {
    for (const item of body as StreamItem[]) for (const listener of [...listeners]) listener.offer(item);
});

onCast('stream.end', () => {
    for (const listener of [...listeners]) listener.end('shutdown');
});

// ---- the main isolate: limits and the one feed --------------------------

type Opened = { ok: true } | { ok: false; full: 'process' | 'caller' };

const open = new Map<string, number>();
let total = 0;
let hub: Promise<void> | null = null;
const stopHub = new AbortController();

const fanOut = (items: StreamItem[]): void => {
    if (items.length === 0) return;
    castAll('stream.items', items).catch((error) =>
        getLogger().warn({ category: 'Stream', message: `a stream item was not handed on: ${describe(error)}` })
    );
};

/** Runs a feed for ever: after a failure it waits and starts again where it stopped. */
const forEver = async (what: string, run: () => Promise<void>): Promise<void> => {
    for (let attempt = 1; !stopHub.signal.aborted; attempt++) {
        try {
            await run();
            attempt = 0;
        } catch (error) {
            if (stopHub.signal.aborted) return;
            getLogger().warn({
                category: 'Stream',
                message: `the ${what} feed failed (${attempt}): ${describe(error)}`,
            });
            await sleep(delay(attempt));
        }
    }
};

const startHub = async (): Promise<void> => {
    const from = streamSource();
    let position = from.types.length === 0 ? null : await from.head();
    if (from.types.length > 0) {
        void forEver('store', async () => {
            for await (const step of from.feed(position, stopHub.signal)) {
                if (!('position' in step)) continue;
                // The position moves only once the event is handed on: a failed read starts again with it.
                const item = step.event === null ? null : await from.item(step.event);
                position = step.position;
                if (item !== null) fanOut([item]);
            }
        });
    }
    for (const [name, type] of reserved) {
        const feed = type.feed;
        if (feed === undefined) continue;
        void forEver(name, async () => {
            for await (const item of feed(stopHub.signal)) fanOut([{ ...item, type: name }]);
        });
    }
};

handleMain('stream.open', async (body) => {
    const { key } = body as { key: string };
    if (total >= STREAM_MAX_PER_PROCESS) return { ok: false, full: 'process' } satisfies Opened;
    if ((open.get(key) ?? 0) >= STREAM_MAX_PER_CALLER) return { ok: false, full: 'caller' } satisfies Opened;
    // The first stream starts the feed at the store's head; it reads the head before the stream reads its own.
    hub ??= startHub().catch((error) => {
        hub = null;
        throw error;
    });
    await hub;
    open.set(key, (open.get(key) ?? 0) + 1);
    total++;
    return { ok: true } satisfies Opened;
});

handleMain('stream.close', (body) => {
    const { key } = body as { key: string };
    const left = (open.get(key) ?? 0) - 1;
    if (left > 0) open.set(key, left);
    else open.delete(key);
    total = Math.max(0, total - 1);
    return true;
});

handleMain('stream.publish', (body) => void fanOut([body as StreamItem]));

/** Counts a new stream of `key` (the caller subject, or the client address of an anonymous caller). */
export const openStream = (key: string): Promise<Opened> => askMain<Opened>('stream.open', { key });

/** Gives the stream of `key` back. */
export const closeStream = (key: string): Promise<unknown> => askMain('stream.close', { key });

/** R17-75: at SIGTERM every stream of the process writes `end` with reason `shutdown` and closes. */
export const endStreams = async (): Promise<void> => {
    stopHub.abort();
    await Promise.race([castAll('stream.end', null).catch(() => {}), sleep(2_000)]);
};
