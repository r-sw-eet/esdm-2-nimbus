import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { live, type Options } from './live.ts';

// Feeds and their cursors on the real event stores.

// blueprint-test: R3-3.fresh-cursor-has-no-position
live('a fresh cursor has no position and the first event is handled', {}, async (app) => {
    const got = await app.ask(`import { load } from './src/shared/cursor.ts';
await boot();
await ensure();
const fresh = [(await subscriptionRecord()).position ?? null, await load('rows_1')];
const handled = [];
subscribe({ handle: (e) => { handled.push(e.id); return Promise.resolve(); } });
await wait(300);
fresh.push((await subscriptionRecord()).position ?? null);
await append('test.row.a', '/row/1');
await until(() => handled.length > 0);
await settled('rows_1');
await wait(200);
return { fresh, handled, cursor: await cursor() };`);
    const first = app.target === 'nimbus-esdb' ? 0 : 1;
    assertEquals(got, { fresh: [null, null, null], handled: [String(first)], cursor: first });
});

// blueprint-test: S3-cursor.renamed-subscription-keeps-its-cursor
live('a renamed subscription goes on at the cursor of its old id', {}, async (app) => {
    const got = await app.ask(`import { carryOver, ensure as fix } from './src/shared/cursor.ts';
import { legacyCursors } from './src/eventstore/legacy.ts';
import { head } from './src/eventstore/store.ts';
import { RENAMES } from './src/names.ts';
await boot();
while ((await head() ?? 0) < 9) await append('test.row.a', '/row/1');
const { from } = RENAMES.find((r) => r.id === 'policy_block_on_fee_1');
if (pg) {
    const { default: postgres } = await import('postgres');
    const own = postgres(Deno.env.get('POSTGRES_URL'), { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
    const getSql = () => own;
    await getSql().unsafe('CREATE TABLE IF NOT EXISTS subscriptions (id text PRIMARY KEY, position bigint NOT NULL)');
    await getSql()\`INSERT INTO subscriptions (id, position) VALUES (\${from}, 7)\`;
} else await (await coll('projection_cursors')).insertOne({ _id: from, position: 7 });
const seen = [];
await started();
seen.push(await cursor('policy_block_on_fee_1'));
const handled = [];
await feed('policy_block_on_fee_1', { types: ['test.row.a'], subject: '/', check: undefined, key: (e) => e.subject, handle: (e) => { handled.push(Number(e.id)); return Promise.resolve(); } });
await untilCursor(9, 'policy_block_on_fee_1');
await started();
seen.push(await cursor('policy_block_on_fee_1'));
return { seen, handled };`);
    assertEquals(got, { seen: [7, 9], handled: [8, 9] });
});

// blueprint-test: S3-cursor.renamed-subscription-keeps-its-cursor
live('without an old cursor a renamed subscription starts as declared', {}, async (app) => {
    const got = await app.ask(`import { head } from './src/eventstore/store.ts';
await boot();
while ((await head() ?? 0) < 9) await append('test.row.a', '/row/1');
await started();
return [await cursor('titles_1'), await cursor('policy_block_on_fee_1')];`);
    assertEquals(got, [null, 9]);
});

// blueprint-test: S3-cursor.saved-while-running-and-again-after-a-failure
live('the cursor is saved while the feed runs, and again after a lost save', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
let saves = 0;
let lost = 0;
onMongo(({ op, collection, args }) => {
    if (op !== 'updateOne' || collection !== 'subscriptions' || args[1].$set?.position === undefined) return;
    if (++saves === 2) { lost++; throw lostReadStore(); }
});
subscribe();
const first = await untilCursor(3);
const after = saves;
for (const n of [4, 5, 6]) await append('test.row.a', '/row/' + n);
return { first, after, second: await untilCursor(6), lost, state: (await status()).state };`);
    assertEquals({ ...got, after: null }, { first: true, after: null, second: true, lost: 1, state: 'running' });
});

// blueprint-test: S3-cursor.save-never-moves-back
live('a late save does not move the cursor back', { events: false }, async (app) => {
    const got = await app.ask(`import { save } from './src/shared/cursor.ts';
(await import('./src/mongodb.ts')).initMongoDB();
await ensure();
await save('rows_1', 9);
await save('rows_1', 7);
return await cursor();`);
    assertEquals(got, 9);
});

// blueprint-test: S4.cursor-is-saved-in-bursts
live('200 events take few cursor writes', {}, async (app) => {
    const got = await app.ask(`import { append as write, head } from './src/eventstore/store.ts';
await boot();
await ensure();
const event = (n) => ({ source: 'https://it', subject: '/row/' + n, type: 'test.row.a', correlationid: 'c', data: {} });
for (let i = 0; i < 4; i++) await write(Array.from({ length: 50 }, (_, n) => event(i * 50 + n)), []);
let writes = 0;
let handled = 0;
onMongo(({ op, collection, args }) => { if (op === 'updateOne' && collection === 'subscriptions' && 'position' in { ...args[1].$max, ...args[1].$set }) writes++; });
subscribe({ handle: () => { handled++; return Promise.resolve(); } });
const last = Number(await head());
await untilCursor(last);
await wait(300);
return { handled, few: writes > 0 && writes < 50, last: await cursor() === last };`);
    assertEquals(got, { handled: 200, few: true, last: true });
});

// blueprint-test: S4.in-flight-and-window-are-bounded
live('16 events are handled at once and 1024 wait behind an open one', {}, async (app) => {
    const got = await app.ask(`import { append as write } from './src/eventstore/store.ts';
await boot();
const fill = async (type, count) => {
    for (let at = 0; at < count; at += 100) {
        await write(Array.from({ length: Math.min(100, count - at) }, (_, n) => ({ source: 'https://it', subject: '/row/' + (at + n), type, correlationid: 'c', data: {} })), []);
    }
};
await ensure('rows_1');
await fill('test.row.a', 40);
let open = [];
let done = 0;
subscribe({ handle: () => new Promise((resolve) => open.push(() => { done++; resolve(); })) });
await until(() => open.length >= 16);
await wait(1000);
const atOnce = open.length;
await until(() => { const now = open; open = []; now.forEach((end) => end()); return done === 40; });
const first = { atOnce, done };

await fill('test.row.b', 1201);
await ensure('wide_1');
let release;
let behind = 0;
let started = 0;
subscribe({ id: 'wide_1', types: ['test.row.b'], handle: async () => {
    if (++started === 1) { await new Promise((resolve) => release = resolve); return; }
    behind++;
} });
await until(() => behind >= 1024);
await wait(1000);
const waiting = behind;
release();
await until(() => behind === 1200);
return { first, waiting, all: behind };`);
    assertEquals(got, { first: { atOnce: 16, done: 40 }, waiting: 1024, all: 1200 });
});

const PG = { targets: ['nimbus-postgres' as const] };
const ESDB = { targets: ['nimbus-esdb' as const] };

// blueprint-test: P1001-2.postgres-feed-waits-for-open-transactions
live('a feed never passes a position whose transaction is still open', PG, async (app) => {
    const got = await app.ask(`import { head } from './src/eventstore/store.ts';
import postgres from 'postgres';
await boot();
await ensure();
const handled = [];
subscribe({ key: () => 'one', handle: (e) => { handled.push(Number(e.id)); return Promise.resolve(); } });
const other = postgres(Deno.env.get('POSTGRES_URL'), { max: 1, onnotice: () => {} });
let held = 0;
const slow = async () => {
    for (let i = 0; i < 6; i++) {
        await other.begin(async (tx) => {
            const item = { preconditions: [], events: [{ aggregate: 'row', aggregateId: 'slow', type: 'test.row.a', source: 'https://it', correlationId: 'c', causationId: null, payload: {} }] };
            await tx\`SELECT eventstore_append_batch_v1(\${other.json([item])}::jsonb, 4711::bigint)\`;
            if (i === 1) { await wait(1000); held++; }
        });
    }
};
const fast = async (w) => { for (let i = 0; i < 6; i++) await append('test.row.a', '/row/' + w); };
await Promise.all([slow(), ...Array.from({ length: 15 }, (_, w) => fast(w))]);
await settled('rows_1');
await wait(300);
const sorted = [...handled].sort((a, b) => a - b);
return { held, handled: handled.length, different: new Set(handled).size, ordered: JSON.stringify(sorted) === JSON.stringify(handled), atHead: await cursor() === await head() };`);
    assertEquals(got, { held: 1, handled: 96, different: 96, ordered: true, atHead: true });
});

// blueprint-test: S4.feeds-share-three-connections
live('11 subscriptions share the connections of one worker', PG, async (app) => {
    const got = await app.ask(`import postgres from 'postgres';
await boot();
const ids = Array.from({ length: 11 }, (_, i) => 'feed_' + i + '_1');
const handled = new Set();
for (const [i, id] of ids.entries()) {
    await ensure(id);
    subscribe({ id, types: ['test.row.f' + i], handle: () => { handled.add(id); return Promise.resolve(); } });
}
const admin = postgres(Deno.env.get('POSTGRES_URL'), { max: 1 });
const held = async () => Number((await admin\`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()\`)[0].n);
await wait(2500);
const idle = await held();
await Promise.all(ids.map((_, i) => append('test.row.f' + i, '/row/' + i)));
let most = 0;
await until(async () => { most = Math.max(most, await held()); return handled.size === 11; });
return { handled: handled.size, idle, most };`);
    assert(got.idle <= 3 + 10 + 1 && got.most <= 3 + 10 + 1, JSON.stringify(got));
    assertEquals(got.handled, 11);
});

// So far apart that only the news of the append can have woken the feed.
const RARE_POLLS: Options = {
    ...PG,
    files: (files) => {
        const path = 'src/eventstore/store.ts';
        const store = files.get(path)!;
        assert(store.includes('POLL_INTERVAL_MS = 2000'));
        files.set(path, store.replace('POLL_INTERVAL_MS = 2000', 'POLL_INTERVAL_MS = 600_000'));
    },
};

// blueprint-test: S5.append-wakes-an-idle-feed
live('an append wakes an idle feed', RARE_POLLS, async (app) => {
    const got = await app.ask(`import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
await boot();
await ensure();
let handled = 0;
subscribe({ handle: () => { handled++; return Promise.resolve(); } });
await until(async () => (await status()).state === 'running');
const listens = () => getSql()\`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'listen%'\`;
await until(async () => (await listens()).length > 0);
const seen = [];
for (let i = 1; i <= 5; i++) {
    await wait(200);
    await append('test.row.a', '/row/' + i);
    await until(() => handled === i, 30_000);
    seen.push(handled);
}
return seen;`);
    assertEquals(got, [1, 2, 3, 4, 5]);
});

// blueprint-test: R4-1.insufficient-privilege-is-misconfigured
live('a refused privilege is a configuration error', PG, async (app) => {
    const got = await app.ask(`import postgres from 'postgres';
import { isMisconfigured } from './src/shared/failure.ts';
await boot();
const admin = postgres(Deno.env.get('POSTGRES_URL'), { max: 1 });
const role = 'bare_' + crypto.randomUUID().slice(0, 8);
await admin.unsafe("CREATE ROLE " + role + " LOGIN PASSWORD 'pw'");
const url = new URL(Deno.env.get('POSTGRES_URL'));
url.username = role; url.password = 'pw';
const bare = postgres(url.href, { max: 1 });
const seen = [];
for (const text of ['SELECT * FROM eventstore', 'INSERT INTO eventstore DEFAULT VALUES']) {
    try { await bare.unsafe(text); seen.push('passed'); } catch (error) { seen.push([error.code, isMisconfigured(error)]); }
}
await bare.end();
await admin.unsafe('DROP ROLE ' + role);
return seen;`);
    assertEquals(got, [['42501', true], ['42501', true]]);
});

// blueprint-test: R4-1.lost-privilege-halts-the-feed-at-three
live('a feed whose privilege is taken halts at the third read, by name', PG, async (app) => {
    const role = 'reader_' + crypto.randomUUID().slice(0, 8);
    const url = new URL(app.env.POSTGRES_URL);
    [url.username, url.password] = [role, 'pw'];
    await app.ask('await boot();');
    try {
        const got = await app.ask(
            `import postgres from 'postgres';
const admin = postgres(input.admin, { max: 1 });
await admin.unsafe("CREATE ROLE " + input.role + " LOGIN PASSWORD 'pw'");
await admin.unsafe('GRANT SELECT ON eventstore TO ' + input.role);
const { connect } = await import('./src/eventstore/store.ts');
(await import('./src/mongodb.ts')).initMongoDB();
connect();
const { read } = await import('./src/eventstore/db.ts');
await ensure();
const add = (n) => admin\`SELECT eventstore_append_batch_v1(\${admin.json([{ preconditions: [], events: [{ aggregate: 'row', aggregateId: String(n), type: 'test.row.a', source: 'https://it', correlationId: 'c', causationId: null, payload: {} }] }])}::jsonb, 4711::bigint)\`;
for (const n of [1, 2, 3]) await add(n);
recordPauses();
const handled = [];
subscribe({ handle: (e) => { handled.push(e.id); return Promise.resolve(); } });
await untilCursor(3);
const before = [(await status()).state, (await read((sql) => sql\`SELECT current_user AS u\`))[0].u === input.role];
await admin.unsafe('REVOKE SELECT ON eventstore FROM ' + input.role);
await untilState('halted');
const halted = { ...await status(), cursor: await cursor() };
await admin.unsafe('GRANT SELECT ON eventstore TO ' + input.role);
await add(4);
const { retry } = await import('./src/shared/registry.ts');
const repair = await retry('rows_1');
await untilCursor(4);
return { before, halted, repair: repair.ok ?? repair.status ?? repair, after: (await status()).state, handled: handled.sort(), cursor: await cursor() };`,
            { admin: app.env.POSTGRES_URL, role },
            { POSTGRES_URL: url.href },
        );
        const { state, attempts, event, error, cursor } = got.halted;
        assertEquals({ state, attempts, event, cursor }, {
            state: 'halted',
            attempts: 3,
            event: { id: '3', type: 'read-after' },
            cursor: 3,
        });
        assertStringIncludes(error, 'permission denied for table eventstore');
        assertEquals([got.before, got.after, got.handled, got.cursor], [['running', true], 'running', [
            '1',
            '2',
            '3',
            '4',
        ], 4]);
    } finally {
        await dropRole(app.env.POSTGRES_URL, role);
    }
});

// blueprint-test: P1002-10.broken-stream-hands-over-what-came-before
live('what came before a break of the stream is handled', { ...ESDB, events: false }, async (app) => {
    const run = (end: 'reset' | '401') =>
        app.ask(
            `
const stored = [1, 2].map((n) => ({ type: 'event', data: { specversion: '1.0', id: String(n), source: 'https://it', subject: '/row/' + n, type: 'test.row.a', time: '2026-01-01T00:00:00.000000000Z', datacontenttype: 'application/json', data: {}, hash: '0', predecessorhash: '0' } }));
let feeds = 0;
const server = await standIn(async ({ path, body }, wire) => {
    // The head, or the event at one position.
    if (path === '/api/v2/data/read-events') return await wire.send(200, finished(stored[Number(body.options.lowerBound?.id ?? 2) - 1]));
    if (path !== '/api/v2/data/observe-events') return await wire.send(200, finished());
    if (feeds++ > 0) return input === '401' ? await wire.send(401, 'unauthorized') : wire.reset();
    await wire.open();
    for (const e of stored) await wire.line(e);
    await wait(100);
    wire.reset();
});
Deno.env.set('ESDB_URL', server.url);
(await import('./src/mongodb.ts')).initMongoDB();
(await import('./src/eventstore/store.ts')).connect();
await ensure();
recordPauses();
const handled = [];
subscribe({ handle: (e) => { handled.push(e.id); return Promise.resolve(); } });
await untilState(input === '401' ? 'halted' : 'retrying');
await untilCursor(2);
await until(() => feeds > 1);
const { state, attempts } = await status();
return { handled, cursor: await cursor(), state, attempts, again: feeds > 1 };`,
            end,
        );
    assertEquals([await run('reset'), await run('401')], [
        { handled: ['1', '2'], cursor: 2, state: 'retrying', attempts: 0, again: true },
        { handled: ['1', '2'], cursor: 2, state: 'halted', attempts: 3, again: true },
    ]);
});

const dropRole = async (url: string, role: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
    await sql.unsafe(`DROP ROLE IF EXISTS ${role}`);
    await sql.end();
};
