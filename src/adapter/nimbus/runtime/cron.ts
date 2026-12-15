// The schedule of a scheduled actor (0013, R17-5 to R17-7): a five-field cron with an IANA zone, or `every Nm` and
// `every Nh` from the Unix epoch. Cron times are wall times in the zone; a skipped one is due after the gap, a
// repeated one once, at its first occurrence. No imports: the generator's lint reads it too.

/** One parsed schedule. */
export type Schedule =
    | { kind: 'every'; stepMs: number }
    | {
        kind: 'cron';
        zone: string;
        minutes: readonly number[];
        hours: readonly number[];
        days: ReadonlySet<number>;
        months: ReadonlySet<number>;
        weekdays: ReadonlySet<number>;
        /** Whether a field of the day is restricted: both restricted means a day matches either. */
        daysOpen: boolean;
        weekdaysOpen: boolean;
    };

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** How far ahead a cron is searched: eight years cover a 29th of February in a year divisible by 100. */
const SEARCH_DAYS = 8 * 366 + 2;

const FIELDS: readonly [string, number, number][] = [
    ['minute', 0, 59],
    ['hour', 0, 23],
    ['day of month', 1, 31],
    ['month', 1, 12],
    ['day of week', 0, 7],
];

/** The values one cron field allows; throws with a reason. */
const fieldValues = (text: string, [name, low, high]: readonly [string, number, number]): number[] => {
    const values = new Set<number>();
    const number = (part: string): number => {
        if (!/^\d+$/.test(part)) throw new Error(`the ${name} field has "${part}", which is no number`);
        const value = Number(part);
        if (value < low || value > high) throw new Error(`the ${name} field allows ${low} to ${high}, not ${value}`);
        return value;
    };
    for (const item of text.split(',')) {
        const [range, step, more] = item.split('/');
        if (more !== undefined || range === '' || step === '') throw new Error(`the ${name} field has "${item}"`);
        let from = low;
        let to = high;
        if (range !== '*') {
            const ends = range.split('-');
            if (ends.length > 2) throw new Error(`the ${name} field has "${item}"`);
            from = number(ends[0]);
            to = ends.length === 2 ? number(ends[1]) : step === undefined ? from : high;
            if (ends.length === 1 && step !== undefined) {
                throw new Error(`the ${name} field has "${item}": a step needs * or a range`);
            }
            if (from > to) throw new Error(`the ${name} field has the range "${range}", which runs backwards`);
        }
        const by = step === undefined ? 1 : number(step);
        if (by < 1) throw new Error(`the ${name} field has the step 0`);
        for (let value = from; value <= to; value += by) values.add(value);
    }
    return [...values].sort((a, b) => a - b);
};

const formats = new Map<string, Intl.DateTimeFormat>();

/** The formatter of a zone; throws a RangeError for a zone the runtime's time zone database does not know. */
const formatOf = (zone: string): Intl.DateTimeFormat => {
    let format = formats.get(zone);
    if (format === undefined) {
        format = new Intl.DateTimeFormat('en-US', {
            timeZone: zone,
            hourCycle: 'h23',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric',
        });
        formats.set(zone, format);
    }
    return format;
};

/** Whether the runtime knows the zone. */
export const knownZone = (zone: string): boolean => {
    try {
        formatOf(zone);
        return true;
    } catch {
        return false;
    }
};

/** A schedule text as R17-5 and R17-7 read it; throws an Error that names what is wrong. */
export const parseSchedule = (text: string): Schedule => {
    const every = /^every (\d+)([mh])$/.exec(text.trim());
    if (every !== null) {
        const n = Number(every[1]);
        const max = every[2] === 'm' ? 60 : 24;
        if (n < 1 || n > max) throw new Error(`every ${every[2] === 'm' ? 'minutes' : 'hours'} takes 1 to ${max}`);
        return { kind: 'every', stepMs: n * (every[2] === 'm' ? MINUTE_MS : HOUR_MS) };
    }
    if (/^every\b/.test(text.trim())) throw new Error('every takes Nm (N 1 to 60) or Nh (N 1 to 24)');
    const parts = text.trim().split(/\s+/);
    if (parts.length !== 6) throw new Error('a cron has five fields and a zone');
    const zone = parts[5];
    if (!knownZone(zone)) throw new Error(`the zone "${zone}" is unknown`);
    const [minutes, hours, days, months, weekdays] = FIELDS.map((field, i) => fieldValues(parts[i], field));
    return {
        kind: 'cron',
        zone,
        minutes,
        hours,
        days: new Set(days),
        months: new Set(months),
        weekdays: new Set(weekdays.map((d) => d % 7)),
        daysOpen: parts[2] === '*',
        weekdaysOpen: parts[4] === '*',
    };
};

/** The offset of the zone at an instant, in milliseconds east of UTC. */
const offsetAt = (zone: string, ms: number): number => {
    const parts: Record<string, number> = {};
    for (const { type, value } of formatOf(zone).formatToParts(new Date(ms))) {
        if (type !== 'literal') parts[type] = Number(value);
    }
    const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    return wall - (ms - (((ms % 1000) + 1000) % 1000));
};

/**
 * The instant of a wall time in the zone (`wall` counts the wall time as if it were UTC): its first occurrence, or the
 * first instant after the gap when the clocks skip it (R17-6).
 */
const instantOf = (zone: string, wall: number): number => {
    const before = offsetAt(zone, wall - DAY_MS / 2);
    const after = offsetAt(zone, wall + DAY_MS / 2);
    const hits = [...new Set([before, after, offsetAt(zone, wall - before), offsetAt(zone, wall - after)])]
        .map((offset) => wall - offset)
        .filter((at) => offsetAt(zone, at) === wall - at);
    if (hits.length > 0) return Math.min(...hits);
    // The gap: the transition lies between the two readings; find its first instant.
    let low = wall - Math.max(before, after);
    let high = wall - Math.min(before, after);
    const first = offsetAt(zone, low);
    while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (offsetAt(zone, middle) === first) low = middle;
        else high = middle;
    }
    return high;
};

const dayMatches = (schedule: Extract<Schedule, { kind: 'cron' }>, dayMs: number): boolean => {
    const date = new Date(dayMs);
    if (!schedule.months.has(date.getUTCMonth() + 1)) return false;
    const byDay = schedule.days.has(date.getUTCDate());
    const byWeekday = schedule.weekdays.has(date.getUTCDay());
    if (!schedule.daysOpen && !schedule.weekdaysOpen) return byDay || byWeekday;
    return byDay && byWeekday;
};

/** The first due time strictly after `afterMs`, or null when the schedule never comes again. */
export const nextDue = (schedule: Schedule, afterMs: number): number | null => {
    if (schedule.kind === 'every') return Math.floor(afterMs / schedule.stepMs) * schedule.stepMs + schedule.stepMs;
    const around = [-DAY_MS, 0, DAY_MS].map((shift) => offsetAt(schedule.zone, afterMs + shift));
    // A wall time lies at most the smallest nearby offset behind its instant: earlier ones cannot come after now.
    const least = Math.min(...around);
    const localNow = afterMs + around[1];
    const firstDay = Math.floor(localNow / DAY_MS) * DAY_MS - DAY_MS;
    for (let day = firstDay; day < firstDay + SEARCH_DAYS * DAY_MS; day += DAY_MS) {
        if (!dayMatches(schedule, day)) continue;
        for (const hour of schedule.hours) {
            for (const minute of schedule.minutes) {
                const wall = day + hour * HOUR_MS + minute * MINUTE_MS;
                if (wall - least <= afterMs) continue;
                const at = instantOf(schedule.zone, wall);
                if (at > afterMs) return at;
            }
        }
    }
    return null;
};

/** Whether an instant is a due time of the schedule. */
export const isDue = (schedule: Schedule, atMs: number): boolean => nextDue(schedule, atMs - 1) === atMs;
