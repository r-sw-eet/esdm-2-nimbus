import { assert, assertEquals } from '@std/assert';
import { parse } from '@std/yaml';
import type { Json } from './family.ts';
import { live, type Options } from './live.ts';

// The numbers a generated app runs with, and the bounds of its memos, sends and reads.

const NO_EVENTS: Options = { events: false };
const NO_STORE: Options = { ...NO_EVENTS, targets: ['nimbus-esdb'] };

const COMMON = {
    './src/shared/failure.ts': {
        DETERMINISTIC_ATTEMPTS: 3,
        INITIAL_DELAY_MS: 500,
        MAX_DELAY_MS: 30_000,
        UNREADABLE_ERROR: 'unreadable error',
    },
    './src/shared/errors.ts': { CAUSE_DEPTH: 32 },
    './src/shared/registry.ts': { DEGRADED_AFTER_MS: 300_000, HALTED_LIST_CAP: 100 },
    './src/shared/subscription.ts': {
        IN_FLIGHT: 16,
        WINDOW: 1024,
        WINDOW_BYTES: 67_108_864,
        STOP_DEADLINE_MS: 8_000,
        SAVE_EVERY_MS: 100,
        RELEASE_POLL_MS: 1000,
        STANDSTILL_MS: 30_000,
    },
    './src/shared/heartbeat.ts': {
        HEARTBEAT_EVERY_MS: 5000,
        HEARTBEAT_STALE_MS: 30_000,
        WORKER_BEAT_EVERY_MS: 10_000,
        WORKER_BEAT_STALE_MS: 60_000,
    },
    './src/shared/query.ts': { FOLDED_LIMIT: 50_000, FACTOR_LIMIT: 200_000 },
    './src/write/decide.ts': { MUTATE_ATTEMPTS: 3, MAX_ID_LENGTH: 200 },
    './src/write/boundaryStore.ts': { BOUNDARY_ATTEMPTS: 16 },
    './src/process/core.ts': { COMMIT_RACES: 16 },
    './src/process/engine.ts': { TICK_MS: 250, MAX_DISPATCHES: 8, MAX_WAKE_MS: 3_600_000 },
    './src/shared/rows.ts': { UPGRADE_BATCH: 500 },
    './src/shared/cursor.ts': { DELETED_KEEP_MS: 86_400_000, DELETED_SWEEP_MS: 3_600_000 },
    './src/write/body.ts': { MAX_BODY_DEPTH: 100, MAX_BODY_BYTES: 1_048_576 },
    './src/external/runtime.ts': { HANDLER_ROUNDS: 2, HANDLER_ROUND_PAUSE_MS: 1000, OUTBOUND_TIMEOUT_MS: 10_000 },
    './src/http.ts': { HEALTH_READ_DEADLINE_MS: 2000 },
    './src/otel.ts': { EXPORT_INTERVAL_MS: 10_000 },
};
const OF_STORE = {
    'nimbus-esdb': { './src/eventstore/store.ts': { STALL_MS: 10_000 } },
    'nimbus-postgres': {
        './src/eventstore/store.ts': {
            READ_DEADLINE_MS: 10_000,
            WRITE_DEADLINE_MS: 20_000,
            FEED_PAGE: 100,
            FEED_PAGE_BYTES: 8_388_608,
            POLL_INTERVAL_MS: 2000,
            APPEND_BATCH: 32,
            APPEND_LOCK: 4711,
        },
        './src/eventstore/db.ts': {
            SCHEMA_LOCK: 4712,
            SCHEMA_LOCK_TIMEOUT_MS: 2000,
            VERIFY_PAGE: 5000,
            IDLE_TRANSACTION_MS: 5000,
        },
    },
};
const HEALTHCHECK = { interval: '30s', timeout: '5s', retries: 3, start_period: '120s', start_interval: '1s' };

// blueprint-test: S4.constants-have-their-values
live('every constant has its value', NO_EVENTS, async (app) => {
    const wanted: Record<string, Json> = { ...COMMON, ...OF_STORE[app.target] };
    const names = Object.fromEntries(Object.entries(wanted).map(([path, values]) => [path, Object.keys(values)]));
    const got = await app.ask(
        `const found = {};
for (const [path, names] of Object.entries(input)) {
    const module = await import(path);
    found[path] = Object.fromEntries(names.map((name) => [name, module[name] ?? null]));
}
return found;`,
        names,
    );
    assertEquals(got, wanted);

    if (app.target === 'nimbus-postgres') {
        const pools = await app.ask(`import { appends, commands, feeds, setupEventStore } from './src/eventstore/db.ts';
setupEventStore(Deno.env.get('POSTGRES_URL'));
const limits = (pool) => pool.call((sql) => sql\`SHOW statement_timeout\`.then(([row]) => [pool.size, sql.options.connect_timeout, row.statement_timeout]), 10_000);
return await Promise.all([commands(), appends(), feeds()].map(limits));`);
        assertEquals(pools, [[9, 5, '10s'], [1, 5, '20s'], [3, 5, '10s']]);
    }

    const { services } = parse(app.files.get('compose.yaml')!) as Json;
    for (const role of ['api', 'worker']) {
        const { cpus, mem_limit, environment, stop_grace_period, healthcheck: { test: _, ...times } } = services[role];
        // blueprint-test: R11-22.compose-waits-for-the-stop
        assertEquals(stop_grace_period, '15s', role);
        assertEquals([cpus, mem_limit, environment.MONGO_DB, times], ['2', '1g', 'app', HEALTHCHECK], role);
    }
    for (const store of ['eventstore', 'readstore']) {
        const { test: _, ...times } = services[store].healthcheck;
        assertEquals(times, HEALTHCHECK, store);
    }
});

// blueprint-test: R5-2.mongo-bounds-are-set
live('the MongoDB client has its bounds', NO_EVENTS, async (app) => {
    const got = await app.ask(`(await import('./src/mongodb.ts')).initMongoDB();
const { maxPoolSize, waitQueueTimeoutMS, maxIdleTimeMS, connectTimeoutMS, socketTimeoutMS, serverSelectionTimeoutMS } = (await db()).client.options;
return { maxPoolSize, waitQueueTimeoutMS, maxIdleTimeMS, connectTimeoutMS, socketTimeoutMS, serverSelectionTimeoutMS };`);
    assertEquals(got, {
        maxPoolSize: 100,
        waitQueueTimeoutMS: 5000,
        maxIdleTimeMS: 30_000,
        connectTimeoutMS: 10_000,
        socketTimeoutMS: 10_000,
        serverSelectionTimeoutMS: 5000,
    });
});

// blueprint-test: R8-1.exhausted-pool-is-transient
live('no free connection of the read store in time is an outage, not an error', {
    example: '0009-search-index',
    events: false,
}, async (app) => {
    const got = await app.ask(`import { classify } from './src/shared/failure.ts';
await boot();
const { client } = await db();
const [server] = client.topology.s.servers.values();
// Taken out of the pool until both answers are there: a slow query would give its connection back at some time.
const waitsForEver = { connectionCheckoutTimeout: null, csotEnabled: () => false };
const held = await Promise.all(Array.from({ length: client.options.maxPoolSize }, () => server.pool.checkOut({ timeoutContext: waitsForEver })));
const kind = (await coll('held')).findOne({}).then(() => 'answered', classify);
const { status, body } = await get('/listing/find-companies');
const during = [await kind, status, body.details?.errorCode];
for (const connection of held) server.pool.checkIn(connection);
return { during, after: (await get('/listing/find-companies')).status };`);
    assertEquals(got, { during: ['transient', 503, 'STORE_UNAVAILABLE'], after: 200 });
});

const JUDGED = `import { classify, isMisconfigured } from './src/shared/failure.ts';
import { MongoServerError } from 'mongodb';
const judged = (error) => [error.code, isMisconfigured(error) ? 'misconfigured' : classify(error)];
`;

// blueprint-test: R3-4.live-index-conflict-is-misconfigured
live('an index conflict of a real MongoDB is misconfigured', NO_STORE, async (app) => {
    const got = await app.ask(`${JUDGED}
(await import('./src/mongodb.ts')).initMongoDB();
const rows = await coll('conflicts');
await rows.createIndex({ a: 1 }, { name: 'by_a' });
const failure = async (keys, name) => judged(await rows.createIndex(keys, { name }).then(() => ({ code: 'passed' }), (e) => e));
return [await failure({ b: 1 }, 'by_a'), await failure({ a: 1 }, 'a_again')];`);
    assertEquals(got, [[86, 'misconfigured'], [85, 'misconfigured']]);
});

// blueprint-test: R3-4.index-conflict-code-68-is-misconfigured
live('the index conflict 68 is misconfigured', NO_STORE, async (app) => {
    const got = await app.ask(`${JUDGED}
return judged(new MongoServerError({ message: 'Index with name: by_a already exists', code: 68 }));`);
    assertEquals(got, [68, 'misconfigured']);
});

/** The memos of the query module, and how often a pair of words was measured. */
const MEMOS = (files: Map<string, string>): void => {
    const path = 'src/shared/query.ts';
    const text = files.get(path)!.replace('export const matchFactor =', 'const measure =');
    if (!text.includes('const measure =')) throw new Error('no matchFactor to count');
    files.set(
        path,
        text + `
export let measured = 0;
export const matchFactor: typeof measure = (...args) => {
    measured++;
    return measure(...args);
};
export const memos = { folded, factorCache, sortBytes };
`,
    );
};

// blueprint-test: S4.memos-are-bounded-and-cleared-whole
live('a full memo is cleared whole and answers stay the same', { ...NO_STORE, files: MEMOS }, async (app) => {
    const got = await app.ask(`import * as query from './src/shared/query.ts';
import { CATALOG_COLLECTION } from './src/read/circulation/catalog/projections/catalog.collection.ts';
const { folded, factorCache, sortBytes } = query.memos;
const name = (i) => 'Öl ' + i;
const plain = (text) => [...new TextEncoder().encode(query.sortCopy(text))].join();
for (let i = 0; i < query.FOLDED_LIMIT; i++) sortBytes(name(i));
const sort = [folded.size];
const last = [...sortBytes(name(query.FOLDED_LIMIT))].join() === plain(name(query.FOLDED_LIMIT));
sort.push(folded.size, last, [...sortBytes(name(0))].join() === plain(name(0)), folded.size);

const cfg = { typos: { one: 4, two: 8 }, prefix: true };
const word = { word: 'hammerwerk', synonyms: [] };
const size = () => factorCache.get(cfg).size;
const stored = (i) => 'wort' + i;
query.wordFactor(cfg, word, 'hammerwerke');
const before = query.measured;
const first = query.wordFactor(cfg, word, 'hammerwerke');
const factor = [query.measured - before];
for (let i = 1; i < query.FACTOR_LIMIT; i++) query.wordFactor(cfg, word, stored(i));
factor.push(size());
query.wordFactor(cfg, word, stored(query.FACTOR_LIMIT));
factor.push(size());
const cleared = query.measured;
const again = query.wordFactor(cfg, word, 'hammerwerke');
factor.push(query.measured - cleared, again === first && again === query.matchFactor(cfg, word.word, 'hammerwerke') && again > 0, size());
return { sort, factor };`);
    assertEquals(got, {
        sort: [50_000, 1, true, true, 2],
        factor: [0, 200_000, 1, 1, true, 2],
    });
});

// blueprint-test: S5.independent-reads-run-together
live('the independent reads of a search run together', {
    ...NO_STORE,
    example: '0009-search-index',
}, async (app) => {
    const got = await app.ask(
        `(await import('./src/mongodb.ts')).initMongoDB();
import { projectCompanies } from './src/read/listing/companies/projections/companies.projection.ts';
(await import('./src/read/queryRouter.ts')).initQueryRouter();
for (const [n, district] of ['ML', 'OQ', 'SJ'].entries()) {
    const id = 'c' + n;
    await projectCompanies(storeEvent('directory.company.listed', '/company/' + id, { id, slug: id, name: 'Hammerwerk', city: 'Olda', district, branchCodes: ['25'], branchTitles: ['Lager'], description: 'x', lat: 51, lng: 7 + n, listedOn: '2026-01-01' }, n + 1));
}
await (await import('./src/mongodb.ts')).upgradeReadModels();
await get('/listing/find-companies');
// A read begins one step after the last one that ended before it, so reads that run together share a step.
let ended = 0;
let steps = 0;
const reads = onReads(async () => { const step = ended + 1; steps = Math.max(steps, step); await wait(200); ended = Math.max(ended, step); });
const counted = async (request) => {
    reads.length = ended = steps = 0;
    const { status, body } = await get('/listing/find-companies?' + request);
    return { status, total: body.total, facets: Object.keys(body.facets ?? {}).length, reads: reads.length, steps };
};
const all = [];
for (const request of input) { await counted(request); all.push(await counted(request)); }
return all;`,
        [
            'q=hammerwerk&districts=ML&branch=25',
            'sort=distance&near=51,7&districts=ML',
            'near=51,7&districts=ML',
            'districts=ML',
        ],
    );
    // What each request has to do one after the other: words, then rows, then the whole page.
    for (const [i, most] of [3, 2, 2, 1].entries()) {
        const { status, facets, reads, steps } = got[i];
        assertEquals(status, 200, JSON.stringify(got[i]));
        assert(facets > 0 && reads > steps && steps <= most, `${JSON.stringify(got[i])}, ${most} steps`);
    }
});

// blueprint-test: S4.eight-instances-send-at-once
live('eight instances of all process managers send at once', NO_EVENTS, async (app) => {
    const got = await app.ask(`const pm = await loanWatch();
const other = { ...pm.def, name: 'loan-guard' };
const defs = [pm.def, other];
const sent = [];
let open = [];
recordCommands((command) => { sent.push(command.causationid); return new Promise((resolve) => open.push(resolve)); });
for (const def of defs) {
const rows = await coll('pm_' + def.name.replaceAll('-', '_'));
for (let n = 0; n < 12; n++) await rows.insertOne(base({ _id: 'l' + n, outbox: [{ ...CHARGE, id: def.name + ':l' + n + ':1:0' }] }));
}
const tick = () => Promise.all(defs.map((def) => pm.engine.tick(def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true })));
await tick();
await until(() => open.length >= 8);
await wait(500);
const atOnce = [open.length];
while (sent.length < 24 || open.length > 0) {
const now = open;
open = [];
now.forEach((end) => end({}));
await until(() => open.length >= Math.min(8, 24 - atOnce.reduce((a, b) => a + b)));
await wait(200);
if (open.length > 0) atOnce.push(open.length);
}
await tick();
await wait(500);
return { atOnce, sent: sent.length, different: new Set(sent).size };`);
    assertEquals(got, { atOnce: [8, 8, 8], sent: 24, different: 24 });
});
