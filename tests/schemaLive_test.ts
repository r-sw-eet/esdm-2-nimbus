import { assert, assertEquals } from '@std/assert';
import { live, type Options } from './live.ts';

// How the PostgreSQL event store gets its schema, beside running apps and older releases.

const POSTGRES: Options = { targets: ['nimbus-postgres'] };
const INTACT = { intact: true, brokenAt: null };

const SQL = `import postgres from 'postgres';
const admin = postgres(Deno.env.get('POSTGRES_URL'), { max: 4, onnotice: () => {} });
const add = (n) => append('library.loan.hold-placed', '/loan/l' + n, { id: 'l' + n, heldFor: 'r' });
/** A read that keeps its lock on the event table until it is let go. */
const reader = async () => {
    const { promise, resolve } = Promise.withResolvers();
    const open = Promise.withResolvers();
    const done = admin.begin(async (tx) => { await tx.unsafe('SELECT count(*) FROM eventstore'); open.resolve(); await promise; });
    await open.promise;
    return async () => { resolve(); await done; };
};
const timed = async (task) => { const from = performance.now(); await task(); return performance.now() - from; };
const again = () => import('./src/eventstore/db.ts').then((m) => m.ensureEventStoreSchema());
`;

/** What the start of a release before the versioned names does: its own function and trigger, with another hash. */
const OLDER_BOOT = `
CREATE OR REPLACE FUNCTION eventstore_hash_chain() RETURNS trigger AS $$
BEGIN
    NEW.predecessor_hash := 'older';
    NEW.hash := md5(NEW.id::text);
    RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER eventstore_hash_chain BEFORE INSERT ON eventstore
    FOR EACH ROW EXECUTE FUNCTION eventstore_hash_chain();`;

// blueprint-test: R8-3.older-release-keeps-the-chain
live('an older release that starts again and writes leaves the chain intact', POSTGRES, async (app) => {
    const got = await app.ask(
        `${SQL}
await boot();
await add(1);
await admin.unsafe(input);
await admin\`INSERT INTO eventstore (aggregate, aggregate_id, playhead, event, source, correlation_id, payload) VALUES ('loan', 'older', 1, 'library.loan.hold-placed', 's', 'c', '{}')\`;
await add(2);
const beside = (await ops('verify')).answer;
await boot();
const triggers = (await admin\`SELECT tgname FROM pg_trigger WHERE tgrelid = 'eventstore'::regclass AND NOT tgisinternal\`).map((r) => r.tgname);
await add(3);
return { beside, triggers, after: (await ops('verify')).answer };`,
        OLDER_BOOT,
    );
    assertEquals(got, {
        beside: { ...INTACT, checked: 3, unchecked: 0 },
        triggers: ['eventstore_hash_chain_v2'],
        after: { ...INTACT, checked: 4, unchecked: 0 },
    });
});

/** What a release of hash version 1 makes at its start (its trigger and append, without the preconditions it checks). */
const VERSION_1_BOOT = `
CREATE OR REPLACE FUNCTION eventstore_hash_chain_v1() RETURNS trigger AS $$
BEGIN
    SELECT hash INTO NEW.predecessor_hash FROM eventstore WHERE id < NEW.id ORDER BY id DESC LIMIT 1;
    NEW.predecessor_hash := COALESCE(NEW.predecessor_hash, repeat('0', 64));
    NEW.recorded_on := COALESCE(NEW.recorded_on, now());
    NEW.hash_version := 1;
    NEW.hash := encode(sha256(convert_to(jsonb_build_array(
        NEW.predecessor_hash, NEW.id, '/' || NEW.aggregate || '/' || NEW.aggregate_id, NEW.event,
        NEW.source, NEW.correlation_id, NEW.causation_id, NEW.payload,
        to_char(NEW.recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text, 'UTF8')), 'hex');
    RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER eventstore_hash_chain_v1 BEFORE INSERT ON eventstore
    FOR EACH ROW EXECUTE FUNCTION eventstore_hash_chain_v1();
CREATE OR REPLACE FUNCTION eventstore_append_batch_v1(items JSONB, lock_key BIGINT) RETURNS JSONB AS $$
DECLARE
    e JSONB;
BEGIN
    PERFORM pg_advisory_xact_lock(lock_key);
    FOR e IN SELECT x.value FROM jsonb_array_elements(items) i, jsonb_array_elements(i.value->'events') x LOOP
        INSERT INTO eventstore (aggregate, aggregate_id, playhead, event, source, correlation_id, payload, causation_id)
        VALUES (e->>'aggregate', e->>'aggregateId', (SELECT COALESCE(MAX(playhead), 0) + 1 FROM eventstore
            WHERE aggregate = e->>'aggregate' AND aggregate_id = e->>'aggregateId'),
            e->>'type', e->>'source', e->>'correlationId', e->'payload', e->>'causationId');
    END LOOP;
    RETURN '[null]'::jsonb;
END $$ LANGUAGE plpgsql;`;

// blueprint-test: R8-3.older-release-keeps-the-chain
live('a release of hash version 1 beside this one keeps writing and the chain stays intact', POSTGRES, async (app) => {
    const got = await app.ask(
        `${SQL}
await boot();
await add(1);
await admin.unsafe(input);
const older = (n) => admin\`SELECT eventstore_append_batch_v1(\${admin.json([{ preconditions: [], events: [{ aggregate: 'loan', aggregateId: 'older' + n, type: 'library.loan.hold-placed', source: 'https://it', correlationId: 'c', causationId: null, payload: {} }] }])}::jsonb, 4711::bigint)\`;
await older(1);
await add(2);
const beside = (await ops('verify')).answer;
await boot();
const triggers = (await admin\`SELECT tgname FROM pg_trigger WHERE tgrelid = 'eventstore'::regclass AND NOT tgisinternal\`).map((r) => r.tgname);
await older(2);
await add(3);
const versions = (await admin\`SELECT hash_version FROM eventstore ORDER BY id\`).map((r) => r.hash_version);
return { beside, triggers, versions, after: (await ops('verify')).answer };`,
        VERSION_1_BOOT,
    );
    assertEquals(got, {
        beside: { ...INTACT, checked: 3, unchecked: 0 },
        triggers: ['eventstore_hash_chain_v2'],
        versions: [2, 2, 2, 2, 2],
        after: { ...INTACT, checked: 5, unchecked: 0 },
    });
});

// blueprint-test: R10-22.added-column-disturbs-no-running-app
live('a column that a newer release adds disturbs no read of a running app', POSTGRES, async (app) => {
    const got = await app.ask(`${SQL}
const { readEvents } = await import('./src/eventstore/store.ts');
await boot();
await ensure('rows_1');
const seen = [];
subscribe({ types: ['library.loan.hold-placed'], handle: (e) => Promise.resolve(void seen.push(e.subject)) });
const read = async () => { const ids = []; for await (const e of readEvents('/loan/l1')) ids.push(e.payload?.id); return ids; };
await add(1);
await until(() => seen.length === 1);
const many = async () => (await Promise.all(Array.from({ length: 60 }, () => read().catch((e) => [e.message])))).map(String);
await many();
await admin\`ALTER TABLE eventstore ADD COLUMN later TEXT\`;
const reads = await Promise.race([many(), wait(60_000).then(() => ['no answer'])]);
await add(2);
await until(() => seen.length === 2);
return { reads: [...new Set(reads)], seen: seen.length, warnings: logged('warn', 'retries').length };`);
    assertEquals(got, { reads: ['l1'], seen: 2, warnings: 0 });
});

// blueprint-test: R8-6.complete-schema-is-left-alone
live('a start on a complete schema waits for no reader and holds up no append', POSTGRES, async (app) => {
    const got = await app.ask(`${SQL}
await boot();
await add(1);
const release = await reader();
const start = timed(again);
await wait(300);
const appended = await timed(() => add(2));
const begun = await Promise.race([start, wait(60_000).then(() => null)]);
await release();
return { appended, begun };`);
    // The reader keeps its lock until both are over.
    assert(got.begun !== null, 'the start waited for the reader');
    assert(got.appended < 15_000, `the append took ${got.appended} ms`);
});

// blueprint-test: R8-6.schema-change-gives-way
live('a schema change that waits for a reader gives way to the appends', POSTGRES, async (app) => {
    const got = await app.ask(`${SQL}
await boot();
await add(1);
await admin.unsafe('ALTER TABLE eventstore ALTER COLUMN correlation_id SET NOT NULL');
const release = await reader();
const { classify } = await import('./src/shared/failure.ts');
const first = again().then(() => 'passed', classify);
await wait(300);
const appended = await timed(() => add(2));
const gave = await first;
await release();
await again();
const [{ needed }] = await admin\`SELECT attnotnull AS needed FROM pg_attribute WHERE attrelid = 'eventstore'::regclass AND attname = 'correlation_id'\`;
return { appended, gave, needed };`);
    assertEquals([got.gave, got.needed], ['transient', false]);
    assert(got.appended < 15_000, `the append took ${got.appended} ms`);
});

// blueprint-test: R8-6.probe-changes-nothing
live('a probe runs no schema statement', POSTGRES, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${SQL}
store.connect();
const { classify, isMisconfigured } = await import('./src/shared/failure.ts');
const empty = await store.probe().then(() => 'passed', (e) => isMisconfigured(e) ? 'misconfigured' : classify(e));
const tables = (await admin\`SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'eventstore%'\`)[0].n;
await boot();
const release = await reader();
const full = await Promise.race([store.probe().then(() => 'passed'), wait(60_000).then(() => 'waits')]);
await release();
return { empty, tables, full };`);
    assertEquals(got, { empty: 'misconfigured', tables: 0, full: 'passed' });
});

// blueprint-test: R8-6.conflict-is-found-before-any-change
live('an index conflict is found before anything is changed', POSTGRES, async (app) => {
    const got = await app.ask(`${SQL}
await boot();
await add(1);
await admin.unsafe(\`ALTER TABLE eventstore DROP COLUMN hash_version; DROP TRIGGER eventstore_hash_chain_v2 ON eventstore;
    DROP INDEX eventstore_payload; CREATE TABLE other (payload jsonb); CREATE INDEX eventstore_payload ON other USING gin (payload jsonb_path_ops)\`);
const shape = async () => JSON.stringify(await admin\`SELECT attname FROM pg_attribute WHERE attrelid = 'eventstore'::regclass AND attnum > 0 AND NOT attisdropped
    UNION ALL SELECT tgname FROM pg_trigger WHERE tgrelid = 'eventstore'::regclass AND NOT tgisinternal\`);
const before = await shape();
const { isMisconfigured } = await import('./src/shared/failure.ts');
const refused = await again().then(() => false, isMisconfigured);
return { refused, same: await shape() === before };`);
    assertEquals(got, { refused: true, same: true });
});

// blueprint-test: R8-6.verify-reads-in-pages
live('ops verify reads in pages up to the head at its start', POSTGRES, async (app) => {
    const got = await app.ask(`${SQL}
const { commands, VERIFY_PAGE, verifyEventChain } = await import('./src/eventstore/db.ts');
await boot();
const rows = 2 * VERIFY_PAGE + 10;
const fill = (from, to) => admin\`INSERT INTO eventstore (aggregate, aggregate_id, playhead, event, source, payload)
    SELECT 'row', n::text, 1, 'test.row.a', 's', '{}' FROM generate_series(\${from}::int, \${to}::int) n ORDER BY n\`;
await fill(1, 5000);
await fill(5001, rows);
// The connection that the pool lends next.
const sql = await new Promise((resolve) => commands().call((lent) => { resolve(lent); return lent\`SELECT 1\`; }, 10_000));
await wait(100);
const real = sql.unsafe;
let reads = 0;
// More rows arrive between the pages: they are not part of this check.
sql.unsafe = (text, ...rest) => {
    if (!text.includes('LIMIT ' + VERIFY_PAGE)) return real.call(sql, text, ...rest);
    reads++;
    const query = real.call(sql, text, ...rest);
    return { then: (ok, no) => query.then(async (page) => { if (reads === 1) await fill(rows + 1, rows + 100); return page; }).then(ok, no) };
};
const whole = await verifyEventChain();
const at = VERIFY_PAGE + 1;
await admin.unsafe('ALTER TABLE eventstore DISABLE TRIGGER USER');
await admin\`UPDATE eventstore SET source = 'changed' WHERE id = \${at}\`;
const onTheEdge = await verifyEventChain();
return { whole, pages: reads >= 3, edge: onTheEdge.brokenAt === String(at) };`);
    assertEquals(got, { whole: { ...INTACT, checked: 10_010, unchecked: 0 }, pages: true, edge: true });
});

// blueprint-test: R8-11.null-correlation-is-none
live(
    'an event without a correlation has none when it is read',
    { ...POSTGRES, env: { DEV_CONSOLE: 'true' } },
    async (app) => {
        const got = await app.ask(`${SQL}
const { load, storeEventToNimbusEvent } = await import('./src/eventstore/store.ts');
await boot();
await admin\`INSERT INTO eventstore (aggregate, aggregate_id, playhead, event, source, payload) VALUES ('loan', 'l1', 1, 'library.loan.hold-placed', 's', '{"id": "l1", "heldFor": "r"}')\`;
const read = [];
for await (const event of load('/loan/l1')) read.push(storeEventToNimbusEvent(event).correlationid ?? null);
await started();
const { body } = await get('/_dev/events');
return { read, listed: body.length, text: JSON.stringify(body).includes('"null"') };`);
        assertEquals(got, { read: [null], listed: 1, text: false });
    },
);
