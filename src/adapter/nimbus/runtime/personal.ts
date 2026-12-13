// Personal values of 0003 at read time: the chains of `personal_events`, read newest first, joined into answers (R15-32).

import postgres from 'postgres';
import type { Doc } from './rows.ts';

export type Sql = ReturnType<typeof postgres>;

let shared: Sql | null = null;

/** Lets the app hand over its own connection, so reads and writes share one pool. */
export const usePersonalSql = (sql: Sql): void => {
    shared = sql;
};

/** The PostgreSQL that holds `personal_events`: PG_URL, else the event store's own database. */
export const personalSql = (): Sql => {
    if (shared === null) {
        const url = Deno.env.get('PG_URL') || Deno.env.get('POSTGRES_URL');
        if (!url) throw new Error('PG_URL is not set, and the model reads personal values');
        shared = postgres(url, { max: 4, onnotice: () => {} });
    }
    return shared;
};

export interface ChainRow {
    subject: string;
    position: string | number;
    data: unknown;
    hash: string | null;
    predecessorhash: string | null;
}

const UNDEFINED_TABLE = '42P01';

/**
 * A list as a PostgreSQL array of `type`, sent as JSON: a connection without fetched array types (the event store's)
 * would send a JavaScript array as one text.
 */
export const listOf = (sql: Sql, list: readonly unknown[], type = 'text') =>
    sql`ARRAY(SELECT x::${sql.unsafe(type)} FROM jsonb_array_elements_text(${JSON.stringify(list)}::text::jsonb) AS x)`;

/** Rows of a query; a table that is not there yet holds nothing. */
export const rowsOf = async <T>(read: () => Promise<T[]>): Promise<T[]> => {
    try {
        return await read();
    } catch (error) {
        if ((error as { code?: unknown }).code === UNDEFINED_TABLE) return [];
        throw error;
    }
};

const dataOf = (data: unknown): Record<string, unknown> => {
    const value = typeof data === 'string' ? JSON.parse(data) : data;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
};

/** The events of one chain from the first to the newest, by their position (R15-32); `ops verify` checks the links. */
export const chainOrder = <T extends ChainRow>(rows: T[]): T[] =>
    [...rows].sort((a, b) => {
        const [x, y] = [BigInt(a.position), BigInt(b.position)];
        return x < y ? -1 : x > y ? 1 : 0;
    });

/** Per field the value of the newest event of the chain that holds it. */
export const newestFields = (rows: ChainRow[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const row of chainOrder(rows)) Object.assign(out, dataOf(row.data));
    return out;
};

/** The value of a custom field chain (`record/field`): `data.value`, else `data[field]`; null when it holds none. */
export const customValue = (field: string, rows: ChainRow[]): unknown => {
    const ordered = chainOrder(rows);
    for (let i = ordered.length - 1; i >= 0; i--) {
        const data = dataOf(ordered[i].data);
        if (Object.hasOwn(data, 'value')) return data.value ?? null;
        if (Object.hasOwn(data, field)) return data[field] ?? null;
    }
    return null;
};

const grouped = <T extends ChainRow>(rows: T[], by: (row: T) => string): Map<string, T[]> => {
    const out = new Map<string, T[]>();
    for (const row of rows) out.set(by(row), [...(out.get(by(row)) ?? []), row]);
    return out;
};

/** The chains of the data subjects; a forgotten subject has none, also before boot erased it again. */
export const readChains = async (sql: Sql, subjects: string[]): Promise<Map<string, ChainRow[]>> => {
    if (subjects.length === 0) return new Map();
    const forgotten = new Set(
        (await rowsOf(() =>
            sql<{ subject: string }[]>`
            SELECT subject FROM forgotten WHERE subject = ANY(${listOf(sql, subjects)})`
        )).map((row) => row.subject),
    );
    const open = subjects.filter((subject) => !forgotten.has(subject));
    if (open.length === 0) return new Map();
    const rows = await rowsOf(() =>
        sql<ChainRow[]>`
        SELECT subject, position, data, hash, predecessorhash FROM personal_events
        WHERE subject = ANY(${listOf(sql, open)})`
    );
    return grouped(rows, (row) => row.subject);
};

const recordOf = (subject: string): string => subject.slice(0, subject.lastIndexOf('/'));
const fieldOf = (subject: string): string => subject.slice(subject.lastIndexOf('/') + 1);
const likeEscaped = (text: string): string => text.replace(/[\\%_]/g, (c) => '\\' + c);

/** The custom field chains of records: per record, per field, its rows. */
export const readRecordChains = async (
    sql: Sql,
    records: string[],
): Promise<Map<string, Map<string, ChainRow[]>>> => {
    if (records.length === 0) return new Map();
    const patterns = records.map((record) => likeEscaped(record) + '/%');
    const rows = (await rowsOf(() =>
        sql<ChainRow[]>`
        SELECT subject, position, data, hash, predecessorhash FROM personal_events
        WHERE subject LIKE ANY(${listOf(sql, patterns)})`
    ))
        .filter((row) => records.includes(recordOf(row.subject)));
    const out = new Map<string, Map<string, ChainRow[]>>();
    for (const [record, list] of grouped(rows, (row) => recordOf(row.subject))) {
        out.set(record, grouped(list, (row) => fieldOf(row.subject)));
    }
    return out;
};

/** The newest value of every custom field of each record, fields without a value left out. */
export const customValues = async (sql: Sql, records: string[]): Promise<Map<string, Record<string, unknown>>> => {
    const out = new Map<string, Record<string, unknown>>();
    for (const [record, fields] of await readRecordChains(sql, records)) {
        const values: Record<string, unknown> = {};
        for (const [field, rows] of fields) {
            const value = customValue(field, rows);
            if (value !== null) values[field] = value;
        }
        out.set(record, values);
    }
    return out;
};

/** Which columns of an answer hold personal values, and the column that names each one's data subject. */
export interface PersonalSpec {
    readonly columns: readonly (readonly [column: string, subject: string])[];
    /** The column of the record's custom fields, or null. */
    readonly customFields: string | null;
    readonly key: string;
}

/** Puts the newest personal values into the rows; an erased or forgotten chain answers null (R15-32). */
export const joinPersonal = async (rows: Doc[], spec: PersonalSpec, sql: Sql = personalSql()): Promise<Doc[]> => {
    if (rows.length === 0) return rows;
    const subjects = [
        ...new Set(rows.flatMap((row) => spec.columns.map(([, subject]) => row[subject]).filter((s) => s != null))),
    ].map(String);
    const chains = spec.columns.length === 0 ? new Map() : await readChains(sql, subjects);
    const newest = new Map([...chains].map(([subject, list]) => [subject, newestFields(list)]));
    const records = spec.customFields === null ? [] : [...new Set(rows.map((row) => String(row[spec.key])))];
    const custom = spec.customFields === null ? new Map() : await customValues(sql, records);
    return rows.map((row) => {
        const out = { ...row };
        for (const [column, subject] of spec.columns) {
            out[column] = row[subject] == null ? null : newest.get(String(row[subject]))?.[column] ?? null;
        }
        if (spec.customFields !== null) out[spec.customFields] = custom.get(String(row[spec.key])) ?? {};
        return out;
    });
};
