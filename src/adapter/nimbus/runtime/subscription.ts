// M8 subscription: the one runner of every projection, policy, process manager feed and outbound handler.
// Events of one key are handled in order, other keys side by side; the cursor moves over the gap-free prefix.

import { getLogger } from '@nimbus-cqrs/core';
import { type FeedItem, observe } from '../eventstore/store.ts';
import * as cursor from './cursor.ts';
import { classify, delay, handleOrHalt, readOrHalt, sleep, valueOrHalt } from './failure.ts';
import * as registry from './registry.ts';

/** Events in flight at once across the keys of one subscription (1002 section 9). */
export const IN_FLIGHT = 16;
/** Handled events behind an unfinished one at most: bounds what a crash hands over to be handled again. */
export const WINDOW = 1024;
export const SAVE_EVERY_MS = 100;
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
type Entry = { position: number; done: boolean };

/** The admitted positions in feed order; the savable cursor is the last one of the done prefix. */
export class Window {
    private entries: Entry[] = [];
    private head = 0;
    private reached: number | null;

    constructor(start: number | null) {
        this.reached = start;
    }

    get size(): number {
        return this.entries.length - this.head;
    }

    admit(position: number): Ticket {
        const ticket: Entry = { position, done: false };
        this.entries.push(ticket);
        return ticket;
    }

    /** Marks a ticket done; the new savable position when the done prefix grew, else null. */
    done(ticket: Ticket): number | null {
        this.entries.find((e) => e === (ticket as Entry))!.done = true;
        const before = this.reached;
        while (this.head < this.entries.length && this.entries[this.head].done) {
            this.reached = this.entries[this.head++].position;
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
}

/** Tasks queued per key: one key in order, other keys side by side, at most `limit` unsettled in all. */
export class Lanes {
    private tails = new Map<string, Promise<void>>();
    private unsettled = 0;
    private waiting: (() => void)[] = [];
    private idle: (() => void)[] = [];

    constructor(private readonly limit: number) {}

    get inFlight(): number {
        return this.unsettled;
    }

    /** Resolves once there is room for one more task. */
    async room(): Promise<void> {
        while (this.unsettled >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    }

    queue(key: string, task: () => Promise<void>): void {
        this.unsettled++;
        const run = (this.tails.get(key) ?? Promise.resolve()).then(task);
        const tail = run.catch((error) => {
            getLogger().error({ category: 'Subscriptions', message: 'a lane task threw', error: error as Error });
        }).finally(() => {
            if (this.tails.get(key) === tail) this.tails.delete(key);
            this.unsettled--;
            this.waiting.shift()?.();
            if (this.unsettled === 0) { for (const wake of this.idle.splice(0)) wake(); }
        });
        this.tails.set(key, tail);
    }

    /** Resolves once every queued task settled. */
    drained(): Promise<void> {
        return this.unsettled === 0 ? Promise.resolve() : new Promise((resolve) => this.idle.push(resolve));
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

/** Follows the feed from the cursor until an event or a read halts the subscription. */
const follow = async <E extends { id: string; type: string }>(subscription: Subscription<E>): Promise<void> => {
    const { id } = subscription;
    const start = await durably(() => cursor.load(id));
    const window = new Window(start);
    const lanes = new Lanes(IN_FLIGHT);
    let after = start;
    // The position of the first event that halted; events before it still finish, so `ops skip` passes over only it.
    let haltedAt: number | null = null;
    let readHalted = false;
    const halted = () => readHalted || haltedAt !== null;
    // A halt in a lane ends the wait for the next event, so the repair CLI is seen without one.
    let stop!: () => void;
    const stopped = new Promise<null>((resolve) => stop = () => resolve(null));
    const haltAt = (position: number) => {
        haltedAt = haltedAt === null ? position : Math.min(haltedAt, position);
        stop();
    };
    let saved = start;
    let saving: Promise<void> | null = null;
    const save = (): Promise<void> => {
        if (saving !== null) return saving;
        // Released in a later turn: a pass with nothing to save must not leave the guard set for good.
        saving = (async () => {
            try {
                while (window.savable !== null && window.savable !== saved) {
                    const position = window.savable;
                    await cursor.save(id, position);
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
    const timer = setInterval(() => void save(), SAVE_EVERY_MS);
    let abort: AbortController | null = null;
    let iterator: AsyncIterator<FeedItem<E>> | null = null;
    const next = async (): Promise<FeedItem<E> | null> => {
        if (halted()) return null;
        if (iterator === null) {
            abort = new AbortController();
            iterator = (observe(after, subscription, abort.signal) as AsyncIterable<FeedItem<E>>)
                [Symbol.asyncIterator]();
        }
        try {
            const item = await Promise.race([iterator.next(), stopped]);
            if (item === null) return null;
            if (item.done === true) throw new Error('the feed ended');
            return item.value;
        } catch (error) {
            abort?.abort();
            iterator = null;
            throw error;
        }
    };
    const room = async () => {
        await lanes.room();
        while (window.size >= WINDOW && !halted()) await sleep(SAVE_EVERY_MS);
    };

    try {
        while (!halted()) {
            const read = await readOrHalt(id, after, next);
            if (!read.done) {
                readHalted = true;
                break;
            }
            const item = read.value;
            if (item === null) break;
            if ('connected' in item) continue;
            await room();
            if (halted()) break;
            const ticket = window.admit(item.position);
            after = item.position;
            const event = item.event;
            if (event === null || !subscription.types.includes(event.type)) {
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
            const keyed = await valueOrHalt(id, ref, () => {
                subscription.check?.(event);
                return subscription.key(event);
            }, false);
            if (!keyed.done) {
                haltAt(item.position);
                break;
            }
            if (keyed.value === null) {
                if (keyed.troubled) await registry.passed(id, ref);
                window.done(ticket);
                continue;
            }
            const troubled = keyed.troubled;
            lanes.queue(keyed.value, async () => {
                // Behind a halt nothing starts: those events stay after the cursor.
                if (haltedAt !== null && ticket.position > haltedAt) return;
                if (await handleOrHalt(id, ref, () => subscription.handle(event), troubled)) window.done(ticket);
                else haltAt(ticket.position);
            });
        }
    } finally {
        (abort as AbortController | null)?.abort();
        await lanes.drained();
        clearInterval(timer);
        await saving;
        await durably(save);
    }
};

/** Runs one subscription for ever: it follows its feed, and while halted it waits for the repair CLI. */
export const run = async <E extends { id: string; type: string }>(subscription: Subscription<E>): Promise<never> => {
    for (;;) {
        await registry.register(subscription.id);
        if (!(await durably(() => registry.isHalted(subscription.id)))) {
            await follow(subscription);
        }
        while (await durably(() => registry.isHalted(subscription.id))) await sleep(RELEASE_POLL_MS);
        getLogger().info({
            category: 'Subscriptions',
            message: `Subscription ${subscription.id} released, it goes on`,
        });
        registry.forget(subscription.id);
    }
};
