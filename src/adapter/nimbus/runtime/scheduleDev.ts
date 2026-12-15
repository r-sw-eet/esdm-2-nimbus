// The dev doors of recurring jobs (R17-13, R17-14): run one due time at once in the api process, and list the
// schedules with their next due time on the app clock and their last run. Mounted only with DEV_CONSOLE=true.

import type { Context } from 'hono';
import { clockNow } from './clock.ts';
import { isDue, nextDue, parseSchedule } from './cron.ts';
import { lastRun, runSchedule, type ScheduleSpec } from './scheduler.ts';

/** A dev run tries a transient failure again for this long at most, so the console gets its answer. */
export const DEV_RETRY_MS = 30_000;

const invalid = (c: Context, field: 'actor' | 'at', message: string) =>
    c.json({
        error: 'INVALID_INPUT',
        message,
        details: { errorCode: 'INVALID_INPUT', issues: [{ path: [field], rule: field === 'at' ? 'due' : 'schedule' }] },
    }, 400);

/** `POST /_dev/run-schedule {actor, at}`: the counts of the run of due time `at`. */
export const devRunSchedule = async (c: Context, specs: readonly ScheduleSpec[]): Promise<Response> => {
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const spec = specs.find((s) => s.actor === body?.['actor']);
    if (spec === undefined) return invalid(c, 'actor', 'The actor has no schedule');
    const at = typeof body?.['at'] === 'string' ? Date.parse(body['at']) : NaN;
    const schedule = parseSchedule(spec.schedule);
    if (!Number.isFinite(at) || !isDue(schedule, at)) {
        return invalid(c, 'at', 'The time is no due time of the schedule');
    }
    const now = clockNow();
    const last = await runSchedule(spec, at, {
        deadline: Math.min(nextDue(schedule, now) ?? Infinity, now + DEV_RETRY_MS),
    });
    return c.json({
        actor: spec.actor,
        command: spec.command,
        due: last.due,
        rows: last.rows,
        sent: last.sent,
        repeated: last.repeated,
        refused: last.refused,
        failed: last.failed,
    });
};

/** `GET /_dev/schedules`: one item per scheduled actor, in name order. */
export const devSchedules = async (c: Context, specs: readonly ScheduleSpec[]): Promise<Response> => {
    const now = clockNow();
    const items = [];
    for (const spec of [...specs].sort((a, b) => (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0))) {
        const next = nextDue(parseSchedule(spec.schedule), now);
        items.push({
            actor: spec.actor,
            schedule: spec.schedule,
            command: spec.command,
            query: spec.query?.name ?? null,
            next: next === null ? null : new Date(next).toISOString(),
            last: await lastRun(spec.actor),
        });
    }
    return c.json({ items });
};
