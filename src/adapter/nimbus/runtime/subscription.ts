// M8 subscription: the one runner of every projection, policy, process manager feed and outbound handler.
// Events of one key are handled in order, other keys side by side; the cursor moves over the gap-free prefix.

import { getLogger } from '@nimbus-cqrs/core';
import { type FeedItem, hashAt, head, observe } from '../eventstore/store.ts';
import * as cursor from './cursor.ts';
import { Misconfigured, OTHER_STORE } from './errors.ts';
import { classify, delay, handleOrHalt, readOrHalt, sleep, valueOrHalt } from './failure.ts';
import * as registry from './registry.ts';
import { span } from './telemetry.ts'; // @v06
import { storedTypes } from './upcast.ts'; // @v06

/** Events in flight at once across the keys of one subscription (1002 section 9). */
export const IN_FLIGHT = 16;
/** Handled events behind an unfinished one at most: bounds what a crash hands over to be handled again. */
export const WINDOW = 1024;
/** No further event is taken in once the payloads in the window reach this: waiting events stay in memory. */
export const WINDOW_BYTES = 67_108_864;
export const SAVE_EVERY_MS = 100;
/** An event without an answer for this long shows as retrying, so a feed that stands still is seen. */
export const STANDSTILL_MS = 30_000;
/** How often a halted subscription looks whether `ops retry` or `ops skip` released it. */
export const RELEASE_POLL_MS = 1000;

export interface Subscription<E extends { id: string; type: string }> {
    id: string;
    start: cursor.Start;
    /** The subject the subscription reads under; its own event types are taken, every other one is passed over. */
    subject: string;
    types: readonly string[];
    /** The lane of an event; null: it touches nothing and is done at once. */
    key: (event: E) => string | null;
    handle: (event: E) => Promise<void>;
    /** Throws when a stored event of a taken type breaks its schema, so it counts instead of being applied. */
    check?: (event: E) => void;
}

export type Ticket = {
    readonly position: number;
    readonly done: boolean;
};

/** A ticket the Window itself may still settle; the caller sees it as the readonly Ticket. */
type Entry = { position: number; hash: string | null; bytes: number; done: boolean };

/** The admitted positions in feed order; the savable cursor is the last one of the done prefix. */
export class Window {
    private entries: Entry[] = [];
    private head = 0;
    private held = 0;
    private reached: number | null;
    private event: cursor.Last | null;

    constructor(start: number | null, last: cursor.Last | null = null) {
        this.reached = start;
        this.event = last;
    }

    get size(): number {
        return this.entries.length - this.head;
    }

    get full(): boolean {
        return this.size > WINDOW || this.held >= WINDOW_BYTES;
    }

    admit(position: number, hash: string | null = null, bytes = 0): Ticket {
        const ticket: Entry = { position, hash, bytes, done: false };
        this.entries.push(ticket);
        this.held += bytes;
        return ticket;
    }

    /** Marks a ticket done; the new savable position when the done prefix grew, else null. */
    done(ticket: Ticket): number | null {
        (ticket as Entry).done = true;
        const before = this.reached;
        while (this.head < this.entries.length && this.entries[this.head].done) {
            const { position, hash, bytes } = this.entries[this.head++];
            this.held -= bytes;
            this.reached = position;
            if (hash !== null) this.event = { id: String(position), hash };
        }
        if (this.head > 1024) {
            this.entries = this.entries.slice(this.head);
            this.head = 0;
        }
        return this.reached !== before ? this.reached : null;
    }

    get savable(): number | null {
        return this.reached;
    }

    /** The newest event of the done prefix whose hash is known. */
    get last(): cursor.Last | null {
        return this.event;
    }
}

/** Tasks queued per key: one key in order, other keys side by side, at most `limit` keys at once. */
export class Lanes {
    private tails = new Map<string, Promise<void>>();
    private waiting: (() => void)[] = [];
    private idle: (() => void)[] = [];

    constructor(private readonly limit: number) {}

    /** The keys with a task that runs or waits for the one before it. */
    get inFlight(): number {
        return this.tails.size;
    }

    /** Resolves once there is room for another key. */
    async room(): Promise<void> {
        while (this.tails.size >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    }

    queue(key: string, task: () => Promise<void>): void {
        const run = (this.tails.get(key) ?? Promise.resolve()).then(task);
        const tail = run.catch((error) => {
            getLogger().error({ category: 'Subscriptions', message: 'a lane task threw', error: error as Error });
        }).finally(() => {
            if (this.tails.get(key) !== tail) return;
            this.tails.delete(key);
            this.waiting.shift()?.();
            if (this.tails.size === 0) { for (const wake of this.idle.splice(0)) wake(); }
        });
        this.tails.set(key, tail);
    }

    /** Resolves once every queued task settled. */
    drained(): Promise<void> {
        return this.tails.size === 0 ? Promise.resolve() : new Promise((resolve) => this.idle.push(resolve));
    }
}

/** Retries a call to the read store while it is out of reach; anything else is thrown. */
const durably = async <T>(call: () => Promise<T>): Promise<T> => {
    for (let attempt = 1;; attempt++) {
        try {
            return await call();
        } catch (error) {
            if (classify(error) !== 'transient') throw error;
            await sleep(delay(attempt));
        }
    }
};

/**
 * Throws when the event store is not the one the cursor comes from: a backup older than the read store, or another
 * store. Its new events would lie at positions the subscription has passed already, and none of them be handled.
 */
const sameStore = async (id: string, position: number | null, last: cursor.Last | null): Promise<void> => {
    if (position === null) return;
    const newest = await head();
    const hash = last === null || (newest ?? -1) < position ? null : await hashAt(Number(last.id));
    if ((newest ?? -1) >= position && (last === null || hash === last.hash)) return;
    const found = (newest ?? -1) < position
        ? `${id} is at ${position}, and the newest event is ${newest ?? 'none'}`
        : `${id} has read another event ${last!.id}`;
    throw new Misconfigured(`${OTHER_STORE}: ${found}`);
};

/** At boot, before any feed runs. */
export const checkStore = async (ids: readonly string[]): Promise<void> => {
    for (const id of ids) {
        const { position, last } = await cursor.resume(id);
        await sameStore(id, position, last);
    }
};

// The windows of this process, for a process manager that asks how far its feed has come.
const windows = new Map<string, Window>();

/** Every event up to here is handled by this process, or was before it started; null before the first. */
export const reached = (id: string): number | null => windows.get(id)?.savable ?? null;

/** Events and requests in work may finish for this long when the process stops; Docker kills it after 15 s. */
export const STOP_DEADLINE_MS = 8_000;
const stopping = new AbortController();
const following = new Set<Promise<void>>();
const deadline = new Promise<void>((resolve) => {
    stopping.signal.addEventListener('abort', () => void sleep(STOP_DEADLINE_MS).then(resolve));
});

/** Reads no further, lets running events finish up to the deadline and saves every cursor. */
export const stopFeeds = async (): Promise<void> => {
    stopping.abort();
    // A read store that is silent too gets one more second, then the process ends without the save.
    await Promise.race([Promise.allSettled([...following]), sleep(STOP_DEADLINE_MS + 1_000)]);
};

/** Follows the feed from the cursor until an event or a read halts the subscription, or the worker stops. */
const follow = async <E extends { id: string; type: string }>(subscription: Subscription<E>): Promise<void> => {
    const { id } = subscription;
    const types = storedTypes(subscription.types); // @v06
    const start = await durably(() => cursor.resume(id));
    const skipped = new Set(start.skipped);
    const window = new Window(start.position, start.last);
    windows.set(id, window);
    const lanes = new Lanes(IN_FLIGHT);
    let after = start.position;
    // Aborted by a halt in a lane or a stop: no event starts, no failed one is tried again, the read ends.
    const ended = new AbortController();
    const { signal } = ended;
    let broken: { error: unknown } | null = null;
    let saved = start.position;
    let saving: Promise<void> | null = null;
    const save = (): Promise<void> => {
        if (saving !== null) return saving;
        // Released in a later turn: a pass with nothing to save must not leave the guard set for good.
        saving = (async () => {
            try {
                while (window.savable !== null && window.savable !== saved) {
                    const position = window.savable;
                    const passed = [...skipped].filter((event) => Number(event) <= position);
                    await cursor.save(id, position, window.last, passed);
                    for (const event of passed) skipped.delete(event);
                    saved = position;
                }
            } catch (error) {
                getLogger().debug({
                    category: 'Subscriptions',
                    message: `cursor of ${id} not saved yet`,
                    error: error as Error,
                });
            }
        })().finally(() => {
            saving = null;
        });
        return saving;
    };
    const started = new Map<Ticket, { ref: { id: string; type: string }; at: number }>();
    const showStandstills = () => {
        for (const { ref, at } of started.values()) {
            if (Date.now() - at >= STANDSTILL_MS) {
                registry.standstill(id, ref, `no progress for ${STANDSTILL_MS / 1000} s`, at);
            }
        }
    };
    const timer = setInterval(() => {
        showStandstills();
        void save();
    }, SAVE_EVERY_MS);
    let abort: AbortController | null = null;
    let iterator: AsyncIterator<FeedItem<E>> | null = null;
    // Ends the one wait for the next item. A promise that lives as long as the feed would keep every item it raced.
    let wake = (): void => {};
    const end = () => {
        ended.abort();
        abort?.abort();
        wake();
    };
    stopping.signal.addEventListener('abort', end);
    if (stopping.signal.aborted) end();
    const next = async (): Promise<FeedItem<E> | null> => {
        if (signal.aborted) return null;
        try {
            if (iterator === null) {
                await sameStore(id, after, window.last);
                abort = new AbortController();
                // @v05only {
                // iterator = (observe(after, subscription, abort.signal) as AsyncIterable<FeedItem<E>>)
                // @v05only }
                iterator = (observe(after, { ...subscription, types }, abort.signal) as AsyncIterable<FeedItem<E>>) // @v06
                    [Symbol.asyncIterator]();
            }
            const reading = iterator.next();
            const item = await new Promise<IteratorResult<FeedItem<E>> | null>((resolve, reject) => {
                wake = () => resolve(null);
                if (signal.aborted) wake();
                reading.then(resolve, reject);
            });
            if (item === null) return null;
            if (item.done === true) throw new Error('the feed ended');
            return item.value;
        } catch (error) {
            abort?.abort();
            iterator = null;
            if (signal.aborted) return null;
            throw error;
        }
    };
    const room = async () => {
        await lanes.room();
        while (window.full && !signal.aborted) await sleep(SAVE_EVERY_MS);
    };

    try {
        while (!signal.aborted) {
            const read = await readOrHalt(id, after, next, signal);
            if (!read.done) break;
            const item = read.value;
            if (item === null) break;
            if ('connected' in item) {
                await registry.connected(id);
                continue;
            }
            await room();
            if (signal.aborted) break;
            const event = item.event;
            // @v05only {
            // const taken = event !== null && subscription.types.includes(event.type);
            // @v05only }
            const taken = event !== null && types.includes(event.type); // @v06
            const ticket = window.admit(item.position, item.hash, taken ? item.bytes : 0);
            after = item.position;
            if (skipped.has(String(item.position))) {
                window.done(ticket);
                continue;
            }
            if (event === null || !taken) {
                if (event !== null) {
                    getLogger().debug({
                        category: 'Subscriptions',
                        message: `${id} passes over ${event.type} ${event.id}`,
                    });
                }
                window.done(ticket);
                continue;
            }
            const ref = { id: event.id, type: event.type };
            const keyed = await valueOrHalt(
                id,
                ref,
                () => {
                    const lane = subscription.key(event);
                    if (lane !== null) subscription.check?.(event);
                    return lane;
                },
                false,
                false,
                signal,
            );
            if (!keyed.done) {
                if (!keyed.passed) break;
                window.done(ticket);
                continue;
            }
            if (keyed.value === null) {
                if (keyed.troubled) await registry.passed(id, ref);
                window.done(ticket);
                continue;
            }
            const troubled = keyed.troubled;
            lanes.queue(keyed.value, async () => {
                // Behind a halt or a stop nothing starts: those events stay after the cursor.
                if (signal.aborted) return;
                const handle = async () => {
                    started.set(ticket, { ref, at: Date.now() });
                    try {
                        // @v05only {
                        // await subscription.handle(event);
                        // @v05only }
                        await handleSpan(id, event, () => subscription.handle(event)); // @v06
                    } finally {
                        started.delete(ticket);
                    }
                };
                try {
                    if (await handleOrHalt(id, ref, handle, troubled, signal)) window.done(ticket);
                    else end();
                } catch (error) {
                    broken = { error };
                    end();
                }
            });
        }
    } finally {
        end();
        stopping.signal.removeEventListener('abort', end);
        await Promise.race([lanes.drained(), deadline]);
        clearInterval(timer);
        await saving;
        await save();
    }
    if (broken !== null) throw (broken as { error: unknown }).error;
};

// @v06 {
/**
 * R17-79: one span `subscription.handle` per event a subscription hands to its handler, a child of the trace stored
 * with the event (`traceparent`), with the outcome `handled` or `failed`.
 */
const handleSpan = <E extends { id: string; type: string }>(id: string, event: E, work: () => Promise<void>) => {
    const parent = (event as { traceparent?: unknown }).traceparent;
    const attributes = {
        'messaging.system': 'esdm',
        'esdm.subscription': id,
        'esdm.event.type': event.type,
        'esdm.event.id': event.id,
    };
    return span('subscription.handle', 'consumer', attributes, async (open) => {
        try {
            await work();
            open.set({ 'esdm.outcome': 'handled' });
        } catch (error) {
            open.set({ 'esdm.outcome': 'failed' });
            throw error;
        }
    }, typeof parent === 'string' ? parent : null);
};

// @v06 }
/** Runs one subscription for ever: it follows its feed, and while halted it waits for the repair CLI. */
export const run = async <E extends { id: string; type: string }>(subscription: Subscription<E>): Promise<never> => {
    for (;;) {
        await registry.register(subscription.id);
        if (!(await durably(() => registry.isHalted(subscription.id)))) {
            const feed = follow(subscription);
            following.add(feed);
            await feed.finally(() => following.delete(feed));
        }
        // The process is about to end: a feed that returned would look like one that died.
        if (stopping.signal.aborted) await new Promise<never>(() => {});
        while (await durably(() => registry.isHalted(subscription.id))) await sleep(RELEASE_POLL_MS);
        getLogger().info({
            category: 'Subscriptions',
            message: `Subscription ${subscription.id} released, it goes on`,
        });
        registry.forget(subscription.id);
    }
};
