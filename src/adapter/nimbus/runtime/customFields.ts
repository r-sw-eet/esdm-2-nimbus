// Custom fields of 0003 section 8 on the read side: the erasable index `cf_<read model>`, fed only from the chains in
// `personal_events` (R15-40, R15-42), and the query parameters `cf.<name>`, `sort=cf.<name>`, `q` and facets over it.

import { InvalidInputException } from '@nimbus-cqrs/core';
import { invalidParameter } from './errors.ts';
import { customValue, listOf, personalSql, readRecordChains, rowsOf, type Sql } from './personal.ts';
import {
    compareBytes,
    type Constraint,
    type Doc,
    facetValues,
    mongoFilter,
    type Params,
    search,
    type SearchAnswer,
    type SearchConfig,
    secondWords,
    sortCopy,
    type SortKey,
    stem,
    words,
} from './query.ts';
import type { RowReader } from './rows.ts';
import { inUtc, isDay } from './values.ts';

/** One custom field definition of a tenant (0003 section 8); the options of 0017 that the reads use. */
export interface CustomFieldDefinition {
    readonly name: string;
    readonly type: string;
    readonly filter?: boolean;
    readonly sort?: boolean;
    /** The weight of the field's words for `q`; off when false or missing. */
    readonly search?: number | boolean | null;
    readonly facet?: boolean;
    readonly options?: readonly { readonly value: string }[];
    readonly many?: boolean;
}

export type DefinitionSource = (tenant: string | null, record: string) => Promise<CustomFieldDefinition[]>;

let source: DefinitionSource = () => Promise.resolve([]);

/** Where the definitions of a tenant come from; until one is given, every custom field is unknown. */
export const useCustomFieldDefinitions = (next: DefinitionSource): void => {
    source = next;
};

/** Which index a read model has, the record document its fields extend, and the column of the record id. */
export interface CustomSpec {
    readonly table: string;
    readonly record: string;
    readonly key: string;
}

// ---- the index -----------------------------------------------------------------------------

const ready = new Set<string>();
const ALREADY = ['42P07', '23505'];

const tableName = (table: string): string => {
    if (!/^cf_[a-z0-9_]+$/.test(table)) throw new Error(`"${table}" is no custom field index`);
    return table;
};

/** Creates the index table of a read model once (section D: record, field and one column per kind of value). */
export const ensureIndex = async (sql: Sql, table: string): Promise<void> => {
    if (ready.has(table)) return;
    try {
        await sql`CREATE TABLE IF NOT EXISTS ${sql(tableName(table))} (
            record text NOT NULL,
            field text NOT NULL,
            text_value text,
            number_value double precision,
            date_value timestamptz,
            bool_value boolean,
            list_value text[],
            PRIMARY KEY (record, field)
        )`;
    } catch (error) {
        if (!ALREADY.includes(String((error as { code?: unknown }).code))) throw error;
    }
    ready.add(table);
};

export interface IndexValues {
    text_value: string | null;
    number_value: number | null;
    date_value: string | null;
    bool_value: boolean | null;
    list_value: string[] | null;
}

const asTime = (text: string): string | null => isDay(text) ? text + 'T00:00:00.000Z' : inUtc(text);

/** The typed columns of one value; a text that reads as a day or a time fills `date_value` too. */
export const indexValues = (value: unknown): IndexValues => {
    const out: IndexValues = {
        text_value: null,
        number_value: null,
        date_value: null,
        bool_value: null,
        list_value: null,
    };
    if (typeof value === 'string') {
        out.text_value = value;
        out.date_value = /^\d{4}-\d{2}-\d{2}/.test(value) ? asTime(value) : null;
    } else if (typeof value === 'number' && Number.isFinite(value)) out.number_value = value;
    else if (typeof value === 'boolean') out.bool_value = value;
    else if (Array.isArray(value)) out.list_value = value.filter((v) => v != null).map(String);
    return out;
};

const withTransaction = async (sql: Sql, work: (tx: Sql) => Promise<void>): Promise<void> => {
    // A transaction handed in by the writer has no `begin`: the feed then runs inside it.
    if (typeof (sql as { begin?: unknown }).begin === 'function') await sql.begin((tx) => work(tx as unknown as Sql));
    else await work(sql);
};

/** Makes the index rows of the records equal to the newest values of their chains; a record without chains has none. */
export const feedIndex = async (table: string, records: string[], sql: Sql = personalSql()): Promise<void> => {
    const list = [...new Set(records)].sort();
    if (list.length === 0) return;
    await ensureIndex(sql, table);
    await withTransaction(sql, async (tx) => {
        // Two feeds of one record in turn: the later one reads the chains after the earlier one wrote.
        for (const record of list) await tx`SELECT pg_advisory_xact_lock(hashtext(${table + '/' + record}))`;
        const chains = await readRecordChains(tx, list);
        await tx`DELETE FROM ${tx(tableName(table))} WHERE record = ANY(${listOf(tx, list)})`;
        for (const [record, fields] of chains) {
            for (const [field, rows] of fields) {
                const value = customValue(field, rows);
                if (value === null) continue;
                const v = indexValues(value);
                await tx`INSERT INTO ${tx(tableName(table))}
                    (record, field, text_value, number_value, date_value, bool_value, list_value)
                    VALUES (${record}, ${field}, ${v.text_value}, ${v.number_value}, ${v.date_value}, ${v.bool_value},
                    ${v.list_value === null ? null : listOf(tx, v.list_value)})`;
            }
        }
    });
};

/** Rows of one step of a rebuild. */
export const REBUILD_BATCH = 500;

/** R15-42: empties the index and feeds it again from `personal_events` only, for the records the read model holds. */
export const rebuildIndex = async (
    table: string,
    records: AsyncIterable<string> | Iterable<string>,
    sql: Sql = personalSql(),
): Promise<number> => {
    await ensureIndex(sql, table);
    await sql`DELETE FROM ${sql(tableName(table))}`;
    let batch: string[] = [];
    let seen = 0;
    for await (const record of records) {
        batch.push(record);
        seen++;
        if (batch.length >= REBUILD_BATCH) {
            await feedIndex(table, batch, sql);
            batch = [];
        }
    }
    await feedIndex(table, batch, sql);
    return seen;
};

// ---- the query parameters --------------------------------------------------------------------

const NUMBERS = ['integer', 'number', 'rating', 'duration'];
const TIMES = ['date', 'datetime'];
const TEXTS = ['text', 'long-text', 'email', 'url', 'phone'];
const UNSORTED = ['multi-select', 'location', 'file', 'image'];

/** 0003 section 8: only a `string` or `boolean` field whose definition says `facet` counts. */
const isFacet = (d: CustomFieldDefinition): boolean =>
    d.facet === true && (d.type === 'boolean' || !NUMBERS.includes(d.type));

const isList = (d: CustomFieldDefinition): boolean => d.type === 'multi-select' || (d.type === 'link' && !!d.many);

interface Wanted {
    readonly definition: CustomFieldDefinition;
    readonly op: 'eq' | 'from' | 'to' | 'contains';
    readonly key: string;
    readonly values: string[];
}

export interface CustomRequest {
    /** The parameters left for the query's own parser. */
    readonly rest: [string, string][];
    /** One constraint per filtered custom field, named `cf.<name>`, so a facet of that field leaves it out. */
    readonly constraints: Constraint[];
    readonly sort: { readonly definition: CustomFieldDefinition; readonly desc: boolean } | null;
    readonly facets: CustomFieldDefinition[];
    /** The fields named by `facets`, null without that parameter; a plain list counts only these. */
    readonly asked: CustomFieldDefinition[] | null;
    readonly search: CustomFieldDefinition[];
}

/** INVALID_PARAMETER in the shape of `invalidParameter`, for a known parameter that is closed or wrongly given. */
const refused = (query: string, parameter: string, message: string): InvalidInputException =>
    new InvalidInputException(message, { errorCode: 'INVALID_PARAMETER', query, parameter });

const isCustom = ([name, value]: [string, string]): boolean =>
    name.startsWith('cf.') || name === 'facets' || (name === 'sort' && /^-?cf\./.test(value));

const parsed = (query: string, key: string, d: CustomFieldDefinition, raw: string): unknown => {
    if (NUMBERS.includes(d.type)) {
        if (!/^-?(0|[1-9]\d*)(\.\d+)?$/.test(raw)) throw refused(query, key, `${key} must be a number`);
        return Number(raw);
    }
    if (d.type === 'boolean') {
        if (raw !== 'true' && raw !== 'false') throw refused(query, key, `${key} must be true or false`);
        return raw === 'true';
    }
    if (TIMES.includes(d.type)) {
        const time = asTime(raw);
        if (time === null) throw refused(query, key, `${key} must be a ${d.type}`);
        return time;
    }
    return raw.normalize('NFC');
};

/** The records whose index row of the field fits one parameter. */
const recordsOf = async (sql: Sql, table: string, query: string, w: Wanted): Promise<Set<string>> => {
    const d = w.definition;
    const t = sql(tableName(table));
    const values = w.values.map((raw) => parsed(query, w.key, d, raw));
    let rows: { record: string; text_value?: string | null }[];
    if (w.op === 'contains') {
        const wanted = values.flatMap((v) => words(String(v)));
        rows = (await sql<{ record: string; text_value: string | null }[]>`
            SELECT record, text_value FROM ${t} WHERE field = ${d.name} AND text_value IS NOT NULL`)
            .filter((row) => {
                const held = new Set(words(row.text_value ?? ''));
                return wanted.every((word) => held.has(word));
            });
    } else if (w.op === 'from' || w.op === 'to') {
        const column = sql(NUMBERS.includes(d.type) ? 'number_value' : 'date_value');
        const bound = values[0];
        rows = w.op === 'from'
            ? await sql`SELECT record FROM ${t} WHERE field = ${d.name} AND ${column} >= ${bound as string}`
            : await sql`SELECT record FROM ${t} WHERE field = ${d.name} AND ${column} <= ${bound as string}`;
    } else if (isList(d)) {
        rows = await sql`SELECT record FROM ${t} WHERE field = ${d.name}
            AND list_value && ${listOf(sql, values.map(String))}`;
    } else if (NUMBERS.includes(d.type)) {
        rows = await sql`SELECT record FROM ${t} WHERE field = ${d.name} AND number_value = ANY(${
            listOf(sql, values, 'float8')
        })`;
    } else if (d.type === 'boolean') {
        rows = await sql`SELECT record FROM ${t} WHERE field = ${d.name}
            AND bool_value = ANY(${listOf(sql, values, 'boolean')})`;
    } else if (TIMES.includes(d.type)) {
        rows = await sql`SELECT record FROM ${t} WHERE field = ${d.name}
            AND date_value = ANY(${listOf(sql, values, 'timestamptz')})`;
    } else {
        rows = await sql`SELECT record FROM ${t} WHERE field = ${d.name} AND text_value = ANY(${listOf(sql, values)})`;
    }
    return new Set(rows.map((row) => row.record));
};

/**
 * Splits the custom field parameters from the request and turns them into constraints on the record key. A parameter
 * on a field that is unknown, or whose definition closes it for that use, is refused (400 INVALID_PARAMETER).
 */
export const customRequest = async (
    query: string,
    spec: CustomSpec,
    raw: [string, string][],
    tenant: string | null,
    sql: Sql | null = null,
): Promise<CustomRequest> => {
    const mine = raw.filter(isCustom);
    const rest = raw.filter((entry) => !isCustom(entry));
    const definitions = await source(tenant, spec.record);
    const byName = new Map(definitions.map((d) => [d.name, d]));
    const wanted = new Map<string, Wanted[]>();
    let sort: CustomRequest['sort'] = null;
    let asked: CustomFieldDefinition[] | null = null;
    for (const [key, value] of mine) {
        if (key === 'facets') {
            asked ??= [];
            for (const item of value.split(',').map((part) => part.trim()).filter((part) => part !== '')) {
                const d = item.startsWith('cf.') ? byName.get(item.slice(3)) : undefined;
                if (d === undefined) {
                    throw refused(query, 'facets', `facets: ${item} is not a custom field of ${query}`);
                }
                if (!isFacet(d)) throw refused(query, 'facets', `facets: the custom field ${d.name} is not a facet`);
                if (!asked.includes(d)) asked.push(d);
            }
            continue;
        }
        if (key === 'sort') {
            const desc = value.startsWith('-');
            const name = value.slice(desc ? 4 : 3);
            const d = byName.get(name);
            if (d === undefined) throw refused(query, 'sort', `sort: cf.${name} is not a custom field of ${query}`);
            if (d.sort === false || UNSORTED.includes(d.type) || isList(d)) {
                throw refused(query, 'sort', `sort: the custom field ${name} does not sort`);
            }
            if (sort !== null || mine.filter(([k]) => k === 'sort').length > 1) {
                throw refused(query, 'sort', 'sort is given more than once');
            }
            sort = { definition: d, desc };
            continue;
        }
        const match = /^cf\.(.+?)(?:\.(from|to|contains))?$/.exec(key);
        const d = match === null ? undefined : byName.get(match[1]);
        if (match === null || d === undefined) throw invalidParameter(query, key);
        if (d.filter === false) throw refused(query, key, `${key}: the custom field ${d.name} does not filter`);
        const op = (match[2] ?? 'eq') as Wanted['op'];
        const fits = op === 'eq'
            ? d.type !== 'location'
            : op === 'contains'
            ? TEXTS.includes(d.type)
            : NUMBERS.includes(d.type) || TIMES.includes(d.type);
        if (!fits) throw refused(query, key, `${key} does not fit a custom field of type ${d.type}`);
        const list = wanted.get(d.name) ?? [];
        const same = list.find((w) => w.op === op);
        if (same !== undefined && op !== 'eq') throw refused(query, key, `${key} is given more than once`);
        if (same !== undefined) (same.values as string[]).push(value);
        else list.push({ definition: d, op, key, values: [value] });
        wanted.set(d.name, list);
    }
    const constraints: Constraint[] = [];
    if (wanted.size > 0) {
        const db = sql ?? personalSql();
        await ensureIndex(db, spec.table);
        for (const [name, list] of wanted) {
            const sets: Set<string>[] = [];
            for (const w of list) sets.push(await recordsOf(db, spec.table, query, w));
            const records = [...sets[0]].filter((record) => sets.every((set) => set.has(record)));
            const filter = { [spec.key]: { $in: records } };
            constraints.push({ name: 'cf.' + name, params: [], fields: ['cf.' + name], filter: () => filter });
        }
    }
    return {
        rest,
        constraints,
        sort,
        facets: definitions.filter(isFacet),
        asked,
        search: definitions.filter((d) => d.search != null && d.search !== false && d.search !== 0),
    };
};

// ---- order, search and facets over the index ---------------------------------------------------

interface IndexRow extends IndexValues {
    record: string;
    field: string;
}

const indexRows = async (sql: Sql, table: string, fields: string[], records: string[]): Promise<IndexRow[]> =>
    fields.length === 0 || records.length === 0 ? [] : await rowsOf(() =>
        sql<IndexRow[]>`
        SELECT record, field, text_value, number_value, date_value, bool_value, list_value FROM ${sql(tableName(table))}
        WHERE field = ANY(${listOf(sql, fields)}) AND record = ANY(${listOf(sql, records)})`
    );

type Comparable = { n: number } | { t: [Uint8Array, string] };
const encoder = new TextEncoder();

/** The value a sort compares, or null when the record has none or an old value no longer fits (0003 section 8). */
const comparable = (d: CustomFieldDefinition, row: IndexRow | undefined): Comparable | null => {
    if (row === undefined) return null;
    if (d.type === 'select') {
        const at = (d.options ?? []).findIndex((o) => o.value === row.text_value);
        return at < 0 ? null : { n: at };
    }
    if (NUMBERS.includes(d.type)) return row.number_value === null ? null : { n: Number(row.number_value) };
    if (TIMES.includes(d.type)) return row.date_value === null ? null : { n: new Date(row.date_value).getTime() };
    if (d.type === 'boolean') return row.bool_value === null ? null : { n: row.bool_value ? 1 : 0 };
    return row.text_value === null ? null : { t: [encoder.encode(sortCopy(row.text_value)), row.text_value] };
};

const compare = (a: Comparable, b: Comparable): number => {
    if ('n' in a && 'n' in b) return a.n - b.n;
    if ('t' in a && 't' in b) {
        const [x, y] = [a.t[0], b.t[0]];
        for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
        return x.length - y.length || compareBytes(a.t[1], b.t[1]);
    }
    return 0;
};

/** Per record its place in ascending order of the field; equal values share a place, a missing value has none. */
export const rankRecords = async (
    sql: Sql,
    table: string,
    d: CustomFieldDefinition,
    records: string[],
): Promise<Map<string, number>> => {
    const byRecord = new Map((await indexRows(sql, table, [d.name], records)).map((row) => [row.record, row]));
    const valued = records.map((record) => ({ record, value: comparable(d, byRecord.get(record)) }))
        .filter((entry): entry is { record: string; value: Comparable } => entry.value !== null)
        .sort((a, b) => compare(a.value, b.value));
    const ranks = new Map<string, number>();
    let rank = 0;
    valued.forEach((entry, i) => {
        if (i > 0 && compare(valued[i - 1].value, entry.value) !== 0) rank++;
        ranks.set(entry.record, rank);
    });
    return ranks;
};

/** R15-44 and 0003 section 8: by the field, a record without a value last in both directions, then by the key. */
export const orderRecords = (records: string[], ranks: Map<string, number>, desc: boolean): string[] =>
    [...records].sort((a, b) => {
        const [x, y] = [ranks.get(a), ranks.get(b)];
        if (x === undefined || y === undefined) {
            if (x !== y) return x === undefined ? 1 : -1;
        } else if (x !== y) return desc ? y - x : x - y;
        return compareBytes(a, b);
    });

const WHOLE = { _id: 0, _sort: 0, _words: 0, _second: 0 };

/** The page of a list sorted by a custom field: the admitted keys are ordered here, then the page's rows read whole. */
export const customSortedPage = async (
    collection: RowReader,
    filter: Doc,
    spec: CustomSpec,
    sort: NonNullable<CustomRequest['sort']>,
    page: number,
    size: number,
    projection: Doc = WHOLE,
    sql: Sql = personalSql(),
): Promise<{ items: Doc[]; total: number }> => {
    const keys = (await collection.find(filter, { projection: { _id: 0, [spec.key]: 1 } }).toArray())
        .map((doc) => String(doc[spec.key]));
    await ensureIndex(sql, spec.table);
    const ordered = orderRecords(keys, await rankRecords(sql, spec.table, sort.definition, keys), sort.desc);
    const slice = ordered.slice((page - 1) * size, page * size);
    const found = slice.length === 0
        ? []
        : await collection.find({ [spec.key]: { $in: slice } }, { projection }).toArray();
    const byKey = new Map(found.map((doc) => [String(doc[spec.key]), doc]));
    return { items: slice.flatMap((key) => byKey.get(key) ?? []), total: keys.length };
};

/** What a facet counts of an index row (0009 section 5): a boolean as its text, a list as its strings. */
const facetValueOf = (row: IndexRow | undefined): unknown =>
    row === undefined ? null : row.bool_value !== null ? String(row.bool_value) : row.list_value ?? row.text_value;

export type FacetCounts = Record<string, { value: string; count: number }[]>;

/**
 * The counts of the fields a plain list names in `facets`, under `cf.<name>`: over the rows every constraint admits
 * (the row rule always, a facet's own filter not), by the rules of 0009 section 5.
 */
export const customFacets = async (
    collection: RowReader,
    constraints: Constraint[],
    params: Params,
    spec: CustomSpec,
    asked: CustomFieldDefinition[],
    sql: Sql = personalSql(),
): Promise<FacetCounts> => {
    const out: FacetCounts = {};
    if (asked.length === 0) return out;
    await ensureIndex(sql, spec.table);
    const keysOf = new Map<string, Promise<string[]>>();
    for (const d of asked) {
        const filter = mongoFilter(constraints, params, 'cf.' + d.name);
        const text = JSON.stringify(filter);
        if (!keysOf.has(text)) {
            keysOf.set(
                text,
                collection.find(filter, { projection: { _id: 0, [spec.key]: 1 } }).toArray()
                    .then((docs) => [...new Set(docs.map((doc) => String(doc[spec.key])))]),
            );
        }
        const counts = new Map<string, number>();
        for (const row of await indexRows(sql, spec.table, [d.name], await keysOf.get(text)!)) {
            for (const value of facetValues(facetValueOf(row))) counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        out['cf.' + d.name] = [...counts.entries()]
            .sort((a, b) => b[1] - a[1] || compareBytes(a[0], b[0]))
            .map(([value, count]) => ({ value, count }));
    }
    return out;
};

/** Whether a search answer needs the custom fields: their words for `q`, their order or their facets. */
export const customSearchNeeded = (request: CustomRequest, params: Params): boolean =>
    request.sort !== null || request.facets.length > 0 ||
    (request.search.length > 0 && typeof params.q === 'string' && params.q.trim() !== '');

const weightOf = (d: CustomFieldDefinition): number => typeof d.search === 'number' ? d.search : 1;

const NO_PLACE = Number.MAX_SAFE_INTEGER;

/**
 * The 0009 answer with custom fields: the admitted rows are scored, ordered and counted here, with the words, the
 * facet values and the order of the custom fields taken from the index.
 */
export const customSearch = async (
    collection: RowReader,
    cfg: SearchConfig,
    query: string,
    params: Params,
    constraints: Constraint[],
    sortKeys: SortKey[],
    spec: CustomSpec,
    request: CustomRequest,
    sql: Sql = personalSql(),
): Promise<SearchAnswer> => {
    const key = spec.key;
    const fields = [
        ...cfg.fields,
        ...request.search.map((d) => ({ name: 'cf.' + d.name, weight: weightOf(d), list: false })),
    ];
    const facets = [...cfg.facets, ...request.facets.map((d) => 'cf.' + d.name)];
    const all: SearchConfig = { ...cfg, fields, facets };
    const order: SortKey[] = request.sort === null
        ? sortKeys
        : [{ field: request.sort.desc ? '_cfDown' : '_cfUp', desc: request.sort.desc, kind: 'number' }];
    const slim: Doc = { _id: 0, [key]: 1, _words: 1, _second: 1 };
    for (const k of order) if (k.kind !== 'relevance' && k.kind !== 'distance') slim[k.field] = 1;
    for (const f of cfg.facets) slim[f] = 1;
    if (cfg.geo !== null) cfg.geo.forEach((f) => (slim[f] = 1));
    delete slim._cfUp;
    delete slim._cfDown;

    const filter = mongoFilter(constraints, params);
    const rows = await collection.find(filter, { projection: slim }).toArray();
    const facetRows: Record<string, Doc[]> = {};
    for (const facet of facets) {
        const own = mongoFilter(constraints, params, facet);
        facetRows[facet] = JSON.stringify(own) === JSON.stringify(filter)
            ? rows
            : await collection.find(own, { projection: slim }).toArray();
    }

    const docs = [...new Set([rows, ...Object.values(facetRows)].flat())];
    const records = [...new Set(docs.map((doc) => String(doc[key])))];
    const read = [...request.search, ...request.facets].map((d) => d.name);
    await ensureIndex(sql, spec.table);
    const values = new Map<string, Map<string, IndexRow>>();
    for (const row of await indexRows(sql, spec.table, [...new Set(read)], records)) {
        values.set(row.record, (values.get(row.record) ?? new Map()).set(row.field, row));
    }
    const ranks = request.sort === null ? null : await rankRecords(sql, spec.table, request.sort.definition, records);
    const st = (w: string) => cfg.stemming ? stem(w) : w;
    for (const doc of docs) {
        const record = String(doc[key]);
        const own = values.get(record);
        doc._words = { ...(doc._words ?? {}) };
        doc._second = { ...(doc._second ?? {}) };
        for (const d of request.search) {
            const text = own?.get(d.name)?.text_value ?? '';
            doc._words['cf.' + d.name] = [...new Set(words(text).map(st))];
            doc._second['cf.' + d.name] = cfg.second ? [...new Set(secondWords(text).map(st))] : [];
        }
        for (const d of request.facets) doc['cf.' + d.name] = facetValueOf(own?.get(d.name));
        if (ranks !== null) {
            const rank = ranks.get(record);
            doc._cfUp = rank ?? NO_PLACE;
            doc._cfDown = rank ?? -1;
        }
    }

    const answer = search(all, query, params, rows, facetRows, order, key, null);
    const keys = answer.items.map((doc) => doc[key]);
    const found = keys.length === 0
        ? []
        : await collection.find({ [key]: { $in: keys } }, { projection: WHOLE }).toArray();
    const byKey = new Map(found.map((doc) => [String(doc[key]), doc]));
    const items = answer.items.map((doc) => byKey.get(String(doc[key])));
    return {
        ...answer,
        items: items.filter((doc) => doc !== undefined),
        ...(answer.hits !== undefined ? { hits: answer.hits.filter((_, i) => items[i] !== undefined) } : {}),
    };
};
