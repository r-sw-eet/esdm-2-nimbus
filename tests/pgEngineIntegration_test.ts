import { assertEquals } from '@std/assert';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { checkDrivers, runDriver as runIn } from './liveStores.ts';

// Needs a throwaway PostgreSQL and MongoDB: the drivers drop the store tables and the database they are given.
const url = Deno.env.get('ESDM_IT_POSTGRES_URL');
const mongo = Deno.env.get('ESDM_IT_MONGO_URL');

const DRIVER = `import { Exception } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureEventStoreSchema, setupEventStore, verifyEventChain } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import {
    head as storeHead,
    isSubjectPopulated,
    isSubjectPristine,
    type StoreEvent,
    writeEvents,
} from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';
import { ensure, load } from './src/shared/cursor.ts';
import { run } from './src/shared/subscription.ts';

const fail = (message: string) => {
    console.log(JSON.stringify({ ok: false, message }));
    Deno.exit(1);
};
setupEventStore(Deno.env.get('POSTGRES_URL')!);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();

let handled = 0;
await ensure([{ id: 'it_1', start: 'beginning' }], storeHead);
void run({
    id: 'it_1',
    start: 'beginning',
    subject: '/',
    types: ['it.tick'],
    key: (event: StoreEvent) => event.subject,
    handle: () => {
        handled++;
        return Promise.resolve();
    },
});

// Every macrotask turn costs 100 ms, like a loop busy with scoring.
const blocker = setInterval(() => {
    const until = Date.now() + 100;
    while (Date.now() < until) { /* busy */ }
}, 0);

const event = (subject: string, type: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type, subject, data: { at: subject },
}) as never;
const WRITERS = 16;
const EACH = 24;
const writer = async (w: number) => {
    for (let i = 0; i < EACH; i++) {
        const subject = '/it/w' + w;
        const pre = i === 0 ? [isSubjectPristine(subject)] : [isSubjectPopulated(subject)];
        await writeEvents([event(subject, 'it.tick'), event(subject, 'it.other')], pre);
    }
};
const started = Date.now();
const writes = Promise.all(Array.from({ length: WRITERS }, (_, w) => writer(w)));
let seenDuringWrites = 0;
let done = false;
let writesMs = 0;
writes.then(() => {
    writesMs = Date.now() - started;
    done = true;
});
while (!done) {
    await new Promise((r) => setTimeout(r, 50));
    if (!done) seenDuringWrites = handled;
}
const deadline = Date.now() + 60_000;
while (handled < WRITERS * EACH && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
const catchUpMs = Date.now() - started - writesMs;
clearInterval(blocker);

let refused = '';
try {
    await writeEvents([event('/it/w0', 'it.tick')], [isSubjectPristine('/it/w0')]);
} catch (error) {
    refused = error instanceof Exception ? String(error.statusCode) + ' ' + JSON.stringify(error.details) : String(error);
}
// The runner saves its cursor at most every 100 ms.
await new Promise((r) => setTimeout(r, 500));
const cursor = await load('it_1');
const [head] = await getSql()\`SELECT max(id) AS id FROM eventstore\`;
const playheads = await getSql()\`
    SELECT aggregate_id, json_agg(playhead ORDER BY id) AS p FROM eventstore GROUP BY aggregate_id\`;
const contiguous = playheads.every((r) => (r.p as number[]).every((p, i) => p === i + 1));
if (!contiguous) fail('playheads are not contiguous');
console.log(JSON.stringify({
    ok: true, handled, seenDuringWrites, writesMs, catchUpMs, refused, chain: await verifyEventChain(),
    cursorAtHead: String(cursor) === String(head.id),
}));
Deno.exit(0);
`;

const BATCH_DRIVER = `import { Exception } from '@nimbus-cqrs/core';
import { ensureEventStoreSchema, setupEventStore, verifyEventChain } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { isSubjectOnPlayhead, isSubjectPopulated, isSubjectPristine, writeEvents } from './src/eventstore/store.ts';

setupEventStore(Deno.env.get('POSTGRES_URL')!);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();

const event = (subject: string, data: unknown = { at: subject }) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type: 'it.tick', subject, data,
}) as never;
const outcome = (p: Promise<void>) =>
    p.then(() => 'ok', (e) => e instanceof Exception ? String(e.details?.errorCode) : 'error ' + String(e.code));

const WRITERS = 32;
const EACH = 10;
const writer = async (w: number) => {
    for (let i = 0; i < EACH; i++) {
        const subject = '/it/w' + w;
        await writeEvents([event(subject)], i === 0 ? [isSubjectPristine(subject)] : [isSubjectPopulated(subject)]);
    }
};
await Promise.all(Array.from({ length: WRITERS }, (_, w) => writer(w)));

// Racing creates of one subject, a payload the store refuses, and plain appends, all in flight together.
const mixed = await Promise.all([
    ...Array.from({ length: 8 }, () => outcome(writeEvents([event('/it/dup')], [isSubjectPristine('/it/dup')]))),
    outcome(writeEvents([event('/it/bad', { text: 'nul \\u0000 byte' })], [isSubjectPristine('/it/bad')])),
    ...Array.from({ length: 8 }, (_, i) => outcome(writeEvents([event('/it/m' + i)], [isSubjectPristine('/it/m' + i)]))),
]);
// Writers that all read playhead 3 of one stream and append in one batch: only the first may land.
for (let i = 0; i < 3; i++) await writeEvents([event('/it/stale')]);
const stale = await Promise.all(
    Array.from({ length: 8 }, () => outcome(writeEvents([event('/it/stale')], [isSubjectOnPlayhead('/it/stale', 3)]))),
);
const [head] = await getSql()\`SELECT max(playhead) AS p FROM eventstore WHERE aggregate_id = 'stale'\`;
const [tx] = await getSql()\`
    SELECT count(DISTINCT recorded_on) AS commits, count(*) AS appends FROM eventstore WHERE aggregate_id LIKE 'w%'\`;
const [dup] = await getSql()\`SELECT count(*) AS n FROM eventstore WHERE aggregate_id IN ('dup', 'bad')\`;
console.log(JSON.stringify({
    ok: true, commits: Number(tx.commits), appends: Number(tx.appends), mixed, stored: Number(dup.n),
    stale, staleHead: Number(head.p),
    chain: await verifyEventChain(),
}));
Deno.exit(0);
`;

const library = async () =>
    new NimbusPostgresAdapter().generate(
        createModel(await loadDirectory(new URL('../examples/library/model', import.meta.url).pathname)),
        { appName: 'it' },
    ).files();
const env = () => ({ POSTGRES_URL: url!, MONGO_URL: mongo ?? '', MONGO_DB: 'esdm_it_engine' });
const runDriver = async (driver: string) => runIn(await library(), driver, env());

Deno.test({
    name: 'concurrent appends share commits, each bound to the version it read; a refused one leaves the others in',
    ignore: url === undefined,
    fn: async () => {
        const { line, result } = await runDriver(BATCH_DRIVER);
        assertEquals(result.ok, true, line);
        assertEquals(result.appends, 32 * 10, line);
        // One commit per append made the writes as slow as the disk flush, 16 writers or one.
        assertEquals((result.commits as number) <= 32 * 10 / 4, true, 'appends did not share commits: ' + line);
        const mixed = result.mixed as string[];
        assertEquals(mixed.slice(0, 8).filter((o) => o === 'ok').length, 1, line);
        assertEquals(mixed.slice(0, 8).filter((o) => o === 'SUBJECT_NOT_PRISTINE').length, 7, line);
        assertEquals(mixed[8].startsWith('error '), true, line);
        assertEquals(mixed.slice(9), Array(8).fill('ok'), line);
        assertEquals(result.stored, 1, line);
        const stale = result.stale as string[];
        assertEquals(stale.filter((o) => o === 'ok').length, 1, line);
        assertEquals(stale.filter((o) => o === 'CONCURRENCY_CONFLICT').length, 7, line);
        assertEquals(result.staleHead, 4, line);
        assertEquals(result.chain, { intact: true, brokenAt: null, checked: 320 + 1 + 8 + 4, unchecked: 0 }, line);
    },
});

Deno.test({
    name: 'subscriptions advance while 16 writers append on a loop blocked 100 ms per tick',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const { line, result } = await runDriver(DRIVER);
        assertEquals(result.ok, true, line);
        assertEquals(result.handled, 16 * 24, line);
        // An append that holds the lock across awaits waits a loop turn per step: over 60 s instead of 3 s.
        assertEquals((result.writesMs as number) < 45_000, true, 'the writers waited for each other: ' + line);
        assertEquals((result.seenDuringWrites as number) >= 288, true, 'subscriptions fell behind the writes: ' + line);
        assertEquals((result.catchUpMs as number) < 20_000, true, line);
        assertEquals(result.cursorAtHead, true, line);
        assertEquals(result.chain, { intact: true, brokenAt: null, checked: 2 * 16 * 24, unchecked: 0 }, line);
        assertEquals(result.refused, '409 {"errorCode":"SUBJECT_NOT_PRISTINE"}', line);
    },
});

const INDEX_DRIVER = `import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { isMisconfigured } from './src/shared/failure.ts';

setupEventStore(Deno.env.get('POSTGRES_URL')!);
const sql = getSql();
const boot = async () => {
    try {
        await ensureEventStoreSchema();
        return 'ok';
    } catch (error) {
        return isMisconfigured(error) ? 'misconfigured' : 'error ' + String(error);
    }
};
await sql.unsafe('DROP TABLE IF EXISTS eventstore, subscriptions, ct_other CASCADE');
const fresh = await boot();
const again = await boot();
// A stale index of the needed name on another table: IF NOT EXISTS passes over it.
await sql.unsafe('DROP TABLE eventstore CASCADE');
await sql.unsafe('CREATE TABLE ct_other (payload jsonb)');
await sql.unsafe('CREATE INDEX eventstore_payload ON ct_other USING gin (payload jsonb_path_ops)');
const stale = await boot();
await sql.unsafe('DROP TABLE IF EXISTS eventstore, ct_other CASCADE');
const repaired = await boot();
console.log(JSON.stringify({ ok: true, fresh, again, stale, repaired }));
Deno.exit(0);
`;

// Catches a stale index of a needed name on another table passed over by IF NOT EXISTS: the app ran unindexed.
Deno.test({
    name:
        'the event store indexes are checked at boot: a stale one of the same name on another table is a configuration error',
    ignore: url === undefined,
    fn: async () => {
        const { line, result } = await runDriver(INDEX_DRIVER);
        assertEquals(
            [result.fresh, result.again, result.stale, result.repaired],
            ['ok', 'ok', 'misconfigured', 'ok'],
            line,
        );
    },
});

const MANY_FEEDS_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { head as storeHead, type StoreEvent, writeEvents } from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';
import { ensure } from './src/shared/cursor.ts';
import { run } from './src/shared/subscription.ts';

setupEventStore(Deno.env.get('POSTGRES_URL')!);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();

// Four times the feed pool of three: a feed that kept a connection for its life would starve the others.
const FEEDS = 12;
const ids = Array.from({ length: FEEDS }, (_, i) => 'feed_' + i + '_1');
await ensure(ids.map((id) => ({ id, start: 'beginning' as const })), storeHead);
const handled = new Map(ids.map((id) => [id, 0]));
for (const id of ids) {
    void run({
        id, start: 'beginning', subject: '/', types: ['it.tick'],
        key: (event: StoreEvent) => event.subject,
        handle: () => {
            handled.set(id, handled.get(id)! + 1);
            return Promise.resolve();
        },
    });
}
const event = (subject: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type: 'it.tick', subject, data: {},
}) as never;
const EVENTS = 60;
for (let i = 0; i < EVENTS; i++) await writeEvents([event('/it/s' + (i % 6))]);
const deadline = Date.now() + 60_000;
while ([...handled.values()].some((n) => n < EVENTS) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
}
const [backends] = await getSql()\`
    SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()\`;
console.log(JSON.stringify({ ok: true, handled: [...handled.values()], backends: Number(backends.n) }));
Deno.exit(0);
`;

// Catches feeds that each held a pooled connection for their life (a LISTEN or a long read per feed): with more
// feeds than connections every read waited and the worker stalled.
Deno.test({
    name: 'twelve feeds on a pool of three connections all reach the head; no feed holds a connection',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const { line, result } = await runDriver(MANY_FEEDS_DRIVER);
        assertEquals(result.handled, Array(12).fill(60), line);
        // The app pool (10), the feed pool (3) and the one shared LISTEN connection at most.
        assertEquals((result.backends as number) <= 14, true, line);
    },
});

const LOST_STORE_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import postgres from 'postgres';
import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import { head as storeHead, type StoreEvent, writeEvents } from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';
import { ensure } from './src/shared/cursor.ts';
import { statuses } from './src/shared/registry.ts';
import { run } from './src/shared/subscription.ts';

const adminUrl = Deno.env.get('POSTGRES_URL')!;
const admin = postgres(adminUrl, { onnotice: () => {} });
await admin.unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await admin.unsafe("DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'it_feed') THEN DROP OWNED BY it_feed; DROP ROLE it_feed; END IF; END $$");
await admin.unsafe("CREATE ROLE it_feed LOGIN PASSWORD 'it_feed'");
setupEventStore(adminUrl);
await ensureEventStoreSchema();
const event = (subject: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type: 'it.tick', subject, data: {},
}) as never;
await writeEvents([event('/it/a')]);
await writeEvents([event('/it/b')]);
await admin.unsafe('GRANT SELECT ON ALL TABLES IN SCHEMA public TO it_feed');
const feedUrl = new URL(adminUrl);
feedUrl.username = 'it_feed';
feedUrl.password = 'it_feed';
setupEventStore(feedUrl.href);
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();

let handled = 0;
await ensure([{ id: 'it_1', start: 'beginning' }], storeHead);
void run({
    id: 'it_1', start: 'beginning', subject: '/', types: ['it.tick'],
    key: (e: StoreEvent) => e.subject,
    handle: () => { handled++; return Promise.resolve(); },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const status = async () => (await statuses(['it_1']))[0];
const show = (s: { state: string; event: { id: string; type: string } | null; attempts: number }) =>
    s.state + ' ' + (s.event === null ? '-' : s.event.type + ':' + s.event.id) + ' ' + s.attempts;
const until = async (test: () => Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await test()) return true; await sleep(100); }
    return false;
};
const cut = () => admin\`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'it_feed'\`;
await until(async () => handled === 2, 60_000);

// The store refuses every new connection with a transient error (53300) while the feed waits for events.
await admin.unsafe('ALTER ROLE it_feed CONNECTION LIMIT 0');
await cut();
const outage: string[] = [];
await until(async () => (await status()).state === 'retrying', 60_000);
for (let i = 0; i < 40; i++) {
    outage.push(show(await status()));
    await sleep(100);
}
await admin.unsafe('ALTER ROLE it_feed CONNECTION LIMIT -1');
const back = await until(async () => (await status()).state === 'running', 60_000);

// The store refuses the credential: a configuration error counts, the third attempt halts.
await admin.unsafe("ALTER ROLE it_feed PASSWORD 'changed'");
await cut();
await until(async () => (await status()).state === 'halted', 60_000);
const refused = await status();
console.log(JSON.stringify({
    ok: true, handled, outage: [...new Set(outage)], back,
    refused: show(refused), refusedError: refused.error,
}));
Deno.exit(0);
`;

// Catches a feed that called itself open before any read went through: each failed reconnect showed `running`
// and cleared the count, so a lost store flickered and a refused credential retried for ever.
Deno.test({
    name: 'a feed that cannot reach its store stays retrying at its cursor, and a refused credential halts it',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const { line, result } = await runDriver(LOST_STORE_DRIVER);
        assertEquals(result.handled, 2, line);
        assertEquals(result.outage, ['retrying read-after:2 0'], line);
        assertEquals(result.back, true, line);
        assertEquals(result.refused, 'halted read-after:2 3', line);
        assertEquals(String(result.refusedError).includes('password authentication failed'), true, line);
    },
});

const SILENT_STORE_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { head as storeHead, type StoreEvent, writeEvents } from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';
import { ensure } from './src/shared/cursor.ts';
import { statuses } from './src/shared/registry.ts';
import { run } from './src/shared/subscription.ts';

// A proxy in front of the store that can go silent: connections are taken and never answered, like a host gone.
const target = new URL(Deno.env.get('POSTGRES_URL')!);
let silent = false;
const conns = new Set<Deno.Conn>();
const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
(async () => {
    for await (const conn of listener) {
        conns.add(conn);
        if (silent) continue;
        const upstream = await Deno.connect({ hostname: target.hostname, port: Number(target.port || 5432) });
        conns.add(upstream);
        conn.readable.pipeTo(upstream.writable).catch(() => {});
        upstream.readable.pipeTo(conn.writable).catch(() => {});
    }
})();
const proxied = new URL(target.href);
proxied.hostname = '127.0.0.1';
proxied.port = String((listener.addr as Deno.NetAddr).port);

setupEventStore(target.href);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
const event = (subject: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type: 'it.tick', subject, data: {},
}) as never;
for (let i = 0; i < 3; i++) await writeEvents([event('/it/s' + i)]);
setupEventStore(proxied.href);
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();

// Three times the feed pool of three, so most reads wait for a connection while the store is silent.
const ids = Array.from({ length: 9 }, (_, i) => 'feed_' + i + '_1');
await ensure(ids.map((id) => ({ id, start: 'beginning' as const })), storeHead);
let handled = 0;
for (const id of ids) {
    void run({
        id, start: 'beginning', subject: '/', types: ['it.tick'],
        key: (e: StoreEvent) => e.subject,
        handle: () => { handled++; return Promise.resolve(); },
    });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (test: () => Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await test()) return true; await sleep(100); }
    return false;
};
await until(async () => handled === 27, 60_000);
silent = true;
for (const conn of conns) { try { conn.close(); } catch { /* closed */ } }
conns.clear();
const start = Date.now();
const seen = new Set<string>();
while (Date.now() - start < 60_000 && seen.size < ids.length) {
    for (const s of await statuses(ids)) {
        if (s.state === 'retrying' && s.event?.type === 'read-after' && s.event.id === '3') seen.add(s.id);
    }
    await sleep(200);
}
console.log(JSON.stringify({ ok: true, handled, retrying: seen.size, within: Date.now() - start }));
Deno.exit(0);
`;

// Catches feed reads that waited without bound for a connection while the store was silent: they showed
// `running` for longer than the pool's connect timeout instead of `retrying` at their cursor.
Deno.test({
    name: 'while the store is silent every feed shows retrying at its cursor',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const { line, result } = await runDriver(SILENT_STORE_DRIVER);
        assertEquals(result.handled, 27, line);
        assertEquals(result.retrying, 9, line);
    },
});

const REFUSED_FEED_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { setupEventStore } from './src/eventstore/db.ts';
import { initMongoDB } from './src/mongodb.ts';
import { statuses } from './src/shared/registry.ts';
import { run } from './src/shared/subscription.ts';

setupEventStore(Deno.env.get('POSTGRES_URL')!);
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();

const ids = Array.from({ length: 9 }, (_, i) => 'feed_' + i + '_1');
const docs = await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).collection<{
    _id: string;
}>('subscriptions');
for (const id of ids) {
    await docs.updateOne({ _id: id }, { $setOnInsert: { position: null, state: 'running' } }, { upsert: true });
}
for (const id of ids) {
    void run({
        id, start: 'end', subject: '/', types: ['it.tick'],
        key: (event: { subject: string }) => event.subject,
        handle: () => Promise.resolve(),
    } as never);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (test: () => Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await test()) return true; await sleep(100); }
    return false;
};
const show = (s: { state: string; event: { id: string; type: string } | null; attempts: number }) =>
    s.state + ' ' + (s.event === null ? '-' : s.event.type + ':' + s.event.id) + ' ' + s.attempts;
// The store refuses every read with 28P01: it must halt at 3 named, not stay retrying as an outage.
const start = Date.now();
const halted = await until(async () => (await statuses(ids)).every((s) => s.state === 'halted'), 60_000);
const seen = await statuses(ids);
console.log(JSON.stringify({
    ok: true, halted, ms: Date.now() - start,
    all: [...new Set(seen.map(show))], errors: [...new Set(seen.map((s) => String(s.error)))],
}));
Deno.exit(0);
`;

// Catches a connect timeout above the read deadline: every feed waits 30 s to learn nothing, shows the
// read-after outage instead of the refused credential, and never halts at 3 (1002 section 11, D4).
Deno.test({
    name: 'a refused credential on a busy feed pool halts every feed at 3 with 28P01 named',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const wrong = new URL(url!);
        wrong.password = 'wrong';
        const { line, result } = await runIn(await library(), REFUSED_FEED_DRIVER, {
            POSTGRES_URL: wrong.href,
            MONGO_URL: mongo ?? '',
            MONGO_DB: 'esdm_it_engine',
        });
        assertEquals(result.halted, true, line);
        assertEquals(result.all, ['halted read-after:start 3'], line);
        assertEquals(
            (result.errors as string[]).every((e) => e.includes('28P01')),
            true,
            'the halt must name 28P01, got: ' + JSON.stringify(result.errors),
        );
    },
});

// Catches a skipped driver that imports code the generator no longer emits: it would fail only on a live store.
Deno.test('the PostgreSQL live-store drivers type-check against the generated app', async () => {
    await checkDrivers(await library(), {
        DRIVER,
        BATCH_DRIVER,
        INDEX_DRIVER,
        MANY_FEEDS_DRIVER,
        LOST_STORE_DRIVER,
        SILENT_STORE_DRIVER,
        REFUSED_FEED_DRIVER,
        SILENT_APPEND_DRIVER,
        DROPPED_TABLE_DRIVER,
    });
});

const DROPPED_TABLE_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { head as storeHead, type StoreEvent, writeEvents } from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';
import { ensure } from './src/shared/cursor.ts';
import { statuses } from './src/shared/registry.ts';
import { run } from './src/shared/subscription.ts';

setupEventStore(Deno.env.get('POSTGRES_URL')!);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();
const event = (subject: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type: 'it.tick', subject, data: {},
}) as never;
await writeEvents([event('/it/a')]);
let handled = 0;
await ensure([{ id: 'it_1', start: 'beginning' }], storeHead);
void run({
    id: 'it_1', start: 'beginning', subject: '/', types: ['it.tick'],
    key: (e: StoreEvent) => e.subject,
    handle: () => { handled++; return Promise.resolve(); },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (test: () => Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await test()) return true; await sleep(100); }
    return false;
};
await until(async () => handled === 1, 60_000);
// The table vanishes under a running feed: 42P01 is a configuration error, the feed halts at 3.
await getSql().unsafe('DROP TABLE eventstore CASCADE');
await until(async () => (await statuses(['it_1']))[0].state === 'halted', 60_000);
const status = (await statuses(['it_1']))[0];
console.log(JSON.stringify({
    ok: true, handled, state: status.state, attempts: status.attempts,
    error: String(status.error), readAfter: status.event?.type,
}));
Deno.exit(0);
`;

// Catches a read of a dropped event store table retried as an outage: 42P01 must halt at 3, named (D4).
Deno.test({
    name: 'a read of a dropped event store table halts the feed at 3 with 42P01 named',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const { line, result } = await runDriver(DROPPED_TABLE_DRIVER);
        assertEquals(result.handled, 1, line);
        assertEquals(result.state, 'halted', line);
        assertEquals(result.attempts, 3, line);
        assertEquals(String(result.error).includes('42P01'), true, line);
    },
});

const SILENT_APPEND_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { classify, load, isSubjectPristine, writeEvents } from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';

// A proxy that can be paused: while paused it reads both directions and answers nothing, like a
// store whose process is stopped with its sockets open.
const target = new URL(Deno.env.get('POSTGRES_URL')!);
let paused = false;
const upstreams = new Set<Deno.Conn>();
const forward = async (from: Deno.Conn, to: Deno.Conn) => {
    for await (const chunk of from.readable) {
        if (!paused) await to.write(chunk);
    }
};
const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
(async () => {
    for await (const conn of listener) {
        const upstream = await Deno.connect({ hostname: target.hostname, port: Number(target.port || 5432) });
        upstreams.add(upstream);
        forward(conn, upstream).catch(() => {});
        forward(upstream, conn).catch(() => {});
    }
})();
const proxied = new URL(target.href);
proxied.hostname = '127.0.0.1';
proxied.port = String((listener.addr as Deno.NetAddr).port);

setupEventStore(target.href);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();
const event = (subject: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type: 'it.tick', subject, data: {},
}) as never;

// The pool must be warm through the proxy, so the deadline races an open write, not a handshake.
setupEventStore(proxied.href);
await writeEvents([event('/it/warm')], [isSubjectPristine('/it/warm')]);
paused = true;

const start = Date.now();
let failed = '';
let transient = false;
const held = writeEvents([event('/it/held')], [isSubjectPristine('/it/held')]).then(
    () => 'ok',
    (error) => {
        failed = String((error as { code?: unknown }).code ?? (error as Error).name ?? error);
        transient = classify(error) === 'transient';
        return 'failed';
    },
);
const what = await Promise.race([held, new Promise((r) => setTimeout(() => r('hung'), 60_000))]);
const took = Date.now() - start;
// The load of a subject answers within the read bound too: a command decides on it before its append.
const loadStart = Date.now();
let loadTransient = false;
const loaded = (async () => {
    for await (const _e of load('/it/warm')) { /* drain */ }
    return 'ok';
})().then(
    () => 'ok',
    (error) => {
        loadTransient = classify(error) === 'transient';
        return 'failed';
    },
);
const loadWhat = await Promise.race([loaded, new Promise((r) => setTimeout(() => r('hung'), 60_000))]);
console.log(JSON.stringify({
    ok: true, took, what, failed, transient,
    load: { took: Date.now() - loadStart, what: loadWhat, transient: loadTransient },
}));
Deno.exit(0);
`;

// Catches an append that waited without bound while the store was silent: the write hung past the
// 10 s stall bound and answered only when the driver gave up on its own.
Deno.test({
    name: 'an append against a silent store fails transient within the stall bound',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const { line, result } = await runDriver(SILENT_APPEND_DRIVER);
        assertEquals(result.transient, true, line);
        assertEquals((result.took as number) < 35_000, true, 'append took ' + line);
        const load = result.load as Record<string, unknown>;
        assertEquals(load.transient, true, 'load was not transient: ' + line);
        assertEquals((load.took as number) < 19_000, true, 'load took ' + line);
    },
});

const SILENT_BOUNDARY_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { classify, head, query, writeEvents } from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';

// A proxy that can be paused: while paused it reads both directions and answers nothing.
const target = new URL(Deno.env.get('POSTGRES_URL')!);
let paused = false;
const upstreams = new Set<Deno.Conn>();
const forward = async (from: Deno.Conn, to: Deno.Conn) => {
    for await (const chunk of from.readable) {
        if (!paused) await to.write(chunk);
    }
};
const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
(async () => {
    for await (const conn of listener) {
        const upstream = await Deno.connect({ hostname: target.hostname, port: Number(target.port || 5432) });
        upstreams.add(upstream);
        forward(conn, upstream).catch(() => {});
        forward(upstream, conn).catch(() => {});
    }
})();
const proxied = new URL(target.href);
proxied.hostname = '127.0.0.1';
proxied.port = String((listener.addr as Deno.NetAddr).port);

setupEventStore(target.href);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();
const event = (subject: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
    source: 'it', type: 'it.tick', subject, data: { at: 'x' },
}) as never;

// Warm the pool through the proxy, then go silent: the boundary reads must fail within their bound.
setupEventStore(proxied.href);
await writeEvents([event('/it/warm')]);
paused = true;

const start = Date.now();
let headWhat = '';
let headTransient = false;
let headMs = 0;
const headRead = head().then(
    () => {
        headMs = Date.now() - start;
        return 'ok';
    },
    (error) => {
        headMs = Date.now() - start;
        headWhat = String((error as Error).name ?? error) + ': ' + String((error as { message?: string }).message ?? '');
        headTransient = classify(error) === 'transient';
        return 'failed';
    },
);
const headTook = await Promise.race([headRead, new Promise((r) => setTimeout(() => r('hung'), 60_000))]);
const queryStart = Date.now();
let queryWhat = '';
let queryTransient = false;
let queryMs = 0;
const queryRead = query([{ type: 'it.tick', data: { at: 'x' } }]).then(
    () => {
        queryMs = Date.now() - queryStart;
        return 'ok';
    },
    (error) => {
        queryMs = Date.now() - queryStart;
        queryWhat = String((error as Error).name ?? error) + ': ' + String((error as { message?: string }).message ?? '');
        queryTransient = classify(error) === 'transient';
        return 'failed';
    },
);
const queryTook = await Promise.race([queryRead, new Promise((r) => setTimeout(() => r('hung'), 60_000))]);
console.log(JSON.stringify({
    ok: true,
    head: { took: headMs, what: headTook, error: headWhat, transient: headTransient },
    query: { took: queryMs, what: queryTook, error: queryWhat, transient: queryTransient },
}));
Deno.exit(0);
`;

// Catches a boundary check read (0007 guard: head and instance query) that waits without bound while
// the store is silent: a command with a boundary decides on reads that hung past the stall bound.
Deno.test({
    name: 'a boundary guard read against a silent store fails transient within the stall bound',
    ignore: url === undefined || mongo === undefined,
    fn: async () => {
        const { line, result } = await runDriver(SILENT_BOUNDARY_DRIVER);
        const head = result.head as Record<string, unknown>;
        const query = result.query as Record<string, unknown>;
        assertEquals(head.what, 'failed', 'head hung: ' + line);
        assertEquals(head.transient, true, 'head was not transient: ' + line);
        assertEquals((head.took as number) < 19_000, true, 'head took ' + line);
        assertEquals(query.what, 'failed', 'query hung: ' + line);
        assertEquals(query.transient, true, 'query was not transient: ' + line);
        assertEquals((query.took as number) < 19_000, true, 'query took ' + line);
    },
});
