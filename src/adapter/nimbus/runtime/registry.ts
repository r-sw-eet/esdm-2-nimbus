// M6 registry: the state of every subscription and halted process instance, kept in the read store so the api,
// the worker and the ops CLI all read the same answer (1002 sections 3 and 12).

import { getLogger } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { runningDoc, type SubscriptionDoc, subscriptionDocs, type SubscriptionState } from './cursor.ts';
import { classify, delay, DETERMINISTIC_ATTEMPTS, sleep } from './failure.ts';

export type EventRef = {
    readonly id: string;
    readonly type: string;
};

export type SubscriptionStatus = {
    readonly id: string;
    readonly state: SubscriptionState;
    readonly event: EventRef | null;
    readonly error: string | null;
    readonly attempts: number;
    readonly since: string;
};

/** A subscription that has been retrying this long shows as DEGRADED (1002 section 10). */
export const DEGRADED_AFTER_MS = 5 * 60_000;

interface Trouble {
    state: 'retrying' | 'halted';
    event: EventRef;
    error: string;
    attempts: number;
    since: string;
    /** No failure: the event has no answer yet. */
    still?: boolean;
}

interface Memory {
    failures: Map<string, number>;
    troubles: Map<string, Trouble>;
    shown: string | null;
    halted: boolean;
    /** The write that shows a standstill, while it is under way: a later state must land after it. */
    standing: Promise<void> | null;
    /** The store still shows the `retrying` of a worker that is gone. */
    leftRetrying: boolean;
}

const memory = new Map<string, Memory>();

// A failed read is counted apart from an event of the same number. Event ids are numbers in both stores.
const keyOf = (event: EventRef): string => (event.type === 'read-after' ? 'read:' : '') + event.id;

const mine = (id: string): Memory => {
    let entry = memory.get(id);
    if (entry === undefined) {
        entry = {
            failures: new Map(),
            troubles: new Map(),
            shown: null,
            standing: null,
            halted: false,
            leftRetrying: false,
        };
        memory.set(id, entry);
    }
    return entry;
};

/** Writes until the store takes it: a count or a halt that is lost would give an event fresh attempts. */
export const durably = async (write: () => Promise<unknown>, refused: 'retry' | 'throw' = 'retry'): Promise<void> => {
    for (let attempt = 1;; attempt++) {
        try {
            await write();
            return;
        } catch (error) {
            // Thrown on, it would end the lane with its event still open and the cursor frozen behind it.
            if (classify(error) !== 'transient') {
                if (refused === 'throw') throw error;
                getLogger().error({
                    category: 'Subscriptions',
                    message: 'a failure record was not stored',
                    error: error as Error,
                });
            }
            await sleep(delay(attempt));
        }
    }
};

/** Loads what the store keeps of a subscription: its halt and the failures counted so far. */
export const register = async (id: string): Promise<void> => {
    const doc = await (async () => {
        for (let attempt = 1;; attempt++) {
            try {
                return await (await subscriptionDocs()).findOne({ _id: id });
            } catch (error) {
                if (classify(error) !== 'transient') throw error;
                await sleep(delay(attempt));
            }
        }
    })();
    const entry: Memory = {
        failures: new Map(),
        troubles: new Map(),
        shown: null,
        standing: null,
        halted: doc?.state === 'halted',
        leftRetrying: doc?.state === 'retrying',
    };
    for (const [key, count] of Object.entries(doc?.failures ?? {})) entry.failures.set(key, count);
    memory.set(id, entry);
};

export const failuresOf = (id: string, event: EventRef): number => mine(id).failures.get(keyOf(event)) ?? 0;

const show = (trouble: Trouble | null): Partial<SubscriptionDoc> =>
    trouble === null ? { ...runningDoc(null), position: undefined } : {
        state: trouble.state,
        event_id: trouble.event.id,
        event_type: trouble.event.type,
        error: trouble.error,
        attempts: trouble.attempts,
        since: trouble.since,
    };

const fields = (trouble: Trouble | null): Record<string, unknown> => {
    const { position: _none, ...rest } = show(trouble);
    return rest;
};

const remember = (
    id: string,
    event: EventRef,
    state: 'retrying' | 'halted',
    error: string,
    attempts: number,
    since = Date.now(),
) => {
    const entry = mine(id);
    const key = keyOf(event);
    const before = entry.troubles.get(key);
    const trouble: Trouble = {
        state,
        event,
        error,
        attempts,
        since: before?.state === state ? before.since : new Date(since).toISOString(),
    };
    entry.troubles.set(key, trouble);
    return { entry, key, trouble, changed: entry.shown !== key + '/' + state || before?.attempts !== attempts };
};

// Event ids are positions; a failed read is shown under the cursor it reads after.
const positionOf = (trouble: Trouble): number => {
    const n = Number(trouble.event.id);
    return Number.isFinite(n) ? n : -1;
};

/** The trouble the subscription is shown with: the oldest event still failing, whichever lane failed last. */
const current = (entry: Memory): Trouble | null =>
    [...entry.troubles.values()].reduce<Trouble | null>(
        (oldest, t) => (oldest === null || positionOf(t) < positionOf(oldest) ? t : oldest),
        null,
    );

const shownKey = (trouble: Trouble | null): string | null =>
    trouble === null ? null : keyOf(trouble.event) + '/' + trouble.state + '/' + trouble.attempts;

/** True when the event shows a failure or a standstill, which `passed` has to clear. */
export const isTroubled = (id: string, event: EventRef): boolean => mine(id).troubles.has(keyOf(event));

/** An event without an answer since `since`: shown like a retry until it passes or fails, never counted. */
export const standstill = (id: string, event: EventRef, error: string, since: number): void => {
    const entry = mine(id);
    const before = entry.troubles.get(keyOf(event));
    if (entry.standing !== null || (before !== undefined && (!before.still || entry.shown !== null))) return;
    if (before === undefined) {
        getLogger().error({ category: 'Subscriptions', message: `Subscription ${id}, event ${event.id}: ${error}` });
    }
    remember(id, event, 'retrying', error, 0, since).trouble.still = true;
    entry.standing = showCurrent(id, entry).finally(() => entry.standing = null);
};

/** A transient failure: shown as retrying, nothing counted. Best effort, since the store may be the one away. */
export const retrying = async (id: string, event: EventRef, error: string, attempts: number): Promise<void> => {
    const entry = mine(id);
    await entry.standing;
    if (entry.troubles.get(keyOf(event))?.still) entry.shown = null;
    remember(id, event, 'retrying', error, attempts);
    await showCurrent(id, entry);
};

const showCurrent = async (id: string, entry: Memory): Promise<void> => {
    const shown = current(entry);
    if (entry.halted || shownKey(shown) === entry.shown) return;
    entry.shown = shownKey(shown);
    try {
        await (await subscriptionDocs()).updateOne({ _id: id, state: { $ne: 'halted' } }, { $set: fields(shown) });
    } catch (failure) {
        entry.shown = null;
        getLogger().debug({
            category: 'Subscriptions',
            message: `status of ${id} not stored`,
            error: failure as Error,
        });
    }
};

/** A counted failure: its count is stored before the next attempt, so a restart does not give fresh attempts. */
export const failed = async (id: string, event: EventRef, error: string, attempts: number): Promise<void> => {
    await mine(id).standing;
    const { entry, key } = remember(id, event, 'retrying', error, attempts);
    entry.failures.set(key, attempts);
    if (entry.halted) return;
    const shown = current(entry);
    entry.shown = shownKey(shown);
    await durably(async () =>
        (await subscriptionDocs()).updateOne(
            { _id: id, state: { $ne: 'halted' } },
            { $set: { ...fields(shown), ['failures.' + key]: attempts } },
        )
    );
};

/** The event passed after a failure: the subscription shows the next trouble it still has, or running. */
export const passed = async (id: string, event: EventRef): Promise<void> => {
    const entry = mine(id);
    await entry.standing;
    const key = keyOf(event);
    const counted = entry.failures.delete(key);
    entry.troubles.delete(key);
    if (entry.halted) return;
    const next = current(entry);
    entry.shown = shownKey(next);
    const write = async () =>
        (await subscriptionDocs()).updateOne(
            { _id: id, state: { $ne: 'halted' } },
            { $set: fields(next), ...(counted ? { $unset: { ['failures.' + key]: '' } } : {}) },
        );
    // A lost write would show `retrying` until the next failure.
    await durably(write);
};

/** The feed is open: a `retrying` that a stopped worker left behind ends without a new event. */
export const connected = async (id: string): Promise<void> => {
    const entry = mine(id);
    if (!entry.leftRetrying) return;
    entry.leftRetrying = false;
    if (entry.troubles.size > 0) return;
    await durably(async () =>
        (await subscriptionDocs()).updateOne({ _id: id, state: 'retrying' }, { $set: fields(null) })
    );
};

/**
 * The halt: stored before anything else happens, and kept until `ops retry` or `ops skip`. The first one stays: an
 * event that fails in another lane meanwhile is behind the cursor and comes again after the repair. False when the
 * store is past the event already, by another worker or by `ops skip`.
 */
export const halt = async (id: string, event: EventRef, error: string, attempts: number): Promise<boolean> => {
    const { entry, key, trouble } = remember(id, event, 'halted', error, attempts);
    if (entry.halted) return true;
    entry.halted = true;
    entry.failures.set(key, attempts);
    entry.shown = shownKey(trouble);
    const position = event.type === 'read-after' ? null : positionOf(trouble);
    const open = position === null
        ? {}
        : { skipped: { $ne: event.id }, $or: [{ position: { $lt: position } }, { position: null }] };
    let outcome: 'halted' | 'passed' | 'gone' = 'halted';
    await durably(async () => {
        const docs = await subscriptionDocs();
        const { matchedCount } = await docs.updateOne(
            { _id: id, state: { $ne: 'halted' }, ...open },
            { $set: { ...fields(trouble), ['failures.' + key]: attempts } },
        );
        if (matchedCount === 1) return;
        const doc = await docs.findOne({ _id: id });
        if (doc?.state === 'halted') return;
        const isPast = position !== null && (doc?.skipped?.includes(event.id) || (doc?.position ?? -1) >= position);
        // Neither: the record changed between the two calls, so the write is tried again.
        if (doc !== null && !isPast) throw new Error(`the halt of ${id} at event ${event.id} was not stored`);
        outcome = doc === null ? 'gone' : 'passed';
    });
    // Ends the feed and the process: the next start makes the record again.
    if (outcome === 'gone' as string) throw new Error(`the subscription ${id} has no record to store its halt in`);
    if (outcome === 'passed' as string) {
        entry.halted = false;
        getLogger().warn({
            category: 'Subscriptions',
            message: `Subscription ${id} passes event ${event.id}, which the stored cursor is past: ${error}`,
        });
        await passed(id, event);
        return false;
    }
    return true;
};

/** Nothing of the subscription is retried or halted in this process. */
export const isRunning = (id: string): boolean => {
    const { halted, troubles } = mine(id);
    return !halted && troubles.size === 0;
};

/** True once this process halted the subscription, before the store shows it. */
export const isHalting = (id: string): boolean => mine(id).halted;

/** True while the stored state of the subscription is halted. */
export const isHalted = async (id: string): Promise<boolean> =>
    (await (await subscriptionDocs()).findOne({ _id: id }))?.state === 'halted';

/** Forgets what this process knew of a subscription that was repaired; it starts over from the store. */
export const forget = (id: string): void => {
    memory.delete(id);
};

export type Repair = { ok: true; event: EventRef } | { ok: false; code: 'NOT_HALTED' | 'WRONG_EVENT'; message: string };

const haltedDoc = async (id: string) => {
    const doc = await (await subscriptionDocs()).findOne({ _id: id });
    return doc?.state === 'halted' ? doc : null;
};

/** ops retry: the halted event is tried again with fresh attempts; the worker resumes without a restart. */
export const retry = async (id: string): Promise<Repair> => {
    const doc = await haltedDoc(id);
    const result = doc === null ? null : await (await subscriptionDocs()).updateOne(
        { _id: id, state: 'halted', event_id: doc.event_id },
        { $set: fields(null), $unset: { failures: '' } },
    );
    if (doc === null || result?.matchedCount !== 1) {
        return { ok: false, code: 'NOT_HALTED', message: `subscription ${id} is not halted` };
    }
    return { ok: true, event: { id: String(doc.event_id), type: String(doc.event_type) } };
};

/** ops skip: the worker passes over exactly this event; a failed read has no event to pass over. */
export const skip = async (id: string, eventId: string): Promise<Repair> => {
    const doc = await haltedDoc(id);
    if (doc === null) return { ok: false, code: 'NOT_HALTED', message: `subscription ${id} is not halted` };
    if (doc.event_id !== eventId || doc.event_type === 'read-after' || !Number.isSafeInteger(Number(eventId))) {
        return {
            ok: false,
            code: 'WRONG_EVENT',
            message: `subscription ${id} is halted at ${doc.event_type} ${doc.event_id}, not at event ${eventId}`,
        };
    }
    const result = await (await subscriptionDocs()).updateOne(
        { _id: id, state: 'halted', event_id: eventId },
        { $set: fields(null), $addToSet: { skipped: eventId }, $unset: { failures: '' } },
    );
    if (result.matchedCount !== 1) {
        return { ok: false, code: 'NOT_HALTED', message: `subscription ${id} is not halted` };
    }
    getLogger().critical({
        category: 'Subscriptions',
        message: `Subscription ${id} skips event ${eventId} by ops skip`,
    });
    return { ok: true, event: { id: eventId, type: String(doc.event_type) } };
};

const statusOf = (id: string, doc: SubscriptionDoc | undefined): SubscriptionStatus =>
    doc === undefined || doc.state === 'running'
        ? { id, state: 'running', event: null, error: null, attempts: 0, since: doc?.since ?? new Date().toISOString() }
        : {
            id,
            state: doc.state,
            event: { id: String(doc.event_id), type: String(doc.event_type) },
            error: doc.error,
            attempts: doc.attempts,
            since: doc.since,
        };

/** Every subscription of the app as the store holds it, sorted by id. */
export const statuses = async (ids: readonly string[]): Promise<SubscriptionStatus[]> => {
    const docs = await (await subscriptionDocs()).find({ _id: { $in: [...ids] } }).toArray();
    const byId = new Map(docs.map((doc) => [doc._id, doc as SubscriptionDoc]));

    return [...ids].sort().map((id) => statusOf(id, byId.get(id)));
};

export const halted = (all: SubscriptionStatus[]): SubscriptionStatus[] => all.filter((s) => s.state === 'halted');

export const degraded = (all: SubscriptionStatus[], now = Date.now()): { id: string; since: string; error: string }[] =>
    all.filter((s) => s.state === 'retrying' && now - Date.parse(s.since) > DEGRADED_AFTER_MS)
        .map((s) => ({ id: s.id, since: s.since, error: String(s.error) }));

// ---- process manager instances (0006 section 8)

/** The halt record of a process manager instance, in its document. */
export type ProcessHalt = {
    readonly error: string;
    readonly command: EventRef | null;
    readonly event: EventRef | null;
    readonly attempts: number;
    readonly since: string;
};

export type HaltedProcess = {
    readonly id: string;
    readonly instance: string;
    readonly command: EventRef | null;
    readonly event?: EventRef;
    readonly error: string;
    readonly attempts: number;
    readonly since: string;
};

/** Older releases stored `true` or the error text alone; null, false or missing is not halted. */
type StoredHalt = string | boolean | null | undefined;

/** The stored `halted` values of a live instance and of a halted one, as MongoDB filters. */
export const LIVE_INSTANCE = { $in: [null, false] };
export const HALTED_INSTANCE = { $nin: [null, false] };

/** A halt as 1001 M11 reads it: an older document halted on its head outbox entry after the 3 failures it took. */
const haltOf = (doc: { halted: ProcessHalt | StoredHalt; outbox?: { id: string; command: string }[] } | null) => {
    if (doc === null || doc.halted === null || doc.halted === undefined || doc.halted === false) return null;
    if (typeof doc.halted === 'object') return doc.halted;
    const head = doc.outbox?.[0];
    const halt: ProcessHalt = {
        error: typeof doc.halted === 'string' ? doc.halted : 'unknown',
        command: head === undefined ? null : { id: head.id, type: head.command },
        event: null,
        attempts: DETERMINISTIC_ATTEMPTS,
        since: new Date().toISOString(),
    };
    return halt;
};

export const processCollection = async (manager: string) => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);

    return db.collection<
        {
            _id: string;
            halted: ProcessHalt | StoredHalt;
            outbox: { id: string; command: string }[];
            failures?: number;
            timers?: Record<string, { armingId: string; due: string }>;
        }
    >(
        'pm_' + manager.replaceAll('-', '_'),
    );
};

/** The id `ops`, `/health` and the subscriptions know a process manager by. */
const processId = (manager: string): string => 'pm_' + manager.replaceAll('-', '_') + '_1';

/**
 * Halts one instance; a failure on its first event creates the document, so the halt is never lost. Written on its
 * own, outside the step that failed.
 */
export const haltProcess = async (
    manager: string,
    instance: string,
    halt: Omit<ProcessHalt, 'since'>,
    fresh: Record<string, unknown>,
): Promise<void> => {
    const record: ProcessHalt = { ...halt, since: new Date().toISOString() };
    const { _id: _key, halted: _halted, ...insert } = fresh;
    getLogger().critical({
        category: manager,
        message: `instance ${instance} halted: ${halt.error}; ops retry-instance ${
            processId(manager)
        } ${instance} tries it again`,
    });
    await durably(async () => {
        try {
            await (await processCollection(manager)).updateOne(
                { _id: instance, halted: LIVE_INSTANCE },
                { $set: { halted: record }, $setOnInsert: insert },
                { upsert: true },
            );
        } catch (error) {
            // The instance is halted already: the first halt stays.
            if ((error as { code?: number }).code !== 11000) throw error;
        }
    }, 'throw');
};

/** /health lists at most this many halted instances per process manager, the first by instance id. */
export const HALTED_LIST_CAP = 100;

/** The halted instances of the given process managers, in the /health shape; `cap` null lists every one. */
export const haltedProcesses = async (
    managers: readonly string[],
    cap: number | null = HALTED_LIST_CAP,
): Promise<HaltedProcess[]> => {
    const all: HaltedProcess[] = [];
    for (const manager of managers) {
        const docs = await (await processCollection(manager))
            .find({ halted: HALTED_INSTANCE }, {
                projection: { _id: 1, halted: 1, outbox: { $slice: 1 } },
                sort: { _id: 1 },
                ...(cap === null ? {} : { limit: cap }),
            })
            .toArray();
        for (const doc of docs) {
            const h = haltOf(doc);
            if (h === null) continue;
            all.push({
                id: processId(manager),
                instance: doc._id,
                command: h.command,
                ...(h.command === null && h.event !== null ? { event: h.event } : {}),
                error: h.error,
                attempts: h.attempts,
                since: h.since,
            });
        }
    }
    return all;
};

export const inboxCollection = async (manager: string) => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);

    return db.collection<{ _id: string; instance: string; position: number; event: Record<string, unknown> }>(
        'pm_' + manager.replaceAll('-', '_') + '_inbox',
    );
};

export type InstanceRepair =
    | { ok: true; command: EventRef | null; event: EventRef | null; inbox: number }
    | { ok: false; code: 'UNKNOWN_INSTANCE' | 'NOT_HALTED' | 'WRONG_EVENT'; message: string };

const waiting = async (manager: string, instance: string): Promise<number> =>
    await (await inboxCollection(manager)).countDocuments({ instance });

/** ops retry-instance: the head outbox entry or the halted event is tried again, then the inbox drains. */
export const retryInstance = async (manager: string, instance: string): Promise<InstanceRepair> => {
    const doc = await (await processCollection(manager)).findOne({ _id: instance });
    if (doc === null) return { ok: false, code: 'UNKNOWN_INSTANCE', message: `${manager} has no instance ${instance}` };
    const h = haltOf(doc);
    if (h === null) {
        return { ok: false, code: 'NOT_HALTED', message: `instance ${instance} of ${manager} is not halted` };
    }
    await (await processCollection(manager)).updateOne(
        { _id: instance },
        { $set: { halted: null }, $unset: { failures: '', stepFailures: '', failingStep: '' } },
    );
    return { ok: true, command: h.command, event: h.event, inbox: await waiting(manager, instance) };
};

/** ops skip-instance: drops the halted outbox entry, or passes over the halted event, then the inbox drains. */
export const skipInstance = async (manager: string, instance: string, id: string): Promise<InstanceRepair> => {
    const instances = await processCollection(manager);
    const doc = await instances.findOne({ _id: instance });
    if (doc === null) return { ok: false, code: 'UNKNOWN_INSTANCE', message: `${manager} has no instance ${instance}` };
    const h = haltOf(doc);
    if (h === null) {
        return { ok: false, code: 'NOT_HALTED', message: `instance ${instance} of ${manager} is not halted` };
    }
    if (h.command?.id === id) {
        await instances.updateOne(
            { _id: instance },
            {
                $set: { halted: null },
                $unset: { failures: '', stepFailures: '', failingStep: '' },
                $pull: { outbox: { id } },
            },
        );
    } else if (h.event?.id === id) {
        await (await inboxCollection(manager)).deleteOne({ _id: instance + ':' + id });
        // A halted timer firing is passed over by dropping that arming; left armed it would fire and halt again.
        const timers = { ...(doc.timers ?? {}) };
        const timer = h.event.type.startsWith('timer:') ? h.event.type.slice('timer:'.length) : null;
        const dropped = timer !== null && timers[timer]?.armingId === id;
        if (dropped) delete timers[timer];
        // Only the arming and nextDue, and only while still halted: no step moved the timers since the read.
        const result = await instances.updateOne({ _id: instance, halted: HALTED_INSTANCE }, {
            $set: {
                halted: null,
                ...(dropped ? { nextDue: Object.values(timers).map((t) => t.due).sort()[0] ?? null } : {}),
            },
            $unset: {
                failures: '',
                stepFailures: '',
                failingStep: '',
                ...(dropped ? { ['timers.' + timer]: '' } : {}),
            },
        });
        if (result.matchedCount !== 1) {
            return { ok: false, code: 'NOT_HALTED', message: `instance ${instance} of ${manager} is not halted` };
        }
    } else {
        return {
            ok: false,
            code: 'WRONG_EVENT',
            message: `instance ${instance} of ${manager} is halted on ${h.command?.id ?? h.event?.id}, not on ${id}`,
        };
    }
    getLogger().critical({ category: manager, message: `instance ${instance} skips ${id} by ops skip-instance` });
    return { ok: true, command: h.command, event: h.event, inbox: await waiting(manager, instance) };
};
