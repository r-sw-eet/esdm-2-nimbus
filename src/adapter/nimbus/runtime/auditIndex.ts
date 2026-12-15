// The audit index of the caller door (R16-32, R16-33): one row per model event, ids only, written by the subscription
// audit-index on both targets with inserts by event id, so a replay writes nothing twice. `forget` never touches it.

import process from 'node:process';
import {
    appends,
    commands,
    jsonb,
    read,
    SCHEMA_LOCK,
    SCHEMA_LOCK_TIMEOUT_MS,
    setupEventStore,
    type Sql,
    WRITE_DEADLINE_MS,
} from './db.ts';
import { Misconfigured } from '../shared/errors.ts';

/** One row of `audit_index` (blueprint section D). */
export type AuditRow = {
    eventId: string;
    position: number;
    storeSubject: string;
    context: string;
    aggregate: string;
    recordId: string;
    type: string;
    time: string;
    callerSubject: string | null;
    callerReal: string | null;
    callerTenant: string | null;
    dataSubjects: string[];
};

const TABLE = [
    `CREATE TABLE IF NOT EXISTS audit_index (
        event_id TEXT PRIMARY KEY,
        position BIGINT NOT NULL,
        store_subject TEXT NOT NULL,
        context TEXT NOT NULL,
        aggregate TEXT NOT NULL,
        record_id TEXT NOT NULL,
        type TEXT NOT NULL,
        time TIMESTAMPTZ NOT NULL,
        caller_subject TEXT,
        caller_real TEXT,
        caller_tenant TEXT,
        data_subjects TEXT[] NOT NULL,
        record_tenant TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS audit_index_caller ON audit_index (caller_subject, time)',
    'CREATE INDEX IF NOT EXISTS audit_index_real ON audit_index (caller_real, time)',
];

// On EventSourcingDB without personal data the app has no PostgreSQL of the store: the index opens its own (R16-3).
let own = false;

/** The app keeps no other PostgreSQL connection: the index opens one from PG_URL in each process that needs it. */
export const useOwnDb = (): void => void (own = true);

const opened = (): void => {
    if (!own) return;
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    const url = process.env.PG_URL;
    if (url === undefined || url === '') {
        throw new Misconfigured('PG_URL must be set: the audit index lives in PostgreSQL');
    }
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    setupEventStore(url, 2);
};

const reading = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return read(query);
};

const writing = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return appends().call(query, WRITE_DEADLINE_MS);
};

/** Boot of both roles: the table, made by the app's role, which owns it (R15-35); without PG_URL exit 78. */
export const prepareAuditIndex = async (): Promise<void> => {
    opened();
    const [have] = await reading((sql) => sql`SELECT to_regclass('audit_index') IS NOT NULL AS present`);
    if (have.present === true) return;
    await writing((sql) =>
        sql.unsafe([
            `SELECT set_config('statement_timeout', '0', true), set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
            `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
            ...TABLE,
        ].join(';\n'))
    );
};

/** Whether the table exists (`ops rebuild-audit-index` exits 2 without it). */
export const hasAuditIndex = async (): Promise<boolean> => {
    const [have] = await reading((sql) => sql`SELECT to_regclass('audit_index') IS NOT NULL AS present`);
    return have.present === true;
};

/**
 * Inserts rows by event id and leaves a present one as it is. The record tenant is the caller tenant of the subject's
 * first indexed event before the row, or the row's own when there is none (R15-67).
 */
export const insertRows = async (rows: readonly AuditRow[]): Promise<number> => {
    if (rows.length === 0) return 0;
    // @v05only {
    // const done = await writing((sql) =>
    //     sql`INSERT INTO audit_index AS a (event_id, position, store_subject, context, aggregate, record_id, type, time,
    //             caller_subject, caller_real, caller_tenant, data_subjects, record_tenant)
    //         SELECT x->>'eventId', (x->>'position')::bigint, x->>'storeSubject', x->>'context', x->>'aggregate',
    //             x->>'recordId', x->>'type', (x->>'time')::timestamptz, x->>'callerSubject', x->>'callerReal',
    //             x->>'callerTenant', ARRAY(SELECT jsonb_array_elements_text(x->'dataSubjects')),
    //             COALESCE((SELECT f.caller_tenant FROM audit_index f WHERE f.store_subject = x->>'storeSubject'
    //                 AND f.position < (x->>'position')::bigint ORDER BY f.position LIMIT 1), x->>'callerTenant')
    //         FROM jsonb_array_elements(${jsonb(sql, rows)}::jsonb) x
    //         ORDER BY (x->>'position')::bigint
    //         ON CONFLICT (event_id) DO NOTHING
    //         RETURNING a.event_id`
    // );
    // @v05only }
    // @v06 {
    // A statement does not see its own rows, so the first event of a subject is looked for in the batch as well.
    const done = await writing((sql) =>
        sql`WITH batch AS MATERIALIZED (
                SELECT x->>'eventId' AS event_id, (x->>'position')::bigint AS position,
                    x->>'storeSubject' AS store_subject, x->>'callerTenant' AS caller_tenant, x
                FROM jsonb_array_elements(${jsonb(sql, rows)}::jsonb) x
            ),
            firsts AS (
                SELECT DISTINCT ON (store_subject) store_subject, caller_tenant
                FROM (
                    SELECT store_subject, position, caller_tenant FROM audit_index
                    WHERE store_subject IN (SELECT store_subject FROM batch)
                    UNION ALL
                    SELECT store_subject, position, caller_tenant FROM batch
                ) seen
                ORDER BY store_subject, position
            )
            INSERT INTO audit_index AS a (event_id, position, store_subject, context, aggregate, record_id, type, time,
                caller_subject, caller_real, caller_tenant, data_subjects, record_tenant)
            SELECT b.event_id, b.position, b.store_subject, x->>'context', x->>'aggregate', x->>'recordId', x->>'type',
                (x->>'time')::timestamptz, x->>'callerSubject', x->>'callerReal', b.caller_tenant,
                ARRAY(SELECT jsonb_array_elements_text(x->'dataSubjects')), COALESCE(f.caller_tenant, b.caller_tenant)
            FROM batch b JOIN firsts f ON f.store_subject = b.store_subject
            ORDER BY b.position
            ON CONFLICT (event_id) DO NOTHING
            RETURNING a.event_id`
    );
    // @v06 }
    return done.length;
};

/** `ops rebuild-audit-index`, first step: every row goes. */
export const clearAuditIndex = (): Promise<unknown> => writing((sql) => sql`DELETE FROM audit_index`);

/** What the caller door asks the index for (R16-31). */
export type CallerFilter = {
    subject: string;
    /** Null: every tenant (the reader's own entries). */
    tenant: string | null;
    types: readonly string[] | null;
    from: string | null;
    to: string | null;
    oldestFirst: boolean;
    offset: number;
    limit: number;
};

export type IndexedEvent = { eventId: string; storeSubject: string; type: string; context: string; aggregate: string };

/** The page of the caller door and the total, in time order (position on a tie). */
export const callerPage = async (filter: CallerFilter): Promise<{ total: number; rows: IndexedEvent[] }> => {
    const rows = await reading((sql) => {
        const order = filter.oldestFirst ? sql`time ASC, position ASC` : sql`time DESC, position DESC`;
        return sql`SELECT event_id, store_subject, type, context, aggregate, count(*) OVER () AS total
            FROM audit_index
            WHERE (caller_subject = ${filter.subject} OR caller_real = ${filter.subject})
                ${filter.tenant === null ? sql`` : sql`AND caller_tenant = ${filter.tenant}`}
                ${
            filter.types === null
                ? sql``
                : sql`AND type IN (SELECT jsonb_array_elements_text(${jsonb(sql, filter.types)}::jsonb))`
        }
                ${filter.from === null ? sql`` : sql`AND time >= ${filter.from}::timestamptz`}
                ${filter.to === null ? sql`` : sql`AND time < ${filter.to}::timestamptz`}
            ORDER BY ${order}
            OFFSET ${filter.offset} LIMIT ${filter.limit}`;
    });
    if (rows.length > 0 || filter.offset === 0) {
        return {
            total: rows.length === 0 ? 0 : Number(rows[0].total),
            rows: rows.map((row) => ({
                eventId: String(row.event_id),
                storeSubject: String(row.store_subject),
                type: String(row.type),
                context: String(row.context),
                aggregate: String(row.aggregate),
            })),
        };
    }
    // A page beyond the last is empty; the total still counts.
    const total = await callerPage({ ...filter, offset: 0, limit: 1 });
    return { total: total.total, rows: [] };
};

/** One row of `personal_events` written with a store event. */
export type PersonalRow = { key: string; subject: string; type: string; data: Record<string, unknown> };

/** The rows of `personal_events` of the given keys (event ids, outbox ids on EventSourcingDB), oldest first. */
export const personalRowsOf = async (keys: readonly string[]): Promise<PersonalRow[]> => {
    if (keys.length === 0) return [];
    const rows = await reading((sql) =>
        sql`SELECT event_id, subject, type, data FROM personal_events
            WHERE event_id IN (SELECT jsonb_array_elements_text(${jsonb(sql, [...new Set(keys)])}::jsonb))
            ORDER BY position`
    );
    return rows.map((row) => ({
        key: String(row.event_id),
        subject: String(row.subject),
        type: String(row.type),
        data: row.data as Record<string, unknown>,
    }));
};
