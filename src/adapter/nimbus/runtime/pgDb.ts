import postgres from 'postgres';
import { Misconfigured } from '../shared/errors.ts';
import { PG_GRANTS } from '../names.ts'; // @v06

export type Sql = ReturnType<typeof postgres>;

// Below the feed read deadline (10 s): a handshake that hangs surfaces as its own connect timeout,
// and a refused credential (28P01) names itself instead of being read as an outage after 10 s.
const PG_CONNECT_TIMEOUT_S = 5;
/** The server ends a transaction that is idle this long, so a process that stands still cannot keep the append lock. */
export const IDLE_TRANSACTION_MS = 5_000;

/** A call that got no answer in time: transient, the caller tries it again. */
export class ReadTimeout extends Error {
    override name = 'ReadTimeout';
}

// A bound turns the silence of a lost store into a failed read. The one of writes is wider: a busy event loop can
// hold up a healthy append for longer than a read may take.
export const READ_DEADLINE_MS = 10_000;
export const WRITE_DEADLINE_MS = 20_000;
/** The server ends a statement at the deadline; without an answer this much later the connection is taken for dead. */
const SILENT_AFTER_MS = 1_000;

// After an answer that broke off, the driver puts the rows of its next one behind as many empty places.
const whole = <T>(rows: T): T =>
    Array.isArray(rows) && rows.length > 0 && !(0 in rows) ? rows.filter(() => true) as T : rows;

/** The server takes no writes (it was the primary before a failover); a new connection may reach the one that does. */
export const READ_ONLY = '25006';

/** The server refused the statement and the connection lives on; after any other failure nobody knows. */
const onlyRefused = (error: unknown): boolean => {
    const e = error as { name?: unknown; severity?: unknown } | null;
    return e?.name === 'PostgresError' && e.severity === 'ERROR';
};

/**
 * At most `size` connections, each a client of its own that is lent to one call at a time. The driver's own pool
 * connects again for calls it has queued, also after its end, so it never gets to queue one.
 */
export class Pool {
    private idle: Sql[] = [];
    private lent = new Set<Sql>();
    private taken = 0;
    private waiting: ((sql: Sql) => void)[] = [];
    private freed: (() => void)[] = [];
    private stale = new WeakSet<Sql>();

    /** `limit` is the `statement_timeout` of its connections. */
    constructor(private readonly open: (limit: number) => Sql, readonly size: number, readonly limit: number) {}

    /** One call that ends for the caller after `ms`, the wait for a free connection included. */
    async call<T>(query: (sql: Sql) => PromiseLike<T>, ms: number): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let give: ((sql: Sql) => void) | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                this.waiting = this.waiting.filter((waiter) => waiter !== give);
                reject(new ReadTimeout(`the event store gave no answer within ${Math.round(ms)} ms`));
            }, ms);
        });
        try {
            const free = this.take();
            const sql = free ?? await Promise.race([
                new Promise<Sql>((resolve) => this.waiting.push(give = resolve)),
                deadline,
            ]);
            const answer = (async () => whole(await query(sql)))();
            void this.settled(sql, answer);
            return await Promise.race([answer, deadline]);
        } finally {
            clearTimeout(timer);
        }
    }

    get full(): boolean {
        return this.taken >= this.size;
    }

    /** Resolves once a call would get a connection at once. */
    async room(): Promise<void> {
        while (this.full) await new Promise<void>((resolve) => this.freed.push(resolve));
    }

    private take(): Sql | undefined {
        if (this.full) return undefined;
        this.taken++;
        return this.idle.pop() ?? this.open(this.limit);
    }

    // The place is free when the server is done, not when the caller gave up: a closed socket ends no statement there.
    private async settled(sql: Sql, answer: Promise<unknown>): Promise<void> {
        this.lent.add(sql);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const silent = new Promise<true>((resolve) => {
            timer = setTimeout(() => resolve(true), this.limit + SILENT_AFTER_MS);
        });
        const left = await Promise.race([
            answer.then(() => false, (error) => {
                // The driver tells of a reset before it marks the socket as closed: a call sent there is never answered.
                if (!onlyRefused(error)) this.stale.add(sql);
                return (error as { code?: unknown } | null)?.code === READ_ONLY;
            }),
            silent,
        ]);
        clearTimeout(timer);
        // One that was replaced already says nothing about those opened since.
        if (left && !this.stale.has(sql)) renew();
        this.lent.delete(sql);
        this.taken--;
        if (this.stale.has(sql)) drop(sql);
        else this.idle.push(sql);
        const next = this.waiting.shift();
        if (next !== undefined) next(this.take()!);
        for (const wake of this.freed.splice(0)) wake();
    }

    /** Every connection of now is replaced: the idle ones at once, a lent one when its call is over. */
    renew(): void {
        for (const sql of this.idle.splice(0)) drop(sql);
        for (const sql of this.lent) this.stale.add(sql);
    }

    async end(): Promise<void> {
        await Promise.all([...this.idle.splice(0), ...this.lent].map((sql) => sql.end()));
    }
}

// The driver's own codes: the connection was refused, lost or never made, or the name did not resolve.
const DRIVER_TRANSIENT =
    /^(CONNECTION_(CLOSED|ENDED|DESTROYED)|CONNECT_TIMEOUT|E(CONNREFUSED|CONNRESET|TIMEDOUT|PIPE|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH))$/;
// Class 08 (connection) except a protocol violation, 57014 (the statement_timeout of the connection), 57P01 to 57P03 (going down or starting), 53300 (too
// many connections), 40001 and 40P01 (a lost transaction), 55P03 (a lock not given within its timeout),
// 25P03 (a transaction ended by the server for doing nothing), 53100 and 53200 (disk or memory full),
// 25006 (a standby, or a server that takes no writes at the moment).
const SQLSTATE_TRANSIENT = /^(08(?!P01)[0-9A-Z]{3}|57014|57P0[123]|53[123]00|40001|40P01|55P03|25P03|25006)$/;
// Class 28 (credentials), a missing database or table, 42501 (a role without the rights the app needs).
// 42P07 and 42710: the schema holds a table, index or object of the name the app's schema creates.
const SQLSTATE_MISCONFIGURED = /^(28[0-9A-Z]{3}|3D000|42501|42703|42P01|42P07|42710)$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** Transient, misconfigured, fatal, or null for an error not of PostgreSQL. */
export const classifyPostgres = (error: unknown): 'transient' | 'misconfigured' | 'fatal' | null => {
    if (error instanceof Misconfigured) return 'misconfigured';
    if (error instanceof ReadTimeout) return 'transient';
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== 'string') return null;
    if (DRIVER_TRANSIENT.test(code) || SQLSTATE_TRANSIENT.test(code)) return 'transient';
    if (SQLSTATE_MISCONFIGURED.test(code)) return 'misconfigured';
    return SQLSTATE.test(code) ? 'fatal' : null;
};

const drop = (sql: Sql): void => void sql.end({ timeout: 0 }).catch(() => {});

type Pools = { commands: Pool; appends: Pool; feeds: Pool; listener: Sql };
let pools: Pools | null = null;
let openListener: () => Sql;
let renewed: () => void = () => {};

/** `reads` connections for commands beside the one that appends; the feeds have their own, so no burst starves them. */
export const setupEventStore = (url: string, reads = 9): void => {
    const open = (limit: number) =>
        postgres(url, {
            max: 1,
            onnotice: () => {},
            connect_timeout: PG_CONNECT_TIMEOUT_S,
            // The default pause of the driver grows beyond the deadline of a read.
            backoff: (failures: number) => Math.min(3 ** failures / 100, 1),
            // The driver reads its array types on every new connection outside any query; a reset there would end the process.
            fetch_types: false,
            connection: {
                statement_timeout: limit,
                idle_in_transaction_session_timeout: IDLE_TRANSACTION_MS,
                // Another default of the database reads before the append lock is there, so two writers both pass.
                default_transaction_isolation: 'read committed' as const,
            },
        });
    openListener = () => open(READ_DEADLINE_MS);
    pools = {
        commands: new Pool(open, reads, READ_DEADLINE_MS),
        // One batch is in flight at a time, so one connection appends.
        appends: new Pool(open, 1, WRITE_DEADLINE_MS),
        feeds: new Pool(open, 3, READ_DEADLINE_MS),
        listener: openListener(),
    };
};

const opened = (): Pools => {
    if (pools === null) throw new Error('Event store is not initialized - call setupEventStore first.');
    return pools;
};

export const commands = (): Pool => opened().commands;
export const appends = (): Pool => opened().appends;
export const feeds = (): Pool => opened().feeds;
export const listener = (): Sql => opened().listener;

/** What runs after the connections were replaced; the wake of the feeds listens on one of them. */
export const onRenewed = (then: () => void): void => {
    renewed = then;
};

/** A silent or demoted server would keep every later call that gets one of the connections of now. */
export const renew = (): void => {
    if (pools === null) return;
    for (const pool of [pools.commands, pools.appends, pools.feeds]) pool.renew();
    drop(pools.listener);
    pools.listener = openListener();
    renewed();
};

/** One read of a command or a query. */
export const read = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => commands().call(query, READ_DEADLINE_MS);

/** Bind a payload typed `unknown` upstream as a real jsonb object. */
export const jsonb = (sql: Sql, value: unknown) => sql.json(value as Parameters<Sql['json']>[0]);

export const closeEventStore = async (): Promise<void> => {
    if (pools === null) return;
    const { commands, appends, feeds, listener } = pools;
    pools = null;
    await Promise.all([commands.end(), appends.end(), feeds.end(), listener.end()]);
};

// The event log: `id` is the global total order, `playhead` the per-subject
// version, and the unique index the optimistic-concurrency guard. Cursors
// and subscription states live in the read store, not here.
//
// Every event is hash-chained to its predecessor by a BEFORE INSERT trigger, so a later
// change of a row shows; the writer's advisory lock keeps the chain linear.
export const SCHEMA_LOCK = 4712;
/** A schema statement that waits for a table holds up every statement behind it, so it gives up early. */
export const SCHEMA_LOCK_TIMEOUT_MS = 2_000;

// Index names are per schema: `IF NOT EXISTS` passes over a stale index of the name on another table.
const INDEXES = [
    { name: 'eventstore_aggregate_aggregate_id_playhead_key', shape: 'btree (aggregate, aggregate_id, playhead)' },
    { name: 'eventstore_payload', shape: 'gin (payload jsonb_path_ops)' },
];

type Index = { indexname: string; tablename: string; indexdef: string };

const COLUMNS = `
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            aggregate TEXT NOT NULL,
            aggregate_id TEXT NOT NULL,
            playhead INTEGER NOT NULL,
            event TEXT NOT NULL,
            source TEXT NOT NULL,
            correlation_id TEXT,
            payload JSONB NOT NULL,
            recorded_on TIMESTAMPTZ NOT NULL DEFAULT now(),
            predecessor_hash TEXT,
            hash TEXT,
            causation_id TEXT,
            hash_version INTEGER,
            specversion TEXT,
            datacontenttype TEXT,
            traceparent TEXT,
            tracestate TEXT,
            caller JSONB`;
const ADDED: Record<string, string> = {
    causation_id: 'TEXT',
    predecessor_hash: 'TEXT',
    hash: 'TEXT',
    hash_version: 'INTEGER',
    specversion: 'TEXT',
    datacontenttype: 'TEXT',
    traceparent: 'TEXT',
    tracestate: 'TEXT',
    caller: 'JSONB',
};

/** The formula of the chain, version 1: rows of 0.3 keep it, verify reads them with it. */
const hashOf = (row: string): string =>
    `encode(sha256(convert_to(jsonb_build_array(
        ${row}.predecessor_hash, ${row}.id, '/' || ${row}.aggregate || '/' || ${row}.aggregate_id, ${row}.event,
        ${row}.source, ${row}.correlation_id, ${row}.causation_id, ${row}.payload,
        to_char(${row}.recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    )::text, 'UTF8')), 'hex')`;

/** The time as the official client formats it before it hashes (RFC 3339 with the fraction cut after its last digit). */
export const timeText = (at: string): string =>
    `(regexp_replace(to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '\\.?0+$', '') || 'Z')`;

/** The formula of EventSourcingDB, version 2, over the fields as text; a missing one is `-`. */
export const HASH_V2 = 'event_hash_v2';

/** The data of an `eventstore` row as EventSourcingDB holds it: the payload in the `nimbusMeta` envelope. */
export const DATA_V2 = 'eventstore_data_v2';

// @v06 {
/** R17-92: the envelope with the stored version beside the other parts; version 1 leaves it out, as DATA_V2 does. */
export const DATA_V3 = 'eventstore_data_v3';

// @v06 }
/** The data text of a row, the one the hash of version 2 covers and the official client is handed. */
// @v05only {
// export const dataV2Of = (row: string): string =>
//     `${DATA_V2}(${row}.payload, ${row}.correlation_id, ${row}.causation_id, ${row}.caller)`;
// @v05only }
// @v06 {
export const dataV2Of = (row: string): string =>
    `${DATA_V3}(${row}.payload, ${row}.correlation_id, ${row}.causation_id, ${row}.caller, ${row}.event_version)`;
// @v06 }

/** Version 2 over an `eventstore` row in the EventSourcingDB shape (0003 section 4). */
const hashV2Of = (row: string): string =>
    `${HASH_V2}(${row}.specversion, ${row}.id::text, ${row}.predecessor_hash, ${timeText(row + '.recorded_on')},
        ${row}.source, '/' || ${row}.aggregate || '/' || ${row}.aggregate_id, ${row}.event, ${row}.datacontenttype,
        ${row}.traceparent, ${row}.tracestate, ${dataV2Of(row)})`;

/** Version 2 over a `personal_events` row: its subject is the data subject, or `record/field`. */
export const personalHashOf = (row: string): string =>
    `${HASH_V2}(${row}.specversion, ${row}.id::text, ${row}.predecessorhash, ${timeText(row + '.time')},
        ${row}.source, ${row}.subject, ${row}.type, ${row}.datacontenttype,
        ${row}.traceparent, ${row}.tracestate, ${row}.data::text)`;

export const ZERO_HASH = '0'.repeat(64);

// The triggers of a table fire in the order of their names. The one of an older release, made again when that
// release boots, sorts before this one, so this one writes last.
// @v05only {
// const TRIGGER = 'eventstore_hash_chain_v2';
// const OLDER_TRIGGERS = ['eventstore_hash_chain', 'eventstore_hash_chain_v1'];
// @v05only }
// @v06 {
const TRIGGER = 'eventstore_hash_chain_v3';
const OLDER_TRIGGERS = ['eventstore_hash_chain', 'eventstore_hash_chain_v1', 'eventstore_hash_chain_v2'];
// @v06 }

const HASH_FUNCTION = {
    name: HASH_V2,
    head: `(p_specversion TEXT, p_id TEXT, p_predecessorhash TEXT, p_time TEXT, p_source TEXT, p_subject TEXT,
        p_type TEXT, p_datacontenttype TEXT, p_traceparent TEXT, p_tracestate TEXT, p_data TEXT) RETURNS TEXT`,
    body: `
        BEGIN
            RETURN 'esdb:hash:v2:' || encode(sha256(convert_to(array_to_string(ARRAY[
                'esdb:hash:v2:', COALESCE(p_specversion, '-'), COALESCE(p_id, '-'), COALESCE(p_predecessorhash, '-'),
                COALESCE(p_time, '-'), COALESCE(p_source, '-'), COALESCE(p_subject, '-'), COALESCE(p_type, '-'),
                COALESCE(p_datacontenttype, '-'), COALESCE(p_traceparent, '-'), COALESCE(p_tracestate, '-'),
                COALESCE(p_data, '-')
            ], E'\\n'), 'UTF8')), 'hex');
        END `,
};

// Each release calls the functions of its own version. A changed body needs a new version in its name.
const FUNCTIONS = [
    HASH_FUNCTION,
    {
        // The same envelope as on EventSourcingDB, so the hash covers correlation, causation and caller there too.
        name: DATA_V2,
        head: '(p_payload JSONB, p_correlation TEXT, p_causation TEXT, p_caller JSONB) RETURNS TEXT',
        body: `
        BEGIN
            RETURN jsonb_build_object('payload', p_payload, 'nimbusMeta',
                CASE WHEN p_correlation IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('correlationid', p_correlation) END
                || CASE WHEN p_causation IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('causationid', p_causation) END
                || CASE WHEN p_caller IS NULL OR p_caller = 'null'::jsonb THEN '{}'::jsonb
                    ELSE jsonb_build_object('caller', p_caller) END
            )::text;
        END `,
    },
    {
        name: TRIGGER,
        head: '() RETURNS trigger',
        body: `
        BEGIN
            SELECT hash INTO NEW.predecessor_hash
                FROM eventstore WHERE id < NEW.id ORDER BY id DESC LIMIT 1;
            NEW.predecessor_hash := COALESCE(NEW.predecessor_hash, repeat('0', 64));
            NEW.recorded_on := COALESCE(NEW.recorded_on, now());
            NEW.specversion := '1.0';
            NEW.datacontenttype := 'application/json';
            NEW.hash_version := 2;
            NEW.hash := ${hashV2Of('NEW')};
            RETURN NEW;
        END `,
    },
    {
        // One write: the events and, in the same transaction, the personal rows, the secrets and the erasures (0003).
        name: 'eventstore_append_v2',
        head: '(item JSONB, lock_key BIGINT) RETURNS VOID',
        body: `
        DECLARE
            p JSONB;
            e JSONB;
            r JSONB;
            head INTEGER;
            ids BIGINT[] := '{}';
            added BIGINT;
            pos BIGINT;
        BEGIN
            PERFORM pg_advisory_xact_lock(lock_key);
            FOR p IN SELECT * FROM jsonb_array_elements(item->'preconditions') LOOP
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
                            AND s.event = c->>'type' AND s.payload @> (c->'data') AND NOT c ? 'personal'
                    ) THEN
                        RAISE EXCEPTION USING ERRCODE = 'ES409', MESSAGE = 'CONCURRENCY_CONFLICT', DETAIL = 'a consistency boundary';
                    END IF;
                    -- A personal value is compared by its keyed hash, written in this transaction too (R15-59).
                    IF jsonb_path_exists(p->'clauses', '$[*].personal') THEN
                        IF EXISTS (
                            SELECT 1 FROM eventstore s, jsonb_array_elements(p->'clauses') c
                            WHERE c ? 'personal' AND s.id > (p->>'position')::BIGINT
                                AND s.event = c->>'type' AND s.payload @> (c->'data')
                                AND NOT EXISTS (
                                    SELECT 1 FROM jsonb_each_text(c->'personal') k
                                    WHERE NOT EXISTS (
                                        SELECT 1 FROM personal_lookup l WHERE l.event_id = s.id::text
                                            AND l.scope = s.event || '/' || k.key AND l.hash = k.value
                                    )
                                )
                        ) THEN
                            RAISE EXCEPTION USING ERRCODE = 'ES409', MESSAGE = 'CONCURRENCY_CONFLICT', DETAIL = 'a consistency boundary';
                        END IF;
                    END IF;
                END IF;
            END LOOP;
            FOR e IN SELECT * FROM jsonb_array_elements(item->'events') LOOP
                INSERT INTO eventstore (
                    aggregate, aggregate_id, playhead,
                    event, source, correlation_id, payload, causation_id, caller, traceparent, tracestate
                )
                VALUES (
                    e->>'aggregate', e->>'aggregateId', (
                        SELECT COALESCE(MAX(playhead), 0) + 1 FROM eventstore
                        WHERE aggregate = e->>'aggregate' AND aggregate_id = e->>'aggregateId'
                    ),
                    e->>'type', e->>'source', e->>'correlationId', e->'payload', e->>'causationId',
                    NULLIF(e->'caller', 'null'::jsonb), e->>'traceparent', e->>'tracestate'
                )
                RETURNING id INTO added;
                ids := ids || added;
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(item->'personal', '[]')) LOOP
                INSERT INTO personal_events (subject, source, type, data, traceparent, tracestate, event_id)
                VALUES (r->>'subject', r->>'source', r->>'type', r->'data', r->>'traceparent', r->>'tracestate',
                    ids[(r->>'event')::INTEGER + 1]::TEXT)
                RETURNING position INTO pos;
                PERFORM personal_newest_v1(r, pos, ids[(r->>'event')::INTEGER + 1]::TEXT, false);
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(item->'lookups', '[]')) LOOP
                INSERT INTO personal_lookup (scope, hash, subject, event_id)
                VALUES (r->>'scope', r->>'hash', r->>'subject', ids[(r->>'event')::INTEGER + 1]::TEXT);
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(item->'secrets', '[]')) LOOP
                PERFORM personal_secret_v1(r);
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(item->'forget', '[]')) LOOP
                PERFORM personal_forget_v1(r->>'subject', r->'tables');
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(item->'erase', '[]')) LOOP
                PERFORM personal_erase_v1(r->>'subject', r->'tables');
            END LOOP;
            PERFORM pg_notify('eventstore', '');
        END `,
    },
    {
        // Group commit: appends that queued while the last commit ran share one transaction and one
        // WAL flush. Each runs in its own subtransaction, so a refused one leaves the others in.
        name: 'eventstore_append_batch_v2',
        head: '(items JSONB, lock_key BIGINT) RETURNS JSONB',
        body: `
        DECLARE
            item JSONB;
            results JSONB := '[]'::jsonb;
            detail TEXT;
        BEGIN
            PERFORM pg_advisory_xact_lock(lock_key);
            FOR item IN SELECT * FROM jsonb_array_elements(items) LOOP
                BEGIN
                    PERFORM eventstore_append_v2(item, lock_key);
                    results := results || jsonb_build_array(NULL::jsonb);
                EXCEPTION WHEN OTHERS THEN
                    GET STACKED DIAGNOSTICS detail = PG_EXCEPTION_DETAIL;
                    results := results || jsonb_build_array(jsonb_build_object(
                        'state', SQLSTATE, 'message', SQLERRM, 'detail', detail
                    ));
                END;
            END LOOP;
            RETURN results;
        END `,
    },
];
// @v05 {
type SqlFunction = { name: string; head: string; body: string };

/** A function of 0.4 under a new name with its body edited; a 0.4 process keeps calling the old one. */
const derived = (from: readonly SqlFunction[], name: string, to: string, edits: [string, string][]): SqlFunction => {
    const base = from.find((f) => f.name === name)!;
    const body = edits.reduce((text, [old, now]) => {
        if (!text.includes(old)) throw new Error(`${name} has no ${old}`);
        return text.replaceAll(old, now);
    }, base.body);
    return { name: to, head: base.head, body };
};

// R16-22: 0.5 writes the key id of each new lookup row and `encrypt` secret.
FUNCTIONS.push(
    derived(FUNCTIONS, 'eventstore_append_v2', 'eventstore_append_v3', [
        [
            'personal_lookup (scope, hash, subject, event_id)',
            'personal_lookup (scope, hash, subject, event_id, key_id)',
        ],
        ["ids[(r->>'event')::INTEGER + 1]::TEXT);", "ids[(r->>'event')::INTEGER + 1]::TEXT, r->>'keyId');"],
        ['personal_secret_v1(r)', 'personal_secret_v2(r)'],
    ]),
    derived(FUNCTIONS, 'eventstore_append_batch_v2', 'eventstore_append_batch_v3', [
        ['eventstore_append_v2(item, lock_key)', 'eventstore_append_v3(item, lock_key)'],
    ]),
);
// @v05 }
// @v06 {
// R17-92: 0.6 stores the version of an event of version 2 or more, and hashes it with the envelope.
FUNCTIONS.push(
    {
        name: DATA_V3,
        head: '(p_payload JSONB, p_correlation TEXT, p_causation TEXT, p_caller JSONB, p_version INTEGER) RETURNS TEXT',
        body: `
        BEGIN
            RETURN jsonb_build_object('payload', p_payload, 'nimbusMeta',
                CASE WHEN p_correlation IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('correlationid', p_correlation) END
                || CASE WHEN p_causation IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('causationid', p_causation) END
                || CASE WHEN p_caller IS NULL OR p_caller = 'null'::jsonb THEN '{}'::jsonb
                    ELSE jsonb_build_object('caller', p_caller) END
                || CASE WHEN p_version IS NULL OR p_version <= 1 THEN '{}'::jsonb
                    ELSE jsonb_build_object('version', p_version) END
            )::text;
        END `,
    },
    derived(FUNCTIONS, 'eventstore_append_v3', 'eventstore_append_v4', [
        [
            'causation_id, caller, traceparent, tracestate\n',
            'causation_id, caller, traceparent, tracestate, event_version\n',
        ],
        ["e->>'traceparent', e->>'tracestate'\n", "e->>'traceparent', e->>'tracestate', (e->>'version')::INTEGER\n"],
    ]),
    derived(FUNCTIONS, 'eventstore_append_batch_v3', 'eventstore_append_batch_v4', [
        ['eventstore_append_v3(item, lock_key)', 'eventstore_append_v4(item, lock_key)'],
    ]),
);
// @v06 }

type Catalog = {
    present: boolean;
    columns: string[];
    needed: string[];
    triggers: string[];
    functions: Record<string, string>;
    indexes: Index[];
    /** Whether the app's role or every role may still delete rows; null before the table exists. */
    deletable: boolean | null;
};

/** What the database holds of the schema, read without a lock on the table. */
const readCatalog = async (): Promise<Catalog> => {
    const names = (all: readonly { name: string }[]) => all.map(({ name }) => `'${name}'`).join(', ');
    const [row] = await read((sql) =>
        sql.unsafe<{ catalog: Catalog }[]>(`
            WITH store AS (SELECT to_regclass(quote_ident(current_schema()) || '.eventstore')::oid AS oid),
            fields AS (SELECT a.attname, a.attnotnull FROM pg_attribute a, store
                WHERE a.attrelid = store.oid AND a.attnum > 0 AND NOT a.attisdropped)
            SELECT jsonb_build_object(
                'present', (SELECT oid IS NOT NULL FROM store),
                'columns', (SELECT COALESCE(jsonb_agg(attname), '[]') FROM fields),
                'needed', (SELECT COALESCE(jsonb_agg(attname) FILTER (WHERE attnotnull), '[]') FROM fields),
                'triggers', (SELECT COALESCE(jsonb_agg(t.tgname), '[]') FROM pg_trigger t, store
                    WHERE t.tgrelid = store.oid AND NOT t.tgisinternal),
                'functions', (SELECT COALESCE(jsonb_object_agg(p.proname, p.prosrc), '{}') FROM pg_proc p
                    WHERE p.pronamespace = current_schema()::regnamespace AND p.proname IN (${names(FUNCTIONS)})),
                'deletable', (SELECT c.relacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(c.relacl) a
                        WHERE a.privilege_type IN ('DELETE', 'TRUNCATE')
                            AND (a.grantee = 0 OR a.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)))
                    FROM pg_class c, store WHERE c.oid = store.oid),
                'indexes', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                        'indexname', indexname, 'tablename', tablename, 'indexdef', indexdef)), '[]') FROM pg_indexes
                    WHERE schemaname = current_schema() AND indexname IN (${names(INDEXES)}))
            ) AS catalog`)
    );
    return row.catalog;
};

const OWN_COLUMNS = [...COLUMNS.matchAll(/^ *(\w+) /gm)].map((m) => m[1]).filter((name) => !(name in ADDED));

// @v06 {
/** R17-92: the stored version, null for version 1; a fresh table gets it right after it is made. */
const EVENT_VERSION_COLUMN = 'ALTER TABLE eventstore ADD COLUMN IF NOT EXISTS event_version INTEGER';

// @v06 }
/** What no schema statement mends: a table or an index of the name that is not the event store's. */
export const schemaProblems = (have: Pick<Catalog, 'present' | 'columns' | 'indexes'>): string[] => {
    const problems = INDEXES.flatMap(({ name, shape }) => {
        const row = have.indexes.find((r) => r.indexname === name);
        return row === undefined || (row.tablename === 'eventstore' && row.indexdef.includes(shape))
            ? []
            : [`index ${name} is not the event store's: ${row.indexdef}`];
    });
    if (!have.present) return problems;
    const lacking = OWN_COLUMNS.filter((name) => !have.columns.includes(name));
    if (lacking.length > 0) problems.push(`table eventstore has no column ${lacking.join(', ')}`);
    const unique = INDEXES[0].name;
    if (!have.indexes.some((r) => r.indexname === unique)) problems.push(`index ${unique} is missing`);
    return problems;
};

/** The statements from what the database holds to this release, each harmless when another process was first. */
const missing = (have: Catalog): string[] => {
    const statements: string[] = [];
    if (!have.present) {
        statements.push(`CREATE TABLE IF NOT EXISTS eventstore (${COLUMNS},
            UNIQUE (aggregate, aggregate_id, playhead)
        )`);
    } else {
        const changes = Object.entries(ADDED).filter(([name]) => !have.columns.includes(name))
            .map(([name, type]) => `ADD COLUMN IF NOT EXISTS ${name} ${type}`);
        if (have.needed.includes('correlation_id')) changes.push('ALTER COLUMN correlation_id DROP NOT NULL');
        if (changes.length > 0) statements.push(`ALTER TABLE eventstore ${changes.join(', ')}`);
    }
    if (!have.columns.includes('event_version')) statements.push(EVENT_VERSION_COLUMN); // @v06
    // 0007 boundary reads select events by type and payload values.
    if (!have.indexes.some((i) => i.indexname === 'eventstore_payload')) {
        statements.push(
            'CREATE INDEX IF NOT EXISTS eventstore_payload ON eventstore USING gin (payload jsonb_path_ops)',
        );
    }
    for (const { name, head, body } of FUNCTIONS) {
        if (have.functions[name] === body) continue;
        statements.push(`CREATE OR REPLACE FUNCTION ${name}${head} AS $$${body}$$ LANGUAGE plpgsql`);
    }
    if (!have.triggers.includes(TRIGGER)) {
        statements.push(
            `CREATE OR REPLACE TRIGGER ${TRIGGER} BEFORE INSERT ON eventstore FOR EACH ROW EXECUTE FUNCTION ${TRIGGER}()`,
        );
    }
    for (const older of OLDER_TRIGGERS) {
        if (have.triggers.includes(older)) statements.push(`DROP TRIGGER IF EXISTS ${older} ON eventstore`);
    }
    // R15-35: the history is never deleted by the app. A superuser passes over privileges, so deploy with another role.
    if (have.deletable !== false) statements.push('REVOKE DELETE, TRUNCATE ON eventstore FROM PUBLIC, CURRENT_USER');
    return statements;
};

/**
 * Both roles make the schema at boot. A complete one is only read: a schema statement would queue behind a long
 * reader, and every statement of the app behind that.
 */
export const ensureEventStoreSchema = async (): Promise<void> => {
    const have = await readCatalog();
    const problems = schemaProblems(have);
    if (problems.length > 0) throw new Misconfigured('PostgreSQL schema: ' + problems.join('; '));
    const statements = missing(have);
    if (statements.length === 0) return;
    // One message without parameters is one transaction, so a lost connection leaves nothing half made. An index on a
    // large table takes longer than any deadline: the server completes it, and a later try finds it done.
    await appends().call((sql) =>
        sql.unsafe([
            `SELECT set_config('statement_timeout', '0', true), set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
            `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
            ...statements,
        ].join(';\n')), WRITE_DEADLINE_MS);
};

/** A role name the migrate step writes into its statements: a plain identifier, never quoted text. */
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * R15-35, the migrate step: run with the owner's credentials, it brings the schema up to this release and lets the
 * app's role read and append the history, nothing more. Not the owner, the app's role cannot grant itself DELETE.
 */
export const migrateSchema = async (appRole: string): Promise<{ owner: string; appRole: string }> => {
    if (!ROLE_NAME.test(appRole)) throw new Misconfigured(`APP_DB_ROLE "${appRole}" is no plain role name`);
    const [{ owner }] = await read((sql) => sql<{ owner: string }[]>`SELECT current_user AS owner`);
    if (owner === appRole) {
        throw new Misconfigured(
            `the migrate step runs as ${owner}, the app's own role: give it the owner's credentials`,
        );
    }
    await ensureEventStoreSchema();
    await appends().call((sql) =>
        sql.unsafe([
            `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
            // The app makes the tables of its own (sign-in, custom field indexes) and owns those.
            `DO $$ BEGIN EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO ${appRole}', current_schema()); END $$`,
            `GRANT SELECT, INSERT ON eventstore TO ${appRole}`,
            `REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON eventstore FROM ${appRole}`,
            ...PG_GRANTS.map((table) => `GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${appRole}`), // @v06
        ].join(';\n')), WRITE_DEADLINE_MS);
    return { owner, appRole };
};

export type ChainReport = { intact: boolean; brokenAt: string | null; checked: number; unchecked: number };

/** Rows of one read of `ops verify`. */
export const VERIFY_PAGE = 5_000;

/**
 * Computes the chain again from its first row of a version on, each row with the formula its version names; the rows
 * of older releases before it are counted. A row of version 1 after one of version 2 is broken (R15-37).
 * It reads in pages up to the head at its start: one long read would hold up a schema change, and that all appends.
 */
export const verifyEventChain = async (): Promise<ChainReport> => {
    const [{ head }] = await read((sql) => sql`SELECT COALESCE(MAX(id), 0)::text AS head FROM eventstore`);
    let [after, before, sealed, upgraded] = ['0', null as string | null, false, false];
    const report = { brokenAt: null as string | null, checked: 0, unchecked: 0 };
    for (;;) {
        const [page] = await read((sql) =>
            sql.unsafe(
                `WITH page AS (
                    SELECT * FROM eventstore WHERE id > $1::bigint AND id <= $2::bigint ORDER BY id LIMIT ${VERIFY_PAGE}
                ), chain AS (
                    SELECT id, hash, hash_version,
                        $4::boolean OR COALESCE(bool_or(hash_version IN (1, 2)) OVER (ORDER BY id), false) AS sealed,
                        hash_version IS NULL OR hash_version NOT IN (1, 2)
                            OR (hash_version = 1 AND ($5::boolean OR COALESCE(bool_or(hash_version = 2) OVER (
                                ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), false)))
                            OR hash IS DISTINCT FROM
                                CASE WHEN hash_version = 2 THEN ${hashV2Of('page')} ELSE ${hashOf('page')} END
                            OR predecessor_hash IS DISTINCT FROM
                                COALESCE(lag(hash, 1, $3::text) OVER (ORDER BY id), repeat('0', 64)) AS bad
                    FROM page
                )
                SELECT count(*)::int AS rows, max(id)::text AS last, (array_agg(hash ORDER BY id DESC))[1] AS hash,
                    (min(id) FILTER (WHERE sealed AND bad))::text AS broken_at,
                    (count(*) FILTER (WHERE sealed))::int AS checked,
                    COALESCE(bool_or(hash_version = 2), false) AS upgraded
                FROM chain`,
                [after, head, before, sealed, upgraded],
            )
        );
        report.checked += page.checked;
        report.unchecked += page.rows - page.checked;
        report.brokenAt ??= page.broken_at;
        if (page.rows < VERIFY_PAGE) return { intact: report.brokenAt === null, ...report };
        [after, before, sealed, upgraded] = [page.last, page.hash, report.checked > 0, upgraded || page.upgraded];
    }
};

// ---- 0003: personal_events, secrets, forgotten and the outbox of the EventSourcingDB target ----

const PERSONAL_TRIGGER = 'personal_events_hash_chain_v2';

// One chain per subject: the lock orders the writers of a subject, and the id is drawn under it.
const PERSONAL_FUNCTIONS = [
    HASH_FUNCTION,
    {
        name: PERSONAL_TRIGGER,
        head: '() RETURNS trigger',
        body: `
        BEGIN
            PERFORM pg_advisory_xact_lock(hashtext('personal_events'), hashtext(NEW.subject));
            NEW.id := nextval(pg_get_serial_sequence('personal_events', 'id'));
            NEW.position := nextval(pg_get_serial_sequence('personal_events', 'position'));
            SELECT hash INTO NEW.predecessorhash
                FROM personal_events WHERE subject = NEW.subject ORDER BY position DESC LIMIT 1;
            NEW.predecessorhash := COALESCE(NEW.predecessorhash, repeat('0', 64));
            NEW.time := COALESCE(NEW.time, now());
            NEW.specversion := '1.0';
            NEW.datacontenttype := 'application/json';
            NEW.hash_version := 2;
            NEW.hash := ${personalHashOf('NEW')};
            RETURN NEW;
        END `,
    },
    {
        // R15-74: the newest value per subject and field, once for the subject and once for the record written through.
        // A pending write (the outbox) keeps the value before it, so an abandoned write can put it back.
        name: 'personal_newest_v1',
        head: '(r JSONB, pos BIGINT, event TEXT, pending BOOLEAN) RETURNS VOID',
        body: `
        DECLARE
            f TEXT;
            v JSONB;
            rec TEXT;
            records TEXT[] := CASE WHEN COALESCE(r->>'record', '') = '' THEN ARRAY[''] ELSE ARRAY['', r->>'record'] END;
        BEGIN
            FOR f, v IN SELECT key, value FROM jsonb_each(r->'data') LOOP
                FOREACH rec IN ARRAY records LOOP
                    INSERT INTO personal_newest AS n (subject, field, record, value, position, event_id)
                    VALUES (r->>'subject', f, rec, v, pos, event)
                    ON CONFLICT (subject, field, record) DO UPDATE
                        SET value = EXCLUDED.value, position = EXCLUDED.position, event_id = EXCLUDED.event_id,
                            previous = CASE
                                WHEN NOT pending THEN NULL
                                WHEN n.event_id IS NOT DISTINCT FROM EXCLUDED.event_id THEN n.previous
                                ELSE jsonb_build_object('value', n.value, 'position', n.position, 'event_id', n.event_id)
                            END
                        WHERE n.position < EXCLUDED.position;
                END LOOP;
            END LOOP;
        END `,
    },
    {
        name: 'personal_secret_v1',
        head: '(r JSONB) RETURNS VOID',
        body: `
        BEGIN
            INSERT INTO secrets (key, kind, value, nonce, changed_at)
            VALUES (r->>'key', r->>'kind', r->>'value', r->>'nonce', now())
            ON CONFLICT (key) DO UPDATE
                SET kind = EXCLUDED.kind, value = EXCLUDED.value, nonce = EXCLUDED.nonce, changed_at = EXCLUDED.changed_at;
        END `,
    },
    {
        // A chain and its rows in the erasable index of custom fields (0003 section 8).
        name: 'personal_erase_v1',
        head: '(chain TEXT, tables JSONB) RETURNS VOID',
        body: `
        DECLARE
            t TEXT;
            record TEXT := split_part(chain, '/', 1);
        BEGIN
            DELETE FROM personal_events WHERE subject = chain;
            DELETE FROM personal_lookup WHERE subject = chain;
            DELETE FROM personal_newest WHERE subject = chain;
            DELETE FROM personal_rate WHERE subject = chain;
            FOR t IN SELECT * FROM jsonb_array_elements_text(COALESCE(tables, '[]')) LOOP
                IF to_regclass(quote_ident(t)) IS NOT NULL THEN
                    EXECUTE format('DELETE FROM %I WHERE record = $1 AND field = $2', t)
                        USING record, substr(chain, length(record) + 2);
                END IF;
            END LOOP;
        END `,
    },
    {
        // The subject's chain, the custom field chains of its record, its secrets, and its id kept for a restore.
        name: 'personal_forget_v1',
        head: '(who TEXT, tables JSONB) RETURNS VOID',
        body: `
        DECLARE
            t TEXT;
        BEGIN
            PERFORM pg_advisory_xact_lock(hashtext('personal_events'), hashtext(who));
            DELETE FROM personal_events WHERE subject = who OR left(subject, length(who) + 1) = who || '/';
            DELETE FROM personal_lookup WHERE subject = who OR left(subject, length(who) + 1) = who || '/';
            DELETE FROM personal_newest WHERE subject = who OR left(subject, length(who) + 1) = who || '/';
            DELETE FROM personal_rate WHERE subject = who OR left(subject, length(who) + 1) = who || '/';
            DELETE FROM secrets WHERE split_part(key, '/', 2) = who;
            FOR t IN SELECT * FROM jsonb_array_elements_text(COALESCE(tables, '[]')) LOOP
                IF to_regclass(quote_ident(t)) IS NOT NULL THEN
                    EXECUTE format('DELETE FROM %I WHERE record = $1', t) USING who;
                END IF;
            END LOOP;
            INSERT INTO forgotten (subject, at) VALUES (who, now()) ON CONFLICT (subject) DO NOTHING;
        END `,
    },
    {
        // EventSourcingDB target, step 1 of 0003 section 6: the personal rows and the outbox row, under the subject locks.
        name: 'outbox_open_v1',
        head: '(item JSONB) RETURNS VOID',
        body: `
        DECLARE
            s TEXT;
            r JSONB;
            pos BIGINT;
            subjects TEXT[] := ARRAY(SELECT jsonb_array_elements_text(item->'subjects') ORDER BY 1);
            -- Every value this write adds or a boundary of it checked, locked in one order (R15-59).
            hashes TEXT[] := ARRAY(
                SELECT DISTINCT x->>'scope' || ' ' || (x->>'hash') FROM jsonb_array_elements(
                    COALESCE(item->'lookups', '[]') || COALESCE(item->'checks', '[]')
                ) x ORDER BY 1
            );
        BEGIN
            FOREACH s IN ARRAY subjects LOOP
                PERFORM pg_advisory_xact_lock(hashtext('personal_events'), hashtext(s));
            END LOOP;
            FOREACH s IN ARRAY hashes LOOP
                PERFORM pg_advisory_xact_lock(hashtext('personal_lookup'), hashtext(s));
            END LOOP;
            IF EXISTS (SELECT 1 FROM outbox WHERE subject_lock && subjects) THEN
                RAISE EXCEPTION USING ERRCODE = 'ES423', MESSAGE = 'OUTBOX_BUSY';
            END IF;
            IF EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(item->'checks', '[]')) c, personal_lookup l
                WHERE l.scope = c->>'scope' AND l.hash = c->>'hash'
                    AND l.event_id NOT IN (SELECT jsonb_array_elements_text(c->'seen'))
            ) THEN
                RAISE EXCEPTION USING ERRCODE = 'ES409', MESSAGE = 'CONCURRENCY_CONFLICT', DETAIL = 'a consistency boundary';
            END IF;
            FOR r IN SELECT * FROM jsonb_array_elements(item->'personal') LOOP
                INSERT INTO personal_events (subject, source, type, data, traceparent, tracestate, event_id)
                VALUES (r->>'subject', r->>'source', r->>'type', r->'data', r->>'traceparent', r->>'tracestate',
                    item->>'id')
                RETURNING position INTO pos;
                PERFORM personal_newest_v1(r, pos, item->>'id', true);
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(item->'lookups', '[]')) LOOP
                INSERT INTO personal_lookup (scope, hash, subject, event_id)
                VALUES (r->>'scope', r->>'hash', r->>'subject', item->>'id');
            END LOOP;
            INSERT INTO outbox (id, event, subject_lock) VALUES (item->>'id', item->'event', subjects);
        END `,
    },
    {
        // The event is stored: what waits for it (secrets, forget, erasures) is applied and the row goes.
        name: 'outbox_complete_v1',
        head: '(row_id TEXT) RETURNS VOID',
        body: `
        DECLARE
            o JSONB;
            r JSONB;
        BEGIN
            SELECT event INTO o FROM outbox WHERE id = row_id FOR UPDATE;
            IF o IS NULL THEN
                RETURN;
            END IF;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(o->'secrets', '[]')) LOOP
                PERFORM personal_secret_v1(r);
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(o->'forget', '[]')) LOOP
                PERFORM personal_forget_v1(r->>'subject', r->'tables');
            END LOOP;
            FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(o->'erase', '[]')) LOOP
                PERFORM personal_erase_v1(r->>'subject', r->'tables');
            END LOOP;
            UPDATE personal_newest SET previous = NULL WHERE event_id = row_id;
            DELETE FROM outbox WHERE id = row_id;
        END `,
    },
    {
        // Another command came first: the rows of this one go. They are the heads of their chains (the lock).
        name: 'outbox_abandon_v1',
        head: '(row_id TEXT) RETURNS VOID',
        body: `
        BEGIN
            PERFORM 1 FROM outbox WHERE id = row_id FOR UPDATE;
            DELETE FROM personal_events WHERE event_id = row_id;
            DELETE FROM personal_lookup WHERE event_id = row_id;
            DELETE FROM personal_newest WHERE event_id = row_id AND previous IS NULL;
            UPDATE personal_newest SET value = previous->'value', position = (previous->>'position')::BIGINT,
                event_id = previous->>'event_id', previous = NULL
            WHERE event_id = row_id;
            DELETE FROM outbox WHERE id = row_id;
        END `,
    },
];
// @v05 {
PERSONAL_FUNCTIONS.push(
    {
        name: 'personal_secret_v2',
        head: '(r JSONB) RETURNS VOID',
        body: `
        BEGIN
            INSERT INTO secrets (key, kind, value, nonce, changed_at, key_id)
            VALUES (r->>'key', r->>'kind', r->>'value', r->>'nonce', now(), r->>'keyId')
            ON CONFLICT (key) DO UPDATE
                SET kind = EXCLUDED.kind, value = EXCLUDED.value, nonce = EXCLUDED.nonce, changed_at = EXCLUDED.changed_at,
                    key_id = EXCLUDED.key_id;
        END `,
    },
    derived(PERSONAL_FUNCTIONS, 'outbox_open_v1', 'outbox_open_v2', [
        [
            'personal_lookup (scope, hash, subject, event_id)',
            'personal_lookup (scope, hash, subject, event_id, key_id)',
        ],
        ["r->>'subject', item->>'id');", "r->>'subject', item->>'id', r->>'keyId');"],
    ]),
    derived(PERSONAL_FUNCTIONS, 'outbox_complete_v1', 'outbox_complete_v2', [
        ['personal_secret_v1(r)', 'personal_secret_v2(r)'],
    ]),
);

/** R16-22: the key id columns and the lookup index by key, on tables of 0.4 too. */
const keyIdStatements = async (): Promise<string[]> => {
    const [have] = await read((sql) =>
        sql`SELECT
            (SELECT count(*)::int FROM pg_attribute WHERE attname = 'key_id' AND NOT attisdropped
                AND attrelid = to_regclass(quote_ident(current_schema()) || '.secrets')) AS secrets,
            (SELECT count(*)::int FROM pg_attribute WHERE attname = 'key_id' AND NOT attisdropped
                AND attrelid = to_regclass(quote_ident(current_schema()) || '.personal_lookup')) AS lookups,
            to_regclass(quote_ident(current_schema()) || '.personal_lookup_key') IS NOT NULL AS indexed`
    );
    return [
        ...(have.secrets === 0 ? ['ALTER TABLE secrets ADD COLUMN IF NOT EXISTS key_id TEXT'] : []),
        ...(have.lookups === 0 ? ['ALTER TABLE personal_lookup ADD COLUMN IF NOT EXISTS key_id TEXT'] : []),
        ...(have.indexed
            ? []
            : ['CREATE INDEX IF NOT EXISTS personal_lookup_key ON personal_lookup (scope, key_id, hash)']),
    ];
};
// @v05 }

const PERSONAL_TABLES = [
    `CREATE TABLE IF NOT EXISTS personal_events (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        position BIGSERIAL NOT NULL UNIQUE,
        subject TEXT NOT NULL,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        time TIMESTAMPTZ NOT NULL DEFAULT now(),
        data JSONB NOT NULL,
        specversion TEXT,
        datacontenttype TEXT,
        predecessorhash TEXT,
        hash TEXT,
        hash_version INTEGER,
        traceparent TEXT,
        tracestate TEXT,
        event_id TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS personal_events_subject ON personal_events (subject, position)',
    'CREATE INDEX IF NOT EXISTS personal_events_event ON personal_events (event_id)',
    `CREATE TABLE IF NOT EXISTS secrets (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        nonce TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    'CREATE TABLE IF NOT EXISTS forgotten (subject TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now())',
    `CREATE TABLE IF NOT EXISTS personal_lookup (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        scope TEXT NOT NULL,
        hash TEXT NOT NULL,
        subject TEXT NOT NULL,
        event_id TEXT NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS personal_lookup_hash ON personal_lookup (scope, hash)',
    'CREATE INDEX IF NOT EXISTS personal_lookup_subject ON personal_lookup (subject)',
    'CREATE INDEX IF NOT EXISTS personal_lookup_event ON personal_lookup (event_id)',
    // R15-74: what a read joins; `record` is '' for the subject's own newest value.
    `CREATE TABLE IF NOT EXISTS personal_newest (
        subject TEXT NOT NULL,
        field TEXT NOT NULL,
        record TEXT NOT NULL,
        value JSONB NOT NULL,
        position BIGINT NOT NULL,
        event_id TEXT,
        previous JSONB,
        PRIMARY KEY (subject, field, record)
    )`,
    'CREATE INDEX IF NOT EXISTS personal_newest_event ON personal_newest (event_id)',
    `CREATE INDEX IF NOT EXISTS personal_newest_chain_record ON personal_newest
        ((substr(subject, 1, length(subject) - strpos(reverse(subject), '/')))) WHERE strpos(subject, '/') > 0`,
    `CREATE TABLE IF NOT EXISTS personal_rate (
        subject TEXT PRIMARY KEY,
        minute TIMESTAMPTZ NOT NULL,
        count INTEGER NOT NULL
    )`,
];

// A database from before the newest rows: each chain's newest values, for the subject (no record known).
const NEWEST_BACKFILL = `INSERT INTO personal_newest (subject, field, record, value, position, event_id)
    SELECT DISTINCT ON (p.subject, d.key) p.subject, d.key, '', d.value, p.position, p.event_id
    FROM personal_events p,
        jsonb_each(CASE WHEN jsonb_typeof(p.data) = 'object' THEN p.data ELSE '{}'::jsonb END) d
    ORDER BY p.subject, d.key, p.position DESC
    ON CONFLICT DO NOTHING`;

const OUTBOX_TABLE = `CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        event JSONB NOT NULL,
        subject_lock TEXT[] NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;

/** The tables of 0003 beside the event store; `outbox` only where the events go to EventSourcingDB. */
export const ensurePersonalSchema = async (withOutbox: boolean): Promise<void> => {
    const tables = withOutbox
        ? ['personal_events', 'secrets', 'forgotten', 'personal_lookup', 'personal_newest', 'personal_rate', 'outbox']
        : ['personal_events', 'secrets', 'forgotten', 'personal_lookup', 'personal_newest', 'personal_rate'];
    const [have] = await read((sql) =>
        sql.unsafe<{ tables: string[]; triggers: string[]; functions: Record<string, string> }[]>(
            `
            SELECT
                (SELECT COALESCE(jsonb_agg(t), '[]') FROM jsonb_array_elements_text($1::jsonb) t
                    WHERE to_regclass(quote_ident(current_schema()) || '.' || t) IS NOT NULL) AS tables,
                (SELECT COALESCE(jsonb_agg(tgname), '[]') FROM pg_trigger
                    WHERE tgrelid = to_regclass(quote_ident(current_schema()) || '.personal_events') AND NOT tgisinternal) AS triggers,
                (SELECT COALESCE(jsonb_object_agg(p.proname, p.prosrc), '{}') FROM pg_proc p
                    WHERE p.pronamespace = current_schema()::regnamespace AND p.proname IN (SELECT jsonb_array_elements_text($2::jsonb))) AS functions`,
            [tables, PERSONAL_FUNCTIONS.map((f) => f.name)] as never,
        )
    );
    const statements: string[] = [];
    if (tables.some((t) => !have.tables.includes(t))) statements.push(...PERSONAL_TABLES);
    if (!have.tables.includes('personal_newest')) statements.push(NEWEST_BACKFILL);
    if (withOutbox && !have.tables.includes('outbox')) statements.push(OUTBOX_TABLE);
    statements.push(...await keyIdStatements()); // @v05
    for (const { name, head, body } of PERSONAL_FUNCTIONS) {
        if (have.functions[name] === body) continue;
        statements.push(`CREATE OR REPLACE FUNCTION ${name}${head} AS $$${body}$$ LANGUAGE plpgsql`);
    }
    if (!have.triggers.includes(PERSONAL_TRIGGER)) {
        statements.push(
            `CREATE OR REPLACE TRIGGER ${PERSONAL_TRIGGER} BEFORE INSERT ON personal_events FOR EACH ROW EXECUTE FUNCTION ${PERSONAL_TRIGGER}()`,
        );
    }
    if (statements.length === 0) return;
    await appends().call((sql) =>
        sql.unsafe([
            `SELECT set_config('statement_timeout', '0', true), set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
            `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
            ...statements,
        ].join(';\n')), WRITE_DEADLINE_MS);
};

export type PersonalReport = { personalChains: number; personalBroken: { subject: string; brokenAt: string }[] };

/** Every chain of `personal_events` on its own: a broken one is named, the others still pass (R15-37). */
export const verifyPersonalChains = async (): Promise<PersonalReport> => {
    const rows = await read((sql) =>
        sql.unsafe(`
            WITH chain AS (
                SELECT subject, id, position,
                    hash_version IS DISTINCT FROM 2
                        OR hash IS DISTINCT FROM ${personalHashOf('p')}
                        OR predecessorhash IS DISTINCT FROM
                            COALESCE(lag(hash) OVER (PARTITION BY subject ORDER BY position), repeat('0', 64)) AS bad
                FROM personal_events p
            )
            SELECT subject, ((array_agg(id ORDER BY position) FILTER (WHERE bad))[1])::text AS broken_at
            FROM chain GROUP BY subject ORDER BY subject`)
    );
    return {
        personalChains: rows.length,
        personalBroken: rows.filter((r) => r.broken_at !== null).map((r) => ({
            subject: String(r.subject),
            brokenAt: String(r.broken_at),
        })),
    };
};
