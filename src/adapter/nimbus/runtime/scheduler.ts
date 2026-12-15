// Recurring jobs (0013, R17-8 to R17-15): the worker's scheduler and one run of a scheduled actor. A run reads every row
// of its query first, then sends its command once per row as the system actor; the causation of each send makes a
// second run of the same due time write nothing. Each run ends in one line and one `_schedules` document.

import { type Command, createCommand, createQuery, getLogger, getRouter, type Query } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { ANONYMOUS, type Caller } from './caller.ts';
import { clockNow } from './clock.ts';
import { nextDue, parseSchedule } from './cron.ts';
import { classify, delay, describe, sleep } from './failure.ts';
import * as feelModule from './feel.ts';

export type Row = Record<string, unknown>;
export type Feel = typeof feelModule;

/** R17-9: the rows one run sends for at most; more wait for the next run. */
export const SCHEDULE_ROWS_MAX = 10_000;
/** R17-8: the longest sleep before the clock is read again. */
export const MAX_WAKE_MS = 3_600_000;
/** The read store collection of the last run per actor (R17-12). */
export const SCHEDULES_COLLECTION = '_schedules';

/** One scheduled actor as the generator writes it into `src/schedules.ts`. */
export interface ScheduleSpec {
    actor: string;
    schedule: string;
    command: string;
    commandType: string;
    source: string;
    /** The fields the command declares: a mapped body with any other is refused (R17-15). */
    fields: readonly string[];
    /** The `runs-over` query: its type, its largest page size and the field that names a row. */
    query: { name: string; type: string; pageSize: number; key: string } | null;
    /** The 0005 mapping, or its default, over one row; `feel.today()` and `feel.now()` read the due time. */
    body(row: Row, feel: Feel): Row;
    /** Whether the command of this causation took effect already: then the send is a replay (R17-10). */
    replayed(body: Row, causation: string): Promise<boolean>;
}

export interface Counts {
    rows: number;
    sent: number;
    repeated: number;
    refused: number;
    failed: number;
}

/** The `_schedules` document of an actor (section D), without its `_id`. */
export interface LastRun extends Counts {
    due: string;
    startedAt: string;
    endedAt: string;
}

/** What a run reaches outside itself; tests give their own. */
export interface RunDeps {
    read(spec: ScheduleSpec, caller: Caller, page: number, size: number): Promise<{ items: Row[]; total: number }>;
    send(spec: ScheduleSpec, command: Row): Promise<unknown>;
    save(spec: ScheduleSpec, last: LastRun): Promise<void>;
    now(): number;
    pause(ms: number): Promise<void>;
}

const collection = async () => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    return (await getMongoConnectionManager().getDatabase(env.MONGO_DB)).collection<LastRun & { _id: string }>(
        SCHEDULES_COLLECTION,
    );
};

export const APP_DEPS: RunDeps = {
    read: async (spec, caller, page, size) =>
        await getRouter('queryRouter').route(createQuery<Query<{ params: [string, string][] }>>({
            type: spec.query!.type,
            source: spec.source,
            data: { params: [['page', String(page)], ['pageSize', String(size)]] },
            ...{ caller },
        })) as { items: Row[]; total: number },
    send: async (_spec, command) =>
        await getRouter('commandRouter').route(createCommand<Command<Row>>(command as never)),
    save: async (spec, last) => {
        await (await collection()).updateOne({ _id: spec.actor }, { $set: last }, { upsert: true });
    },
    now: clockNow,
    pause: sleep,
};

/** R17-9: the caller of every read and send of a run. */
export const systemCaller = (actor: string): Caller => ({ ...ANONYMOUS, actors: [actor], system: actor });

/** R17-9: `today()` and `now()` of a mapping read the due time, in UTC. */
const dueFeel = (due: string): Feel => ({ ...feelModule, today: () => due.slice(0, 10), now: () => due });

const iso = (ms: number): string => new Date(ms).toISOString();

const errorCode = (error: unknown): string => {
    const details = (error as { details?: { errorCode?: unknown } } | null)?.details;
    return String(details?.errorCode ?? (error as { name?: unknown } | null)?.name ?? 'ERROR');
};

const REFUSED_STATUS = [400, 403, 409];

const refusal = (error: unknown): boolean =>
    REFUSED_STATUS.includes(Number((error as { statusCode?: unknown } | null)?.statusCode)) ||
    classify(error) === 'refusal';

interface RunOptions {
    /** Transient failures are tried again until this instant (the next due time). */
    deadline: number;
    /** A worker told to stop sends no further row. */
    stopping?: () => boolean;
    deps?: RunDeps;
}

/** Reads every row first, up to SCHEDULE_ROWS_MAX; a transient failure is tried again until the deadline. */
const readRows = async (spec: ScheduleSpec, options: Required<RunOptions>): Promise<Row[]> => {
    const query = spec.query!;
    const caller = systemCaller(spec.actor);
    const rows: Row[] = [];
    let total = 0;
    for (let page = 1; rows.length < SCHEDULE_ROWS_MAX; page++) {
        let answer: { items: Row[]; total: number };
        for (let attempt = 1;; attempt++) {
            try {
                answer = await options.deps.read(spec, caller, page, query.pageSize);
                break;
            } catch (error) {
                const wait = delay(attempt);
                if (
                    classify(error) !== 'transient' || options.stopping() ||
                    options.deps.now() + wait >= options.deadline
                ) {
                    throw error;
                }
                await options.deps.pause(wait);
            }
        }
        total = answer.total;
        rows.push(...answer.items);
        if (answer.items.length < query.pageSize || rows.length >= total) break;
    }
    if (rows.length > SCHEDULE_ROWS_MAX || total > SCHEDULE_ROWS_MAX) {
        getLogger().warn({
            category: 'Schedule',
            message: `${spec.actor}: ${total} rows, ${SCHEDULE_ROWS_MAX} are sent now, the rest waits for the next run`,
        });
    }
    return rows.slice(0, SCHEDULE_ROWS_MAX);
};

type Outcome = 'sent' | 'repeated' | 'refused' | 'failed';

const sendRow = async (
    spec: ScheduleSpec,
    due: string,
    row: Row | null,
    options: Required<RunOptions>,
): Promise<Outcome> => {
    const id = row === null ? '-' : String(row[spec.query!.key] ?? '-');
    const causation = `schedule:${spec.actor}:${due}:${id}`;
    const refused = (code: string): Outcome => {
        getLogger().info({
            category: 'Schedule',
            message: `refused ${spec.actor} ${spec.command} row=${id} ${code}`,
            data: { actor: spec.actor, command: spec.command, row: id, errorCode: code },
        });
        return 'refused';
    };
    const failed = (error: unknown): Outcome => {
        getLogger().error({
            category: 'Schedule',
            message: `failed ${spec.actor} ${spec.command} row=${id}: ${describe(error)}`,
            error: error instanceof Error ? error : new Error(describe(error)),
        });
        return 'failed';
    };
    let body: Row;
    try {
        body = spec.body(row ?? {}, dueFeel(due));
    } catch (error) {
        return failed(error);
    }
    // R17-15: a mapping that answers a field the command does not declare is a refusal of the row.
    if (Object.keys(body).some((name) => !spec.fields.includes(name))) return refused('INVALID_INPUT');
    for (let attempt = 1;; attempt++) {
        try {
            if (await spec.replayed(body, causation)) return 'repeated';
            await options.deps.send(spec, {
                type: spec.commandType,
                source: spec.source,
                correlationid: causation,
                causationid: causation,
                data: body,
                door: true,
                caller: systemCaller(spec.actor),
            });
            return 'sent';
        } catch (error) {
            if (refusal(error)) return refused(errorCode(error));
            const wait = delay(attempt);
            if (
                classify(error) !== 'transient' || options.stopping() || options.deps.now() + wait >= options.deadline
            ) {
                return failed(error);
            }
            await options.deps.pause(wait);
        }
    }
};

/** One run of the due time `dueMs` (R17-9 to R17-12): never throws, answers the counts it saved. */
export const runSchedule = async (spec: ScheduleSpec, dueMs: number, options: RunOptions): Promise<LastRun> => {
    const all: Required<RunOptions> = { stopping: () => false, deps: APP_DEPS, ...options };
    const due = iso(dueMs);
    const startedAt = iso(all.deps.now());
    const counts: Counts = { rows: 0, sent: 0, repeated: 0, refused: 0, failed: 0 };
    let rows: (Row | null)[] = [null];
    if (spec.query !== null) {
        try {
            rows = await readRows(spec, all);
        } catch (error) {
            getLogger().error({
                category: 'Schedule',
                message: `failed ${spec.actor} ${spec.command}: the rows of ${spec.query.name} were not read: ${
                    describe(error)
                }`,
            });
            rows = [];
            counts.failed++;
        }
        counts.rows = rows.length;
    }
    for (const row of rows) {
        if (all.stopping()) break;
        counts[await sendRow(spec, due, row, all)]++;
    }
    const last: LastRun = { due, startedAt, endedAt: iso(all.deps.now()), ...counts };
    getLogger().info({
        category: 'Schedule',
        message: `scheduled ${spec.actor} ${spec.command} due=${due} rows=${counts.rows} sent=${counts.sent} ` +
            `repeated=${counts.repeated} refused=${counts.refused} failed=${counts.failed}`,
        data: { actor: spec.actor, command: spec.command, ...last },
    });
    try {
        await all.deps.save(spec, last);
    } catch (error) {
        getLogger().error({
            category: 'Schedule',
            message: `the run of ${spec.actor} was not saved: ${describe(error)}`,
        });
    }
    return last;
};

/** The runs under way in this process, by actor. */
const running = new Set<string>();

/** R17-8: runs the due time unless the actor's previous run still sends; answers null for a skip. */
export const startRun = (spec: ScheduleSpec, dueMs: number, options: RunOptions): Promise<LastRun> | null => {
    if (running.has(spec.actor)) {
        getLogger().warn({
            category: 'Schedule',
            message: `${spec.actor}: the run of ${iso(dueMs)} is skipped, the run before still sends`,
        });
        return null;
    }
    running.add(spec.actor);
    return runSchedule(spec, dueMs, options).finally(() => running.delete(spec.actor));
};

/**
 * R17-8: the scheduler of the worker role. For each actor the first due time strictly after now; it sleeps until then,
 * at most MAX_WAKE_MS at a time, runs it and computes the next one from the clock, so a missed due time is skipped.
 */
export const startScheduler = (
    specs: readonly ScheduleSpec[],
    deps: RunDeps = APP_DEPS,
): { stop(): Promise<void> } => {
    let stopped = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const runs = new Set<Promise<unknown>>();
    for (const spec of specs) {
        const schedule = parseSchedule(spec.schedule);
        let next = nextDue(schedule, deps.now());
        const wake = (): void => {
            if (stopped || next === null) return;
            const now = deps.now();
            if (now < next) {
                const timer = setTimeout(() => {
                    timers.delete(timer);
                    wake();
                }, Math.min(MAX_WAKE_MS, next - now));
                timers.add(timer);
                return;
            }
            const due = next;
            next = nextDue(schedule, now);
            const run = startRun(spec, due, { deadline: next ?? due + MAX_WAKE_MS, stopping: () => stopped, deps });
            if (run !== null) {
                runs.add(run);
                void run.finally(() => runs.delete(run));
            }
            wake();
        };
        wake();
    }
    return {
        stop: async () => {
            stopped = true;
            for (const timer of timers) clearTimeout(timer);
            timers.clear();
            await Promise.allSettled([...runs]);
        },
    };
};

/** R17-12: the `degraded` entries of the actors whose newest run has failed commands. */
export const scheduleDegraded = async (
    specs: readonly ScheduleSpec[],
): Promise<{ id: string; since: string; error: string }[]> => {
    const actors = specs.map((spec) => spec.actor);
    const failing = await (await collection()).find({ _id: { $in: actors }, failed: { $gt: 0 } }).sort({ _id: 1 })
        .toArray();
    return failing.map((last) => ({
        id: `schedule:${last._id}`,
        since: last.due,
        error: `${last.failed} commands failed`,
    }));
};

/** The `_schedules` document of an actor, or null before its first run. */
export const lastRun = async (actor: string): Promise<LastRun | null> => {
    const found = await (await collection()).findOne({ _id: actor });
    if (found === null) return null;
    const { _id, ...last } = found;
    return last;
};
