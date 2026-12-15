// FEEL values at run time (proposal 0002): null goes through, two types do not compare, a predicate holds when true.

// A FEEL value is any JSON value; the model types the field it is assigned to.
// deno-lint-ignore no-explicit-any
export type Feel = any;

import { same } from './values.ts';

const missing = (value: unknown): value is null | undefined => value === null || value === undefined;

const kind = (value: unknown): string => Array.isArray(value) ? 'array' : typeof value;

/** The result of a guard, an invariant or a condition: null is not true. */
export const holds = (value: Feel): boolean => value === true;

export const and = (a: Feel, b: Feel): Feel =>
    a === false || b === false ? false : a === true && b === true ? true : null;

export const or = (a: Feel, b: Feel): Feel =>
    a === true || b === true ? true : a === false && b === false ? false : null;

export const not = (value: Feel): Feel => typeof value === 'boolean' ? !value : null;

/** Null equals null and nothing else; between two types the answer is null. */
export const eq = (a: Feel, b: Feel): Feel => {
    if (missing(a) || missing(b)) return missing(a) && missing(b);
    if (kind(a) !== kind(b)) return null;
    return typeof a === 'object' ? same(a, b) : a === b;
};

export const ne = (a: Feel, b: Feel): Feel => not(eq(a, b));

/** Surrogate halves sort after every other unit, so the order of the units is the order of the code points. */
const rank = (unit: number): number => unit < 0xd800 ? unit : unit < 0xe000 ? unit + 0x2000 : unit - 0x800;

/** Texts in the order of their code points, which is also the order of the read store (0008). */
const distance = (a: string, b: string): number => {
    const length = Math.min(a.length, b.length);
    for (let i = 0; i < length; i++) {
        const [x, y] = [a.charCodeAt(i), b.charCodeAt(i)];
        if (x !== y) return rank(x) - rank(y);
    }
    return a.length - b.length;
};

const ordered = (a: Feel, b: Feel, test: (distance: number) => boolean): Feel =>
    typeof a === 'number' && typeof b === 'number'
        ? test(a < b ? -1 : a > b ? 1 : 0)
        : typeof a === 'string' && typeof b === 'string'
        ? test(distance(a, b))
        : null;

export const lt = (a: Feel, b: Feel): Feel => ordered(a, b, (d) => d < 0);
export const le = (a: Feel, b: Feel): Feel => ordered(a, b, (d) => d <= 0);
export const gt = (a: Feel, b: Feel): Feel => ordered(a, b, (d) => d > 0);
export const ge = (a: Feel, b: Feel): Feel => ordered(a, b, (d) => d >= 0);

/** `x in [p, q]`: true or false, never null; a null matches a null item only. */
export const within = (value: Feel, items: Feel[], same = eq): boolean =>
    items.some((item) => same(value, item) === true);

const numeric = (a: Feel, b: Feel, compute: (a: number, b: number) => number): Feel => {
    if (typeof a !== 'number' || typeof b !== 'number') return null;
    const result = compute(a, b);
    return Number.isFinite(result) ? result : null;
};

export const add = (a: Feel, b: Feel): Feel => numeric(a, b, (x, y) => x + y);
export const sub = (a: Feel, b: Feel): Feel => numeric(a, b, (x, y) => x - y);
export const mul = (a: Feel, b: Feel): Feel => numeric(a, b, (x, y) => x * y);
/** A zero divisor gives null. */
export const div = (a: Feel, b: Feel): Feel => numeric(a, b, (x, y) => x / y);
export const neg = (value: Feel): Feel => typeof value === 'number' ? -value : null;

export const path = (target: Feel, property: string): Feel =>
    kind(target) === 'object' && target !== null ? target[property] ?? null : null;

/** True when every item holds, false when one does not, else null. */
export const every = (items: Feel, test: (item: Feel) => Feel): Feel =>
    Array.isArray(items) ? items.reduce((all, item) => and(all, test(item)), true) : null;

export const some = (items: Feel, test: (item: Feel) => Feel): Feel =>
    Array.isArray(items) ? items.reduce((any, item) => or(any, test(item)), false) : null;

export const filter = (items: Feel, test: (item: Feel) => Feel): Feel =>
    Array.isArray(items) ? items.filter((item) => holds(test(item))) : null;

export const count = (items: Feel): Feel => Array.isArray(items) ? items.length : null;

/** In list order as binary64; the sum of nothing is 0. */
export const sum = (items: Feel): Feel =>
    Array.isArray(items) ? items.reduce((total, item) => add(total, item), 0) : null;

export const listContains = (items: Feel, value: Feel, same = eq): Feel =>
    Array.isArray(items) ? within(value, items, same) : null;

const texts = (a: Feel, b: Feel, test: (a: string, b: string) => boolean): Feel =>
    typeof a === 'string' && typeof b === 'string' ? test(a, b) : null;

export const startsWith = (text: Feel, part: Feel): Feel => texts(text, part, (a, b) => a.startsWith(b));
export const endsWith = (text: Feel, part: Feel): Feel => texts(text, part, (a, b) => a.endsWith(b));
export const contains = (text: Feel, part: Feel): Feel => texts(text, part, (a, b) => a.includes(b));

const MOMENT =
    /^(\d{4})-(\d{2})-(\d{2})(?:T((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/;
const DAY_MS = 86_400_000;

/** The years 0001 to 9999: what every language of the family can hold. */
const inRange = (millis: number): boolean => millis >= -62_135_596_800_000 && millis <= 253_402_300_799_999;

/** The instant of a date or date-time text and whether it has a time of day; null for a day that does not exist. */
const moment = (value: Feel): { millis: number; timed: boolean } | null => {
    const match = typeof value === 'string' ? MOMENT.exec(value) : null;
    if (match === null) return null;
    const [, year, month, day, time, seconds = '00', fraction = '', zone = 'Z'] = match;
    const midnight = new Date(`${year}-${month}-${day}T00:00:00Z`);
    if (Number.isNaN(midnight.getTime()) || midnight.getUTCDate() !== Number(day)) return null;
    const millis = time === undefined
        ? midnight.getTime()
        : Date.parse(`${year}-${month}-${day}T${time}:${seconds}.${fraction.padEnd(3, '0').slice(0, 3)}${zone}`);
    return inRange(millis) ? { millis, timed: time !== undefined } : null;
};

/** The day of a date or date-time text, in UTC. */
export const date = (value: Feel): Feel => {
    const at = moment(value);
    return at === null ? null : new Date(at.millis).toISOString().slice(0, 10);
};

/** Two texts of which one is declared as a date or a date-time: their instants, a date being its midnight in UTC. */
const instants = (a: Feel, b: Feel): [number, number] | null => {
    const [x, y] = [moment(a), moment(b)];
    return x === null || y === null ? null : [x.millis, y.millis];
};

/** A text that is no date equals the same text only, and has no order. */
export const eqTime = (a: Feel, b: Feel): Feel => {
    const at = instants(a, b);
    return at === null ? eq(a, b) : at[0] === at[1];
};
export const neTime = (a: Feel, b: Feel): Feel => not(eqTime(a, b));

const timed = (a: Feel, b: Feel, test: (a: Feel, b: Feel) => Feel): Feel => {
    const at = instants(a, b);
    return at === null ? null : test(at[0], at[1]);
};
export const ltTime = (a: Feel, b: Feel): Feel => timed(a, b, lt);
export const leTime = (a: Feel, b: Feel): Feel => timed(a, b, le);
export const gtTime = (a: Feel, b: Feel): Feel => timed(a, b, gt);
export const geTime = (a: Feel, b: Feel): Feel => timed(a, b, ge);

/** A date stays a date; a date-time keeps its time of day, in UTC with milliseconds. */
export const shift = (value: Feel, days: number): Feel => {
    const at = moment(value);
    const millis = at === null ? NaN : at.millis + days * DAY_MS;
    if (at === null || !inRange(millis)) return null;
    const text = new Date(millis).toISOString();
    return at.timed ? text : text.slice(0, 10);
};

export const today = (): string => new Date().toISOString().slice(0, 10);
export const now = (): string => new Date().toISOString();

/** A mapped optional field: a null states nothing, so the field is left out. */
export const given = (name: string, value: Feel): Record<string, Feel> => value == null ? {} : { [name]: value };
// @v06 {

/** FEEL `string()` (0018 steps): the text of a number, a text or a boolean; null for anything else. */
export const asText = (value: Feel): string | null =>
    typeof value === 'string'
        ? value
        : (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean'
        ? String(value)
        : null;

/** FEEL `number()` (0018 steps): the number a text spells (decimal, optional exponent), a number as it is. */
export const asNumber = (value: Feel): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || !/^\s*-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(value)) return null;
    return Number(value);
};
// @v06 }
