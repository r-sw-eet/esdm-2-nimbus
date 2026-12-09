// The value words of JSON Schema, the same in every language of the family.

/** The words of JSON Schema that are checked; a word about texts says nothing about a number, and so on. */
export type Rule = {
    readonly type?: string | readonly string[];
    readonly enum?: readonly unknown[];
    readonly const?: unknown;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly exclusiveMinimum?: number;
    readonly exclusiveMaximum?: number;
    readonly multipleOf?: number;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly format?: string;
    readonly minItems?: number;
    readonly maxItems?: number;
    readonly uniqueItems?: boolean;
    readonly items?: Rule;
    readonly required?: readonly string[];
    readonly properties?: Readonly<Record<string, Rule>>;
};

export type Issue = { path: (string | number)[]; message: string };

/** One text per JSON value: 1 and 1.0 are one number, the order of the keys does not count. */
const canonical = (value: unknown): string =>
    JSON.stringify(
        value,
        (_key, part) =>
            part !== null && typeof part === 'object' && !Array.isArray(part)
                ? Object.fromEntries(
                    Object.entries(part).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [`:${k}`, v]),
                )
                : part,
    );

/** Whether two JSON values are equal. */
export const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** The shortest decimal form of a number as digits and a power of ten. */
const decimal = (value: number): [bigint, number] => {
    const [digits, power] = value.toExponential().split('e');
    const [whole, fraction = ''] = digits.split('.');
    return [BigInt(whole + fraction), Number(power) - fraction.length];
};

/** As decimals, the way both are written: 0.3 is a multiple of 0.1, although its binary form is not. */
const isMultiple = (value: number, of: number): boolean => {
    const [[a, x], [b, y]] = [decimal(value), decimal(of)];
    const power = Math.min(x, y);
    return (a * 10n ** BigInt(x - power)) % (b * 10n ** BigInt(y - power)) === 0n;
};

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** A day that exists, in the years 0001 to 9999. */
export const isDay = (text: string): boolean => {
    const match = DAY.exec(text);
    if (match === null || match[1] === '0000') return false;
    const at = new Date(`${text}T00:00:00Z`);
    return !Number.isNaN(at.getTime()) && at.getUTCDate() === Number(match[3]);
};

/** A date-time in UTC with milliseconds, the rest cut off; null when the text is none. */
export const inUtc = (text: string): string | null => {
    const match = TIME.exec(text);
    if (match === null || !isDay(match[1])) return null;
    const [, day, time, fraction = '', zone] = match;
    const utc = new Date(`${day}T${time}.${fraction.padEnd(3, '0').slice(0, 3)}${zone}`).toISOString();
    return isDay(utc.slice(0, 10)) && utc.length === 24 ? utc : null;
};

const isType = (value: unknown, type: string): boolean => {
    switch (type) {
        case 'null':
            return value === null;
        case 'array':
            return Array.isArray(value);
        case 'object':
            return value !== null && typeof value === 'object' && !Array.isArray(value);
        case 'integer':
            return Number.isInteger(value);
        case 'string':
            return typeof value === 'string';
        case 'number':
            return typeof value === 'number';
        default:
            return typeof value === 'boolean';
    }
};

const broken = (rule: Rule, value: unknown): string | null => {
    const types = rule.type === undefined ? null : typeof rule.type === 'string' ? [rule.type] : rule.type;
    const asked: [keyof Rule, boolean][] = [
        ['type', types === null || types.some((type) => isType(value, type))],
        ['enum', rule.enum === undefined || rule.enum.some((known) => same(known, value))],
        ['const', rule.const === undefined || same(rule.const, value)],
    ];
    const limits: [keyof Rule, boolean][] = typeof value === 'number'
        ? [
            ['minimum', value >= (rule.minimum ?? -Infinity)],
            ['maximum', value <= (rule.maximum ?? Infinity)],
            ['exclusiveMinimum', value > (rule.exclusiveMinimum ?? -Infinity)],
            ['exclusiveMaximum', value < (rule.exclusiveMaximum ?? Infinity)],
            ['multipleOf', rule.multipleOf === undefined || isMultiple(value, rule.multipleOf)],
        ]
        : typeof value === 'string'
        ? [
            ['minLength', [...value].length >= (rule.minLength ?? 0)],
            ['maxLength', [...value].length <= (rule.maxLength ?? Infinity)],
            [
                'format',
                rule.format === 'date' ? isDay(value) : rule.format !== 'date-time' || inUtc(value) !== null,
            ],
        ]
        : Array.isArray(value)
        ? [
            ['minItems', value.length >= (rule.minItems ?? 0)],
            ['maxItems', value.length <= (rule.maxItems ?? Infinity)],
            ['uniqueItems', rule.uniqueItems !== true || new Set(value.map(canonical)).size === value.length],
        ]
        : [];
    const word = [...asked, ...limits].find(([, holds]) => !holds)?.[0];
    return word === undefined ? null : `breaks ${word}: ${JSON.stringify(rule[word])}`;
};

/** The value with its date-times in UTC; what breaks the rule goes to `issues`. */
export const judge = (rule: Rule, value: unknown, path: (string | number)[], issues: Issue[]): unknown => {
    const message = broken(rule, value);
    if (message !== null) {
        issues.push({ path, message });
        return value;
    }
    if (typeof value === 'string' && rule.format === 'date-time') return inUtc(value);
    if (Array.isArray(value)) {
        return rule.items === undefined
            ? value
            : value.map((item, i) => judge(rule.items!, item, [...path, i], issues));
    }
    if (value === null || typeof value !== 'object') return value;
    for (const name of rule.required ?? []) {
        if (!Object.hasOwn(value, name)) issues.push({ path: [...path, name], message: 'is required' });
    }
    const out: Record<string, unknown> = { ...value };
    for (const [name, inner] of Object.entries(rule.properties ?? {})) {
        if (Object.hasOwn(value, name) && out[name] !== undefined) {
            out[name] = judge(inner, out[name], [...path, name], issues);
        }
    }
    return out;
};
