// Query parameters (proposal 0008) and the search index (proposal 0009): the request parser, the
// German phone-book sort copy, the word rule and the search scoring. Free of store and framework.

import {
    both,
    candidates,
    counted,
    distinct,
    type Doc,
    everyWord,
    MAX_ROWS,
    page as pageOf,
    type RowReader,
} from './rows.ts';
import { inUtc, isDay } from './values.ts';

export type { Doc };
export type Params = Record<string, unknown>;

export type ParamSpec = {
    readonly name: string;
    readonly type: string;
    readonly items: string | null;
    readonly required: boolean;
    readonly default?: unknown;
    readonly minimum?: number;
    readonly maximum?: number;
    readonly enum?: unknown[];
    readonly maxLength?: number;
    readonly format?: 'date' | 'date-time';
};

/** A request that does not fit the query's parameters; the HTTP layer answers it with 400. */
export class QueryRefusal extends Error {
    constructor(message: string, readonly details: Record<string, unknown>) {
        super(message);
    }
}

const refuse = (query: string, parameter: string, message: string, errorCode = 'INVALID_PARAMETER') =>
    new QueryRefusal(message, { errorCode, query, parameter });

const convert = (query: string, spec: ParamSpec, type: string, raw: string): unknown => {
    switch (type) {
        case 'integer':
            // Only a page has no upper limit: one beyond the last is empty (0008 section 5).
            if (!/^-?(0|[1-9]\d*)$/.test(raw) || (spec.name !== 'page' && !Number.isSafeInteger(Number(raw)))) {
                throw refuse(query, spec.name, `${spec.name} must be an integer`);
            }
            return Number(raw) + 0;
        case 'number':
            if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?$/.test(raw) || !Number.isFinite(Number(raw))) {
                throw refuse(query, spec.name, `${spec.name} must be a number`);
            }
            return Number(raw) + 0; // -0 reads as 0
        case 'boolean':
            if (raw !== 'true' && raw !== 'false') throw refuse(query, spec.name, `${spec.name} must be true or false`);
            return raw === 'true';
        default: {
            if (spec.format === undefined) return raw.normalize('NFC');
            const value = spec.format === 'date' ? (isDay(raw) ? raw : null) : inUtc(raw);
            if (value === null) throw refuse(query, spec.name, `${spec.name} must be a ${spec.format}`);
            return value;
        }
    }
};

const check = (query: string, spec: ParamSpec, value: unknown): void => {
    if (typeof value === 'number') {
        if (spec.minimum !== undefined && value < spec.minimum) {
            throw refuse(query, spec.name, `${spec.name} must be at least ${spec.minimum}`);
        }
        if (spec.maximum !== undefined && value > spec.maximum) {
            throw refuse(query, spec.name, `${spec.name} must be at most ${spec.maximum}`);
        }
    }
    if (typeof value === 'string' && spec.maxLength !== undefined && [...value].length > spec.maxLength) {
        throw refuse(query, spec.name, `${spec.name} must be at most ${spec.maxLength} characters`);
    }
    if (spec.enum !== undefined && !spec.enum.includes(value)) {
        throw refuse(query, spec.name, `${spec.name} must be one of: ${spec.enum.join(' | ')}`);
    }
};

/** 0008 §5: a key that is not a parameter, a value of the wrong type or one that breaks its schema is refused. */
export const parseParams = (query: string, specs: ParamSpec[], raw: [name: string, value: string][]): Params => {
    const names = new Set(specs.map((s) => s.name));
    for (const key of raw.map(([name]) => name).sort()) {
        if (!names.has(key)) {
            throw refuse(query, key, `${key} is not a parameter of ${query}`, 'UNKNOWN_PARAMETER');
        }
    }
    const params: Params = {};
    for (const spec of specs) {
        const values = raw.filter(([name]) => name === spec.name).map(([, value]) => value);
        if (values.length === 0) {
            if (spec.default !== undefined) params[spec.name] = spec.default;
            else if (spec.required) throw refuse(query, spec.name, `${spec.name} is required`);
            continue;
        }
        if (spec.type === 'array') {
            const items = values.map((v) => convert(query, spec, spec.items ?? 'string', v));
            for (const item of items) check(query, spec, item);
            params[spec.name] = items;
            continue;
        }
        if (values.length > 1) throw refuse(query, spec.name, `${spec.name} takes one value`);
        params[spec.name] = convert(query, spec, spec.type, values[0]);
        check(query, spec, params[spec.name]);
    }

    return params;
};

// ---- text: the sort copy (0008 §4) and the words (0009 §2) -----------------------------

const UMLAUT_FIRST: Record<string, string> = { 'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'ß': 'ss' };
const UMLAUT_SECOND: Record<string, string> = { 'ä': 'a', 'ö': 'o', 'ü': 'u', 'ß': 'ss' };

const fold = (piece: string, table: Record<string, string>): string[] =>
    piece.replace(/[äöüß]/g, (c) => table[c]).normalize('NFD').replace(/\p{Mn}/gu, '')
        .split(/[^\p{L}\p{Nd}]+/u).filter((w) => w !== '');

// Pieces keep their combining marks, so a cut never falls between a letter and its accent.
const pieces = (text: string): string[] =>
    text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{Nd}\p{M}]+/u).filter((p) => p !== '');

/** Steps 1 to 4 of the sort copy: the words of a text. */
export const words = (text: string): string[] => pieces(text).flatMap((p) => fold(p, UMLAUT_FIRST));

/** The second spellings (0009 §2): only the words that had an ä, ö or ü. */
export const secondWords = (text: string): string[] =>
    pieces(text).filter((p) => /[äöü]/.test(p)).flatMap((p) => fold(p, UMLAUT_SECOND));

const padNumbers = (word: string): string =>
    word.replace(/\p{Nd}+/gu, (run) => {
        const digits = run.replace(/^0+/, '') || '0';
        let out = '';
        for (let i = 0; i < digits.length; i += 99) {
            const part = digits.slice(i, i + 99);
            out += String(part.length).padStart(2, '0') + part;
        }
        return out;
    });

/** 0008 §4: the German phone-book sort copy (DIN 5007 variant 2) of a text. */
export const sortCopy = (text: string): string => words(text).map(padNumbers).join(' ');

const encoder = new TextEncoder();

// Folding a text is the costly part of an order; the same names come back on every read.
export const FOLDED_LIMIT = 50_000;
const folded = new Map<string, Uint8Array>();
const sortBytes = (text: string): Uint8Array => {
    let bytes = folded.get(text);
    if (bytes === undefined) {
        if (folded.size >= FOLDED_LIMIT) folded.clear();
        bytes = encoder.encode(sortCopy(text));
        folded.set(text, bytes);
    }
    return bytes;
};

const compareArrays = (x: Uint8Array, y: Uint8Array): number => {
    const n = Math.min(x.length, y.length);
    for (let i = 0; i < n; i++) {
        if (x[i] !== y[i]) return x[i] - y[i];
    }
    return x.length - y.length;
};

/** Byte order of the UTF-8 form, which JS string comparison (UTF-16 units) does not give. */
export const compareBytes = (a: string, b: string): number => compareArrays(encoder.encode(a), encoder.encode(b));

// ---- the order --------------------------------------------------------------------------

export type SortKey = {
    readonly field: string;
    readonly desc: boolean;
    readonly kind: 'text' | 'bytes' | 'number' | 'relevance' | 'distance';
};

/** A MongoDB sort document for 0008: the sort copy, then the field's bytes, then the key. */
export const mongoSort = (keys: SortKey[], key: string): [string, 1 | -1][] => {
    const out: [string, 1 | -1][] = [];
    for (const k of keys) {
        const dir = k.desc ? -1 : 1;
        if (k.kind === 'text') out.push(['_sort.' + k.field, dir]);
        out.push([k.field, dir]);
    }
    if (!keys.some((k) => k.field === key && !k.desc)) out.push([key, 1]);

    return out;
};

// ---- the search index (0009) --------------------------------------------------------------

export type SearchField = {
    readonly name: string;
    readonly weight: number;
    readonly list: boolean;
};

export type SearchConfig = {
    readonly fields: SearchField[];
    readonly prefix: number | null;
    readonly typos: [number, number] | null;
    readonly second: boolean;
    readonly synonyms: [string, string[]][];
    readonly stemming: boolean;
    readonly branchFields: string[] | null;
    readonly geo: [string, string] | null;
    readonly facets: string[];
};

const SUFFIXES = ['ern', 'em', 'en', 'er', 'es', 'e', 's', 'n'];

// The light stemmer of 0009 §1: cuts the longest suffix that keeps ue/ae/oe whole, only when at
// least 5 characters remain; a shorter suffix is never tried for length.
export const stem = (word: string): string => {
    for (const suffix of SUFFIXES) {
        if (!word.endsWith(suffix)) continue;
        const rest = word.slice(0, word.length - suffix.length);
        if (suffix.startsWith('e') && /[aou]$/.test(rest)) continue;
        return [...rest].length >= 5 ? rest : word;
    }
    return word;
};

const textOf = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((v) => String(v ?? '')) : value == null ? [] : [String(value)];

const unique = (list: string[]): string[] => [...new Set(list)];

/** The values a facet counts (0009 E4): a string, or the strings of a list. Anything else is not a value. */
export const facetValues = (value: unknown): string[] =>
    unique((Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === 'string'));

/** The hidden fields the projector stores next to a row: sort copies and words per search field. */
export const reindex = (doc: Doc, sortFields: string[], search: SearchConfig | null): Doc => {
    const hidden: Doc = {};
    if (sortFields.length > 0) {
        hidden._sort = Object.fromEntries(sortFields.map((f) => [f, sortCopy(String(doc[f] ?? ''))]));
    }
    if (search !== null) {
        const st = (w: string) => search.stemming ? stem(w) : w;
        hidden._words = {};
        hidden._second = {};
        for (const field of search.fields) {
            const texts = textOf(doc[field.name]);
            hidden._words[field.name] = unique(texts.flatMap(words).map(st));
            hidden._second[field.name] = search.second ? unique(texts.flatMap(secondWords).map(st)) : [];
        }
    }

    return hidden;
};

/** Optimal string alignment distance, cut off above `max`. */
export const osaDistance = (a: string, b: string, max: number): number => {
    const s = [...a];
    const t = [...b];
    if (Math.abs(s.length - t.length) > max) return max + 1;
    // Three rolling rows instead of the whole matrix; a row whose best cell is past max ends it.
    let before = new Array<number>(t.length + 1).fill(0);
    let previous = Array.from({ length: t.length + 1 }, (_, j) => j);
    let current = new Array<number>(t.length + 1).fill(0);
    for (let i = 1; i <= s.length; i++) {
        current[0] = i;
        let best = i;
        for (let j = 1; j <= t.length; j++) {
            const cost = s[i - 1] === t[j - 1] ? 0 : 1;
            let d = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
            if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) d = Math.min(d, before[j - 2] + 1);
            current[j] = d;
            if (d < best) best = d;
        }
        if (best > max) return max + 1;
        [before, previous, current] = [previous, current, before];
    }
    return Math.min(previous[t.length], max + 1);
};

/** The factor of a match of a query word on a stored word: 1 exact, 1/2 prefix, 1/4 typo, 0 none. */
export const matchFactor = (cfg: SearchConfig, query: string, stored: string): number => {
    if (query === stored) return 1;
    const length = [...query].length;
    if (cfg.prefix !== null && length >= cfg.prefix && stored.startsWith(query)) return 0.5;
    if (cfg.typos !== null && length >= cfg.typos[0]) {
        const max = length >= cfg.typos[1] ? 2 : 1;
        if (osaDistance(query, stored, max) <= max) return 0.25;
    }
    return 0;
};

interface QueryWord {
    word: string;
    synonyms: string[];
    factor: number;
}

// A factor depends only on the config, the query word and the stored word, and both kinds of words recur.
export const FACTOR_LIMIT = 200_000;
const factorCache = new WeakMap<SearchConfig, { size: number; byWord: Map<string, Map<string, number>> }>();

/** The factor a stored word earns for a query word: 1 for a synonym, else `matchFactor`. */
export const wordFactor = (cfg: SearchConfig, qw: QueryWord, stored: string): number => {
    let cache = factorCache.get(cfg);
    if (cache === undefined || cache.size >= FACTOR_LIMIT) {
        cache = { size: 0, byWord: new Map() };
        factorCache.set(cfg, cache);
    }
    const key = qw.word + '\u0000' + qw.synonyms.join('\u0000');
    let known = cache.byWord.get(key);
    if (known === undefined) {
        known = new Map();
        cache.byWord.set(key, known);
    }
    let f = known.get(stored);
    if (f === undefined) {
        f = qw.synonyms.includes(stored) ? 1 : matchFactor(cfg, qw.word, stored);
        known.set(stored, f);
        cache.size++;
    }
    return f;
};

/** The visitor's words, each once, after stemming, synonyms and prefix cutting (0009 §1-§3). */
export const queryWords = (
    cfg: SearchConfig,
    q: string,
    vocabulary: { all: Set<string>; branch: Set<string> } | null,
): QueryWord[] => {
    const st = (w: string) => cfg.stemming ? stem(w) : w;
    const synonyms = new Map<string, Set<string>>();
    for (const [a, others] of cfg.synonyms) {
        const left = words(a).map(st)[0];
        for (const other of others) {
            const right = words(other).map(st)[0];
            if (left === undefined || right === undefined) continue;
            synonyms.set(left, (synonyms.get(left) ?? new Set()).add(right));
            synonyms.set(right, (synonyms.get(right) ?? new Set()).add(left));
        }
    }
    return unique(words(q).map(st)).map((word) => {
        let factor = 1;
        let target = word;
        if (cfg.branchFields !== null && vocabulary !== null && !vocabulary.all.has(word)) {
            for (const prefix of ['be', 'ge', 'ver', 'zer', 'ent', 'er', 'miss']) {
                const rest = word.slice(prefix.length);
                if (word.startsWith(prefix) && vocabulary.branch.has(rest)) {
                    target = rest;
                    factor = 0.5;
                    break;
                }
            }
        }
        return { word: target, synonyms: [...(synonyms.get(target) ?? [])], factor };
    });
};

/** Haversine distance in whole meters, a half rounding up (0009 §6). */
export const distanceM = (lat1: number, lng1: number, lat2: number, lng2: number): number => {
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLng = (lng2 - lng1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
    return Math.floor(2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, a))) + 0.5);
};

/** `near` as a point, or a refusal (0009 §6). */
export const parseNear = (query: string, raw: string): [number, number] => {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(raw);
    if (m === null) throw refuse(query, 'near', 'near must be a point <lat>,<lng>');
    const lat = Number(m[1]);
    const lng = Number(m[2]);
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw refuse(query, 'near', 'near must lie within latitude -90 to 90 and longitude -180 to 180');
    }
    return [lat, lng];
};

/** Farther than any point on earth: a row without one comes after all others. */
const NO_POINT_M = 1e9;

/** How far the row lies from the point; null when the row has none, since one of its two fields is missing or null. */
const distanceOf = (doc: Doc, [latField, lngField]: [string, string], [lat, lng]: [number, number]): number | null =>
    typeof doc[latField] === 'number' && typeof doc[lngField] === 'number'
        ? distanceM(lat, lng, doc[latField], doc[lngField])
        : null;

interface Scored {
    doc: Doc;
    score: number;
    matchedIn: string[];
    distance: number | null;
}

/** Scores one row against the query words; null when a word matches in no search field. */
export const scoreRow = (
    cfg: SearchConfig,
    doc: Doc,
    qwords: QueryWord[],
): Omit<Scored, 'distance'> | null => {
    const factorOf = (qw: QueryWord, w: string) => wordFactor(cfg, qw, w);
    const matched = new Set<string>();
    let score = 0;
    for (const qw of qwords) {
        let best = 0;
        for (const field of cfg.fields) {
            const first: string[] = doc._words?.[field.name] ?? [];
            const second: string[] = doc._second?.[field.name] ?? [];
            let here = 0;
            for (const w of first) {
                here = Math.max(here, factorOf(qw, w));
            }
            for (const w of second) {
                here = Math.max(here, factorOf(qw, w) / 2);
            }
            if (here > 0) matched.add(field.name);
            best = Math.max(best, here * field.weight * qw.factor);
        }
        if (best === 0) return null;
        score += best;
    }
    return { doc, score, matchedIn: cfg.fields.map((f) => f.name).filter((f) => matched.has(f)) };
};

export type SearchAnswer = {
    readonly items: Doc[];
    readonly total: number;
    readonly facets?: Record<string, { value: string; count: number }[]>;
    readonly hits?: Record<string, unknown>[];
};

// The whole 0009 answer. `facetRows` holds, per facet, the rows every constraint admits except
// the one on the facet's own field (a facet ignores its own filter).
export const search = (
    cfg: SearchConfig,
    query: string,
    params: Params,
    rows: Doc[],
    facetRows: Record<string, Doc[]>,
    sortKeys: SortKey[],
    key: string,
    vocabulary: { all: Set<string>; branch: Set<string> } | null,
): SearchAnswer => {
    const q = typeof params.q === 'string' ? params.q : '';
    const blank = q.trim() === '';
    const qwords = blank ? [] : queryWords(cfg, q, vocabulary);
    const nearRaw = typeof params.near === 'string' ? params.near : null;
    if (sortKeys.some((k) => k.kind === 'distance') && nearRaw === null) {
        throw refuse(query, 'near', 'sort by distance needs near');
    }
    const near = nearRaw === null ? null : parseNear(query, nearRaw);

    const admit = (list: Doc[]): Omit<Scored, 'distance'>[] => {
        if (blank) return list.map((doc) => ({ doc, score: 0, matchedIn: [] }));
        if (qwords.length === 0) return [];
        return list.map((doc) => scoreRow(cfg, doc, qwords)).filter((s) => s !== null);
    };
    const admitted = admit(rows);

    const scored: Scored[] = admitted.map((s) => ({
        ...s,
        distance: near !== null && cfg.geo !== null ? distanceOf(s.doc, cfg.geo, near) : null,
    }));
    const valueKey = (v: unknown) => ({ v, bytes: typeof v === 'number' ? null : encoder.encode(String(v ?? '')) });
    const compareKeys = (a: ReturnType<typeof valueKey>, b: ReturnType<typeof valueKey>): number =>
        typeof a.v === 'number' && typeof b.v === 'number'
            ? a.v - b.v
            : compareArrays(a.bytes ?? encoder.encode(String(a.v)), b.bytes ?? encoder.encode(String(b.v)));
    // Every key of a row is worked out once before the sort, not on each comparison.
    const decorated = scored.map((s) => ({
        s,
        keys: sortKeys.map((k) =>
            k.kind === 'text'
                ? [sortBytes(String(s.doc[k.field] ?? '')), encoder.encode(String(s.doc[k.field] ?? ''))] as const
                : k.kind === 'relevance' || k.kind === 'distance'
                ? null
                : valueKey(s.doc[k.field])
        ),
        own: valueKey(s.doc[key]),
    }));
    decorated.sort((a, b) => {
        for (let i = 0; i < sortKeys.length; i++) {
            const k = sortKeys[i];
            let c = 0;
            if (k.kind === 'relevance') c = b.s.score - a.s.score;
            else if (k.kind === 'distance') c = (a.s.distance ?? NO_POINT_M) - (b.s.distance ?? NO_POINT_M);
            else if (k.kind === 'text') {
                const x = a.keys[i] as readonly [Uint8Array, Uint8Array];
                const y = b.keys[i] as readonly [Uint8Array, Uint8Array];
                c = compareArrays(x[0], y[0]) || compareArrays(x[1], y[1]);
            } else {
                c = compareKeys(a.keys[i] as ReturnType<typeof valueKey>, b.keys[i] as ReturnType<typeof valueKey>);
            }
            if (c !== 0) return k.desc ? -c : c;
        }
        return compareKeys(a.own, b.own);
    });
    decorated.forEach((d, i) => (scored[i] = d.s));

    const page = Number(params.page ?? 1);
    const size = Number(params.pageSize ?? 50);
    const slice = scored.slice((page - 1) * size, page * size);
    const facetCountsOf = (facet: string): { value: string; count: number }[] => {
        const counts = new Map<string, number>();
        const list = facetRows[facet] ?? [];
        for (const s of list === rows ? admitted : admit(list)) {
            for (const value of facetValues(s.doc[facet])) counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        return [...counts.entries()]
            .sort((a, b) => b[1] - a[1] || compareBytes(a[0], b[0]))
            .map(([value, count]) => ({ value, count }));
    };
    const facetsOut = cfg.facets.length > 0
        ? Object.fromEntries(cfg.facets.map((f) => [f, facetCountsOf(f)]))
        : undefined;
    const hitsOut = (qwords.length > 0 || near !== null)
        ? slice.map((s) =>
            s.distance !== null ? { matchedIn: s.matchedIn, distance: s.distance } : { matchedIn: s.matchedIn }
        )
        : undefined;

    return {
        items: slice.map((s) => s.doc),
        total: scored.length,
        ...(facetsOut !== undefined ? { facets: facetsOut } : {}),
        ...(hitsOut !== undefined ? { hits: hitsOut } : {}),
    };
};

// ---- constraints (0008 §2) as MongoDB filters -------------------------------------------

export type Constraint = {
    readonly name: string;
    readonly params: string[];
    readonly fields: string[];
    readonly filter: (p: Params) => Doc;
};

/** What a comparison of a parameter with a literal leaves: every row, or none (0008 §2). */
export const given = (holds: boolean): Doc => holds ? {} : { _id: { $exists: false } };

/** The filter of every applied constraint: all its parameters present, and not on `exceptField`. */
export const mongoFilter = (constraints: Constraint[], p: Params, exceptField: string | null = null): Doc => {
    const parts = constraints
        .filter((c) => c.params.every((name) => p[name] !== undefined))
        .filter((c) => exceptField === null || !c.fields.includes(exceptField))
        .map((c) => c.filter(p));

    return parts.length === 0 ? {} : parts.length === 1 ? parts[0] : { $and: parts };
};

/** The corpus words for prefix cutting: every stored word, and the words of the branch fields. */
export const vocabularyOf = (
    cfg: SearchConfig,
    stored: unknown[],
    branchTexts: unknown[],
): { all: Set<string>; branch: Set<string> } => ({
    all: new Set(stored.map((w) => String(w))),
    branch: new Set(branchTexts.flatMap((t) => words(String(t ?? ''))).map((w) => cfg.stemming ? stem(w) : w)),
});

// ---- narrowing the candidates inside the store (0009) -----------------------------------

/** The part of a MongoDB collection a search reads: the M13 reader. */
export type SearchCollection = RowReader;

// ---- the vocabulary of a search index (0009) ---------------------------------------------

/** The words the rows of a search index hold, one document per word, beside one version document. */
export interface VocabularyCollection {
    collectionName: string;
    find(filter: Doc, options?: { projection?: Doc }): { toArray(): Promise<Doc[]> };
    findOne(filter: Doc): Promise<Doc | null>;
    bulkWrite(operations: Doc[], options?: { ordered?: boolean }): Promise<{ upsertedCount?: number }>;
    updateOne(filter: Doc, update: Doc, options?: { upsert?: boolean }): Promise<{ matchedCount?: number }>;
    deleteOne(filter: Doc): Promise<{ deletedCount?: number }>;
}

// A word is a string, so the version document can never be taken for one.
const VERSION_ID = 0;
const WORD_DOCS = { _id: { $type: 'string' } };

/** What the writing isolate remembers of one vocabulary between a row write and its settled words. */
interface VocabularyState {
    /** Per row whose write is not settled yet: the words it gave up. A failed attempt leaves its entry. */
    open: Map<string, Set<string>>;
    /** The word set changed, or may have, since the version last moved. */
    changed: boolean;
}

const vocabularyStates = new Map<string, VocabularyState>();

const stateOf = (vocabulary: VocabularyCollection): VocabularyState => {
    let state = vocabularyStates.get(vocabulary.collectionName);
    if (state === undefined) {
        state = { open: new Map(), changed: false };
        vocabularyStates.set(vocabulary.collectionName, state);
    }
    return state;
};

const storedWordsOf = (hidden: Doc | null): Set<string> => {
    const out = new Set<string>();
    for (const part of [hidden?._words, hidden?._second]) {
        for (const list of Object.values((part ?? {}) as Record<string, unknown[]>)) {
            for (const word of list ?? []) out.add(String(word));
        }
    }
    return out;
};

/** The row fields that carry stored words; second spellings only where the index keeps them. */
const wordPaths = (cfg: SearchConfig): string[] =>
    cfg.fields.flatMap((f) => cfg.second ? ['_words.' + f.name, '_second.' + f.name] : ['_words.' + f.name]);

/** Moves the version after a change of the word set, so every reader drops its copy. */
const announce = async (vocabulary: VocabularyCollection): Promise<void> => {
    const state = stateOf(vocabulary);
    if (!state.changed) return;
    state.changed = false;
    try {
        await vocabulary.updateOne(
            { _id: VERSION_ID },
            { $inc: { version: 1 }, $unset: { unannounced: '' } },
            { upsert: true },
        );
    } catch (error) {
        state.changed = true;
        throw error;
    }
};

// Called by the lane that just wrote the row holding the words; it also clears the mark of a drop
// in flight, which then finds its mark gone and keeps the word.
const addWords = async (vocabulary: VocabularyCollection, words: string[]): Promise<void> => {
    if (words.length === 0) return;
    const state = stateOf(vocabulary);
    let added: number | undefined;
    try {
        added = (await vocabulary.bulkWrite(
            [
                ...words.map((word) => ({
                    updateOne: { filter: { _id: word }, update: { $unset: { leaving: '' } }, upsert: true },
                })),
                // A worker that dies before it announces leaves this mark for the next boot.
                {
                    updateOne: { filter: { _id: VERSION_ID }, update: { $set: { unannounced: true } }, upsert: true },
                },
            ],
            { ordered: false },
        )).upsertedCount;
    } finally {
        // An answer that never came may have added words all the same.
        if (added !== 0) state.changed = true;
    }
};

/** Drops a word no row holds any more. A row that takes the word in between clears the mark and keeps it. */
const dropWord = async (
    rows: SearchCollection,
    vocabulary: VocabularyCollection,
    cfg: SearchConfig,
    word: string,
): Promise<void> => {
    const held = async () =>
        (await rows.find({ $or: wordPaths(cfg).map((path) => ({ [path]: word })) }, {
            projection: { _id: 1 },
            limit: 1,
        }).toArray()).length > 0;
    if (await held()) return;
    const mark = crypto.randomUUID();
    const marked = await vocabulary.updateOne({ _id: word }, { $set: { leaving: mark } });
    if (marked.matchedCount === 0 || await held()) return;
    const state = stateOf(vocabulary);
    let dropped: number | undefined;
    try {
        dropped = (await vocabulary.deleteOne({ _id: word, leaving: mark })).deletedCount;
    } finally {
        if (dropped !== 0) state.changed = true;
    }
};

// Every drop runs to its end before a failure is told, so a retry never meets one still in flight.
const dropWords = async (
    rows: SearchCollection,
    vocabulary: VocabularyCollection,
    cfg: SearchConfig,
    words: string[],
): Promise<void> => {
    const drops = await Promise.allSettled(words.map((word) => dropWord(rows, vocabulary, cfg, word)));
    const failed = drops.find((drop) => drop.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
};

/**
 * One write of a row's stored words: `before` is its hidden fields (null without a row), `write` changes the row in
 * one step and `stored` reads the row back. The vocabulary gains and loses words by what the row then holds.
 */
export const writeWords = async (
    rows: SearchCollection,
    vocabulary: VocabularyCollection,
    cfg: SearchConfig,
    rowKey: string,
    before: Doc | null,
    write: () => Promise<unknown>,
    stored: () => Promise<Doc | null>,
): Promise<void> => {
    const state = stateOf(vocabulary);
    const old = storedWordsOf(before);
    // An entry still open is a failed attempt: its write may have landed, so every word settles again.
    const retried = state.open.get(rowKey);
    const lost = new Set([...(retried ?? []), ...old]);
    state.open.set(rowKey, lost);
    await write();
    // A write the position guard refused leaves the row as it was, so the words come from the row, not the event.
    const now = storedWordsOf(await stored());
    await addWords(vocabulary, [...now].filter((word) => retried !== undefined || !old.has(word)));
    await dropWords(rows, vocabulary, cfg, [...lost].filter((word) => !now.has(word)));
    state.open.delete(rowKey);
    await announce(vocabulary);
};

/** Makes the vocabulary equal to the words the rows hold; run at start, before the projections write. */
export const reconcileWords = async (
    rows: SearchCollection,
    vocabulary: VocabularyCollection,
    cfg: SearchConfig,
): Promise<void> => {
    const held = await everyWord(rows, wordPaths(cfg));
    const known = (await vocabulary.find(WORD_DOCS, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id));
    const kept = new Set(known);
    const missing = [...held].filter((word) => !kept.has(word));
    for (let i = 0; i < missing.length; i += 1000) await addWords(vocabulary, missing.slice(i, i + 1000));
    const stale = known.filter((word) => !held.has(word));
    for (let i = 0; i < stale.length; i += 16) await dropWords(rows, vocabulary, cfg, stale.slice(i, i + 16));
    if ((await vocabulary.findOne({ _id: VERSION_ID }))?.unannounced === true) stateOf(vocabulary).changed = true;
    await announce(vocabulary);
};

const cachedWords = new Map<string, { version: number; words: string[] }>();

// The version is read before the words: a change after that read moves it again, so a copy is never kept too long.
const vocabularyWords = async (vocabulary: VocabularyCollection): Promise<string[]> => {
    const version = Number((await vocabulary.findOne({ _id: VERSION_ID }))?.version ?? 0);
    const hit = cachedWords.get(vocabulary.collectionName);
    if (hit !== undefined && hit.version === version) return hit.words;
    const words = (await vocabulary.find(WORD_DOCS, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id));
    cachedWords.set(vocabulary.collectionName, { version, words });
    return words;
};

// Per query word the stored words it matches, as $in on the word fields: a row passes exactly
// when `scoreRow` admits it. Null when no row can match.
/** Per query word the stored words that earn it anything; null when one of them earns nothing. */
export const wordHits = (cfg: SearchConfig, qwords: QueryWord[], vocabulary: Iterable<string>): string[][] | null => {
    if (qwords.length === 0) return null;
    const stored = [...new Set(vocabulary)];
    const out: string[][] = [];
    for (const qw of qwords) {
        const hits = stored.filter((w) => wordFactor(cfg, qw, w) > 0);
        if (hits.length === 0) return null;
        out.push(hits);
    }
    return out;
};

const filterOfHits = (cfg: SearchConfig, hits: string[][]): Doc => {
    const parts = hits.map((list) => ({
        $or: cfg.fields.flatMap((f) => [{ ['_words.' + f.name]: { $in: list } }, {
            ['_second.' + f.name]: { $in: list },
        }]),
    }));
    return parts.length === 1 ? parts[0] : { $and: parts };
};

export const wordFilter = (cfg: SearchConfig, qwords: QueryWord[], vocabulary: Iterable<string>): Doc | null => {
    const hits = wordHits(cfg, qwords, vocabulary);
    return hits === null ? null : filterOfHits(cfg, hits);
};

// Only the stored words that earn a query word anything leave the store; the others score 0 anyway.
const wordsProjection = (cfg: SearchConfig, hits: string[][]): Doc => {
    const wanted = [...new Set(hits.flat())];
    const kept = (path: string) => ({
        $filter: { input: { $ifNull: ['$' + path, []] }, cond: { $in: ['$$this', wanted] } },
    });
    return {
        _words: Object.fromEntries(cfg.fields.map((f) => [f.name, kept('_words.' + f.name)])),
        _second: Object.fromEntries(cfg.fields.map((f) => [f.name, kept('_second.' + f.name)])),
    };
};

// The store's form of `facetValues`: only a string is a facet value.
const isText = (value: unknown): Doc => ({ $eq: [{ $type: value }, 'string'] });

/** Per facet value the rows the filter admits, counted in the store; each row counts a value once. */
const facetCounts = async (
    collection: SearchCollection,
    facet: string,
    filter: Doc,
): Promise<{ value: string; count: number }[]> => {
    const field = '$' + facet;
    const groups = await collection.aggregate([
        { $match: filter },
        {
            $project: {
                _id: 0,
                v: {
                    $cond: [
                        { $isArray: field },
                        { $setUnion: [{ $filter: { input: field, cond: isText('$$this') } }] },
                        { $cond: [isText(field), [field], []] },
                    ],
                },
            },
        },
        { $unwind: '$v' },
        { $group: { _id: '$v', count: { $sum: 1 } } },
    ]).toArray();

    return groups
        .map((g) => ({ value: String(g._id), count: Number(g.count) }))
        .sort((a, b) => b.count - a.count || compareBytes(a.value, b.value));
};

/** Up to this many ranked rows are read as one list. */
const ONE_LIST_ROWS = 10_000;

/** The whole 0009 query against a collection: only the rows that can match leave the store. */
export const run = async (
    collection: SearchCollection,
    cfg: SearchConfig,
    query: string,
    params: Params,
    constraints: Constraint[],
    sortKeys: SortKey[],
    key: string,
    wordStore: VocabularyCollection | null = null,
): Promise<SearchAnswer> => {
    const q = typeof params.q === 'string' ? params.q : '';
    const blank = q.trim() === '';
    const nearRaw = typeof params.near === 'string' ? params.near : null;
    // Refused before the store is asked anything.
    if (sortKeys.some((k) => k.kind === 'distance') && nearRaw === null) {
        throw refuse(query, 'near', 'sort by distance needs near');
    }
    if (nearRaw !== null) parseNear(query, nearRaw);
    const filter = mongoFilter(constraints, params);
    const whole = { _id: 0, _sort: 0 };
    const facets = () =>
        Promise.all(cfg.facets.map((f) => facetCounts(collection, f, mongoFilter(constraints, params, f))));

    if (blank && nearRaw === null) {
        // No words and no distance: every admitted row scores alike, so the store orders, pages and counts.
        const page = Number(params.page ?? 1);
        const size = Number(params.pageSize ?? 50);
        const order = mongoSort(sortKeys.filter((k) => k.kind !== 'relevance'), key);
        const [rows, counts] = await Promise.all([
            pageOf(collection, filter, order, size, (page - 1) * size, whole),
            facets(),
        ]);
        const facetsOut = cfg.facets.length > 0
            ? Object.fromEntries(cfg.facets.map((f, i) => [f, counts[i]]))
            : undefined;
        return { items: rows.items, total: rows.total, ...(facetsOut !== undefined ? { facets: facetsOut } : {}) };
    }

    // The page's rows are read whole after scoring. A row that is gone by then, or that `admits` (the filter
    // and the words it was scored under) no longer lets in, leaves the page with its hit; total and facets stay.
    const wholePage = async (answer: SearchAnswer, admits: Doc): Promise<SearchAnswer> => {
        if (answer.items.length === 0) return answer;
        const keys = answer.items.map((doc) => doc[key]);
        const found = await collection.find(both({ [key]: { $in: keys } }, admits), { projection: whole }).toArray();
        const byKey = new Map(found.map((doc) => [String(doc[key]), doc]));
        const items = answer.items.map((doc) => byKey.get(String(doc[key])));
        const hitsOut = answer.hits !== undefined ? answer.hits.filter((_, i) => items[i] !== undefined) : undefined;
        return {
            ...answer,
            items: items.filter((doc) => doc !== undefined),
            ...(hitsOut !== undefined ? { hits: hitsOut } : {}),
        };
    };
    type Counts = Awaited<ReturnType<typeof facets>>;
    const withFacets = (answer: SearchAnswer, counts: Counts): SearchAnswer =>
        cfg.facets.length === 0
            ? answer
            : { ...answer, facets: Object.fromEntries(cfg.facets.map((f, i) => [f, counts[i]])) };

    const leading = sortKeys.find((k) => k.kind !== 'relevance');
    if (blank && nearRaw !== null && cfg.geo !== null && leading?.kind === 'distance' && !leading.desc) {
        // The store ranks by a distance within a meter of ours; every row that can reach the page is ranked here.
        const [lat, lng] = parseNear(query, nearRaw);
        const [latField, lngField] = cfg.geo;
        const reachIndex = Math.min(MAX_ROWS, Number(params.page ?? 1) * Number(params.pageSize ?? 50));
        const isPoint = { $and: [{ $isNumber: '$' + latField }, { $isNumber: '$' + lngField }] };
        // The store sorts null first, so a row without a point gets a number.
        const reach = { $cond: [isPoint, approxDistance(lat, lng, latField, lngField), NO_POINT_M] };
        const slimNear: Doc = { _id: 0, [key]: 1, [latField]: 1, [lngField]: 1, _reach: 1 };
        for (const k of sortKeys) if (k.kind !== 'relevance' && k.kind !== 'distance') slimNear[k.field] = 1;
        const nearest = async (limit: number): Promise<{ ranked: Doc[]; total: number }> => {
            const measured = [{ $match: filter }, { $addFields: { _reach: reach } }];
            const read = limit > ONE_LIST_ROWS ? null : await counted(collection, measured.slice(0, 1), [
                ...measured.slice(1),
                { $sort: { _reach: 1 } },
                { $limit: limit },
                { $project: slimNear },
            ]);
            if (read !== null) return { ranked: read.items, total: read.total };
            // Every row carries the count, since the store cannot hold a list of this length at once.
            const count = { $count: {}, window: { documents: ['unbounded', 'unbounded'] } };
            const ranked = await collection.aggregate([
                ...measured,
                { $project: slimNear },
                { $setWindowFields: { sortBy: { _reach: 1 }, output: { _total: count } } },
                { $limit: limit },
            ]).toArray();
            return { ranked, total: Number(ranked[0]?._total ?? 0) };
        };
        const ranking = async (): Promise<{ near: Doc[]; total: number }> => {
            for (let limit = reachIndex + 32;; limit *= 2) {
                // The ranked rows and the count from one read, so a row projected meanwhile is in both or neither.
                const { ranked, total } = await nearest(limit);
                const cut = ranked.length >= reachIndex ? Number(ranked[reachIndex - 1]._reach) + 2 : Infinity;
                if (ranked.length < limit || Number(ranked[ranked.length - 1]._reach) > cut) {
                    return { near: ranked.filter((r) => r._reach <= cut), total };
                }
            }
        };
        const [{ near, total }, counts] = await Promise.all([ranking(), facets()]);
        const answer = withFacets(search(cfg, query, params, near, {}, sortKeys, key, null), counts);

        return wholePage({ ...answer, total }, filter);
    }

    let vocabulary: { all: Set<string>; branch: Set<string> } | null = null;
    let hits: string[][] | null = null;
    if (!blank) {
        const [stored, branchTexts] = await Promise.all([
            wordStore !== null
                ? vocabularyWords(wordStore)
                : everyWord(collection, wordPaths(cfg)).then((words) => [...words]),
            Promise.all((cfg.branchFields ?? []).map((f) => distinct(collection, f))).then((lists) => lists.flat()),
        ]);
        const known = vocabularyOf(cfg, stored, branchTexts);
        if (cfg.branchFields !== null) vocabulary = known;
        hits = wordHits(cfg, queryWords(cfg, q, vocabulary), known.all);
        if (hits === null) {
            return search(
                cfg,
                query,
                params,
                [],
                Object.fromEntries(cfg.facets.map((f) => [f, []])),
                sortKeys,
                key,
                vocabulary,
            );
        }
    }
    const words = hits === null ? {} : filterOfHits(cfg, hits);
    const wordFields = hits === null ? {} : wordsProjection(cfg, hits);

    // The candidates carry only what scoring, order and facets read; the page's rows come whole afterwards.
    const slim: Doc = { _id: 0, [key]: 1, ...wordFields };
    for (const k of sortKeys) if (k.kind !== 'relevance' && k.kind !== 'distance') slim[k.field] = 1;
    if (nearRaw !== null && cfg.geo !== null) cfg.geo.forEach((f) => (slim[f] = 1));
    if (!blank) cfg.facets.forEach((f) => (slim[f] = 1));

    const facetDocs = (facet: string): Promise<Doc[]> | null => {
        const own = mongoFilter(constraints, params, facet);
        return JSON.stringify(own) === JSON.stringify(filter)
            ? null
            : candidates(collection, words, own, { _id: 0, [facet]: 1, ...wordFields });
    };
    const [rows, facetLists, counts] = await Promise.all([
        candidates(collection, words, filter, slim),
        Promise.all(blank ? [] : cfg.facets.map(facetDocs)),
        blank ? facets() : [],
    ]);
    const facetRows: Record<string, Doc[]> = blank
        ? {}
        : Object.fromEntries(cfg.facets.map((f, i) => [f, facetLists[i] ?? rows]));
    const answer = search(cfg, query, params, rows, facetRows, sortKeys, key, vocabulary);

    return wholePage(blank ? withFacets(answer, counts) : answer, both(words, filter));
};

/** The haversine distance in meters as a store expression, unrounded, for ranking candidates only. */
const approxDistance = (lat: number, lng: number, latField: string, lngField: string): Doc => {
    const rad = Math.PI / 180;
    const half = (field: string, at: number) => ({
        $sin: { $divide: [{ $multiply: [{ $subtract: ['$' + field, at] }, rad] }, 2] },
    });
    const a = {
        $add: [
            { $pow: [half(latField, lat), 2] },
            {
                $multiply: [
                    Math.cos(lat * rad),
                    { $cos: { $multiply: ['$' + latField, rad] } },
                    { $pow: [half(lngField, lng), 2] },
                ],
            },
        ],
    };
    return { $multiply: [2 * 6371000, { $asin: { $sqrt: { $min: [1, a] } } }] };
};
