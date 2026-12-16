// M11 process engine: instance documents in MongoDB, one serial queue per instance, the timer tick, the outbox
// dispatch, and the durable halt with its inbox (0006, 1002 sections 2 and 12).

import { createCommand, getLogger, getRouter } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/core';
import {
    COMMIT_RACES,
    commitDocument,
    CommitGuard,
    Definition,
    FeedEvent,
    freshInstance,
    InstanceDoc,
    key,
    onEvent,
    onTimer,
    Rec,
    Step,
    stored,
} from './core.ts';
import { clockNow } from '../shared/clock.ts'; // @v05
import { OTHER_STORE } from '../shared/errors.ts';
import { delay, DETERMINISTIC_ATTEMPTS, reading, sleep } from '../shared/failure.ts';
import {
    durably,
    type EventRef,
    type HaltedProcess,
    haltedProcesses,
    haltProcess,
    inboxCollection,
    LIVE_INSTANCE,
} from '../shared/registry.ts';

export { retryInstance, skipInstance } from '../shared/registry.ts';

const instances = async (def: Definition) => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);

    return db.collection<InstanceDoc>('pm_' + def.name.replaceAll('-', '_'));
};

/** One instance record, with the fields an older release did not write filled in. */
const load = async (def: Definition, instance: string): Promise<InstanceDoc | null> =>
    stored(def, await (await instances(def)).findOne({ _id: instance }));

/** What the lanes ask of a record before a step; it reads a record no step can use. */
const outline = async (
    def: Definition,
    instance: string,
): Promise<{ halted: boolean; parked: boolean; owes: boolean } | null> => {
    const raw = await (await instances(def)).findOne({ _id: instance }, {
        projection: { halted: 1, parked: 1, 'outbox.id': 1 },
    });
    if (raw === null) return null;
    const halt = raw.halted as unknown;
    return {
        halted: halt !== null && halt !== undefined && halt !== false,
        parked: raw.parked === true,
        owes: (raw.outbox?.length ?? 0) > 0,
    };
};

// One step at a time per instance: its feed events, timer firings and dispatches never interleave,
// while other instances go on side by side (one global queue let a slow command stall every timer).
const queues = new Map<string, Promise<unknown>>();
const serial = <T>(lane: string, task: () => Promise<T>): Promise<T> => {
    const run = (queues.get(lane) ?? Promise.resolve()).then(task);
    const tail = run.then(() => {}, () => {});
    queues.set(lane, tail);
    tail.then(() => {
        if (queues.get(lane) === tail) queues.delete(lane);
    });
    return run;
};

// Commands in flight at once across all instances, so a burst of due timers cannot flood the write side.
export const MAX_DISPATCHES = 8;
let dispatching = 0;
const slots: (() => void)[] = [];
const withSlot = async <T>(task: () => Promise<T>): Promise<T> => {
    while (dispatching >= MAX_DISPATCHES) await new Promise<void>((resolve) => slots.push(resolve));
    dispatching++;
    try {
        return await task();
    } finally {
        dispatching--;
        slots.shift()?.();
    }
};

/** 0006 section 5: state, timers, position, retirement and outbox in one guarded write. */
export const commit = async (def: Definition, step: Step, guard: CommitGuard): Promise<boolean> => {
    for (const warning of step.warnings) {
        getLogger().warn({ category: def.name, message: warning });
    }
    const applied = await commitDocument(await instances(def), step, guard);
    if (applied) wakeLater(def);
    return applied;
};

/** Counts a failure that is not transient; a lost count would give a fourth attempt. Apart from the step that failed; a first event's failure creates the instance. */
const strike = async (def: Definition, instance: string, fields: Rec): Promise<void> => {
    const { _id: _key, ...insert } = fresh(def, instance);
    await durably(async () =>
        (await instances(def)).updateOne(
            { _id: instance },
            { $set: fields, $setOnInsert: { ...insert, halted: null } },
            { upsert: true },
        ), 'throw');
};

/** Counts a failed event or timer step; the count belongs to one step, so a different step starts again at one. */
const strikeStep = async (def: Definition, instance: string, step: string): Promise<number> => {
    const doc = await (await instances(def)).findOne({ _id: instance }, {
        projection: { failingStep: 1, stepFailures: 1 },
    });
    const failures = doc?.failingStep === step ? (doc.stepFailures ?? 0) + 1 : 1;
    await strike(def, instance, { stepFailures: failures, failingStep: step });
    return failures;
};

/** Clears the count of a step that went through; a count another step owns stays. */
const forgive = async (def: Definition, instance: string, step: string): Promise<void> => {
    await (await instances(def)).updateOne({ _id: instance, failingStep: step }, {
        $unset: { stepFailures: '', failingStep: '' },
    });
};

/** COMMIT_RACES guard misses in a row: transient, so the feed retries the event without counting it. */
const racesLost = (instance: string, event: FeedEvent): Error =>
    Object.assign(new Error(`instance ${instance} lost ${COMMIT_RACES} commit races in a row on ${event.id}`), {
        transient: true,
    });

/**
 * 1002 section 12: an event for a halted instance waits in its inbox, in feed order. The instance is marked
 * `parked` until its inbox drains, so a feed event needs no second read to know it must wait too.
 */
export const park = async (def: Definition, instance: string, event: FeedEvent): Promise<void> => {
    await (await inboxCollection(def.name)).updateOne(
        { _id: instance + ':' + event.id },
        { $setOnInsert: { instance, position: event.position, event: event as unknown as Rec } },
        { upsert: true },
    );
    await (await instances(def)).updateOne({ _id: instance }, { $set: { parked: true } });
};

const fresh = (def: Definition, instance: string): Rec => {
    const { halted: _halted, failures: _failures, stepFailures: _s, failingStep: _f, ...doc } = freshInstance(
        def,
        instance,
    );
    return doc as unknown as Rec;
};

/**
 * A failure of a step, its read and its commit included: transient ones are the caller's to try again, any other
 * counts on the instance. When the store refuses the count too, the failure leaves the instance.
 */
const failed = async (
    def: Definition,
    instance: string,
    step: string,
    event: EventRef | null,
    error: unknown,
    beforeHalt: () => Promise<void> = () => Promise.resolve(),
): Promise<{ halted: boolean; failures: number }> => {
    const { kind, text, logged } = reading(error);
    if (kind === 'transient') throw error;
    try {
        const failures = await strikeStep(def, instance, step);
        if (failures < DETERMINISTIC_ATTEMPTS) {
            getLogger().warn({ category: def.name, message: `instance ${instance} failed on ${step}`, error: logged });
            return { halted: false, failures };
        }
        await beforeHalt();
        await haltProcess(
            def.name,
            instance,
            { error: text, command: null, event, attempts: failures },
            fresh(def, instance),
        );
        return { halted: true, failures };
    } catch (unrecorded) {
        throw reading(unrecorded).kind === 'transient' ? unrecorded : error;
    }
};

/** Applies one event to its instance; a failure not known to be transient counts, the third halts the instance. */
const apply = async (def: Definition, instance: string, event: FeedEvent): Promise<boolean> => {
    const stepId = 'event:' + event.id;
    for (let races = 0;;) {
        // Halted since the caller looked: the event waits in the inbox like every later one.
        if ((await outline(def, instance))?.halted === true) {
            await park(def, instance, event);
            return false;
        }
        let doc: InstanceDoc | null;
        let step: Step | null;
        let applied: boolean;
        try {
            doc = await load(def, instance);
            step = onEvent(def, doc, event);
            applied = step === null || await commit(def, step, { kind: 'event', position: event.position });
        } catch (error) {
            const { halted, failures } = await failed(
                def,
                instance,
                stepId,
                { id: event.id, type: event.type },
                error,
                () => park(def, instance, event),
            );
            if (halted) return false;
            await sleep(delay(failures));
            continue;
        }
        if (!applied) {
            if (++races >= COMMIT_RACES) throw racesLost(instance, event);
            continue;
        }
        if (doc?.failingStep === stepId) await forgive(def, instance, stepId);
        return step !== null && step.doc.outbox.length > 0;
    }
};

// A command that stays in the outbox is sent again after a pause that doubles, capped at 30 s; the pause is pacing
// only, the count of failures is stored with the instance.
const pauses = new Map<string, { attempts: number; notBefore: number }>();
const awaitsRetry = (id: string, now: number): boolean => (pauses.get(id)?.notBefore ?? 0) > now;

/** The command bus: the command runs in process through the router. */
export const send = async (
    source: string,
    outgoing: { id: string; type: string; data: Rec },
): Promise<'done' | 'rejected' | { failed: unknown; transient: boolean }> => {
    try {
        await getRouter('commandRouter').route(createCommand({
            type: outgoing.type,
            source,
            correlationid: outgoing.id,
            // The write side finds the command again when a crash before the pull below sends it twice.
            causationid: outgoing.id,
            data: outgoing.data,
        }));
        return 'done';
    } catch (error) {
        // Any thrown value counts on the instance, even one whose reading throws.
        const { kind, text } = reading(error);
        // 1002 section 6: a domain refusal is the answer to the command, so the reaction is done.
        if (kind === 'refusal') {
            getLogger().warn({ category: 'Processes', message: `${outgoing.id} rejected: ${text}` });
            return 'rejected';
        }
        return { failed: error, transient: kind === 'transient' };
    }
};

/** 0006 section 6: after the commit and in outbox order: a command that has to wait holds back the ones behind it. */
export const dispatch = async (def: Definition, source: string, instance: string): Promise<void> => {
    const collection = await instances(def);
    const doc = await load(def, instance);
    if (doc === null || doc.halted != null) return;
    let failures = doc.failures ?? 0;
    for (const outgoing of doc.outbox) {
        if (awaitsRetry(outgoing.id, Date.now())) return;
        const sent = await send(source, outgoing);
        if (sent !== 'done' && sent !== 'rejected') {
            const attempts = (pauses.get(outgoing.id)?.attempts ?? 0) + 1;
            pauses.set(outgoing.id, { attempts, notBefore: Date.now() + delay(attempts) });
            // A lost race or a store out of reach is retried without end; anything else counts.
            if (!sent.transient) {
                failures += 1;
                await strike(def, instance, { failures });
                if (failures >= DETERMINISTIC_ATTEMPTS) {
                    pauses.delete(outgoing.id);
                    await haltProcess(def.name, instance, {
                        error: reading(sent.failed).text,
                        command: { id: outgoing.id, type: outgoing.command },
                        event: null,
                        attempts: failures,
                    }, fresh(def, instance));
                    return;
                }
            }
            getLogger().warn({
                category: def.name,
                message: `${outgoing.id} will be sent again in ${delay(attempts)}ms`,
                error: reading(sent.failed).logged,
            });
            return;
        }
        if (sent === 'done') getLogger().info({ category: def.name, message: `${outgoing.id} accepted` });
        pauses.delete(outgoing.id);
        failures = 0;
        await collection.updateOne(
            { _id: instance },
            { $pull: { outbox: { id: outgoing.id } }, $unset: { failures: '' } },
        );
    }
};

// The outbox is committed with the step, so its commands go out after the feed moved on; a crash leaves
// them in the outbox for the next tick. One pending dispatch per instance is enough.
const pending = new Set<string>();
const dispatchLater = (def: Definition, source: string, instance: string): void => {
    if (pending.has(instance)) return;
    pending.add(instance);
    serial(instance, () => {
        pending.delete(instance);
        return withSlot(() => dispatch(def, source, instance));
    }).catch((error) => {
        getLogger().error({ category: def.name, message: `dispatch of ${instance} failed`, error: error as Error });
    });
};

/** The M8 `handle` of the subscription `pm_<name>_1`: one feed event, applied or parked behind a halt. */
export const handleFeedEvent = (def: Definition, source: string) => async (event: FeedEvent): Promise<void> => {
    if (!def.feed.includes(event.type)) return;
    const instance = key(def, event);
    if (instance === null) return;
    const stepped = await serial(instance, async () => {
        const doc = await outline(def, instance);
        if (doc?.halted === true || doc?.parked === true) {
            await park(def, instance, event);
            return false;
        }
        return await apply(def, instance, event);
    });
    if (stepped) dispatchLater(def, source, instance);
};

/** After a repair: the outbox goes out first, then the parked events in feed order. */
const drainInbox = async (def: Definition, source: string, instance: string): Promise<void> => {
    const doc = await outline(def, instance);
    if (doc?.halted === true || doc?.owes === true) return;
    const inbox = await inboxCollection(def.name);
    const parked = await inbox.find({ instance }, { sort: { position: 1 }, limit: 100 }).toArray();
    if (parked.length === 0) {
        await (await instances(def)).updateOne({ _id: instance }, { $unset: { parked: '' } });
        // Another worker may have parked an event since the read: the flag goes back so the next tick drains it.
        if (await inbox.countDocuments({ instance }) > 0) {
            await (await instances(def)).updateOne({ _id: instance }, { $set: { parked: true } });
        }
        return;
    }
    for (const entry of parked) {
        const stepped = await apply(def, instance, entry.event as unknown as FeedEvent);
        // The event that halted stays parked: a retry tries it again, a skip drops it.
        if ((await outline(def, instance))?.halted === true) return;
        await inbox.deleteOne({ _id: entry._id });
        if (stepped) {
            await dispatch(def, source, instance);
            return;
        }
    }
};

/** 0006 section 7: every due timer of one instance, read inside its queue so no feed step is overtaken. */
const fireDue = async (def: Definition, instance: string, now: string): Promise<void> => {
    let doc: InstanceDoc | null;
    let due: [string, InstanceDoc['timers'][string]][];
    try {
        doc = await load(def, instance);
        if (doc === null || doc.halted != null || doc.parked === true) return;
        due = Object.entries(doc.timers)
            .filter(([, timer]) => timer.due <= now)
            .sort((a, b) => (a[1].due < b[1].due ? -1 : 1));
    } catch (error) {
        await failed(def, instance, 'timers', null, error);
        return;
    }
    let current: InstanceDoc | null = doc;
    for (const [name, timer] of due) {
        const stepId = 'timer:' + name + ':' + timer.armingId;
        const guard = { kind: 'timer', position: doc.position, timer: name, armingId: timer.armingId } as const;
        let step: Step | null;
        try {
            step = onTimer(def, current, name, timer.armingId);
            // A guard miss means another worker fired or moved the instance; this stale view must fire nothing more.
            if (step !== null && !await commit(def, step, guard)) return;
        } catch (error) {
            await failed(def, instance, stepId, { id: timer.armingId, type: 'timer:' + name }, error);
            return;
        }
        if (current?.failingStep === stepId) await forgive(def, instance, stepId);
        if (step !== null) current = step.doc;
    }
};

/** Instances of one read of the tick, and at most this many that wait for their turn. */
export const TICK_PAGE = 1_000;
const draining = new Set<string>();

/** How far the feed of a process manager is, and how far it has to come. */
export type Feed = {
    /** The position the feed reaches with what is stored now; null when that is nothing. */
    readonly newest: () => Promise<number | null>;
    /** This process has handled the feed up to here. */
    readonly reached: () => number | null;
    /** Nothing of it is retried or halted in this process. */
    readonly running: () => boolean;
};

type Mark = { at: string; newest: number | null };
const marks = new Map<string, Mark>();
const markPauses = new Map<string, { attempts: number; notBefore: number }>();

/**
 * Timers that are due by the time this answers may fire: every event stored by then is applied, one that cancels them
 * included. Null: the feed is not there yet. The mark stays until the feed has passed it, since under steady traffic
 * the feed never reaches the newest event of the moment. An event store that went back to an older state sets none.
 */
const mayFireUntil = async (def: Definition, feed: Feed): Promise<string | null> => {
    if (!feed.running()) return null;
    let mark = marks.get(def.name);
    if (mark === undefined) {
        const at = new Date(clockNow()).toISOString(); // @v05
        // @v04 {
        // const at = new Date().toISOString();
        // @v04 }
        const pause = markPauses.get(def.name);
        if (pause !== undefined && pause.notBefore > Date.now()) return null;
        const due = await (await instances(def)).findOne({ ...DUE, nextDue: { $ne: null, $lte: at } }, {
            projection: { _id: 1 },
        });
        if (due === null) return null;
        try {
            // Before the newest: an event stored and handled between the two reads would look like a restored store.
            const reached = feed.reached();
            const newest = await feed.newest();
            if ((newest ?? -1) < (reached ?? -1)) {
                throw new Error(
                    `${OTHER_STORE}: the feed is at ${reached}, and the newest event is ${newest ?? 'none'}`,
                );
            }
            mark = { at, newest };
        } catch (error) {
            const attempts = (pause?.attempts ?? 0) + 1;
            markPauses.set(def.name, { attempts, notBefore: Date.now() + delay(attempts) });
            getLogger().warn({
                category: def.name,
                message: 'due timers wait for the event store',
                error: reading(error).logged,
            });
            return null;
        }
        markPauses.delete(def.name);
        marks.set(def.name, mark);
    }
    if (!feed.running() || (feed.reached() ?? -1) < (mark.newest ?? -1)) return null;
    marks.delete(def.name);
    return mark.at;
};

/** A halted instance fires nothing, and one with an inbox fires after it. */
const DUE = { halted: LIVE_INSTANCE, parked: { $ne: true } };

/** Fires every timer that is due by `now`. */
const fireAll = async (def: Definition, now: string): Promise<void> => {
    let firing: Promise<void>[] = [];
    for await (
        const { _id } of (await instances(def)).find(
            { ...DUE, nextDue: { $ne: null, $lte: now } },
            { projection: { _id: 1 }, batchSize: TICK_PAGE },
        )
    ) {
        firing.push(alone(def, _id, 'timers', () => fireDue(def, _id, now)));
        if (firing.length < TICK_PAGE) continue;
        await Promise.all(firing);
        firing = [];
    }
    await Promise.all(firing);
};

/** One instance that fails holds up no other one, nor the rest of the tick. */
const alone = (def: Definition, instance: string, what: string, task: () => Promise<void>): Promise<void> =>
    serial(instance, task).catch((error) => {
        getLogger().error({
            category: def.name,
            message: `${what} of ${instance} failed`,
            error: reading(error).logged,
        });
    });

/** M11 tick: fires due timers (never before their due time), sends the outbox and drains repaired inboxes. */
export const tick = async (def: Definition, source: string, feed: Feed): Promise<void> => {
    const collection = await instances(def);
    const now = await mayFireUntil(def, feed);
    if (now !== null) await fireAll(def, now);
    const at = Date.now();
    for await (
        const doc of collection.find(
            { 'outbox.0': { $exists: true }, halted: LIVE_INSTANCE },
            { projection: { _id: 1, 'outbox.id': 1 }, batchSize: TICK_PAGE },
        )
    ) {
        // The next tick goes on; those that wait for their pause are passed over, so they hide nobody.
        if (pending.size >= TICK_PAGE) break;
        if (!awaitsRetry(doc.outbox[0].id, at)) dispatchLater(def, source, doc._id);
    }
    for await (
        const { _id } of collection.find({ parked: true, halted: LIVE_INSTANCE }, {
            projection: { _id: 1 },
            batchSize: TICK_PAGE,
        })
    ) {
        if (draining.has(_id)) continue;
        if (draining.size >= TICK_PAGE) break;
        draining.add(_id);
        void alone(def, _id, 'inbox', () => drainInbox(def, source, _id)).finally(() => draining.delete(_id));
    }
};

// The exact-due wake: a one-shot timer armed to the earliest nextDue fires the sweep at its due time, so a
// timer never waits for the next poll. The poll stays as the net behind it: another worker's writes, outbox
// retries under their pause, and repaired inboxes all drain on it.
export const TICK_MS = 250;
// A wait longer than 2^31 - 1 ms overflows and is over at once; after this one the due time is read again.
export const MAX_WAKE_MS = 3_600_000;
type Sweep = () => void;
const sweeps = new Map<string, Sweep>();
const wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();

const armWake = async (def: Definition, overdueMs = 0): Promise<void> => {
    const earliest = await (await instances(def)).findOne(
        { ...DUE, nextDue: { $ne: null } },
        { sort: { nextDue: 1 }, projection: { nextDue: 1 } },
    );
    const armed = wakeTimers.get(def.name);
    if (armed !== undefined) clearTimeout(armed);
    wakeTimers.delete(def.name);
    if (earliest === null) return;
    const untilDue = Date.parse(earliest.nextDue!) - clockNow(); // @v05
    // @v04 {
    // const untilDue = Date.parse(earliest.nextDue!) - Date.now();
    // @v04 }
    const inMs = untilDue > 0 ? Math.min(MAX_WAKE_MS, untilDue) : overdueMs;
    const timer = setTimeout(() => {
        wakeTimers.delete(def.name);
        sweeps.get(def.name)?.();
    }, inMs);
    wakeTimers.set(def.name, timer);
};

/** Arms the wake while nobody waits for it; after a failure the next sweep arms it. */
const wakeLater = (def: Definition): void => {
    armWake(def).catch((error) => {
        getLogger().warn({ category: def.name, message: 'the next timer was not read', error: reading(error).logged });
    });
};

/** Records of an older release hold timers but no nextDue, which the tick selects on: it is written once at start. */
const settleNextDue = async (def: Definition): Promise<void> => {
    const collection = await instances(def);
    for await (const raw of collection.find({ nextDue: { $exists: false } })) {
        let nextDue: string | null;
        try {
            nextDue = stored(def, raw)!.nextDue;
        } catch {
            // The tick takes it up at once and counts the failure on this instance.
            nextDue = new Date().toISOString();
        }
        await collection.updateOne({ _id: raw._id, nextDue: { $exists: false } }, { $set: { nextDue } });
    }
};

const engines: (() => Promise<void>)[] = [];

/** Starts no tick any more and waits for the steps and sends that run. */
export const stopProcessManagers = async (): Promise<void> => {
    await Promise.all(engines.map((stop) => stop()));
    while (queues.size > 0) await Promise.allSettled([...queues.values()]);
};

/** Runs the engine of one process manager until the process ends. */
export const startProcessManager = (def: Definition, source: string, feed: Feed): void => {
    // A sweep still queued or running makes the next one a no-op, so sweeps never pile up.
    let ticking: Promise<void> | null = null;
    let settled = false;
    let stopped = false;
    const sweep = () => {
        if (ticking !== null || stopped) return;
        const settle = settled ? Promise.resolve() : settleNextDue(def).then(() => {
            settled = true;
        });
        ticking = settle.then(() => tick(def, source, feed)).then(() => armWake(def, TICK_MS)).catch((error) => {
            getLogger().error({ category: def.name, message: 'timer tick failed', error: error as Error });
        }).finally(() => {
            ticking = null;
        });
    };
    sweeps.set(def.name, sweep);
    const timer = setInterval(sweep, TICK_MS);
    engines.push(async () => {
        stopped = true;
        clearInterval(timer);
        await ticking;
    });
    wakeLater(def);
};

/** The halted instances of one process manager, read from the store so every role and restart sees them. */
export const haltedInstances = (def: Definition): Promise<HaltedProcess[]> => haltedProcesses([def.name]);

export type { EventRef };
