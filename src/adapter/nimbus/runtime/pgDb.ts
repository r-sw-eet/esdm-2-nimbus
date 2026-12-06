import postgres from 'postgres';
import { Misconfigured } from '../shared/errors.ts';

export type Sql = ReturnType<typeof postgres>;

// Below the feed read deadline (10 s): a handshake that hangs surfaces as its own connect timeout,
// and a refused credential (28P01) names itself instead of being read as an outage after 10 s.
const PG_CONNECT_TIMEOUT_S = 5;

let sql: Sql | null = null;
let engineSql: Sql | null = null;

export const setupEventStore = (url: string, connections = 10): void => {
    sql = postgres(url, { onnotice: () => {}, max: connections, connect_timeout: PG_CONNECT_TIMEOUT_S });
    // Subscriptions read on their own connections, so a burst of writes never starves them.
    engineSql = postgres(url, { onnotice: () => {}, max: 3, connect_timeout: PG_CONNECT_TIMEOUT_S });
};

export const getSql = (): Sql => {
    if (sql === null) {
        throw new Error(
            'Event store is not initialized - call setupEventStore first.',
        );
    }

    return sql;
};

export const getEngineSql = (): Sql => {
    if (engineSql === null) {
        throw new Error(
            'Event store is not initialized - call setupEventStore first.',
        );
    }

    return engineSql;
};

export const pingEventStore = async (): Promise<void> => {
    await getSql()`SELECT 1`;
};

/** Bind a payload typed `unknown` upstream as a real jsonb object. */
export const jsonb = (value: unknown) => {
    return getSql().json(value as Parameters<Sql['json']>[0]);
};

export const closeEventStore = async (): Promise<void> => {
    if (sql !== null) {
        await sql.end();
        sql = null;
    }
    if (engineSql !== null) {
        await engineSql.end();
        engineSql = null;
    }
};

// The event log: `id` is the global total order, `playhead` the per-subject
// version, and the unique index the optimistic-concurrency guard. Cursors
// and subscription states live in the read store, not here.
//
// Every event is hash-chained to its predecessor (like EventSourcingDB's
// predecessorhash): a BEFORE INSERT trigger hashes the row over the previous
// event's hash, so any later tampering breaks every hash after it. The chain
// is linear because appends are serialized by the writer's advisory lock.
// Both roles create the schema at boot; the lock keeps two processes from racing on it.
const SCHEMA_LOCK = 4712;

// Index names are per schema: `IF NOT EXISTS` passes over a stale index of the name on another table.
const INDEXES = [
    { name: 'eventstore_aggregate_aggregate_id_playhead_key', shape: 'btree (aggregate, aggregate_id, playhead)' },
    { name: 'eventstore_payload', shape: 'gin (payload jsonb_path_ops)' },
];

/** What is wrong with the event store's indexes as `pg_indexes` lists them; empty when each is the needed one. */
export const indexProblems = (rows: { indexname: string; tablename: string; indexdef: string }[]): string[] =>
    INDEXES.flatMap(({ name, shape }) => {
        const row = rows.find((r) => r.indexname === name);
        if (row === undefined) return [`index ${name} is missing`];
        if (row.tablename !== 'eventstore' || !row.indexdef.includes(shape)) {
            return [`index ${name} is not the event store's: ${row.indexdef}`];
        }
        return [];
    });

export const ensureEventStoreSchema = async (): Promise<void> => {
    await getSql().begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`;
        await tx.unsafe(SCHEMA);
        const rows = await tx<{ indexname: string; tablename: string; indexdef: string }[]>`
            SELECT indexname, tablename, indexdef FROM pg_indexes
            WHERE schemaname = current_schema() AND indexname = ANY(${INDEXES.map((i) => i.name)})
        `;
        const problems = indexProblems(rows);
        if (problems.length > 0) throw new Misconfigured('PostgreSQL schema: ' + problems.join('; '));
    });
};

const SCHEMA = `
        CREATE EXTENSION IF NOT EXISTS pgcrypto;
        CREATE TABLE IF NOT EXISTS eventstore (
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            aggregate TEXT NOT NULL,
            aggregate_id TEXT NOT NULL,
            playhead INTEGER NOT NULL,
            event TEXT NOT NULL,
            source TEXT NOT NULL,
            correlation_id TEXT NOT NULL,
            payload JSONB NOT NULL,
            recorded_on TIMESTAMPTZ NOT NULL DEFAULT now(),
            predecessor_hash TEXT NOT NULL,
            hash TEXT NOT NULL,
            causation_id TEXT,
            UNIQUE (aggregate, aggregate_id, playhead)
        );
        -- The reaction (policy or process manager) whose command appended the event; a store made earlier gains it.
        ALTER TABLE eventstore ADD COLUMN IF NOT EXISTS causation_id TEXT;
        -- 0007 boundary reads select events by type and payload values.
        CREATE INDEX IF NOT EXISTS eventstore_payload ON eventstore USING gin (payload jsonb_path_ops);
        CREATE OR REPLACE FUNCTION eventstore_hash_chain() RETURNS trigger AS $$
        BEGIN
            SELECT hash INTO NEW.predecessor_hash
                FROM eventstore ORDER BY id DESC LIMIT 1;
            NEW.predecessor_hash := COALESCE(NEW.predecessor_hash, repeat('0', 64));
            NEW.recorded_on := COALESCE(NEW.recorded_on, now());
            -- A causation joins the hashed fields only when there is one, so earlier rows keep their hash.
            NEW.hash := encode(digest((jsonb_build_array(
                NEW.predecessor_hash, NEW.aggregate, NEW.aggregate_id,
                NEW.playhead, NEW.event, NEW.source, NEW.correlation_id,
                NEW.payload,
                to_char(NEW.recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
            ) || CASE WHEN NEW.causation_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(NEW.causation_id) END
            )::text, 'sha256'), 'hex');
            RETURN NEW;
        END $$ LANGUAGE plpgsql;
        CREATE OR REPLACE TRIGGER eventstore_hash_chain
            BEFORE INSERT ON eventstore
            FOR EACH ROW EXECUTE FUNCTION eventstore_hash_chain();
        CREATE OR REPLACE FUNCTION eventstore_append(
            preconditions JSONB, events JSONB, lock_key BIGINT
        ) RETURNS VOID AS $$
        DECLARE
            p JSONB;
            e JSONB;
            head INTEGER;
        BEGIN
            PERFORM pg_advisory_xact_lock(lock_key);
            FOR p IN SELECT * FROM jsonb_array_elements(preconditions) LOOP
                SELECT COALESCE(MAX(playhead), 0) INTO head FROM eventstore
                    WHERE aggregate = p->>'aggregate' AND aggregate_id = p->>'aggregateId';
                IF p->>'type' = 'isSubjectPristine' AND head > 0 THEN
                    RAISE EXCEPTION USING ERRCODE = 'ES409', MESSAGE = 'SUBJECT_NOT_PRISTINE', DETAIL = p->>'subject';
                END IF;
                IF p->>'type' = 'isSubjectPopulated' AND head = 0 THEN
                    RAISE EXCEPTION USING ERRCODE = 'ES409', MESSAGE = 'SUBJECT_NOT_POPULATED', DETAIL = p->>'subject';
                END IF;
                IF p->>'type' = 'isSubjectOnPlayhead' AND head <> (p->>'playhead')::INTEGER THEN
                    RAISE EXCEPTION USING ERRCODE = 'ES409', MESSAGE = 'CONCURRENCY_CONFLICT', DETAIL = p->>'subject';
                END IF;
                IF p->>'type' = 'isInstanceUnchangedSince' THEN
                    IF EXISTS (
                        SELECT 1 FROM eventstore s, jsonb_array_elements(p->'clauses') c
                        WHERE s.id > (p->>'position')::BIGINT
                            AND s.event = c->>'type' AND s.payload @> (c->'data')
                    ) THEN
                        RAISE EXCEPTION USING ERRCODE = 'ES409', MESSAGE = 'CONCURRENCY_CONFLICT', DETAIL = 'a consistency boundary';
                    END IF;
                END IF;
            END LOOP;
            FOR e IN SELECT * FROM jsonb_array_elements(events) LOOP
                INSERT INTO eventstore (
                    aggregate, aggregate_id, playhead,
                    event, source, correlation_id, payload, causation_id
                )
                VALUES (
                    e->>'aggregate', e->>'aggregateId', (
                        SELECT COALESCE(MAX(playhead), 0) + 1 FROM eventstore
                        WHERE aggregate = e->>'aggregate' AND aggregate_id = e->>'aggregateId'
                    ),
                    e->>'type', e->>'source', e->>'correlationId', e->'payload', e->>'causationId'
                );
            END LOOP;
            PERFORM pg_notify('eventstore', '');
        END $$ LANGUAGE plpgsql;
        -- Group commit: appends that queued while the last commit ran share one transaction and one
        -- WAL flush. Each runs in its own subtransaction, so a refused one leaves the others in.
        CREATE OR REPLACE FUNCTION eventstore_append_batch(
            items JSONB, lock_key BIGINT
        ) RETURNS JSONB AS $$
        DECLARE
            item JSONB;
            results JSONB := '[]'::jsonb;
            detail TEXT;
        BEGIN
            PERFORM pg_advisory_xact_lock(lock_key);
            FOR item IN SELECT * FROM jsonb_array_elements(items) LOOP
                BEGIN
                    PERFORM eventstore_append(item->'preconditions', item->'events', lock_key);
                    results := results || jsonb_build_array(NULL::jsonb);
                EXCEPTION WHEN OTHERS THEN
                    GET STACKED DIAGNOSTICS detail = PG_EXCEPTION_DETAIL;
                    results := results || jsonb_build_array(jsonb_build_object(
                        'state', SQLSTATE, 'message', SQLERRM, 'detail', detail
                    ));
                END;
            END LOOP;
            RETURN results;
        END $$ LANGUAGE plpgsql;
`;

/**
 * Recompute every hash against its stored predecessor - a tampered, deleted
 * or reordered event breaks the chain at the first bad row. Returns the id
 * of that row, or null if the whole log is intact.
 */
export const verifyEventChain = async (): Promise<string | null> => {
    const [row] = await getSql()`
        SELECT min(id) AS broken_at FROM (
            SELECT id,
                hash <> encode(digest((jsonb_build_array(
                    predecessor_hash, aggregate, aggregate_id,
                    playhead, event, source, correlation_id,
                    payload,
                    to_char(recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                ) || CASE WHEN causation_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(causation_id) END
                )::text, 'sha256'), 'hex') AS bad_hash,
                predecessor_hash <> COALESCE(
                    lag(hash) OVER (ORDER BY id), repeat('0', 64)
                ) AS bad_link
            FROM eventstore
        ) checked
        WHERE bad_hash OR bad_link
    `;

    return row.broken_at === null ? null : String(row.broken_at);
};
