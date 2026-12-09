import postgres from 'postgres';
import { Misconfigured } from '../shared/errors.ts';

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
            hash_version INTEGER`;
const ADDED: Record<string, string> = {
    causation_id: 'TEXT',
    predecessor_hash: 'TEXT',
    hash: 'TEXT',
    hash_version: 'INTEGER',
};

/** The one formula of the chain, version 1: the trigger writes with it, verify reads with it. */
const hashOf = (row: string): string =>
    `encode(sha256(convert_to(jsonb_build_array(
        ${row}.predecessor_hash, ${row}.id, '/' || ${row}.aggregate || '/' || ${row}.aggregate_id, ${row}.event,
        ${row}.source, ${row}.correlation_id, ${row}.causation_id, ${row}.payload,
        to_char(${row}.recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    )::text, 'UTF8')), 'hex')`;

// The triggers of a table fire in the order of their names. The one of an older release, made again when that
// release boots, sorts before this one, so this one writes last.
const TRIGGER = 'eventstore_hash_chain_v1';
const OLDER_TRIGGER = 'eventstore_hash_chain';

// Each release calls the functions of its own version. A changed body needs a new version in its name.
const FUNCTIONS = [
    {
        name: TRIGGER,
        head: '() RETURNS trigger',
        body: `
        BEGIN
            SELECT hash INTO NEW.predecessor_hash
                FROM eventstore WHERE id < NEW.id ORDER BY id DESC LIMIT 1;
            NEW.predecessor_hash := COALESCE(NEW.predecessor_hash, repeat('0', 64));
            NEW.recorded_on := COALESCE(NEW.recorded_on, now());
            NEW.hash_version := 1;
            NEW.hash := ${hashOf('NEW')};
            RETURN NEW;
        END `,
    },
    {
        name: 'eventstore_append_v1',
        head: '(preconditions JSONB, events JSONB, lock_key BIGINT) RETURNS VOID',
        body: `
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
        END `,
    },
    {
        // Group commit: appends that queued while the last commit ran share one transaction and one
        // WAL flush. Each runs in its own subtransaction, so a refused one leaves the others in.
        name: 'eventstore_append_batch_v1',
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
                    PERFORM eventstore_append_v1(item->'preconditions', item->'events', lock_key);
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

type Catalog = {
    present: boolean;
    columns: string[];
    needed: string[];
    triggers: string[];
    functions: Record<string, string>;
    indexes: Index[];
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
                'indexes', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                        'indexname', indexname, 'tablename', tablename, 'indexdef', indexdef)), '[]') FROM pg_indexes
                    WHERE schemaname = current_schema() AND indexname IN (${names(INDEXES)}))
            ) AS catalog`)
    );
    return row.catalog;
};

const OWN_COLUMNS = [...COLUMNS.matchAll(/^ *(\w+) /gm)].map((m) => m[1]).filter((name) => !(name in ADDED));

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
    if (have.triggers.includes(OLDER_TRIGGER)) {
        statements.push(`DROP TRIGGER IF EXISTS ${OLDER_TRIGGER} ON eventstore`);
    }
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

export type ChainReport = { intact: boolean; brokenAt: string | null; checked: number; unchecked: number };

/** Rows of one read of `ops verify`. */
export const VERIFY_PAGE = 5_000;

/**
 * Computes the chain again from its first row of version 1 on; the rows of older releases before it are counted.
 * It reads in pages up to the head at its start: one long read would hold up a schema change, and that all appends.
 */
export const verifyEventChain = async (): Promise<ChainReport> => {
    const [{ head }] = await read((sql) => sql`SELECT COALESCE(MAX(id), 0)::text AS head FROM eventstore`);
    let [after, before, sealed] = ['0', null as string | null, false];
    const report = { brokenAt: null as string | null, checked: 0, unchecked: 0 };
    for (;;) {
        const [page] = await read((sql) =>
            sql.unsafe(
                `WITH page AS (
                    SELECT * FROM eventstore WHERE id > $1::bigint AND id <= $2::bigint ORDER BY id LIMIT ${VERIFY_PAGE}
                ), chain AS (
                    SELECT id, hash, $4::boolean OR COALESCE(bool_or(hash_version = 1) OVER (ORDER BY id), false) AS sealed,
                        hash_version IS DISTINCT FROM 1
                            OR hash IS DISTINCT FROM ${hashOf('page')}
                            OR predecessor_hash IS DISTINCT FROM
                                COALESCE(lag(hash, 1, $3::text) OVER (ORDER BY id), repeat('0', 64)) AS bad
                    FROM page
                )
                SELECT count(*)::int AS rows, max(id)::text AS last, (array_agg(hash ORDER BY id DESC))[1] AS hash,
                    (min(id) FILTER (WHERE sealed AND bad))::text AS broken_at,
                    (count(*) FILTER (WHERE sealed))::int AS checked
                FROM chain`,
                [after, head, before, sealed],
            )
        );
        report.checked += page.checked;
        report.unchecked += page.rows - page.checked;
        report.brokenAt ??= page.broken_at;
        if (page.rows < VERIFY_PAGE) return { intact: report.brokenAt === null, ...report };
        [after, before, sealed] = [page.last, page.hash, report.checked > 0];
    }
};
