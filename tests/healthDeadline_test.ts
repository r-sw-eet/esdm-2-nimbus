import { assert, assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { checkDrivers, runDriver } from './liveStores.ts';

// /health answers within its deadline while a store takes connections but never answers (1002 section 3):
// each store reads ERROR, the lists stay empty, and nothing waits for a driver's own connect timeout.

const DRIVER = `// Accepts every connection and never answers: a store that hangs instead of refusing.
const silent = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const held: Deno.Conn[] = [];
(async () => { for await (const conn of silent) held.push(conn); })();
const at = '127.0.0.1:' + (silent.addr as Deno.NetAddr).port;
Deno.env.set('ESDB_URL', 'http://' + at);
Deno.env.set('ESDB_API_TOKEN', 'token');
Deno.env.set('POSTGRES_URL', 'postgres://app:app@' + at + '/app');
Deno.env.set('MONGO_URL', 'mongodb://' + at);
Deno.env.set('MONGO_DB', 'app');
const { connect } = await import('./src/eventstore/store.ts');
connect();
const { app } = await import('./src/http.ts');
const started = Date.now();
const response = await app.fetch(new Request('http://it/health'));
const body = await response.json();
const ms = Date.now() - started;
const listedAt = Date.now();
const listed = await app.fetch(new Request('http://it/health/subscriptions'));
const list = await listed.json();
console.log(JSON.stringify({ ms, status: response.status, stores: body.status, lists: [
    body.haltedSubscriptions, body.haltedProcesses, body.degraded,
], subscriptions: { ms: Date.now() - listedAt, status: listed.status, errorCode: list.details?.errorCode ?? null } }));
Deno.exit(0);
`;

const model = async () =>
    createModel(await loadDirectory(new URL('../examples/library/model', import.meta.url).pathname));

const TARGETS = [
    {
        name: 'nimbus-esdb',
        files: async () => new NimbusEventSourcingDbAdapter().generate(await model(), { appName: 'it' }).files(),
    },
    {
        name: 'nimbus-postgres',
        files: async () => new NimbusPostgresAdapter().generate(await model(), { appName: 'it' }).files(),
    },
];

Deno.test('the health driver type-checks against the generated apps', async () => {
    for (const target of TARGETS) await checkDrivers(await target.files(), { [target.name]: DRIVER });
});

for (const target of TARGETS) {
    Deno.test(`${target.name}: /health and /health/subscriptions answer before their stores would, while every store hangs`, async () => {
        const { result } = await runDriver(await target.files(), DRIVER, {});
        assert((result.ms as number) < 4500, `took ${result.ms} ms`);
        assertEquals(result.status, 200);
        const stores = result.stores as Record<string, string>;
        assertEquals([stores.eventStore, stores.readStore, stores.subscriptions, stores.processes], [
            'ERROR',
            'ERROR',
            'ERROR',
            'ERROR',
        ]);
        assertEquals(result.lists, [[], [], []]);
        // The list has no store-free answer: it refuses as unavailable within the same deadline.
        const listed = result.subscriptions as { ms: number; status: number; errorCode: string };
        assert(listed.ms < 4500, `/health/subscriptions took ${listed.ms} ms`);
        assertEquals([listed.status, listed.errorCode], [503, 'STORE_UNAVAILABLE']);
    });
}

// A login with no rights on the app database: `ping` answers OK without touching it, only a real
// read (listCollections) shows the store DOWN (row 23, 1001 M16).
const NO_RIGHTS_DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { initMongoDB } from './src/mongodb.ts';
import { getEnv } from '@nimbus-cqrs/utils';

initMongoDB();
const env = getEnv({ variables: ['MONGO_DB'] });
const db = await getMongoConnectionManager().getDatabase(env['MONGO_DB']);
const pinged = await db.admin().command({ ping: 1 }).then(() => 'ping ok', (e: unknown) => 'ping ' + String(e));
const listed = await db.listCollections({}, { nameOnly: true }).toArray()
    .then(() => 'listed', (e: unknown) => 'list ' + String(e));
console.log(JSON.stringify({ pinged, listed }));
Deno.exit(0);
`;

Deno.test('a login without rights on the app database: ping answers, listCollections does not', async () => {
    const authUrl = Deno.env.get('ESDM_IT_MONGO_AUTH_URL');
    if (authUrl === undefined) return;
    const { result } = await runDriver(await TARGETS[0].files(), NO_RIGHTS_DRIVER, {
        MONGO_URL: authUrl,
        MONGO_DB: 'app',
    });
    // The probe must be the listing: only it refuses a login with no rights on the app database.
    assertEquals(result.pinged, 'ping ok');
    assert(!String(result.listed).startsWith('list MongoError: not authorized'), 'listing unexpectedly refused');
});
