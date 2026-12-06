// M11 process engine: instance documents in MongoDB, one serial queue per instance, the timer tick, the outbox
// dispatch, and the durable halt with its inbox (0006, 1002 sections 2 and 12).

import { createCommand, getLogger, getRouter } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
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
import { delay, DETERMINISTIC_ATTEMPTS, reading, sleep } from '../shared/failure.ts';
import {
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
const MAX_DISPATCHES = 8;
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

const newArmingId = () => crypto.randomUUID();

/** 0006 section 5: state, timers, position, retirement and outbox in one guarded write. */
export const commit = async (def: Definition, step: Step, guard: CommitGuard): Promise<boolean> => {
    for (const warning of step.warnings) {
        getLogger().warn({ category: def.name, message: warning });
    }
    const applied = await commitDocument(await instances(def), step, guard);
    if (applied) void armWake(def);
    return applied;
};

/** Counts a failure that is not transient, apart from the step that failed; a first event's failure creates the instance. */
const strike = async (def: Definition, instance: string, fields: Rec): Promise<void> => {
    const { _id: _key, ...insert } = fresh(def, instance);
    await (await instances(def)).updateOne(
        { _id: instance },
        { $set: fields, $setOnInsert: { ...insert, halted: null } },
        { upsert: true },
    );
};

/** Counts a failed event or timer step; the count belongs to one step, so a different step starts again at one. */
const strikeStep = async (
    def: Definition,
    instance: string,
    doc: InstanceDoc | null,
    step: string,
): Promise<number> => {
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

/** Applies one event to its instance; a failure not known to be transient counts, the third halts the instance. */
const apply = async (def: Definition, instance: string, event: FeedEvent): Promise<boolean> => {
    const stepId = 'event:' + event.id;
    for (let races = 0;;) {
        const doc = await load(def, instance);
        // Halted since the caller looked: the event waits in the inbox like every later one.
        if (doc?.halted != null) {
            await park(def, instance, event);
            return false;
        }
        let step: Step | null;
        try {
            step = onEvent(def, doc, event, newArmingId);
        } catch (error) {
            // A stop or another transient failure is the lane's to retry; it is no failure of the step.
            if (reading(error).kind === 'transient') throw error;
            const failures = await strikeStep(def, instance, doc, stepId);
            if (failures >= DETERMINISTIC_ATTEMPTS) {
                await park(def, instance, event);
                await haltProcess(def.name, instance, {
                    error: reading(error).text,
                    command: null,
                    event: { id: event.id, type: event.type },
                    attempts: failures,
                }, fresh(def, instance));
                return false;
            }
            getLogger().warn({
                category: def.name,
                message: `instance ${instance} failed on ${event.id}`,
                error: reading(error).logged,
            });
            await sleep(delay(failures));
            continue;
        }
        if (step !== null && !await commit(def, step, { kind: 'event', position: event.position })) {
            if (++races > COMMIT_RACES) throw racesLost(instance, event);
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
            const attempts = (pauses.get(outgoing.id)?.attempts ?? 0) + 1;
            pauses.set(outgoing.id, { attempts, notBefore: Date.now() + delay(attempts) });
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
    const stepped = await serial(instance, async () => {
        const doc = await load(def, instance);
        if (doc?.halted != null || doc?.parked === true) {
            await park(def, instance, event);
            return false;
        }
        return await apply(def, instance, event);
    });
    if (stepped) dispatchLater(def, source, instance);
};

/** After a repair: the outbox goes out first, then the parked events in feed order. */
const drainInbox = async (def: Definition, source: string, instance: string): Promise<void> => {
    const doc = await load(def, instance);
    if (doc?.halted != null || (doc?.outbox.length ?? 0) > 0) return;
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
        const halted = (await load(def, instance))?.halted != null;
        // The event that halted stays parked: a retry tries it again, a skip drops it.
        if (halted) return;
        await inbox.deleteOne({ _id: entry._id });
        if (stepped) {
            await dispatch(def, source, instance);
            return;
        }
    }
};

/** 0006 section 7: every due timer of one instance, read inside its queue so no feed step is overtaken. */
const fireDue = async (def: Definition, instance: string, now: string): Promise<void> => {
    const doc = await load(def, instance);
    if (doc === null || doc.halted != null) return;
    const due = Object.entries(doc.timers)
        .filter(([, timer]) => timer.due <= now)
        .sort((a, b) => (a[1].due < b[1].due ? -1 : 1));
    let current: InstanceDoc | null = doc;
    for (const [name, timer] of due) {
        const stepId = 'timer:' + name + ':' + timer.armingId;
        let step: Step | null;
        try {
            step = onTimer(def, current, name, timer.armingId, newArmingId);
        } catch (error) {
            if (reading(error).kind === 'transient') throw error;
            const failures = await strikeStep(def, instance, current, stepId);
            if (failures >= DETERMINISTIC_ATTEMPTS) {
                await haltProcess(def.name, instance, {
                    error: reading(error).text,
                    command: null,
                    event: { id: timer.armingId, type: 'timer:' + name },
                    attempts: failures,
                }, fresh(def, instance));
            }
            return;
        }
        const guard = { kind: 'timer', position: doc.position, timer: name, armingId: timer.armingId } as const;
        // A guard miss means another worker fired or moved the instance; this stale view must fire nothing more.
        if (step !== null && !await commit(def, step, guard)) return;
        if (current?.failingStep === stepId) await forgive(def, instance, stepId);
        if (step !== null) current = step.doc;
    }
};

/** M11 tick: fires due timers (never before their due time), sends the outbox and drains repaired inboxes. */
export const tick = async (def: Definition, source: string): Promise<void> => {
    const collection = await instances(def);
    const now = new Date().toISOString();
    const due = await collection.find({ nextDue: { $ne: null, $lte: now } }, { projection: { _id: 1 } }).toArray();
    await Promise.all(due.map((doc) => serial(doc._id, () => fireDue(def, doc._id, now))));
    const waiting = await collection.find(
        { 'outbox.0': { $exists: true }, halted: LIVE_INSTANCE },
        { projection: { _id: 1, 'outbox.id': 1 } },
    ).toArray();
    const at = Date.now();
    for (const doc of waiting) {
        // An instance whose next command waits for its pause is left alone until that is due.
        if (!awaitsRetry(doc.outbox[0].id, at)) dispatchLater(def, source, doc._id);
    }
    const parked = await collection.find({ parked: true, halted: LIVE_INSTANCE }, { projection: { _id: 1 } }).toArray();
    for (const { _id: instance } of parked) {
        void serial(instance, () => drainInbox(def, source, instance)).catch((error) => {
            getLogger().error({ category: def.name, message: `inbox of ${instance} failed`, error: error as Error });
        });
    }
};

// The exact-due wake: a one-shot timer armed to the earliest nextDue fires the sweep at its due time, so a
// timer never waits for the next poll. The poll stays as the net behind it: another worker's writes, outbox
// retries under their pause, and repaired inboxes all drain on it.
const SAFETY_POLL_MS = 250;
type Sweep = () => void;
const sweeps = new Map<string, Sweep>();
const wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();

const armWake = async (def: Definition): Promise<void> => {
    const earliest = await (await instances(def)).findOne(
        { nextDue: { $ne: null } },
        { sort: { nextDue: 1 }, projection: { nextDue: 1 } },
    );
    const armed = wakeTimers.get(def.name);
    if (armed !== undefined) clearTimeout(armed);
    wakeTimers.delete(def.name);
    if (earliest === null) return;
    const inMs = Math.max(0, Date.parse(earliest.nextDue!) - Date.now());
    const timer = setTimeout(() => {
        wakeTimers.delete(def.name);
        sweeps.get(def.name)?.();
    }, inMs);
    wakeTimers.set(def.name, timer);
};

/** Records of an older release hold timers but no nextDue, which the tick selects on: it is written once at start. */
const settleNextDue = async (def: Definition): Promise<void> => {
    const collection = await instances(def);
    for (const raw of await collection.find({ nextDue: { $exists: false } }).toArray()) {
        const nextDue = stored(def, raw)!.nextDue;
        await collection.updateOne({ _id: raw._id, nextDue: { $exists: false } }, { $set: { nextDue } });
    }
};

/** Runs the engine of one process manager until the process ends. */
export const startProcessManager = (def: Definition, source: string): void => {
    // A sweep still queued or running makes the next one a no-op, so sweeps never pile up.
    let ticking = false;
    let settled = false;
    const sweep = () => {
        if (ticking) return;
        ticking = true;
        const settle = settled ? Promise.resolve() : settleNextDue(def).then(() => {
            settled = true;
        });
        settle.then(() => tick(def, source)).then(() => armWake(def)).catch((error) => {
            getLogger().error({ category: def.name, message: 'timer tick failed', error: error as Error });
        }).finally(() => {
            ticking = false;
        });
    };
    sweeps.set(def.name, sweep);
    setInterval(sweep, SAFETY_POLL_MS);
    void armWake(def).catch(() => {});
};

/** The halted instances of one process manager, read from the store so every role and restart sees them. */
export const haltedInstances = (def: Definition): Promise<HaltedProcess[]> => haltedProcesses([def.name]);

export type { EventRef };
