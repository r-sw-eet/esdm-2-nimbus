// The field types of 0017 for definitions made while the app runs: the options each type takes, their limits, and
// the resolution of a custom field to the typed check of `shared/fields.ts` (R15-56), with the stricter option.

import { checkProblem, customCheck } from './customCheck.ts';
import type { SelectOption, TypedSpec, TypeOptions } from '../shared/fields.ts';

/** The options each type takes, in the custom field spelling (0017 section 1). */
export const TYPE_OPTIONS: Record<string, readonly string[]> = {
    'text': ['minLength', 'maxLength', 'pattern'],
    'long-text': ['minLength', 'maxLength', 'markdown'],
    'email': [],
    'url': ['schemes'],
    'phone': ['region'],
    'integer': ['minimum', 'maximum', 'multipleOf'],
    'number': ['minimum', 'maximum', 'decimals', 'format', 'currency'],
    'rating': ['max'],
    'boolean': [],
    'date': ['minimum', 'maximum'],
    'datetime': ['minimum', 'maximum', 'precision'],
    'duration': ['minimum', 'maximum', 'precision'],
    'select': ['options'],
    'multi-select': ['options', 'minItems', 'maxItems'],
    'link': ['to', 'many', 'maxItems'],
    'user': ['actors'],
    'location': [],
    'file': ['upload-max', 'kind'],
    'image': ['upload-max'],
};

/** UPLOAD_MAX_DEFAULT and UPLOAD_MAX_LIMIT of 0012 section 1: MB is 1 000 000 bytes. */
export const UPLOAD_MAX_DEFAULT = 10_000_000;
export const UPLOAD_MAX_LIMIT = 100_000_000;
const SIZE_UNITS: Record<string, number> = { B: 1, KB: 1_000, MB: 1_000_000, GB: 1_000_000_000 };

/** `500KB`, `5MB` in bytes; null when the text is no size with a unit. */
export const sizeOf = (text: unknown): number | null => {
    const match = /^\s*(\d+)\s*(B|KB|MB|GB)\s*$/.exec(String(text ?? ''));
    return match === null ? null : Number(match[1]) * SIZE_UNITS[match[2]];
};

export const TEXT_MAX = 1000;
export const LONG_TEXT_MAX = 10000;
export const LIST_MAX = 50;
const COLORS = [
    'gray',
    'red',
    'orange',
    'amber',
    'yellow',
    'lime',
    'green',
    'teal',
    'blue',
    'indigo',
    'purple',
    'pink',
];

const DEFAULTS: Record<string, TypeOptions> = {
    'text': { maxLength: TEXT_MAX },
    'long-text': { maxLength: LONG_TEXT_MAX },
    'url': { schemes: ['https', 'http'] },
    'rating': { max: 5 },
    'multi-select': { maxItems: LIST_MAX },
    'link': { many: false },
};

/** The bases whose values are strings or booleans: only those count as facets (0003 section 8). */
export const FACET_BASES = ['text', 'long-text', 'email', 'url', 'phone', 'select', 'boolean', 'user', 'link'];

type Rec = Record<string, unknown>;

/** One problem of a definition: the option it names and why. */
export type Problem = { option: string; rule: string };

const isWhole = (v: unknown, low = 0): boolean => Number.isInteger(v) && Number(v) >= low;
const isDay = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));
const isTime = (v: unknown): boolean =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) &&
    !isNaN(Date.parse(v));

/**
 * Why a pattern cannot run in linear time or is no expression (R15-45): a back reference, a lookaround, or a group
 * that repeats while it holds a quantifier.
 */
export const patternProblem = (pattern: string): string | null => {
    try {
        new RegExp(pattern, 'u');
    } catch {
        return 'pattern';
    }
    if (/\\[1-9]|\\k</.test(pattern) || /\(\?<?[=!]/.test(pattern)) return 'linear';
    const groups: boolean[] = [];
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '\\') i++;
        else if (c === '[') {
            while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
        } else if (c === '(') groups.push(false);
        else if (c === ')') {
            const inner = groups.pop() ?? false;
            if (inner && ['*', '+', '{'].includes(pattern[i + 1])) return 'linear';
            if (inner && groups.length > 0) groups[groups.length - 1] = true;
        } else if (c === '*' || c === '+' || c === '{') {
            if (groups.length > 0) groups[groups.length - 1] = true;
            if (c === '{') { while (i < pattern.length && pattern[i] !== '}') i++; }
        }
    }
    return null;
};

const selectProblems = (raw: unknown): string | null => {
    if (!Array.isArray(raw) || raw.length === 0) return 'options';
    const values = raw.map((o) => (o !== null && typeof o === 'object' ? (o as Rec)['value'] : undefined));
    if (values.some((v) => typeof v !== 'string' || v === '')) return 'options';
    if (new Set(values).size !== values.length) return 'unique';
    const colors = raw.map((o) => (o as Rec)['color']).filter((c) => c != null);
    return colors.every((c) => COLORS.includes(String(c))) ? null : 'color';
};

/** The problems of the options of one base type (0017 E3, E4, E6); a `check` must read only `value` (R15-89). */
export const optionProblems = (
    base: string,
    options: Rec,
    context: { aggregates: readonly string[]; actors: readonly string[] },
): Problem[] => {
    const out: Problem[] = [];
    const bad = (option: string, rule: string) => out.push({ option, rule });
    const allowed = [...(TYPE_OPTIONS[base] ?? []), 'default', 'check'];
    for (const [option, value] of Object.entries(options)) {
        if (!allowed.includes(option)) {
            bad(option, 'option');
            continue;
        }
        switch (option) {
            case 'check':
                if (checkProblem(value) !== null) bad(option, 'check');
                break;
            case 'upload-max': {
                const bytes = sizeOf(value);
                if (bytes === null || bytes < 1 || bytes > UPLOAD_MAX_LIMIT) bad(option, 'limit');
                break;
            }
            case 'kind':
                if (!['any', 'document'].includes(String(value))) bad(option, 'limit');
                break;
            case 'minLength':
            case 'minItems':
                if (!isWhole(value)) bad(option, 'limit');
                break;
            case 'maxLength': {
                const limit = base === 'long-text' ? LONG_TEXT_MAX : TEXT_MAX;
                if (!isWhole(value, 1) || Number(value) > limit) bad(option, 'limit');
                break;
            }
            case 'maxItems':
                if (!isWhole(value, 1) || Number(value) > LIST_MAX) bad(option, 'limit');
                break;
            case 'max':
                if (!isWhole(value, 1) || Number(value) > 10) bad(option, 'limit');
                break;
            case 'decimals':
                if (!isWhole(value) || Number(value) > 6) bad(option, 'limit');
                break;
            case 'multipleOf':
                if (typeof value !== 'number' || value <= 0) bad(option, 'limit');
                break;
            case 'minimum':
            case 'maximum':
                if (
                    base === 'date'
                        ? !(value === 'today' || isDay(value))
                        : base === 'datetime'
                        ? !(value === 'now' || isTime(value))
                        : typeof value !== 'number'
                ) bad(option, 'limit');
                break;
            case 'format':
                if (!['plain', 'percent', 'currency'].includes(String(value))) bad(option, 'limit');
                break;
            case 'currency':
                if (!/^[A-Z]{3}$/.test(String(value))) bad(option, 'limit');
                break;
            case 'precision':
                if (!['minute', 'second'].includes(String(value))) bad(option, 'limit');
                break;
            case 'region':
                if (!/^[A-Z]{2}$/.test(String(value))) bad(option, 'limit');
                break;
            case 'markdown':
            case 'many':
                if (typeof value !== 'boolean') bad(option, 'limit');
                break;
            case 'schemes':
                if (
                    !Array.isArray(value) || value.length === 0 ||
                    value.some((s) => !/^[a-z][a-z0-9+.-]*$/.test(String(s)))
                ) bad(option, 'limit');
                break;
            case 'pattern': {
                const problem = typeof value === 'string' ? patternProblem(value) : 'pattern';
                if (problem !== null) bad(option, problem);
                break;
            }
            case 'options': {
                const problem = selectProblems(value);
                if (problem !== null) bad(option, problem);
                break;
            }
            case 'to':
                if (!context.aggregates.includes(String(value))) bad(option, 'link');
                break;
            case 'actors':
                if (!Array.isArray(value) || value.some((a) => !context.actors.includes(String(a)))) {
                    bad(option, 'actors');
                }
                break;
        }
    }
    const low = options['minLength'] ?? options['minItems'];
    const high = options['maxLength'] ?? options['maxItems'];
    if (typeof low === 'number' && typeof high === 'number' && low > high) bad('minLength', 'limit');
    if ((base === 'select' || base === 'multi-select') && options['options'] === undefined) bad('options', 'options');
    return out;
};

/** A named type: model types from `*.fieldtypes.yaml`, tenant types from the `custom-fields` context. */
export interface NamedType {
    name: string;
    base: string;
    options: Rec;
    label: string | null;
    message: string | null;
}

const STRICTER: Record<string, 'higher' | 'lower'> = {
    minLength: 'higher',
    maxLength: 'lower',
    minimum: 'higher',
    maximum: 'lower',
    decimals: 'lower',
    max: 'lower',
    minItems: 'higher',
    maxItems: 'lower',
};

const typedOptions = (raw: Rec): TypeOptions => {
    const out: Rec = {};
    for (const [option, value] of Object.entries(raw)) {
        if (option === 'check' || option === 'default') continue;
        out[option] = option === 'options'
            ? (Array.isArray(value) ? value : []).map((o) => {
                const r = o as Rec;
                return {
                    value: String(r['value']),
                    label: r['label'] == null ? null : String(r['label']),
                    color: r['color'] == null ? null : String(r['color']),
                } as SelectOption;
            })
            : value;
    }
    return out as TypeOptions;
};

/** The stricter of each option: a field may tighten its type, never loosen it (0017 section 3). */
const stricter = (type: TypeOptions, field: TypeOptions): TypeOptions => {
    const out: Rec = { ...type };
    for (const [option, value] of Object.entries(field)) {
        const given = out[option];
        const order = STRICTER[option];
        if (option === 'upload-max' && given !== undefined) {
            out[option] = (sizeOf(value) ?? Infinity) < (sizeOf(given) ?? Infinity) ? value : given;
        } else if (
            given !== undefined && order !== undefined && typeof value === 'number' && typeof given === 'number'
        ) {
            out[option] = order === 'lower' ? Math.min(value, given) : Math.max(value, given);
        } else if (given === undefined) {
            out[option] = value;
        }
    }
    return out as TypeOptions;
};

/** The options of `field` that loosen those of its named type (0017 E7). */
export const loosened = (type: Rec, field: Rec): string[] =>
    Object.entries(field).flatMap(([option, value]) => {
        const given = type[option];
        if (given === undefined) return [];
        if (option === 'upload-max') return (sizeOf(value) ?? Infinity) > (sizeOf(given) ?? Infinity) ? [option] : [];
        const order = STRICTER[option];
        if (order !== undefined && typeof value === 'number' && typeof given === 'number') {
            return (order === 'lower' ? value > given : value < given) ? [option] : [];
        }
        return JSON.stringify(value) === JSON.stringify(given) ? [] : [option];
    });

/** The typed check of a custom field with its own options over those of its type (R15-56). */
export const typedSpec = (type: string, own: Rec, named: NamedType | null): TypedSpec => {
    const base = named?.base ?? type;
    const options = stricter(stricter(DEFAULTS[base] ?? {}, typedOptions(named?.options ?? {})), typedOptions(own));
    if ((base === 'select' || base === 'multi-select') && options.options === undefined) options.options = [];
    // A named type's check holds for every field of it, then the field's own (0017 section 3).
    const checks = [named?.options['check'], own['check']]
        .filter((check): check is string => typeof check === 'string' && checkProblem(check) === null)
        .map((check) => customCheck(check, base));
    return { base, named: named?.name ?? null, message: named?.message ?? null, options, checks };
};
