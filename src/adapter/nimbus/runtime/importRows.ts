// The rows an import stored (R17-135): `import_rows` in PostgreSQL, one row per stored row of a file under its
// causation, so the same file sent again answers `repeated` and runs nothing twice.

import process from 'node:process';
import { commands, SCHEMA_LOCK, SCHEMA_LOCK_TIMEOUT_MS, setupEventStore, type Sql } from './db.ts';
import { Misconfigured } from '../shared/errors.ts';

/** A row an earlier request stored. */
export interface StoredRow {
    eventId: string | null;
    recordId: string | null;
}

const TABLE = [
    `CREATE TABLE IF NOT EXISTS import_rows (
        causation TEXT PRIMARY KEY,
        event_id TEXT,
        record_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
];

/** On EventSourcingDB without personal data no store module opens PostgreSQL: the import opens it from PG_URL. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    const url = process.env.PG_URL;
    if (url === undefined || url === '') {
        throw new Misconfigured('PG_URL must be set: the rows of an import are kept in PostgreSQL');
    }
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    setupEventStore(url, 2);
};

const db = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return commands().call(query, 10_000);
};

/** Boot of both roles: the table, made by the app's role, which owns it; without PG_URL exit 78. */
export const prepareImportRows = async (): Promise<void> => {
    opened();
    const [have] = await db((sql) => sql`SELECT to_regclass('import_rows') IS NOT NULL AS present`);
    if (have.present === true) return;
    await db((sql) =>
        sql.unsafe([
            `SELECT set_config('statement_timeout', '0', true), set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
            `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
            ...TABLE,
        ].join(';\n'))
    );
};

/** The rows of these causations an earlier request stored. */
export const storedRows = async (causations: readonly string[]): Promise<Map<string, StoredRow>> => {
    const found = new Map<string, StoredRow>();
    if (causations.length === 0) return found;
    const rows = await db((sql) =>
        sql`SELECT causation, event_id, record_id FROM import_rows
            WHERE causation IN (SELECT jsonb_array_elements_text(${JSON.stringify(causations)}::text::jsonb))`
    );
    for (const row of rows) {
        found.set(String(row.causation), {
            eventId: row.event_id === null ? null : String(row.event_id),
            recordId: row.record_id === null ? null : String(row.record_id),
        });
    }
    return found;
};

/** Notes stored rows; a row noted before keeps its first note. */
export const rememberRows = async (
    rows: readonly { causation: string; eventId: string | null; recordId: string | null }[],
): Promise<void> => {
    if (rows.length === 0) return;
    await db((sql) =>
        sql`INSERT INTO import_rows (causation, event_id, record_id)
            SELECT causation, event_id, record_id
            FROM jsonb_to_recordset(${
            JSON.stringify(rows.map((r) => ({
                causation: r.causation,
                event_id: r.eventId,
                record_id: r.recordId,
            })))
        }::text::jsonb) AS x(causation text, event_id text, record_id text)
            ON CONFLICT (causation) DO NOTHING`
    );
};
