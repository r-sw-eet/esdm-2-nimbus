// The field check of 0017 section 2 at a door: per field missing, JSON type, the type's own check, the keywords,
// then `check`; one issue per failing field, in schema order (R15-39), with normalised values (R15-46).

import { InvalidInputException } from '@nimbus-cqrs/core';
import { parsePhoneNumberWithError } from 'libphonenumber-js/max';
import { AsyncLocalStorage } from 'node:async_hooks';
import { inUtc, isDay, type Issue, judge, type Rule } from './values.ts';

const minted = new AsyncLocalStorage<ReadonlySet<string>>();

/** Runs a command with the file ids its request stored: only those may fill an upload field (0012 section 3). */
export const withMinted = <T>(ids: readonly string[], run: () => Promise<T>): Promise<T> =>
    minted.run(new Set(ids), run);

/** Whether the request of this command stored the file with this id. */
export const isMinted = (id: unknown): boolean => typeof id === 'string' && (minted.getStore()?.has(id) ?? false);

export const PATTERN_LIMIT_MS = 50;
export const EMAIL_MAX = 254;

export interface SelectOption {
    value: string;
    label?: string | null;
    color?: string | null;
}

/** The options of a resolved 0017 type, as the generator resolved them (R15-56). */
export interface TypeOptions {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    schemes?: string[];
    region?: string;
    minimum?: number | string;
    maximum?: number | string;
    multipleOf?: number;
    decimals?: number;
    max?: number;
    precision?: 'minute' | 'second';
    options?: SelectOption[];
    minItems?: number;
    maxItems?: number;
    many?: boolean;
    /** Display hints and options checked elsewhere (link target, uploads, currency). */
    [option: string]: unknown;
}

export interface TypedSpec {
    base: string;
    /** The named type the field uses; it and its message go into the issue. */
    named: string | null;
    message: string | null;
    options: TypeOptions;
    /** The `check` predicates over `value`, compiled by the generator. */
    checks: ((value: unknown) => boolean)[];
}

export interface FieldSpec {
    name: string;
    required: boolean;
    /** The JSON Schema words of the field (type and keywords). */
    json: Rule;
    typed: TypedSpec | null;
}

export interface FieldIssue {
    path: (string | number)[];
    rule: string;
    limit?: unknown;
    type?: string;
    message?: string;
}

type Failure = { rule: string; limit?: unknown } | null;
type Outcome = { failure: Failure; value: unknown };

const JSON_TYPE: Record<string, string> = {
    'text': 'string',
    'long-text': 'string',
    'email': 'string',
    'url': 'string',
    'phone': 'string',
    'integer': 'integer',
    'number': 'number',
    'rating': 'integer',
    'boolean': 'boolean',
    'date': 'string',
    'datetime': 'string',
    'duration': 'integer',
    'select': 'string',
    'multi-select': 'array',
    'link': 'string',
    'user': 'string',
    'file': 'string',
    'image': 'string',
    'location': 'object',
};

const isType = (value: unknown, type: string): boolean =>
    type === 'array'
        ? Array.isArray(value)
        : type === 'object'
        ? value !== null && typeof value === 'object' && !Array.isArray(value)
        : type === 'integer'
        ? Number.isInteger(value)
        : type === 'number'
        ? typeof value === 'number' && Number.isFinite(value)
        : type === 'string'
        ? typeof value === 'string'
        : type === 'boolean'
        ? typeof value === 'boolean'
        : false;

const fail = (rule: string, limit?: unknown): Failure => limit === undefined ? { rule } : { rule, limit };

// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
// deno-lint-ignore no-control-regex
const CONTROL_BUT_BREAKS = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

const decimals = (value: number): number => {
    const [digits, power] = value.toExponential().split('e');
    const fraction = (digits.split('.')[1] ?? '').length;
    return Math.max(0, fraction - Number(power));
};

/** `today` and `now` at the time of the request; other limits stay. */
const limitValue = (limit: number | string | undefined, now: Date): number | string | undefined =>
    limit === 'today' ? now.toISOString().slice(0, 10) : limit === 'now' ? now.toISOString() : limit;

/** The type's own check of 0017 section 1; a value it refuses is rule `type`, like a wrong JSON type (R15-85). */
const ownCheck = (base: string, options: TypeOptions, value: unknown): Outcome => {
    const ok = (v: unknown = value): Outcome => ({ failure: null, value: v });
    const bad = (rule: string, limit?: unknown): Outcome => ({ failure: fail(rule, limit), value });
    switch (base) {
        case 'text':
            return CONTROL.test(value as string) ? bad('type') : ok();
        case 'long-text':
            return CONTROL_BUT_BREAKS.test(value as string) ? bad('type') : ok();
        case 'email': {
            const text = value as string;
            const at = text.split('@');
            if (
                [...text].length > EMAIL_MAX || at.length !== 2 || at[0] === '' ||
                !/^[^.\s]+(\.[^.\s]+)+$/.test(at[1]) ||
                /\s/.test(text) || CONTROL.test(text)
            ) return bad('type');
            return ok(`${at[0]}@${at[1].toLowerCase()}`);
        }
        case 'url': {
            const schemes = options.schemes ?? ['https', 'http'];
            try {
                const url = new URL(value as string);
                return schemes.includes(url.protocol.replace(/:$/, '')) && !/\s/.test(value as string)
                    ? ok()
                    : bad('type', schemes);
            } catch {
                return bad('type', schemes);
            }
        }
        case 'phone': {
            try {
                // deno-lint-ignore no-explicit-any
                const parsed = parsePhoneNumberWithError(value as string, options.region as any);
                return parsed.isValid() ? ok(parsed.number) : bad('type');
            } catch {
                return bad('type');
            }
        }
        case 'rating': {
            const max = options.max ?? 5;
            return (value as number) < 1 ? bad('minimum', 1) : (value as number) > max ? bad('max', max) : ok();
        }
        case 'date':
            return isDay(value as string) ? ok() : bad('type');
        case 'datetime': {
            const utc = inUtc(value as string);
            if (utc === null) return bad('type');
            // R15-86: stored with the precision of the field, never finer than a second, so without a fraction.
            const cut = options.precision === 'minute' ? 16 : 19;
            return ok(utc.slice(0, cut) + (cut === 16 ? ':00' : '') + 'Z');
        }
        case 'duration':
            return options.precision === 'minute' && (value as number) % 60 !== 0 ? bad('precision', 'minute') : ok();
        case 'select':
            return (options.options ?? []).some((o) => o.value === value) ? ok() : bad('options');
        case 'multi-select': {
            const list = value as unknown[];
            const allowed = (options.options ?? []).map((o) => o.value);
            if (list.some((item) => typeof item !== 'string' || !allowed.includes(item))) return bad('options');
            return new Set(list).size === list.length ? ok() : bad('uniqueItems');
        }
        case 'link':
        case 'user':
        case 'file':
        case 'image':
            return (value as string) === '' ? bad('type') : ok();
        case 'location': {
            const { lat, lng } = value as { lat?: unknown; lng?: unknown };
            if (typeof lat !== 'number' || typeof lng !== 'number') return bad('type');
            return lat < -90 || lat > 90 || lng < -180 || lng > 180 ? bad('type') : ok();
        }
        default:
            return ok();
    }
};

const keywords = (base: string, o: TypeOptions, value: unknown, now: Date): Failure => {
    if (typeof value === 'string' && base !== 'date' && base !== 'datetime') {
        const length = [...value].length;
        if (o.minLength !== undefined && length < o.minLength) return fail('minLength', o.minLength);
        if (o.maxLength !== undefined && length > o.maxLength) return fail('maxLength', o.maxLength);
        if (o.pattern !== undefined && !patternHolds(o.pattern, value)) return fail('pattern', o.pattern);
        return null;
    }
    if (typeof value === 'number') {
        const min = o.minimum as number | undefined;
        const max = o.maximum as number | undefined;
        if (min !== undefined && value < min) return fail('minimum', min);
        if (max !== undefined && value > max) return fail('maximum', max);
        if (o.multipleOf !== undefined && !isMultiple(value, o.multipleOf)) return fail('multipleOf', o.multipleOf);
        if (base === 'number' && o.decimals !== undefined && decimals(value) > o.decimals) {
            return fail('decimals', o.decimals);
        }
        return null;
    }
    if (typeof value === 'string') {
        const min = limitValue(o.minimum, now);
        const max = limitValue(o.maximum, now);
        const at = base === 'date' ? value : inUtc(value) ?? value;
        const bound = (limit: string) => base === 'date' ? limit : inUtc(limit) ?? limit;
        if (typeof min === 'string' && at < bound(min)) return fail('minimum', o.minimum);
        if (typeof max === 'string' && at > bound(max)) return fail('maximum', o.maximum);
        return null;
    }
    if (Array.isArray(value)) {
        if (o.minItems !== undefined && value.length < o.minItems) return fail('minItems', o.minItems);
        if (o.maxItems !== undefined && value.length > o.maxItems) return fail('maxItems', o.maxItems);
    }
    return null;
};

const isMultiple = (value: number, of: number): boolean => {
    const scale = 10 ** Math.max(decimals(value), decimals(of));
    return Math.round(value * scale) % Math.round(of * scale) === 0;
};

const patterns = new Map<string, RegExp>();

/** The generator lets only linear patterns through (R15-45); the clock is a second guard for the log. */
const patternHolds = (pattern: string, value: string): boolean => {
    let compiled = patterns.get(pattern);
    if (compiled === undefined) {
        compiled = new RegExp(pattern, 'u');
        patterns.set(pattern, compiled);
    }
    const started = performance.now();
    const holds = compiled.test(value);
    if (performance.now() - started > PATTERN_LIMIT_MS) {
        console.warn(`field check: the pattern ${pattern} ran longer than ${PATTERN_LIMIT_MS} ms`);
        return false;
    }
    return holds;
};

/** The outcome for one typed field that is present. */
export const checkTyped = (spec: TypedSpec, value: unknown, now: Date = new Date()): Outcome => {
    const type = spec.base === 'link' && spec.options.many === true ? 'array' : JSON_TYPE[spec.base];
    if (type !== undefined && !isType(value, type)) return { failure: fail('type', type), value };
    if (spec.base === 'link' && Array.isArray(value)) {
        if (value.some((id) => typeof id !== 'string' || id === '')) return { failure: fail('type'), value };
        return { failure: keywords(spec.base, spec.options, value, now), value };
    }
    const own = ownCheck(spec.base, spec.options, value);
    if (own.failure !== null) return own;
    const word = keywords(spec.base, spec.options, own.value, now);
    if (word !== null) return { failure: word, value: own.value };
    for (const check of spec.checks) {
        let holds = false;
        try {
            holds = check(own.value);
        } catch {
            holds = false;
        }
        if (!holds) return { failure: fail('check'), value: own.value };
    }
    return own;
};

/** The words of a JSON Schema rule as issue fields: `breaks maxLength: 80` names the rule and its limit. */
const untypedIssue = (issue: Issue, at: string): FieldIssue => {
    if (issue.message === 'is required') return { path: issue.path, rule: 'required' };
    const match = /^breaks (\w+): (.*)$/.exec(issue.message);
    if (match === null) return { path: issue.path, rule: at };
    let limit: unknown;
    try {
        limit = JSON.parse(match[2]);
    } catch {
        limit = match[2];
    }
    return { path: issue.path, rule: match[1], limit };
};

/** The data with normalised values, or a 400 INVALID_INPUT with one issue per failing field. */
// The command schema of the router types the data, as it did for the parsed body.
// deno-lint-ignore no-explicit-any
export const checkFields = (fields: readonly FieldSpec[], data: unknown, now: Date = new Date()): any => {
    const body = data !== null && typeof data === 'object' && !Array.isArray(data)
        ? data as Record<string, unknown>
        : {};
    const out: Record<string, unknown> = { ...body };
    const issues: FieldIssue[] = [];
    for (const field of fields) {
        const path = ['data', field.name];
        const value = body[field.name];
        if (value === undefined) {
            if (field.required) issues.push({ path, rule: 'required' });
            continue;
        }
        if (field.typed === null) {
            const found: Issue[] = [];
            out[field.name] = judge(field.json, value, path, found);
            if (found.length > 0) issues.push(untypedIssue(found[0], 'value'));
            continue;
        }
        const { failure, value: normalised } = checkTyped(field.typed, value, now);
        if (failure === null) {
            out[field.name] = normalised;
            continue;
        }
        issues.push({
            path,
            ...failure,
            ...(field.typed.named === null ? {} : { type: field.typed.named }),
            ...(field.typed.message === null ? {} : { message: field.typed.message }),
        });
    }
    if (issues.length > 0) {
        throw new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues });
    }
    return out;
};
