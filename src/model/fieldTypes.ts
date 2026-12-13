import { type FeelType, readFeel, schemaType } from '../feel/feel.ts';
import { parseSize, UPLOAD_MAX_DEFAULT, UPLOAD_MAX_LIMIT } from './marks.ts';

// Field types of 0017: the catalog of section 1, named types of section 3 (`<domain>.fieldtypes.yaml`) and the
// resolution of a model field to its base type with the stricter of each option (R15-56).

export const FIELD_TYPES = [
    'text',
    'long-text',
    'email',
    'url',
    'phone',
    'integer',
    'number',
    'rating',
    'boolean',
    'date',
    'datetime',
    'duration',
    'select',
    'multi-select',
    'link',
    'user',
    'file',
    'image',
    'location',
] as const;
export type FieldTypeName = typeof FIELD_TYPES[number];

export const FIELD_TYPES_API = 'esdm-extensions.io/field-types/v1';
export const FIELD_TYPES_KIND = 'field-types';

export const COLORS = [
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
export const TEXT_MAX = 1000;
export const LONG_TEXT_MAX = 10000;
export const LIST_MAX = 50;

/** The options each type takes, in the custom field spelling; `default` and `check` belong to every type. */
export const TYPE_OPTIONS: Record<FieldTypeName, string[]> = {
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
    'file': ['upload-max', 'kind'],
    'image': ['upload-max'],
    'location': [],
};
export const COMMON = ['default', 'check'];
const JSON_KEYWORDS = ['minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'multipleOf', 'minItems', 'maxItems'];
/** Marks of other proposals that may stand beside `x-field-type`. */
const OTHER_MARKS = ['x-field-type', 'x-data-class', 'x-secret', 'x-data-subject', 'x-sign-in', 'x-custom-fields'];

/** The key of an option on a model field: JSON Schema keywords keep their name, the rest takes `x-`. */
export const modelKey = (type: FieldTypeName, option: string): string =>
    option === 'default' ||
        JSON_KEYWORDS.includes(option) && !((type === 'date' || type === 'datetime') && /^m(in|ax)imum$/.test(option))
        ? option
        : `x-${option}`;

export interface SelectOption {
    value: string;
    label: string | null;
    color: string | null;
}

/** The options of a resolved field type, with the defaults of section 1 filled in. */
export interface FieldTypeOptions {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    markdown?: boolean;
    schemes?: string[];
    region?: string;
    /** A number, or for `date` / `datetime` a day, a time, `today` or `now`. */
    minimum?: number | string;
    maximum?: number | string;
    multipleOf?: number;
    decimals?: number;
    format?: 'plain' | 'percent' | 'currency';
    currency?: string;
    max?: number;
    precision?: 'minute' | 'second';
    options?: SelectOption[];
    minItems?: number;
    maxItems?: number;
    to?: string;
    many?: boolean;
    actors?: string[];
    /** Bytes. */
    uploadMax?: number;
    kind?: 'any' | 'document' | 'image';
    default?: unknown;
}

/** A model field's type after R15-56: the base, the named type it came through, and the stricter options. */
export interface ResolvedFieldType {
    base: FieldTypeName;
    /** The named type of the model, or null for a type of section 1. */
    named: string | null;
    options: FieldTypeOptions;
    /** Every `check` that holds for the value: the named type's, then the field's (0002 over `value`). */
    checks: string[];
    label: string | null;
    message: string | null;
}

/** One entry of `<domain>.fieldtypes.yaml`; `options` are raw, in the custom field spelling. */
export interface NamedFieldType {
    name: string;
    base: string;
    options: Record<string, unknown>;
    label: string | null;
    message: string | null;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

export const isFieldType = (name: unknown): name is FieldTypeName => (FIELD_TYPES as readonly unknown[]).includes(name);

const camel = (option: string): string => option.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** The named types of a `field-types` document. */
export const parseFieldTypes = (document: Rec): Map<string, NamedFieldType> =>
    new Map(
        Object.entries(rec(document['types'])).map(([name, raw]) => {
            const { base, label, message, ...options } = rec(raw);
            return [name, {
                name,
                base: String(base ?? ''),
                options,
                label: label == null ? null : String(label),
                message: message == null ? null : String(message),
            }];
        }),
    );

/** The options a model field gives, in the custom field spelling. */
export const fieldOptions = (type: FieldTypeName, schema: Rec): Rec =>
    Object.fromEntries(
        [...TYPE_OPTIONS[type], ...COMMON].flatMap((option) => {
            const key = modelKey(type, option);
            return Object.hasOwn(schema, key) ? [[option, schema[key]]] : [];
        }),
    );

const DEFAULTS: Partial<Record<FieldTypeName, FieldTypeOptions>> = {
    'text': { maxLength: TEXT_MAX },
    'long-text': { maxLength: LONG_TEXT_MAX },
    'url': { schemes: ['https', 'http'] },
    'rating': { max: 5 },
    'multi-select': { maxItems: LIST_MAX },
    'link': { many: false },
    'file': { uploadMax: UPLOAD_MAX_DEFAULT, kind: 'any' },
    'image': { uploadMax: UPLOAD_MAX_DEFAULT, kind: 'image' },
};

const selectOptions = (raw: unknown): SelectOption[] =>
    (Array.isArray(raw) ? raw : []).map((o) => {
        const r = rec(o);
        return {
            value: String(r['value'] ?? ''),
            label: r['label'] == null ? null : String(r['label']),
            color: r['color'] == null ? null : String(r['color']),
        };
    });

/** Raw options in the custom field spelling to typed ones; a value of the wrong kind is left out (the lint says it). */
export const typed = (raw: Rec): FieldTypeOptions => {
    const out: Record<string, unknown> = {};
    for (const [option, value] of Object.entries(raw)) {
        if (option === 'check') continue;
        if (option === 'options') out.options = selectOptions(value);
        else if (option === 'upload-max') {
            const size = parseSize(value);
            if (size !== null) out.uploadMax = size;
        } else if (['schemes', 'actors'].includes(option)) {
            out[option] = Array.isArray(value)
                ? value.map(String)
                : String(value ?? '').split(',').map((s) => s.trim());
        } else out[camel(option)] = value;
    }
    return out as FieldTypeOptions;
};

/** How the stricter of two values is found; an option not listed must be equal, or a subset where it is a list. */
const STRICTER: Record<string, 'higher' | 'lower'> = {
    minLength: 'higher',
    maxLength: 'lower',
    minimum: 'higher',
    maximum: 'lower',
    decimals: 'lower',
    max: 'lower',
    minItems: 'higher',
    maxItems: 'lower',
    uploadMax: 'lower',
};
const SUBSET = ['schemes', 'actors', 'options'];

const keyOf = (option: string, value: unknown): unknown =>
    option === 'options' ? (value as SelectOption[]).map((o) => o.value) : value;

/** The options of `field` that would loosen those of `type`, by name. */
export const loosened = (type: FieldTypeOptions, field: FieldTypeOptions): string[] =>
    Object.entries(field).flatMap(([option, value]) => {
        const given = (type as Record<string, unknown>)[option];
        if (given === undefined || value === undefined) return [];
        const order = STRICTER[option];
        if (order !== undefined && typeof value === 'number' && typeof given === 'number') {
            return (order === 'lower' ? value > given : value < given) ? [option] : [];
        }
        if (SUBSET.includes(option)) {
            const allowed = keyOf(option, given) as unknown[];
            return (keyOf(option, value) as unknown[]).every((v) => allowed.includes(v)) ? [] : [option];
        }
        return JSON.stringify(value) === JSON.stringify(given) ? [] : [option];
    });

const stricter = (type: FieldTypeOptions, field: FieldTypeOptions): FieldTypeOptions => {
    const out: Record<string, unknown> = { ...type };
    for (const [option, value] of Object.entries(field)) {
        const given = out[option];
        const order = STRICTER[option];
        if (given !== undefined && order !== undefined && typeof value === 'number' && typeof given === 'number') {
            out[option] = order === 'lower' ? Math.min(value, given) : Math.max(value, given);
        } else if (given === undefined || !loosened(type, { [option]: value } as FieldTypeOptions).length) {
            out[option] = value;
        }
    }
    return out as FieldTypeOptions;
};

/**
 * The resolved type of a property with `x-field-type` (R15-56), or null when it has none or names no type a model
 * knows. A model field resolves model types only.
 */
export const resolveFieldType = (schema: Rec, named: Map<string, NamedFieldType>): ResolvedFieldType | null => {
    const name = schema['x-field-type'];
    if (name == null) return null;
    const own = named.get(String(name));
    const base = own !== undefined ? own.base : name;
    if (!isFieldType(base)) return null;
    const fieldRaw = fieldOptions(base, schema);
    const typeRaw = own?.options ?? {};
    const checks = [typeRaw['check'], fieldRaw['check']].filter((c) => c != null).map(String);
    const defaults = DEFAULTS[base] ?? {};
    const options = stricter(stricter(defaults, typed(typeRaw)), typed(fieldRaw));
    if (base === 'select' || base === 'multi-select') options.options ??= [];

    return {
        base,
        named: own?.name ?? null,
        options,
        checks,
        label: own?.label ?? null,
        message: own?.message ?? null,
    };
};

/** The FEEL type of `value` in a check of this base type. */
export const valueType = (base: FieldTypeName, many = false): FeelType => {
    switch (base) {
        case 'integer':
        case 'rating':
        case 'duration':
            return { is: 'number', whole: true };
        case 'number':
            return { is: 'number' };
        case 'boolean':
            return { is: 'boolean' };
        case 'date':
            return { is: 'string', time: 'date' };
        case 'datetime':
            return { is: 'string', time: 'date-time' };
        case 'multi-select':
            return { is: 'list', item: { is: 'string' } };
        case 'link':
            return many ? { is: 'list', item: { is: 'string' } } : { is: 'string' };
        case 'location':
            return { is: 'object', of: { lat: { is: 'number' }, lng: { is: 'number' } } };
        default:
            return { is: 'string' };
    }
};

/** Why the JSON Schema shape of a property does not fit the type (0017 E2), or null. */
export const shapeProblem = (base: FieldTypeName, schema: Rec): string | null => {
    const type = schema['type'];
    const items = rec(schema['items']);
    const want = (shape: string, ok: boolean) => ok ? null : `a ${base} field is ${shape}`;
    switch (base) {
        case 'integer':
        case 'rating':
        case 'duration':
            return want('an integer', type === 'integer');
        case 'number':
            return want('a number', type === 'number');
        case 'boolean':
            return want('a boolean', type === 'boolean');
        case 'date':
            return want('a string with format: date', type === 'string' && schema['format'] === 'date');
        case 'datetime':
            return want('a string with format: date-time', type === 'string' && schema['format'] === 'date-time');
        case 'select':
            return want('a string', type === 'string');
        case 'multi-select':
            return want(
                'an array of strings with uniqueItems: true',
                type === 'array' && items['type'] === 'string' && schema['uniqueItems'] === true,
            );
        case 'link':
            return schema['x-many'] === true
                ? want('an array of strings (x-many: true)', type === 'array' && items['type'] === 'string')
                : want('a string (an array of strings only with x-many: true)', type === 'string');
        case 'location': {
            const properties = rec(schema['properties']);
            const number = (n: string) => rec(properties[n])['type'] === 'number';
            return want('an object with lat and lng numbers', type === 'object' && number('lat') && number('lng'));
        }
        default:
            return want('a string', type === 'string');
    }
};

/** The keys of a typed model field that no option of its type and no other proposal reads (0017 E3). */
export const strayKeys = (base: FieldTypeName, schema: Rec): string[] => {
    const taken = [...TYPE_OPTIONS[base], ...COMMON].map((o) => modelKey(base, o));
    return Object.keys(schema).filter((key) =>
        !taken.includes(key) && !OTHER_MARKS.includes(key) &&
        (key.startsWith('x-') || JSON_KEYWORDS.includes(key))
    );
};

const isDay = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));
const isTime = (v: unknown) =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) &&
    !isNaN(Date.parse(v));
const isWhole = (v: unknown, low = 0) => Number.isInteger(v) && Number(v) >= low;

/** The option values out of their limits (0017 E3), for options in the custom field spelling. */
export const limitProblems = (base: FieldTypeName, raw: Rec, actors: string[] | null): string[] => {
    const out: string[] = [];
    const bad = (option: string, why: string) => out.push(`${option} ${JSON.stringify(raw[option])} ${why}`);
    for (const [option, value] of Object.entries(raw)) {
        switch (option) {
            case 'minLength':
            case 'minItems':
                if (!isWhole(value)) bad(option, 'is not a whole number from 0');
                break;
            case 'maxLength': {
                const limit = base === 'long-text' ? LONG_TEXT_MAX : TEXT_MAX;
                if (!isWhole(value, 1) || Number(value) > limit) bad(option, `is not from 1 to ${limit}`);
                break;
            }
            case 'maxItems':
                if (!isWhole(value, 1) || Number(value) > LIST_MAX) bad(option, `is not from 1 to ${LIST_MAX}`);
                break;
            case 'max':
                if (!isWhole(value, 1) || Number(value) > 10) bad(option, 'is not from 1 to 10');
                break;
            case 'decimals':
                if (!isWhole(value) || Number(value) > 6) bad(option, 'is not from 0 to 6');
                break;
            case 'multipleOf':
                if (typeof value !== 'number' || value <= 0) bad(option, 'is not a number above 0');
                break;
            case 'minimum':
            case 'maximum':
                if (base === 'date' && !(value === 'today' || isDay(value))) bad(option, 'is not a day or today');
                else if (base === 'datetime' && !(value === 'now' || isTime(value))) {
                    bad(option, 'is not an RFC 3339 time or now');
                } else if (base !== 'date' && base !== 'datetime' && typeof value !== 'number') {
                    bad(option, 'is not a number');
                }
                break;
            case 'format':
                if (!['plain', 'percent', 'currency'].includes(String(value))) {
                    bad(option, 'is not plain, percent or currency');
                }
                break;
            case 'currency':
                if (!/^[A-Z]{3}$/.test(String(value))) bad(option, 'is not an ISO 4217 code');
                break;
            case 'precision':
                if (!['minute', 'second'].includes(String(value))) bad(option, 'is not minute or second');
                break;
            case 'region':
                if (!/^[A-Z]{2}$/.test(String(value))) bad(option, 'is not a two-letter country code');
                break;
            case 'markdown':
            case 'many':
                if (typeof value !== 'boolean') bad(option, 'is not true or false');
                break;
            case 'schemes':
                if (
                    !Array.isArray(value) || value.length === 0 ||
                    value.some((s) => !/^[a-z][a-z0-9+.-]*$/.test(String(s)))
                ) {
                    bad(option, 'is not a list of URL schemes');
                }
                break;
            case 'kind':
                if (!['any', 'document'].includes(String(value))) bad(option, 'is not any or document');
                break;
            case 'upload-max': {
                const size = parseSize(value);
                if (size === null || size > UPLOAD_MAX_LIMIT) bad(option, 'is not a size with a unit up to 100MB');
                break;
            }
            case 'actors': {
                const list = Array.isArray(value) ? value.map(String) : [];
                const unknown = actors === null ? [] : list.filter((a) => !actors.includes(a));
                if (!Array.isArray(value) || unknown.length > 0) bad(option, 'names no actor list of the domain');
                break;
            }
        }
    }
    const low = raw['minLength'] ?? raw['minItems'];
    const high = raw['maxLength'] ?? raw['maxItems'];
    if (typeof low === 'number' && typeof high === 'number' && low > high) {
        out.push(`the lower limit ${low} is above ${high}`);
    }
    return out;
};

/** What is wrong with the options of a select (0017 E4). `enumValues` is the model field's enum, when it has one. */
export const selectProblems = (raw: unknown, enumValues: unknown[] | null | undefined): string[] => {
    if (!Array.isArray(raw) || raw.length === 0) return ['it has no options'];
    const out: string[] = [];
    const values = raw.map((o) => rec(o)['value']);
    if (values.some((v) => typeof v !== 'string' || v === '')) out.push('an option has no value');
    for (const v of new Set(values.filter((v, i) => values.indexOf(v) !== i))) {
        out.push(`the value "${v}" is there twice`);
    }
    for (const o of raw) {
        const color = rec(o)['color'];
        if (color != null && !COLORS.includes(String(color))) {
            out.push(`the color "${color}" is none of ${COLORS.join(', ')}`);
        }
    }
    if (enumValues !== undefined && JSON.stringify(enumValues) !== JSON.stringify(values)) {
        out.push(`its enum ${JSON.stringify(enumValues ?? null)} is not the option values ${JSON.stringify(values)}`);
    }
    return out;
};

/**
 * Why a pattern cannot run in linear time or is no ECMA-262 expression (0017 E6, R15-45), or null. Refused: a back
 * reference, a lookaround, and a quantified group that holds a quantifier, such as `(a+)+`.
 */
export const patternProblem = (pattern: string): string | null => {
    try {
        new RegExp(pattern, 'u');
    } catch (e) {
        return `is no valid regular expression (${(e as Error).message})`;
    }
    if (/\\[1-9]|\\k</.test(pattern)) return 'has a back reference, which is not linear';
    if (/\(\?<?[=!]/.test(pattern)) return 'has a lookaround, which is not linear';
    // Per open group: whether it holds a quantifier.
    const groups: boolean[] = [];
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '\\') {
            i++;
        } else if (c === '[') {
            while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
        } else if (c === '(') {
            groups.push(false);
        } else if (c === ')') {
            const inner = groups.pop() ?? false;
            if (inner && ['*', '+', '{'].includes(pattern[i + 1])) {
                return 'repeats a group that repeats itself, which is not linear';
            }
            if (inner && groups.length > 0) groups[groups.length - 1] = true;
        } else if (c === '*' || c === '+' || c === '{') {
            if (groups.length > 0) groups[groups.length - 1] = true;
            if (c === '{') { while (i < pattern.length && pattern[i] !== '}') i++; }
        }
    }
    return null;
};

/** Errors of one `check` expression over `value` (0017 E6). */
export const checkProblems = (check: unknown, value: FeelType): string[] =>
    typeof check !== 'string' ? ['the check is not a text'] : readFeel(check, { value }, 'predicate').errors;

/** The type of `value` for a model field: its own schema, which fits the base by E2. */
export const fieldValueType = (schema: Rec): FeelType => schemaType(schema);
