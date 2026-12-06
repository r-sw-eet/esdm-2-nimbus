import { FeelError } from '../feel/lexer.ts';
import { type FeelNode, parseFeel } from '../feel/parser.ts';
import type { Field, Query, ReadModel } from './types.ts';

// Query parameters (0008) and the search index (0009) resolved per query into a stack-neutral plan:
// parameters, constraint fields, allowed orders and search settings. Adapters compile it.

export const LANG_ANNOTATION = 'esdm-extensions.io/lang';
export const SEARCH_FIELDS = 'esdm-extensions.io/search-fields';
export const GEO_POINT = 'esdm-extensions.io/geo-point';
export const FACETS = 'esdm-extensions.io/facets';
const SETTINGS = {
    prefix: 'esdm-extensions.io/search-prefix',
    typos: 'esdm-extensions.io/search-typos',
    second: 'esdm-extensions.io/search-second-spelling',
    synonyms: 'esdm-extensions.io/search-synonyms',
    stemming: 'esdm-extensions.io/search-stemming',
    prefixes: 'esdm-extensions.io/search-prefixes',
};

export const RESERVED = ['page', 'pageSize', 'sort'];
export const SEARCH_RESERVED = ['q', 'near'];
export const DEFAULT_PAGE_SIZE = 50;
export const DEFAULT_MAX_PAGE_SIZE = 200;

/** A parameter as the request parser sees it: JSON Schema keywords the parser enforces. */
export interface ParamSpec {
    name: string;
    type: string;
    items: string | null;
    required: boolean;
    default?: unknown;
    minimum?: number;
    maximum?: number;
    enum?: unknown[];
    maxLength?: number;
}

export type Operand = { param: string } | { literal: string | number | boolean | null };

/** A constraint in the store-neutral form of 0008 §2. */
export type Selector =
    | { k: 'cmp'; field: string; op: string; value: Operand }
    | { k: 'oneOf'; field: string; param: string }
    | { k: 'holds'; field: string; param: string }
    | { k: 'holdsOneOf'; field: string; param: string }
    | { k: 'and' | 'or'; l: Selector; r: Selector }
    | { k: 'not'; e: Selector };

export interface ConstraintPlan {
    name: string;
    selector: Selector;
    params: string[];
    fields: string[];
}

export type SortKind = 'text' | 'bytes' | 'number' | 'relevance' | 'distance';

export interface SortKey {
    field: string;
    desc: boolean;
    kind: SortKind;
}

export interface SortPlan {
    value: string;
    keys: SortKey[];
}

export interface SearchField {
    name: string;
    weight: number;
    list: boolean;
}

export interface SearchPlan {
    fields: SearchField[];
    prefix: number | null;
    typos: [number, number] | null;
    second: boolean;
    synonyms: [string, string[]][];
    stemming: boolean;
    branchFields: string[] | null;
    geo: [string, string] | null;
    facets: string[];
    q: boolean;
    near: boolean;
}

export interface QueryPlan {
    query: string;
    list: boolean;
    params: ParamSpec[];
    constraints: ConstraintPlan[];
    sorts: SortPlan[];
    key: string;
    /** 0008 backwards compatibility: a one-row query without constraints looks up the key. */
    keyLookup: string | null;
    search: SearchPlan | null;
}

export interface PlanResult {
    plan: QueryPlan | null;
    errors: string[];
    warnings: string[];
}

export const isFeelQuery = (query: Query): boolean => query.annotations[LANG_ANNOTATION] === 'feel';

const num = (value: unknown): number | undefined => typeof value === 'number' ? value : undefined;

const paramSpec = (field: Field): ParamSpec => {
    const s = field.schema;
    const spec: ParamSpec = {
        name: field.name,
        type: field.jsonType,
        items: field.element?.jsonType ?? null,
        required: field.required,
    };
    if (field.hasDefault) spec.default = field.default_;
    if (num(s['minimum']) !== undefined) spec.minimum = num(s['minimum']);
    if (num(s['maximum']) !== undefined) spec.maximum = num(s['maximum']);
    if (Array.isArray(s['enum'])) spec.enum = s['enum'] as unknown[];
    if (num(s['maxLength']) !== undefined) spec.maxLength = num(s['maxLength']);

    return spec;
};

/** The search configuration of a read model, or null when it carries no search fields. */
export const searchConfig = (readModel: ReadModel, errors: string[] = []): SearchPlan | null => {
    const a = readModel.annotations;
    const isIndex = readModel.paradigm === 'search-index';
    if (!isIndex && (a[SEARCH_FIELDS] !== undefined || a[GEO_POINT] !== undefined)) {
        errors.push(
            `0009 E1: read model "${readModel.name}" carries search-fields or geo-point but is not search-index`,
        );
        return null;
    }
    const raw = a[SEARCH_FIELDS];
    if (raw === undefined) {
        for (const key of Object.values(SETTINGS)) {
            if (a[key] !== undefined) errors.push(`0009 E9: "${key}" on "${readModel.name}" without search-fields`);
        }
        return null;
    }
    const fields: SearchField[] = [];
    for (const part of raw.split(',').map((p) => p.trim()).filter((p) => p !== '')) {
        const [name, w] = part.split('^');
        const weight = w === undefined ? 1 : Number(w);
        const column = readModel.columns.field(name);
        const text = column !== null &&
            (column.jsonType === 'string' || (column.jsonType === 'array' && column.element?.jsonType === 'string'));
        if (!text) {
            errors.push(`0009 E2: search field "${name}" is not a string or string array of "${readModel.name}"`);
            continue;
        }
        if (!(weight > 0) || !Number.isInteger(weight * 2)) {
            errors.push(`0009 E2: weight of "${name}" is not a positive multiple of 0.5`);
            continue;
        }
        fields.push({ name, weight, list: column.jsonType === 'array' });
    }

    let prefix: number | null = 3;
    const rawPrefix = a[SETTINGS.prefix];
    if (rawPrefix !== undefined) {
        prefix = rawPrefix === 'off' ? null : /^[1-9]\d*$/.test(rawPrefix) ? Number(rawPrefix) : NaN;
        if (Number.isNaN(prefix)) errors.push(`0009 E9: search-prefix "${rawPrefix}" is not a whole number or off`);
    }
    let typos: [number, number] | null = [5, 9];
    const rawTypos = a[SETTINGS.typos];
    if (rawTypos !== undefined) {
        const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(rawTypos);
        if (rawTypos === 'off') typos = null;
        else if (m !== null && Number(m[1]) >= 1 && Number(m[1]) <= Number(m[2])) typos = [Number(m[1]), Number(m[2])];
        else errors.push(`0009 E9: search-typos "${rawTypos}" is not "a, b" with 1 <= a <= b, or off`);
    }
    const rawSecond = a[SETTINGS.second] ?? 'on';
    if (rawSecond !== 'on' && rawSecond !== 'off') errors.push(`0009 E9: search-second-spelling "${rawSecond}"`);
    const rawStem = a[SETTINGS.stemming] ?? 'off';
    if (rawStem !== 'off' && rawStem !== 'light') errors.push(`0009 E9: search-stemming "${rawStem}"`);

    const synonyms: [string, string[]][] = [];
    for (const line of (a[SETTINGS.synonyms] ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '')) {
        const m = /^([^=]+)=(.+)$/.exec(line);
        const words = m === null ? [] : [m[1], ...m[2].split(',')].map((w) => w.trim());
        if (m === null || words.some((w) => !/^[\p{L}\p{Nd}]+$/u.test(w))) {
            errors.push(`0009 E9: search-synonyms entry "${line}" is not "a = b, c" of words`);
            continue;
        }
        synonyms.push([words[0], words.slice(1)]);
    }

    let branchFields: string[] | null = null;
    const rawPrefixes = a[SETTINGS.prefixes];
    if (rawPrefixes !== undefined && rawPrefixes !== '') {
        const m = /^branches(?:\s*:\s*(.+))?$/.exec(rawPrefixes.trim());
        if (m === null) {
            errors.push(`0009 E9: search-prefixes "${rawPrefixes}" is not "branches" or "branches: <fields>"`);
        } else {
            branchFields = (m[1] ?? 'branchTitles').split(',').map((f) => f.trim());
            if (!branchFields.some((f) => readModel.columns.has(f))) {
                errors.push(`0009 E9: search-prefixes names no field of "${readModel.name}"`);
            }
            branchFields = branchFields.filter((f) => readModel.columns.has(f));
        }
    }

    let geo: [string, string] | null = null;
    if (a[GEO_POINT] !== undefined) {
        const parts = a[GEO_POINT].split(',').map((p) => p.trim());
        for (const p of parts) {
            const column = readModel.columns.field(p);
            if (column === null || column.jsonType !== 'number' || !column.required) {
                errors.push(`0009 E7: geo-point field "${p}" is not a required number`);
            }
        }
        if (parts.length === 2) geo = [parts[0], parts[1]];
    }

    return {
        fields,
        prefix,
        typos,
        second: rawSecond !== 'off',
        synonyms,
        stemming: rawStem === 'light',
        branchFields,
        geo,
        facets: [],
        q: false,
        near: false,
    };
};

/** Resolves one query against its read model; every query gets a plan and answers { items, total }. */
export const planQuery = (query: Query, readModel: ReadModel, key: string): PlanResult => {
    const errors: string[] = [];
    const warnings: string[] = [];
    // Without the annotation the constraints are prose and the lint stays silent (0008 Validation).
    const feel = isFeelQuery(query);
    if (!feel && query.constraints.length > 0 && query.parameters.fields.length > 0) {
        warnings.push(`0008 W1: query "${query.name}" has parameters and prose constraints, which are not applied`);
    }
    const rules = feel ? query.constraints : [];
    const at = (code: string, message: string) => `${code}: query "${query.name}": ${message}`;
    const list = query.isList;
    const index = searchConfig(readModel, errors);

    const resultProps = query.result['properties'] as Record<string, Record<string, unknown>> | undefined;
    if (!list && resultProps?.['items']?.['type'] === 'array') {
        warnings.push(at('0008 W3', 'a one-row result has an array property "items"'));
    }

    const declared = new Map(query.parameters.fields.map((f) => [f.name, f]));
    const params: ParamSpec[] = [];
    for (const field of query.parameters.fields) {
        const spec = paramSpec(field);
        if (RESERVED.includes(field.name)) {
            if (!list) errors.push(at('0008 E6', `a one-row query declares the reserved "${field.name}"`));
            const wantType = field.name === 'sort' ? 'string' : 'integer';
            if (field.jsonType !== wantType) {
                errors.push(at('0008 E6', `"${field.name}" must be of type ${wantType}`));
            }
        }
        if (field.name === 'pageSize') {
            if (spec.maximum === undefined) errors.push(at('0008 E4', 'pageSize is declared without maximum'));
            else if (typeof spec.default === 'number' && spec.default > spec.maximum) {
                errors.push(at('0008 E4', 'the default of pageSize is above its maximum'));
            }
        }
        if (field.name === 'q') {
            if (!list) errors.push(at('0009 E8', 'a one-row query declares q'));
            if (index === null || index.fields.length === 0) errors.push(at('0009 E3', 'q without search fields'));
            if (field.jsonType !== 'string' || spec.maxLength === undefined) {
                errors.push(at('0009 E3', 'q must be a string with a maxLength'));
            }
        }
        if (field.name === 'near' && !list) errors.push(at('0009 E8', 'a one-row query declares near'));
        params.push(spec);
    }
    if (list) {
        if (!declared.has('page')) {
            params.push({ name: 'page', type: 'integer', items: null, required: false, default: 1, minimum: 1 });
        }
        if (!declared.has('pageSize')) {
            params.push({
                name: 'pageSize',
                type: 'integer',
                items: null,
                required: false,
                default: DEFAULT_PAGE_SIZE,
                minimum: 1,
                maximum: DEFAULT_MAX_PAGE_SIZE,
            });
        }
    }
    const paramNames = query.parameters.fields.map((f) => f.name);

    const constraints: ConstraintPlan[] = [];
    for (const rule of rules) {
        try {
            const used = { params: new Set<string>(), fields: new Set<string>() };
            const selector = toSelector(parseFeel(rule.rule), paramNames, readModel, used);
            constraints.push({ name: rule.name, selector, params: [...used.params], fields: [...used.fields] });
        } catch (e) {
            if (!(e instanceof SelectorError) && !(e instanceof FeelError)) throw e;
            errors.push(at(e instanceof SelectorError ? e.code : '0008 E1', `constraint "${rule.name}": ${e.message}`));
        }
    }

    if (constraints.length > 0) {
        const read = new Set(constraints.flatMap((c) => c.params));
        for (const name of paramNames) {
            if (!RESERVED.includes(name) && !SEARCH_RESERVED.includes(name) && !read.has(name)) {
                errors.push(at('0008 E5', `parameter "${name}" is named by no constraint`));
            }
        }
    }

    let keyLookup: string | null = null;
    if (!list && constraints.length === 0 && paramNames.length > 0) {
        keyLookup = paramNames[0];
        if (paramNames.length > 1) warnings.push(at('0008 W2', 'only the first parameter looks up the key'));
    }

    const sorts: SortPlan[] = [];
    const sortField = declared.get('sort');
    if (sortField !== undefined) {
        for (const value of (sortField.schema['enum'] as unknown[] | undefined) ?? []) {
            const keys: SortKey[] = [];
            for (const part of String(value).split(',')) {
                const desc = part.startsWith('-');
                const name = desc ? part.slice(1) : part;
                if (name === 'relevance' || name === 'distance') {
                    if (desc) {
                        errors.push(at(name === 'relevance' ? '0009 E5' : '0009 E6', `"-${name}" is not allowed`));
                    }
                    if (name === 'relevance' && !declared.has('q')) errors.push(at('0009 E5', 'relevance without q'));
                    if (name === 'distance' && (index?.geo == null || !declared.has('near'))) {
                        errors.push(at('0009 E6', 'distance needs a geo-point and near'));
                    }
                    keys.push({ field: name, desc: false, kind: name });
                    continue;
                }
                const column = readModel.columns.field(name);
                if (column === null || !column.required) {
                    errors.push(at('0008 E3', `sort "${value}" names "${name}", which is not a required field`));
                    continue;
                }
                const format = String(column.schema['format'] ?? '');
                const kind: SortKind = column.jsonType === 'string'
                    ? (format === 'date' || format === 'date-time' ? 'bytes' : 'text')
                    : 'number';
                keys.push({ field: name, desc, kind });
            }
            sorts.push({ value: String(value), keys });
        }
    }

    let search: SearchPlan | null = null;
    const facetsRaw = query.annotations[FACETS];
    if (index !== null && index.fields.length > 0) {
        search = { ...index, q: declared.has('q'), near: declared.has('near') };
        if (facetsRaw !== undefined) {
            search.facets = facetsRaw.split(',').map((f) => f.trim()).filter((f) => f !== '');
            if (!list) errors.push(at('0009 E8', 'a one-row query carries facets'));
            for (const f of search.facets) {
                const column = readModel.columns.field(f);
                if (
                    column === null ||
                    !(column.jsonType === 'string' ||
                        (column.jsonType === 'array' && column.element?.jsonType === 'string'))
                ) {
                    errors.push(at('0009 E4', `facet "${f}" is not a string or string array`));
                }
            }
        }
    } else if (readModel.paradigm === 'search-index' && readModel.annotations[SEARCH_FIELDS] === undefined) {
        warnings.push(`0009 W1: read model "${readModel.name}" is search-index without search-fields`);
    }
    if (search === null && declared.has('near')) errors.push(at('0009 E6', 'near without a search index'));
    if (search !== null && !declared.has('q')) {
        for (const name of paramNames) {
            if (['search', 'query', 'text'].includes(name)) warnings.push(at('0009 W2', `"${name}" probably means q`));
        }
    }

    return {
        plan: { query: query.name, list, params, constraints, sorts, key, keyLookup, search },
        errors: feel ? errors : [],
        warnings: feel ? warnings : [...warnings, ...errors],
    };
};

class SelectorError extends Error {
    constructor(readonly code: string, message: string) {
        super(message);
    }
}

const rowField = (node: FeelNode, readModel: ReadModel, used: { fields: Set<string> }): string | null => {
    if (node.t !== 'path' || node.target.t !== 'id' || node.target.name !== 'row') return null;
    if (!readModel.columns.has(node.property)) {
        throw new SelectorError('0008 E2', `"row.${node.property}" is not a field of the read model`);
    }
    used.fields.add(node.property);

    return node.property;
};

const paramName = (node: FeelNode, params: string[], used: { params: Set<string> }): string | null => {
    if (node.t !== 'id') return null;
    if (!params.includes(node.name)) {
        throw new SelectorError('0008 E2', `"${node.name}" is neither row nor a parameter`);
    }
    used.params.add(node.name);

    return node.name;
};

const FLIP: Record<string, string> = { '=': '=', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

const operand = (node: FeelNode, params: string[], used: { params: Set<string> }): Operand | null => {
    const p = paramName(node, params, used);
    if (p !== null) return { param: p };
    if (node.t === 'str' || node.t === 'num' || node.t === 'bool') return { literal: node.v };
    if (node.t === 'null') return { literal: null };

    return null;
};

const toSelector = (
    node: FeelNode,
    params: string[],
    readModel: ReadModel,
    used: { params: Set<string>; fields: Set<string> },
): Selector => {
    switch (node.t) {
        case 'and':
        case 'or':
            return {
                k: node.t,
                l: toSelector(node.l, params, readModel, used),
                r: toSelector(node.r, params, readModel, used),
            };
        case 'not':
            return { k: 'not', e: toSelector(node.e, params, readModel, used) };
        case 'bin': {
            if (FLIP[node.op] === undefined) break;
            const lf = rowField(node.l, readModel, used);
            if (lf !== null) {
                const value = operand(node.r, params, used);
                if (value !== null) return { k: 'cmp', field: lf, op: node.op, value };
            }
            const rf = rowField(node.r, readModel, used);
            if (rf !== null) {
                const value = operand(node.l, params, used);
                if (value !== null) return { k: 'cmp', field: rf, op: FLIP[node.op], value };
            }
            break;
        }
        case 'call': {
            if (node.fn !== 'list contains' || node.args.length !== 2) break;
            const [a, b] = node.args;
            const field = rowField(b, readModel, used);
            if (field !== null) {
                const p = paramName(a, params, used);
                if (p !== null) return { k: 'oneOf', field, param: p };
            }
            const listField = rowField(a, readModel, used);
            if (listField !== null) {
                const p = paramName(b, params, used);
                if (p !== null) return { k: 'holds', field: listField, param: p };
            }
            break;
        }
        case 'quant': {
            if (node.every) break;
            const field = rowField(node.collection, readModel, used);
            const pred = node.predicate;
            if (
                field !== null && pred.t === 'call' && pred.fn === 'list contains' && pred.args.length === 2 &&
                pred.args[1].t === 'id' && pred.args[1].name === node.variable
            ) {
                const p = paramName(pred.args[0], params, used);
                if (p !== null) return { k: 'holdsOneOf', field, param: p };
            }
            break;
        }
    }
    throw new SelectorError('0008 E1', 'not a selector of 0008 section 2');
};

const comparedFields = (s: Selector, out: { field: string; equality: boolean }[]): void => {
    switch (s.k) {
        case 'cmp':
            out.push({ field: s.field, equality: s.op === '=' });
            return;
        case 'oneOf':
        case 'holds':
        case 'holdsOneOf':
            out.push({ field: s.field, equality: true });
            return;
        case 'and':
        case 'or':
            comparedFields(s.l, out);
            comparedFields(s.r, out);
            return;
        case 'not':
            comparedFields(s.e, out);
    }
};

// Every field a constraint compares (on a search index only equality-like ones, the word index narrows
// the rest) and the key a one-row lookup reads: each must lead an index of the read model.
export const indexedFields = (plans: QueryPlan[], searchIndex: boolean): string[] => {
    const fields: string[] = [];
    const add = (field: string) => {
        if (!fields.includes(field)) fields.push(field);
    };
    for (const plan of plans) {
        for (const constraint of plan.constraints) {
            const compared: { field: string; equality: boolean }[] = [];
            comparedFields(constraint.selector, compared);
            for (const c of compared) {
                if (!searchIndex || c.equality) add(c.field);
            }
        }
        if (plan.keyLookup !== null) add(plan.key);
    }

    return fields;
};
