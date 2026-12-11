import { assert, assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { checkDrivers, runDriver } from './liveStores.ts';

// Family decisions of the round-3 fix pass (blueprint "Round 3 changes"), each run inside the generated app
// against the real stores: one safe id alphabet, the PM position before its first event, `halted: false`,
// Mongo index conflicts, telemetry names, query refusal codes, minted ids and the event store probe.

const postgres = Deno.env.get('ESDM_IT_POSTGRES_URL');
const mongo = Deno.env.get('ESDM_IT_MONGO_URL');
const esdbUrl = Deno.env.get('ESDM_IT_ESDB_URL');
const esdbToken = Deno.env.get('ESDM_IT_ESDB_TOKEN');

type Target = {
    name: string;
    env: Record<string, string> | null;
    // Store setup with dynamic imports, so a driver can register telemetry before any app module loads.
    store: string;
    storeSpan: string;
    storeMetric: string;
    adapter: () => NimbusEventSourcingDbAdapter | NimbusPostgresAdapter;
};

const TARGETS: Target[] = [
    {
        name: 'nimbus-postgres',
        env: postgres === undefined || mongo === undefined ? null : { POSTGRES_URL: postgres, MONGO_URL: mongo },
        store: `const pg = await import('./src/eventstore/db.ts');
pg.setupEventStore(Deno.env.get('POSTGRES_URL')!);
await pg.appends().call((sql) => sql.unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE'), 10_000);
await pg.ensureEventStoreSchema();
`,
        storeSpan: 'postgresql.writeEvents',
        storeMetric: 'postgresql',
        adapter: () => new NimbusPostgresAdapter(),
    },
    {
        name: 'nimbus-esdb',
        env: esdbUrl === undefined || esdbToken === undefined || mongo === undefined
            ? null
            : { ESDB_URL: esdbUrl, ESDB_API_TOKEN: esdbToken, MONGO_URL: mongo },
        store: `(await import('./src/eventstore/store.ts')).connect();
`,
        storeSpan: 'eventsourcingdb.writeEvents',
        storeMetric: 'eventsourcingdb',
        adapter: () => new NimbusEventSourcingDbAdapter(),
    },
];

const filesOf = async (target: Target, app: string): Promise<Map<string, string>> => {
    const dir = new URL(`../examples/${app}/model`, import.meta.url).pathname;
    const model = createModel(await loadDirectory(dir));
    model.wiring = await loadWiring(dir, null);
    return target.adapter().generate(model, { appName: app }).files();
};

// The store setup goes where the scenario marks it, else right after its imports.
const driverOf = (target: Target, scenario: string) =>
    scenario.includes('// STORE\n')
        ? scenario.replace('// STORE\n', target.store)
        : scenario.match(/^import .*\n/gm)!.join('') + target.store + scenario.replace(/^import .*\n/gm, '');

const liveEnv = (target: Target) => ({ ...target.env!, MONGO_DB: 'it_' + crypto.randomUUID().slice(0, 8) });

// ---- item 1: one safe id alphabet, the one EventSourcingDB accepts in a subject ----------------------------

const SAFE_IDS = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
initMongoDB();
initCommandRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await (await import('./src/wiring.ts')).prepareSubscriptions();
const tag = crypto.randomUUID().slice(0, 8);
const list = async (id: string) => {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, name: 'Firma', email: 'firma@example.org' }),
    }));
    const body = await response.json();
    return response.status + ' ' + (body.details?.errorCode ?? body.id === id);
};
console.log(JSON.stringify({
    dot: await list('a.' + tag), tilde: await list('a~' + tag), dots: await list('..'),
    plain: await list('A-b_9' + tag),
}));
Deno.exit(0);
`;

for (const target of TARGETS) {
    Deno.test({
        name: `${target.name}: an id outside [A-Za-z0-9_-] is 400 INVALID_ID before the store is asked`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'external-systems'),
                driverOf(target, SAFE_IDS),
                liveEnv(target),
            );
            assertEquals(result, {
                dot: '400 INVALID_ID',
                tilde: '400 INVALID_ID',
                dots: '400 INVALID_ID',
                plain: '200 true',
            });
        },
    });
}

// ---- items 2 and 7: an instance that applied no event has position -1, so event 0 is never passed over ----

const PM_FIRST_EVENT = `import { initMongoDB } from './src/mongodb.ts';
import { handleFeedEvent, retryInstance, tick } from './src/process/engine.ts';
import { loanWatchProcessManager } from './src/process/loanWatch.process.ts';
import { processCollection } from './src/shared/registry.ts';
initMongoDB();
let failing = 0;
const def = {
    ...loanWatchProcessManager,
    reactions: loanWatchProcessManager.reactions.map((reaction) => ({
        ...reaction,
        set: reaction.set === null ? null : (state: Record<string, unknown>, event: Record<string, unknown>) => {
            if (failing-- > 0) throw new TypeError('dueAt is not a date');
            return reaction.set!(state, event);
        },
    })),
};
const instances = await processCollection('loan-watch');
const doc = async (id: string) => (await instances.findOne({ _id: id })) as Record<string, unknown> | null;
// EventSourcingDB numbers the first event of an empty store 0.
const opened = (id: string) => ({
    id: '0', position: 0, type: 'library.loan.loan-opened', time: new Date().toISOString(),
    data: { id, dueAt: '2030-01-01T00:00:00.000Z' },
});
failing = 1;
await handleFeedEvent(def, 'test')(opened('once'));
const once = await doc('once');
failing = 3;
await handleFeedEvent(def, 'test')(opened('thrice'));
const halted = await doc('thrice');
const repaired = await retryInstance('loan-watch', 'thrice');
const end = Date.now() + 60_000;
do {
    await tick(def, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
    await new Promise((r) => setTimeout(r, 100));
} while (Date.now() < end && (await doc('thrice'))?.parked === true);
const after = await doc('thrice');
console.log(JSON.stringify({
    once: { position: once?.position, deadline: (once?.state as Record<string, unknown>)?.deadline ?? null, count: once?.stepFailures ?? null },
    halted: { position: halted?.position, attempts: (halted?.halted as Record<string, unknown>)?.attempts },
    repaired: repaired.ok,
    after: { position: after?.position, deadline: (after?.state as Record<string, unknown>)?.deadline ?? null, halted: after?.halted, parked: after?.parked ?? null },
}));
Deno.exit(0);
`;

// ---- item 6: `halted: false` is a live instance everywhere it is read ---------------------------------------

const HALTED_FALSE = `import { getRouter } from '@nimbus-cqrs/core';
import { initMongoDB } from './src/mongodb.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
import { handleFeedEvent, tick } from './src/process/engine.ts';
import { loanWatchProcessManager } from './src/process/loanWatch.process.ts';
import { haltedProcesses, processCollection } from './src/shared/registry.ts';
initMongoDB();
initCommandRouter();
const sent: string[] = [];
(getRouter('commandRouter') as unknown as { route: (m: { type: string }) => Promise<unknown> }).route = (m) => {
    sent.push(m.type);
    return Promise.resolve({});
};
const instances = await processCollection('loan-watch');
const base = { state: { id: 'x' }, position: 5, retired: false, retiredAt: null, timers: {}, nextDue: null, halted: false };
await instances.insertOne({
    _id: 'owes', ...base, outbox: [{ id: 'loan-watch:owes:5:0', command: 'charge-fine', type: 'library.fine.charge-fine', data: {} }],
} as never);
await instances.insertOne({ _id: 'idle', ...base, outbox: [] } as never);
const listed = await haltedProcesses(['loan-watch']);
await tick(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const end = Date.now() + 60_000;
while (Date.now() < end && sent.length === 0) await new Promise((r) => setTimeout(r, 50));
const dispatched = [...sent];
await handleFeedEvent(loanWatchProcessManager, 'test')({
    id: '9', position: 9, type: 'library.loan.loan-renewed', time: new Date().toISOString(),
    data: { id: 'idle', dueAt: '2030-02-01T00:00:00.000Z' },
});
const idle = (await instances.findOne({ _id: 'idle' })) as Record<string, unknown>;
console.log(JSON.stringify({ listed, sent: dispatched, idle: { position: idle.position, parked: idle.parked ?? null } }));
Deno.exit(0);
`;

for (const target of TARGETS) {
    Deno.test({
        name:
            `${target.name}: a process instance that applied no event has position -1; event 0 is applied on its retry`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'library'),
                driverOf(target, PM_FIRST_EVENT),
                liveEnv(target),
            );
            assertEquals(result, {
                once: { position: 0, deadline: '2030-01-01T00:00:00.000Z', count: null },
                halted: { position: -1, attempts: 3 },
                repaired: true,
                after: { position: 0, deadline: '2030-01-01T00:00:00.000Z', halted: null, parked: null },
            });
        },
    });

    Deno.test({
        name: `${target.name}: a process instance stored with halted false is live: not listed, dispatched, not parked`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'library'),
                driverOf(target, HALTED_FALSE),
                liveEnv(target),
            );
            assertEquals(result, {
                listed: [],
                sent: ['library.fine.charge-fine'],
                idle: { position: 9, parked: null },
            });
        },
    });
}

// ---- item 11: ops skip-instance on a timer halt passes over that firing --------------------------------------

const SKIP_TIMER = `import { initMongoDB } from './src/mongodb.ts';
import { skipInstance } from './src/process/engine.ts';
import { processCollection } from './src/shared/registry.ts';
initMongoDB();
const instances = await processCollection('loan-watch');
const past = new Date(Date.now() - 60_000).toISOString();
const later = '2031-01-01T00:00:00.000Z';
await instances.insertOne({
    _id: 'l1', state: { id: 'l1' }, position: 3, retired: false, retiredAt: null, outbox: [],
    timers: { remind: { armingId: 'a1', due: past }, overdue: { armingId: 'a2', due: later } }, nextDue: past,
    halted: { error: 'TypeError: no reminder', command: null, event: { id: 'a1', type: 'timer:remind' }, attempts: 3, since: past },
    stepFailures: 3, failingStep: 'timer:remind:a1',
} as never);
const skipped = await skipInstance('loan-watch', 'l1', 'a1');
const doc = (await instances.findOne({ _id: 'l1' })) as Record<string, unknown>;
console.log(JSON.stringify({
    ok: skipped.ok, timers: doc.timers, nextDue: doc.nextDue, halted: doc.halted, count: doc.stepFailures ?? null,
}));
Deno.exit(0);
`;

for (const target of TARGETS) {
    Deno.test({
        name: `${target.name}: ops skip-instance on a timer halt drops that arming, so it never fires again`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'library'),
                driverOf(target, SKIP_TIMER),
                liveEnv(target),
            );
            assertEquals(result, {
                ok: true,
                timers: { overdue: { armingId: 'a2', due: '2031-01-01T00:00:00.000Z' } },
                nextDue: '2031-01-01T00:00:00.000Z',
                halted: null,
                count: null,
            });
        },
    });
}

// ---- item 3: MongoDB 7 answers an index conflict with 85 or 86; 68 stays in the classifier ----------------

const INDEX_CONFLICT = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { initMongoDB } from './src/mongodb.ts';
import { classify, isMisconfigured } from './src/shared/failure.ts';
initMongoDB();
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
const rows = db.collection('rows');
await rows.createIndex({ a: 1 }, { name: 'by_a' });
const conflict = async (keys: Record<string, 1>, name: string) => {
    try {
        await rows.createIndex(keys, { name });
        return 'created';
    } catch (error) {
        return { code: (error as { code?: unknown }).code, kind: isMisconfigured(error) ? 'misconfigured' : classify(error) };
    }
};
const exists = Object.assign(new Error('Index with name: by_a already exists'), { name: 'MongoServerError', code: 68 });
console.log(JSON.stringify({
    sameNameOtherKeys: await conflict({ b: 1 }, 'by_a'),
    sameKeysOtherName: await conflict({ a: 1 }, 'a_again'),
    code68: isMisconfigured(exists) ? 'misconfigured' : classify(exists),
}));
Deno.exit(0);
`;

Deno.test({
    name: 'MongoDB: a live index conflict (85, 86) is a configuration error, and so is 68 through the classifier',
    ignore: TARGETS[1].env === null,
    fn: async () => {
        const { result } = await runDriver(
            await filesOf(TARGETS[1], 'library'),
            driverOf(TARGETS[1], INDEX_CONFLICT),
            liveEnv(TARGETS[1]),
        );
        assertEquals(result, {
            sameNameOtherKeys: { code: 86, kind: 'misconfigured' },
            sameKeysOtherName: { code: 85, kind: 'misconfigured' },
            code68: 'misconfigured',
        });
    },
});

// ---- items 4, 5, 8 and 9: telemetry names, where a refused 400 is counted, query codes, minted ids --------

const TELEMETRY = `import { metrics, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import {
    AggregationTemporality,
    InMemoryMetricExporter,
    MeterProvider,
    PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
const spans = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }));
const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
// STORE
const { initMongoDB } = await import('./src/mongodb.ts');
const { app } = await import('./src/http.ts');
const { initCommandRouter } = await import('./src/write/commandRouter.ts');
const { initQueryRouter } = await import('./src/read/queryRouter.ts');
initMongoDB();
initCommandRouter();
initQueryRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await (await import('./src/wiring.ts')).prepareSubscriptions();
const tag = crypto.randomUUID().slice(0, 8);
const company = (slug: string, name: unknown = 'Firma') =>
    JSON.stringify({ slug, name, district: 'ML', branchCodes: [], listedOn: '2026-01-01' });
const call = async (method: string, path: string, body?: string) => {
    const response = await app.fetch(new Request('http://it' + path, {
        method, headers: { 'content-type': 'application/json' }, body,
    }));
    const json = await response.json();
    return { status: response.status, id: json.id, error: json.error, errorCode: json.details?.errorCode, parameter: json.details?.parameter };
};
const first = await call('POST', '/listing/list-company', company('a-' + tag));
await new Promise((r) => setTimeout(r, 5));
const second = await call('POST', '/listing/list-company', company('b-' + tag));
const answers = {
    badField: await call('POST', '/listing/list-company', company('c-' + tag, 7)),
    notJson: await call('POST', '/listing/list-company', 'not json'),
    badParameter: await call('GET', '/listing/find-companies?page=two'),
    unknownParameter: await call('GET', '/listing/find-companies?district=ML'),
};
await reader.forceFlush();
const finished = spans.getFinishedSpans();
const span = (name: string) => finished.filter((s) => s.name === name).map((s) => ({
    scope: s.instrumentationScope.name, kind: s.kind, status: s.status.code, attributes: s.attributes,
}));
const shown = exporter.getMetrics().flatMap((rm) =>
    rm.scopeMetrics.flatMap((sm) =>
        sm.metrics.map((m) => ({
            scope: sm.scope.name,
            name: m.descriptor.name,
            unit: m.descriptor.unit,
            points: m.dataPoints.map((p) => ({
                labels: p.attributes,
                value: typeof p.value === 'number' ? p.value : (p.value as { count: number }).count,
            })).sort((a, b) => JSON.stringify(a.labels) < JSON.stringify(b.labels) ? -1 : 1),
        }))
    )
);
console.log(JSON.stringify({
    ids: [first.id, second.id],
    answers,
    spanNames: [...new Set(finished.map((s) => s.name))].sort(),
    server: span('HTTP POST /listing/list-company').map((s) => ({ ...s, attributes: { method: s.attributes['http.method'], path: s.attributes['url.path'], status: s.attributes['http.status_code'] } })),
    routed: span('router.route').map((s) => ({ ...s, attributes: { ...s.attributes, correlation_id: typeof s.attributes.correlation_id } })),
    store: span(Deno.env.get('STORE_SPAN')!),
    metrics: shown.sort((a, b) => a.name < b.name ? -1 : 1),
}));
Deno.exit(0);
`;

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

for (const target of TARGETS) {
    Deno.test({
        name: `${target.name}: span and metric names, a refused 400 inside router.route, query codes, UUIDv7 ids`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'directory'),
                driverOf(target, TELEMETRY),
                { ...liveEnv(target), STORE_SPAN: target.storeSpan },
            );
            const [first, second] = result.ids as string[];
            assert(UUID_V7.test(first) && UUID_V7.test(second), `minted ids are not UUIDv7: ${first} ${second}`);
            assert(first < second, 'a later minted id sorts later');
            assertEquals(result.answers, {
                badField: { status: 400, error: 'INVALID_INPUT', errorCode: 'INVALID_INPUT' },
                notJson: { status: 400, error: 'INVALID_INPUT', errorCode: 'INVALID_BODY' },
                badParameter: {
                    status: 400,
                    error: 'INVALID_INPUT',
                    errorCode: 'INVALID_PARAMETER',
                    parameter: 'page',
                },
                unknownParameter: {
                    status: 400,
                    error: 'INVALID_INPUT',
                    errorCode: 'UNKNOWN_PARAMETER',
                    parameter: 'district',
                },
            });
            assertEquals(
                result.spanNames,
                [
                    'HTTP GET /listing/find-companies',
                    'HTTP POST /listing/list-company',
                    'router.route',
                    target.storeSpan,
                ]
                    .sort(),
            );
            const server = (status: number) => ({
                scope: 'api',
                kind: 1,
                status: status >= 400 ? 2 : 0,
                attributes: { method: 'POST', path: '/listing/list-company', status },
            });
            assertEquals(result.server, [server(200), server(200), server(400), server(400)]);
            const routed = (router: string, type: string, error: boolean) => ({
                scope: 'nimbus',
                kind: 0,
                status: error ? 2 : 0,
                attributes: {
                    'messaging.system': 'nimbusRouter',
                    'messaging.router_name': router,
                    'messaging.operation': 'route',
                    'messaging.destination': type,
                    correlation_id: 'string',
                },
            });
            // The body that is not JSON never reaches the router; every other refusal is a failed route.
            const command = 'directory.company.list-company';
            const query = 'directory.listing.find-companies';
            assertEquals(result.routed, [
                routed('commandRouter', command, false),
                routed('commandRouter', command, false),
                routed('commandRouter', command, true),
                routed('queryRouter', query, true),
                routed('queryRouter', query, true),
            ]);
            const write = {
                scope: 'nimbus',
                kind: 2,
                status: 0,
                attributes: { 'db.system': target.storeMetric, 'db.operation': 'writeEvents' },
            };
            assertEquals(result.store, [write, write]);
            const store = target.storeMetric;
            assertEquals(
                (result.metrics as { name: string; unit: string; scope: string; points: unknown[] }[]).map((m) => ({
                    ...m,
                    points: m.name.endsWith('_total')
                        ? m.points
                        : m.points.map((p) => ({ ...(p as object), value: 'n' })),
                })),
                [
                    {
                        scope: 'nimbus',
                        name: `${store}_event_size_bytes`,
                        unit: 'By',
                        points: [{ labels: {}, value: 'n' }],
                    },
                    {
                        scope: 'nimbus',
                        name: `${store}_operation_duration_seconds`,
                        unit: 's',
                        points: [{ labels: { operation: 'writeEvents' }, value: 'n' }],
                    },
                    {
                        scope: 'nimbus',
                        name: `${store}_operation_total`,
                        unit: '',
                        points: [{ labels: { operation: 'writeEvents', status: 'success' }, value: 2 }],
                    },
                    {
                        scope: 'nimbus',
                        name: 'router_messages_routed_total',
                        unit: '',
                        points: [
                            {
                                labels: { router_name: 'commandRouter', message_type: command, status: 'error' },
                                value: 1,
                            },
                            {
                                labels: { router_name: 'commandRouter', message_type: command, status: 'success' },
                                value: 2,
                            },
                            { labels: { router_name: 'queryRouter', message_type: query, status: 'error' }, value: 2 },
                        ],
                    },
                    {
                        scope: 'nimbus',
                        name: 'router_routing_duration_seconds',
                        unit: 's',
                        points: [
                            { labels: { router_name: 'commandRouter', message_type: command }, value: 'n' },
                            { labels: { router_name: 'queryRouter', message_type: query }, value: 'n' },
                        ],
                    },
                ],
            );
        },
    });
}

// ---- item 10: the event store is known by the token answer every SDK reads --------------------------------

const ESDB_PROBE = `import { probe } from './src/eventstore/store.ts';
import { isMisconfigured } from './src/shared/failure.ts';
const kind = async () => {
    try {
        await probe();
        return 'passed';
    } catch (error) {
        return isMisconfigured(error) ? 'misconfigured' : String(error);
    }
};
const real = await kind();
Deno.env.set('ESDB_API_TOKEN', 'not-the-token');
const wrongToken = await kind();
console.log(JSON.stringify({ real, wrongToken }));
Deno.exit(0);
`;

Deno.test({
    name: 'nimbus: the probe passes on the real EventSourcingDB and names a wrong token misconfigured',
    ignore: TARGETS[1].env === null,
    fn: async () => {
        const { result } = await runDriver(
            await filesOf(TARGETS[1], 'library'),
            ESDB_PROBE,
            liveEnv(TARGETS[1]),
        );
        assertEquals(result, { real: 'passed', wrongToken: 'misconfigured' });
    },
});

// Every driver type-checks against the app, so a live test without its store still fails on a renamed import.
Deno.test('round 3 drivers type-check against the generated apps', async () => {
    for (const target of TARGETS) {
        await checkDrivers(await filesOf(target, 'external-systems'), { safeIds: driverOf(target, SAFE_IDS) });
        await checkDrivers(await filesOf(target, 'library'), {
            pmFirstEvent: driverOf(target, PM_FIRST_EVENT),
            haltedFalse: driverOf(target, HALTED_FALSE),
            indexConflict: driverOf(target, INDEX_CONFLICT),
            skipTimer: driverOf(target, SKIP_TIMER),
        });
        await checkDrivers(await filesOf(target, 'directory'), { telemetry: driverOf(target, TELEMETRY) });
    }
    await checkDrivers(await filesOf(TARGETS[1], 'library'), { esdbProbe: ESDB_PROBE });
});
