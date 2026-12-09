import { runEmitted } from './emittedApp.ts';
import { assert, assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { createModel } from '../src/model/modelFactory.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';

const files = async (app: string) => {
    const model = createModel(await loadDirectory(new URL(`../examples/${app}/model`, import.meta.url).pathname));

    return {
        esdb: new NimbusEventSourcingDbAdapter().generate(model, { appName: app }).files(),
        pg: new NimbusPostgresAdapter().generate(model, { appName: app }).files(),
    };
};

// Catches a list sorted in memory by Mongo on every page: each sort order needs an index in its key order.
Deno.test('every list sort order has an index in the order the query sorts by', async () => {
    for (const store of Object.values(await files('library'))) {
        const loans = store.get('src/read/circulation/loans/projections/loans.collection.ts')!;
        assertStringIncludes(loans, "{ key: { 'dueAt': 1, 'id': 1 } },");
        assertStringIncludes(loans, "{ key: { 'dueAt': -1, 'id': 1 } },");
        const readers = store.get('src/read/members/readers/projections/readers.collection.ts')!;
        assertStringIncludes(readers, "{ key: { '_sort.name': 1, 'name': 1, 'id': 1 } },");
    }
});

// Catches answers that carried sort copies and search words to the app, and a lookup whose row and count came from two reads.
Deno.test('queries read only the columns, and a lookup reads row and count at once', async () => {
    for (const store of Object.values(await files('library'))) {
        const list = store.get('src/read/circulation/loans/queries/listLoans.query.ts')!;
        assertStringIncludes(list, 'await pageOf(collection, filter, order, size, (page - 1) * size, COLUMNS);');
        assertEquals(/COLUMNS = \{[^}]*_sort/.test(list), false);
        const lookup = store.get('src/read/members/readers/queries/getReaderByCard.query.ts')!;
        assertMatch(lookup, /await pageOf\(collection, filter, \[\['\w+', 1\]\], 1, 0, COLUMNS\);/);
    }
});

// Catches a search that ran a distinct per word path on every request instead of a cached vocabulary, and a
// vocabulary nothing makes equal to the rows at start.
Deno.test('a search reads its words from a vocabulary the projection keeps', async () => {
    for (const store of Object.values(await files('library'))) {
        const search = store.get('src/read/circulation/catalog/queries/searchCatalog.query.ts')!;
        assertStringIncludes(search, 'await catalogVocabulary()');
        assertEquals(search.includes('.distinct('), false);
        const hidden = store.get('src/read/circulation/catalog/projections/catalog.hidden.ts')!;
        assertStringIncludes(hidden, "_vocabulary'");
        assertStringIncludes(hidden, '        reconcileCatalogWords,\n');
        assertStringIncludes(store.get('src/mongodb.ts')!, 'await upgradeCatalogRows();');
    }
});

// Catches an app served by one isolate (reads capped by one core), and a main isolate that also serves
// HTTP while it runs the subscriptions, timers and commits.
Deno.test('HTTP runs in worker isolates; PostgreSQL workers hand their appends to the main isolate', async () => {
    for (const [name, store] of Object.entries(await files('trials'))) {
        assertStringIncludes(store.get('src/http.ts')!, 'reusePort: true');
        assertStringIncludes(store.get('deno.json')!, '"net"');
        const main = store.get('src/main.ts')!;
        assertStringIncludes(
            main,
            "const server = appRole === 'worker' || workers.length > 0 ? null : startHttpServer();",
        );
        assertStringIncludes(
            main,
            "    await atBoot('readStore rows', upgradeReadModels);\n    await startWorker(heartbeat);",
        );
        const worker = store.get('src/worker.ts')!;
        assertEquals(/startWorker|subscription|BroadcastChannel/i.test(worker), false, name);
        assertEquals(store.get('src/workers.ts')!.includes('BroadcastChannel'), false, name);
    }
    const { pg } = await files('trials');
    assertStringIncludes(pg.get('src/worker.ts')!, 'delegateAppends();');
    assertStringIncludes(pg.get('src/workers.ts')!, 'serveAppends(worker);');
});

const READY_WORKER = `import { awaitAllListening, isListening, reportListening } from './readiness.ts';
awaitAllListening();
const scope = globalThis as unknown as { postMessage(m: unknown): void; addEventListener(t: string, l: (e: MessageEvent) => void): void };
scope.addEventListener('message', (event) => {
    if (event.data?.listen === true) reportListening();
    if (event.data?.ask === true) scope.postMessage({ ready: isListening() });
});
scope.postMessage({ booted: true });
`;

const READY_DRIVER = `import { db } from './stubs.ts';
import { DERIVED_FIELDS, SUBSCRIPTION_IDS } from './names.ts';
import { gatherListening, isReady } from './readiness.ts';
const workers = Array.from({ length: 3 }, () => new Worker(new URL('./worker.ts', import.meta.url).href, { type: 'module' }));
gatherListening(workers);
const next = (w: Worker, key: string) => new Promise((resolve) => {
    const on = (e: MessageEvent) => { if (key in (e.data ?? {})) { w.removeEventListener('message', on); resolve(e.data[key]); } };
    w.addEventListener('message', on);
});
const ask = () => Promise.all(workers.map((w) => { const answer = next(w, 'ready'); w.postMessage({ ask: true }); return answer; }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
await Promise.all(workers.map((w) => next(w, 'booted')));
const before = await ask();
workers[0].postMessage({ listen: true });
workers[1].postMessage({ listen: true });
await settle();
const partly = await ask();
workers[2].postMessage({ listen: true });
await settle();
const all = await ask();
// The main isolate serves only once every subscription knows where it starts (the worker fixes that).
const startsUnknown = await isReady();
for (const id of SUBSCRIPTION_IDS) db.collection('subscriptions').docs.push({ _id: id, position: null, state: 'running' });
const rowsOlder = await isReady();
for (const [_id, definition] of Object.entries(DERIVED_FIELDS)) db.collection('derived_fields').docs.push({ _id, definition });
const startsFixed = await isReady();
console.log(JSON.stringify({ before, partly, all, startsUnknown, rowsOlder, startsFixed }));
Deno.exit(0);
`;

// Catches a readiness probe answered while only some HTTP isolates listen: a client that opens its
// kept-alive connections then stays on those few isolates for the whole run.
Deno.test('readiness answers 503 until every HTTP isolate listens', async () => {
    for (const [name, store] of Object.entries(await files('directory'))) {
        const http = store.get('src/http.ts')!;
        assertStringIncludes(
            http,
            "await isReady() ? c.json({ ready: true }) : starting(c, 'the app is not ready yet')",
        );
        assertStringIncludes(http, "isListening() ? await next() : starting(c, 'not every HTTP isolate listens yet')");
        assertStringIncludes(http, 'reportListening();');
        const worker = store.get('src/worker.ts')!;
        assert(worker.indexOf('awaitAllListening();') < worker.indexOf('startHttpServer();'), name);
        assertStringIncludes(store.get('src/workers.ts')!, 'gatherListening(workers);');
    }
    const { pg } = await files('directory');
    const answer = await runEmitted(pg, READY_DRIVER, { 'worker.ts': READY_WORKER });
    assertEquals(answer.before, [false, false, false]);
    assertEquals(answer.partly, [false, false, false], 'ready while one isolate did not listen yet');
    assertEquals(answer.all, [true, true, true]);
    assertEquals(answer.startsUnknown, false, 'ready before a subscription that starts at the end knew its start');
    assertEquals(answer.rowsOlder, false, 'ready before the worker had upgraded the rows');
    assertEquals(answer.startsFixed, true);
});
