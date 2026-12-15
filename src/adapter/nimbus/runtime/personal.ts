// Personal values of 0003 at read time: the newest value per subject, field and record (R15-74), joined into answers
// (R15-32). The chains of `personal_events` stay the source of truth; a read never walks one.

import postgres from 'postgres';
import type { Doc } from './rows.ts';
import { fieldNamesOf } from './upcast.ts'; // @v06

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
    const forgotten = await forgottenOf(sql, subjects);
    const open = subjects.filter((subject) => !forgotten.has(subject));
    if (open.length === 0) return new Map();
    const rows = await rowsOf(() =>
        sql<ChainRow[]>`
        SELECT subject, position, data, hash, predecessorhash FROM personal_events
        WHERE subject = ANY(${listOf(sql, open)})`
    );
    return grouped(rows, (row) => row.subject);
};

/** The subjects of the list that are forgotten; boot erases them again after a restore. */
const forgottenOf = async (sql: Sql, subjects: string[]): Promise<Set<string>> =>
    new Set(
        (await rowsOf(() =>
            sql<{ subject: string }[]>`
            SELECT subject FROM forgotten WHERE subject = ANY(${listOf(sql, subjects)})`
        )).map((row) => row.subject),
    );

export interface NewestWanted {
    subject: string;
    field: string;
    /** The record the value was written through, or '' for the subject's own newest value. */
    record: string;
}

const newestKey = (w: NewestWanted): string => JSON.stringify([w.subject, w.field, w.record]);

/** The newest values asked for, one primary key read each; a forgotten subject has none (R15-74). */
export const readNewest = async (sql: Sql, wanted: NewestWanted[]): Promise<Map<string, unknown>> => {
    const out = new Map<string, unknown>();
    if (wanted.length === 0) return out;
    const forgotten = await forgottenOf(sql, [...new Set(wanted.map((w) => w.subject))]);
    const open = wanted.filter((w) => !forgotten.has(w.subject));
    if (open.length === 0) return out;
    const rows = await rowsOf(() =>
        sql<(NewestWanted & { value: string })[]>`
        SELECT n.subject, n.field, n.record, n.value::text AS value FROM personal_newest n
        JOIN jsonb_to_recordset(${JSON.stringify(open)}::text::jsonb) AS w(subject text, field text, record text)
            ON n.subject = w.subject AND n.field = w.field AND n.record = w.record`
    );
    for (const row of rows) out.set(newestKey(row), JSON.parse(String(row.value)));
    return out;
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

/** The newest value of every custom field of each record, fields without a value left out; from the newest rows. */
export const customValues = async (sql: Sql, records: string[]): Promise<Map<string, Record<string, unknown>>> => {
    const out = new Map<string, Record<string, unknown>>();
    if (records.length === 0) return out;
    const rows = await rowsOf(() =>
        sql<{ subject: string; field: string; value: string; position: string | number }[]>`
        SELECT subject, field, value::text AS value, position FROM personal_newest
        WHERE strpos(subject, '/') > 0 AND record = ''
            AND substr(subject, 1, length(subject) - strpos(reverse(subject), '/')) = ANY(${listOf(sql, records)})`
    );
    // A custom chain holds `value`; an older one may name the field itself. The newer of the two counts.
    const newest = new Map<string, { value: unknown; position: bigint }>();
    for (const row of rows) {
        const field = fieldOf(row.subject);
        if (row.field !== 'value' && row.field !== field) continue;
        const position = BigInt(row.position);
        const seen = newest.get(row.subject);
        if (seen === undefined || seen.position < position) {
            newest.set(row.subject, { value: JSON.parse(String(row.value)), position });
        }
    }
    for (const [subject, { value }] of newest) {
        if (value === null) continue;
        const record = recordOf(subject);
        out.set(record, { ...out.get(record), [fieldOf(subject)]: value });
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

// @v06 {
/** The newest value of a column: per name it was stored under, the record's own value before the subject's. */
const newestOf = (newest: Map<string, unknown>, subject: string, column: string, record: string): unknown => {
    for (const field of fieldNamesOf(column)) {
        for (const key of [record, ''].map((r) => newestKey({ subject, field, record: r }))) {
            if (newest.has(key)) return newest.get(key) ?? null;
        }
    }
    return null;
};

// @v06 }
/** Puts the newest personal values into the rows; an erased or forgotten chain answers null (R15-32). */
export const joinPersonal = async (rows: Doc[], spec: PersonalSpec, sql: Sql = personalSql()): Promise<Doc[]> => {
    if (rows.length === 0) return rows;
    const subjects = [
        ...new Set(rows.flatMap((row) => spec.columns.map(([, subject]) => row[subject]).filter((s) => s != null))),
    ].map(String);
    const wanted = rows.flatMap((row) =>
        spec.columns.flatMap(([field, subject]) =>
            row[subject] == null ? [] : [
                { subject: String(row[subject]), field, record: String(row[spec.key] ?? '') },
                { subject: String(row[subject]), field, record: '' },
            ]
        )
    );
    // @v05only {
    // const unique = [...new Map(wanted.map((w) => [newestKey(w), w])).values()];
    // @v05only }
    // @v06 {
    // R17-95: a renamed field also joins the values stored under its older names.
    const named = wanted.flatMap((w) => fieldNamesOf(w.field).map((field) => ({ ...w, field })));
    const unique = [...new Map(named.map((w) => [newestKey(w), w])).values()];
    // @v06 }
    const newest = spec.columns.length === 0 || subjects.length === 0 ? new Map() : await readNewest(sql, unique);
    const records = spec.customFields === null ? [] : [...new Set(rows.map((row) => String(row[spec.key])))];
    const custom = spec.customFields === null ? new Map() : await customValues(sql, records);
    return rows.map((row) => {
        const out = { ...row };
        for (const [column, subject] of spec.columns) {
            if (row[subject] == null) {
                out[column] = null;
                continue;
            }
            // @v05only {
            // const [own, any] = [String(row[spec.key] ?? ''), ''].map((record) =>
            //     newestKey({ subject: String(row[subject]), field: column, record })
            // );
            // out[column] = (newest.has(own) ? newest.get(own) : newest.get(any)) ?? null;
            // @v05only }
            out[column] = newestOf(newest, String(row[subject]), column, String(row[spec.key] ?? '')); // @v06
        }
        if (spec.customFields !== null) out[spec.customFields] = custom.get(String(row[spec.key])) ?? {};
        return out;
    });
};
