// Process managers (proposal 0006): one step of an instance, as a pure function of its document
// and the trigger. The engine around it commits the result atomically and dispatches the outbox.

import { mintedId } from './reaction.ts';
import { inUtc, isDay } from './values.ts';

export type Rec = Record<string, unknown>;

/** How a step's write is guarded: an event advances the position, a timer keeps it and names its arming. */
export type CommitGuard =
    | { readonly kind: 'event'; readonly position: number }
    | { readonly kind: 'timer'; readonly position: number; readonly timer: string; readonly armingId: string };

/** Guard misses of one event step before it fails as transient: a lost race is retried, never counted. */
export const COMMIT_RACES = 16;

/** The stored `halted` of a live instance: null, missing (a null query matches it) or a legacy false. */
const LIVE = { $in: [null, false] };

/** 0006 section 5: one guarded update; `$push` adds this step's commands, so no lane replaces another's outbox.
 * False on a guard miss or a duplicate key on the upsert: the caller rereads. */
export const commitDocument = async (
    collection: {
        updateOne(
            filter: Rec,
            update: Rec,
            options?: { upsert?: boolean },
        ): Promise<{ matchedCount?: number; upsertedCount?: number }>;
    },
    step: Step,
    guard: CommitGuard,
): Promise<boolean> => {
    // Outbox, its failure count, parking and halting belong to other lanes; a stale copy must not overwrite them.
    const {
        stepFailures: _stepFailures,
        failingStep: _failingStep,
        outbox: _outbox,
        failures: _failures,
        parked: _parked,
        halted: _halted,
        _id: _id,
        ...fields
    } = step.doc;
    const filter: Rec = guard.kind === 'event'
        ? {
            _id: step.doc._id,
            halted: LIVE,
            // A null in the query matches a missing position too.
            $or: [{ position: { $lt: guard.position } }, { position: null }],
        }
        : {
            _id: step.doc._id,
            halted: LIVE,
            // A record stored without a position reads as NO_POSITION; a null in the query matches the missing field.
            position: guard.position === NO_POSITION ? { $in: [NO_POSITION, null] } : guard.position,
            // An event that waits in the inbox is older than this firing and may cancel it.
            parked: { $ne: true },
            ['timers.' + guard.timer + '.armingId']: guard.armingId,
        };
    const { position: _position, ...kept } = fields;
    // A timer keeps the position: a missing one is that of a live record of an older release, -1 is not.
    const update: Rec = { $set: guard.kind === 'event' ? fields : kept };
    if (step.commands.length > 0) update.$push = { outbox: { $each: step.commands } };
    // A new record starts live with an outbox; an existing one keeps its own (a legacy `false` stays as stored).
    if (guard.kind === 'event') {
        update.$setOnInsert = step.commands.length > 0 ? { halted: null } : { halted: null, outbox: [] };
    }
    try {
        const result = await collection.updateOne(filter, update, { upsert: guard.kind === 'event' });
        return (result.matchedCount ?? 0) > 0 || (result.upsertedCount ?? 0) > 0;
    } catch (error) {
        if ((error as { code?: number }).code === 11000) return false;
        throw error;
    }
};

export type Timer = {
    readonly armingId: string;
    readonly due: string;
};

export type Outgoing = {
    readonly id: string;
    readonly command: string;
    readonly type: string;
    readonly data: Rec;
};

export type InstanceDoc = {
    readonly _id: string;
    readonly state: Rec;
    /** Position of the last applied event; NO_POSITION before the first (EventSourcingDB numbers its first event 0). */
    readonly position: number;
    readonly retired: boolean;
    readonly retiredAt: number | null;
    readonly timers: Record<string, Timer>;
    readonly nextDue: string | null;
    readonly outbox: Outgoing[];
    /** Null, or the halt record (1001 M11); an older document may hold the error text alone. */
    readonly halted: Rec | string | boolean | null;
    /** Failures of the head outbox entry; only its own success or an ops repair clears them. */
    readonly failures?: number;
    /** Failures of the step named by `failingStep`, stored apart from the step that failed. */
    readonly stepFailures?: number;
    /** The step `stepFailures` counts: `event:<id>` or `timer:<name>:<armingId>`; another step starts at one. */
    readonly failingStep?: string;
    /** True while events wait in the inbox of this instance (1002 section 12). */
    readonly parked?: boolean;
};

export type EmitSpec = {
    readonly command: string;
    readonly type: string;
    readonly identity: string | null;
};

export type Reaction = {
    readonly event: string | null;
    readonly timer: string | null;
    readonly condition: ((state: Rec, event: Rec) => boolean) | null;
    readonly set: ((state: Rec, event: Rec) => Rec) | null;
    readonly setTimers: string[];
    readonly cancelTimers: string[];
    readonly emits: EmitSpec[];
    readonly emit: ((state: Rec, event: Rec) => (Rec | null)[]) | null;
};

export type Definition = {
    readonly name: string;
    readonly correlationField: string;
    readonly stateDefaults: Rec;
    readonly hasCorrelationProperty: boolean;
    readonly feed: string[];
    readonly startsWhen: string[];
    readonly endsWhen: ((state: Rec) => boolean)[];
    readonly timers: Record<string, { after: { value: number; unit: string } | null; at: string | null }>;
    readonly reactions: Reaction[];
};

export type FeedEvent = {
    readonly id: string;
    readonly position: number;
    readonly type: string;
    readonly time: string;
    readonly data: Rec;
};

export type Step = {
    readonly doc: InstanceDoc;
    readonly commands: Outgoing[];
    readonly warnings: string[];
};

/** Months later on the same day, or on the last day of a month that lacks it. */
const addMonths = (d: Date, months: number): void => {
    const day = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() + months);
    if (d.getUTCDate() !== day) d.setUTCDate(0);
};

/** Calendar arithmetic in UTC (0006 §7). */
export const addTime = (iso: string, value: number, unit: string): string => {
    const d = new Date(iso);
    switch (unit) {
        case 'seconds':
            d.setUTCSeconds(d.getUTCSeconds() + value);
            break;
        case 'minutes':
            d.setUTCMinutes(d.getUTCMinutes() + value);
            break;
        case 'hours':
            d.setUTCHours(d.getUTCHours() + value);
            break;
        case 'days':
            d.setUTCDate(d.getUTCDate() + value);
            break;
        case 'weeks':
            d.setUTCDate(d.getUTCDate() + 7 * value);
            break;
        case 'months':
            addMonths(d, value);
            break;
        case 'years':
            addMonths(d, 12 * value);
            break;
    }
    return d.toISOString();
};

/** A stored date-time of any form as the instant of its timer; null when the text is none. */
const instantOf = (value: unknown): string | null =>
    typeof value !== 'string' ? null : isDay(value) ? `${value}T00:00:00.000Z` : inUtc(value);

const nextDue = (timers: Record<string, Timer>): string | null =>
    Object.values(timers).map((t) => t.due).sort()[0] ?? null;

/** The id of one outbox command: the process, the instance, its trigger and the index (0006 section 6). */
export const outboxId = (process: string, instance: string, trigger: string, index: number): string =>
    `${process}:${instance}:${trigger}:${index}`;

/**
 * The id of one arming: the process, the instance, the timer and what armed it, the position of an event or the arming
 * id of a timer. A replay arms with the same id, so the event store knows the commands of a firing it has seen.
 */
export const armingIdOf = (process: string, instance: string, timer: string, trigger: string): string =>
    mintedId(`${process}:${instance}:${timer}:${trigger}`);

/** The instance an event of the feed belongs to; null for one without a correlation value, which belongs to none. */
export const key = (def: Definition, event: { data: Rec }): string | null => {
    const value = event.data[def.correlationField] ?? '';
    return value === '' ? null : String(value);
};

/** The position of an instance that applied no event yet: below every store position. */
export const NO_POSITION = -1;

/** A new instance before its first step. */
export const freshInstance = (def: Definition, key: string): InstanceDoc => {
    const state: Rec = { ...def.stateDefaults };
    if (def.hasCorrelationProperty) state[def.correlationField] = key;
    return {
        _id: key,
        state,
        position: NO_POSITION,
        retired: false,
        retiredAt: null,
        timers: {},
        nextDue: null,
        outbox: [],
        halted: null,
    };
};

/** A stored instance read as a fresh instance's where an older release left a field out (1001 M11). */
export const stored = (def: Definition, raw: InstanceDoc | null): InstanceDoc | null => {
    if (raw === null) return null;
    const fresh = freshInstance(def, raw._id);
    const timers = raw.timers ?? fresh.timers;
    // A failure on its first event made this record: it has applied nothing, so like a retired one it waits for a start.
    const neverStarted = raw.position === NO_POSITION;
    return {
        ...raw,
        state: { ...fresh.state, ...(raw.state ?? {}) },
        position: raw.position ?? fresh.position,
        retired: neverStarted || (raw.retired ?? fresh.retired),
        retiredAt: raw.retiredAt ?? fresh.retiredAt,
        timers,
        nextDue: raw.nextDue === undefined ? nextDue(timers) : raw.nextDue,
        outbox: raw.outbox ?? fresh.outbox,
        // `false` was never written by a release, but it says "not halted" as plainly as null does.
        halted: raw.halted === false ? null : raw.halted ?? fresh.halted,
    };
};

const normalized = (values: Rec): Rec => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v ?? null]));

/** 0006 §2 steps 1 to 6 for one reaction (or none), from a trigger at `time` with id `trigger`. */
const apply = (
    def: Definition,
    doc: InstanceDoc,
    reaction: Reaction | undefined,
    event: Rec,
    time: string,
    trigger: string,
    retirePosition: number,
): Step => {
    const warnings: string[] = [];
    let state = doc.state;
    const timers = { ...doc.timers };
    const commands: Outgoing[] = [];
    if (reaction !== undefined) {
        if (reaction.condition !== null && reaction.condition(state, event) !== true) {
            return { doc: { ...doc, timers, nextDue: nextDue(timers) }, commands, warnings };
        }
        const next = { ...state, ...normalized(reaction.set === null ? {} : reaction.set(state, event)) };
        for (const name of reaction.cancelTimers) delete timers[name];
        for (const name of reaction.setTimers) {
            const timer = def.timers[name];
            let due: string | null = null;
            if (timer.after !== null) due = addTime(time, timer.after.value, timer.after.unit);
            else if (timer.at !== null) due = instantOf(next[timer.at]);
            if (due === null) {
                delete timers[name];
                warnings.push(`timer ${name} not armed: ${timer.at} is no date-time`);
                continue;
            }
            timers[name] = { armingId: armingIdOf(def.name, doc._id, name, trigger), due };
        }
        const payloads = reaction.emit === null ? [] : reaction.emit(next, event);
        payloads.forEach((data, index) => {
            if (data === null) return;
            const spec = reaction.emits[index];
            const id = outboxId(def.name, doc._id, trigger, index);
            const payload = { ...data };
            if (spec.identity !== null && payload[spec.identity] == null) payload[spec.identity] = mintedId(id);
            commands.push({ id, command: spec.command, type: spec.type, data: payload });
        });
        state = next;
    }
    const retired = def.endsWhen.some((holds) => holds(state) === true);
    const kept = retired ? {} : timers;

    return {
        doc: {
            ...doc,
            state,
            timers: kept,
            nextDue: nextDue(kept),
            retired,
            retiredAt: retired ? retirePosition : doc.retiredAt,
            outbox: [...doc.outbox, ...commands],
        },
        commands,
        warnings,
    };
};

/** 0006 §3 and §4: an event of the feed, or null when the instance ignores it. */
export const onEvent = (
    def: Definition,
    doc: InstanceDoc | null,
    event: FeedEvent,
): Step | null => {
    if (!def.feed.includes(event.type)) return null;
    const instance = key(def, event);
    if (instance === null) return null;
    const start = def.startsWhen.includes(event.type);
    let current = doc;
    if (current !== null && current.halted != null) return null;
    if (current !== null && !current.retired) {
        if (event.position <= current.position) return null;
    } else {
        if (!start) return null;
        if (current !== null && current.retiredAt !== null && event.position <= current.retiredAt) return null;
        current = freshInstance(def, instance);
    }
    const reaction = def.reactions.find((r) => r.event === event.type);
    const step = apply(
        def,
        current,
        reaction,
        event.data,
        event.time,
        String(event.position),
        event.position,
    );

    return { ...step, doc: { ...step.doc, position: event.position } };
};

/** 0006 §7: a firing, or null when it is stale (cancelled, re-armed, retired). */
export const onTimer = (
    def: Definition,
    doc: InstanceDoc | null,
    name: string,
    armingId: string,
): Step | null => {
    if (doc === null || doc.retired || doc.halted != null) return null;
    const timer = doc.timers[name];
    if (timer === undefined || timer.armingId !== armingId) return null;
    const timers = { ...doc.timers };
    delete timers[name];
    const reaction = def.reactions.find((r) => r.timer === name);

    return apply(def, { ...doc, timers }, reaction, {}, timer.due, armingId, doc.position);
};
