import { assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { checkDrivers, runDriver, writeApp } from './liveStores.ts';

// 1002 rules the bench contract does not drive (or drives on one store only), run inside the generated app
// against the real stores: outbound handlers (section 16), DEGRADED (sections 3 and 10), older process halt
// documents (1001 M11), undecodable events on both stores (section 15), and the 4xx envelope (1001 M4).

const postgres = Deno.env.get('ESDM_IT_POSTGRES_URL');
const mongo = Deno.env.get('ESDM_IT_MONGO_URL');
const esdbUrl = Deno.env.get('ESDM_IT_ESDB_URL');
const esdbToken = Deno.env.get('ESDM_IT_ESDB_TOKEN');
// A MongoDB that requires credentials, as mongodb://user:password@host:port.
const mongoAuth = Deno.env.get('ESDM_IT_MONGO_AUTH_URL');

const PG_STORE = `import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
setupEventStore(Deno.env.get('POSTGRES_URL')!);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
`;
const ESDB_STORE = `import { connect } from './src/eventstore/store.ts';
connect();
`;

type Target = { name: string; env: Record<string, string> | null; store: string; adapter: () => NimbusAdapter };
type NimbusAdapter = NimbusEventSourcingDbAdapter | NimbusPostgresAdapter;

const TARGETS: Target[] = [
    {
        name: 'nimbus-postgres',
        env: postgres === undefined || mongo === undefined ? null : { POSTGRES_URL: postgres, MONGO_URL: mongo },
        store: PG_STORE,
        adapter: () => new NimbusPostgresAdapter(),
    },
    {
        name: 'nimbus-esdb',
        env: esdbUrl === undefined || esdbToken === undefined || mongo === undefined
            ? null
            : { ESDB_URL: esdbUrl, ESDB_API_TOKEN: esdbToken, MONGO_URL: mongo },
        store: ESDB_STORE,
        adapter: () => new NimbusEventSourcingDbAdapter(),
    },
];

const filesOf = async (target: Target, app: string): Promise<Map<string, string>> => {
    const dir = new URL(`../examples/${app}/model`, import.meta.url).pathname;
    const model = createModel(await loadDirectory(dir));
    model.wiring = await loadWiring(dir, null);
    return target.adapter().generate(model, { appName: app }).files();
};

// Store setup first, then the scenario: both start with their imports, which must lead the file.
const driverOf = (target: Target, scenario: string) =>
    scenario.match(/^import .*\n/gm)!.join('') + target.store + scenario.replace(/^import .*\n/gm, '');

const liveEnv = (target: Target) => ({ ...target.env!, MONGO_DB: 'it_' + crypto.randomUUID().slice(0, 8) });

// The handler's provider answers 500 on every call: each run counts, the third halts. Then the provider is out
// of reach: transient, retried for ever, never counted. Every call of one event carries the same key.
const OUTBOUND = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
import { prepareSubscriptions, subscriptions } from './src/wiring.ts';
import { run } from './src/shared/subscription.ts';
import { skip, statuses } from './src/shared/registry.ts';
const calls: { mode: string; key: string | null }[] = [];
let mode = '500';
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, (request) => {
    calls.push({ mode, key: request.headers.get('Idempotency-Key') });
    return new Response(mode === '500' ? 'down' : '{}', { status: mode === '500' ? 500 : 201 });
});
const provider = 'http://127.0.0.1:' + server.addr.port;
const nobody = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const unreachable = 'http://127.0.0.1:' + nobody.addr.port;
nobody.close();
Deno.env.set('POSTBOX_API_KEY', 'key');
Deno.env.set('POSTBOX_BASE_URL', provider);
initMongoDB();
initCommandRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await prepareSubscriptions();
const handler = subscriptions.find((s) => s.id === 'handler_send_welcome_mail_1')!;
void run(handler);
const tag = crypto.randomUUID().slice(0, 8);
const list = async (id: string) => {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, name: 'Firma ' + id, email: id + '@example.org' }),
    }));
    return response.status;
};
const status = async () => (await statuses([handler.id]))[0];
const until = async (ok: (s: Awaited<ReturnType<typeof status>>) => boolean, ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
        const s = await status();
        if (ok(s) || Date.now() > end) return s;
        await new Promise((r) => setTimeout(r, 200));
    }
};
const listed = [await list('a-' + tag)];
const halted = await until((s) => s.state === 'halted', 60_000);
const failingKeys = [...new Set(calls.map((c) => c.key))];
const failingCalls = calls.length;
if (halted.state === 'halted') await skip(handler.id, halted.event!.id);
Deno.env.set('POSTBOX_BASE_URL', unreachable);
listed.push(await list('b-' + tag));
const away = await until((s) => s.state === 'retrying', 60_000);
await new Promise((r) => setTimeout(r, 6_000));
const stillAway = await status();
mode = '201';
Deno.env.set('POSTBOX_BASE_URL', provider);
const back = await until((s) => s.state === 'running', 60_000);
console.log(JSON.stringify({
    listed,
    halted: { state: halted.state, attempts: halted.attempts },
    failingCalls,
    failingKeys: failingKeys.map((k) => String(k).replace(/:[^:]+:0$/, ':<event>:0')),
    away: { state: away.state, attempts: away.attempts },
    stillAway: { state: stillAway.state, attempts: stillAway.attempts },
    back: back.state,
    keyOfB: [...new Set(calls.filter((c) => c.mode === '201').map((c) => c.key))].length,
}));
Deno.exit(0);
`;

// A subscription retrying for more than 5 minutes is DEGRADED, and ops status exits 1; a document of an older
// release (halted: true, or the error text alone) reads as a halt on the head outbox entry and can be skipped.
const OPERATOR = `import { initMongoDB } from './src/mongodb.ts';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './src/names.ts';
import { healthReport } from './src/shared/health.ts';
initMongoDB();
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
const [slow, fresh] = [...SUBSCRIPTION_IDS].sort();
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const retrying = (id: string, since: string) => ({
    _id: id, position: 4, state: 'retrying', event_id: '4', event_type: 'read-after', error: 'StoreFailure: gone',
    attempts: 0, since,
});
await db.collection('subscriptions').insertMany([retrying(slow, ago(6)), retrying(fresh, ago(1))] as never[]);
const ops = async (...args: string[]) => {
    const out = await new Deno.Command('deno', { args: ['run', '-A', '--no-check', 'src/ops.ts', ...args] }).output();
    return { code: out.code, json: JSON.parse(new TextDecoder().decode(out.stdout).trim().split('\\n').pop()!) };
};
const closed = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const away = 'mongodb://127.0.0.1:' + closed.addr.port + '/?serverSelectionTimeoutMS=1500';
closed.close();
const storeOut = await new Deno.Command('deno', {
    args: ['run', '-A', '--no-check', 'src/ops.ts', 'status'],
    env: { MONGO_URL: away },
}).output();
const storeError = {
    code: storeOut.code,
    error: JSON.parse(new TextDecoder().decode(storeOut.stdout).trim().split('\\n').pop()!).error,
};
const report = await healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS);
const status = await ops('status');
await db.collection('subscriptions').deleteOne({ _id: slow } as never);
const calm = await ops('status');
const pm = 'pm_' + PROCESS_MANAGERS[0].replaceAll('-', '_');
const entry = (id: string) => ({ id, command: 'charge-fine', type: 'library.fine.charge-fine', data: {} });
await db.collection(pm).insertMany([
    { _id: 'old-flag', state: {}, outbox: [entry('c-flag')], halted: true },
    { _id: 'old-text', state: {}, outbox: [entry('c-text')], halted: 'a command failed' },
] as never[]);
const shown = (await healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS)).haltedProcesses
    .map(({ since, ...rest }) => ({ ...rest, since: Number.isNaN(Date.parse(since)) ? 'bad' : 'date' }))
    .sort((a, b) => a.instance.localeCompare(b.instance));
const skipped = await ops('skip-instance', pm + '_1', 'old-flag', 'c-flag');
const after = await db.collection(pm).findOne({ _id: 'old-flag' } as never);
console.log(JSON.stringify({
    report: { status: report.status, degraded: report.degraded.map((d) => d.id) },
    expected: { slow, fresh },
    status: { code: status.code, subscriptions: status.json.status.subscriptions },
    calm: calm.code,
    storeError,
    shown,
    skipped: { code: skipped.code, command: skipped.json.command },
    after: { halted: after?.halted ?? null, outbox: (after?.outbox ?? []).length },
}));
Deno.exit(0);
`;

// An event of a handled type that does not decode halts each subscription on it after three tries and is never
// applied; an event of a type no handler takes is passed over (1002 section 15).
const UNDECODABLE = `import { initMongoDB } from './src/mongodb.ts';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { append } from './src/eventstore/store.ts';
import { prepareSubscriptions, subscriptions } from './src/wiring.ts';
import { run } from './src/shared/subscription.ts';
import { statuses } from './src/shared/registry.ts';
initMongoDB();
const TYPE = 'library.title.title-cataloged';
const tag = crypto.randomUUID().slice(0, 8);
const event = (type: string, id: string, data: Record<string, unknown>) => ({
    specversion: '1.0', id: crypto.randomUUID(), time: new Date().toISOString(), source: 'https://it.example',
    correlationid: crypto.randomUUID(), subject: '/title/' + id, type, datacontenttype: 'application/json', data,
});
// Policies start at the end of the log, so the events go in after every reader has its start.
await (await import('./src/mongodb.ts')).upgradeReadModels();
await prepareSubscriptions();
const readers = subscriptions.filter((s) => s.types.includes(TYPE));
for (const s of readers) void run(s);
await append([event('library.title.title-renamed-elsewhere', 'u-' + tag, { id: 'u-' + tag })] as never);
await append([event(TYPE, 'bad-' + tag, { id: 'bad-' + tag, title: 7, year: 'old' })] as never);
const end = Date.now() + 60_000;
let all = await statuses(readers.map((s) => s.id));
while (Date.now() < end && !all.every((s) => s.state === 'halted')) {
    await new Promise((r) => setTimeout(r, 200));
    all = await statuses(readers.map((s) => s.id));
}
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
const rows = await db.collection('rm_titles').countDocuments({ id: 'bad-' + tag });
console.log(JSON.stringify({
    readers: readers.map((s) => s.id),
    halts: all.map((s) => ({ state: s.state, attempts: s.attempts, type: s.event?.type ?? null })),
    rows,
}));
Deno.exit(0);
`;

// A command input the router refuses, and an inbound webhook it refuses, carry their errorCode (1001 M4).
const ENVELOPE = `import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
initCommandRouter();
(await import('./src/mongodb.ts')).initMongoDB();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await (await import('./src/wiring.ts')).prepareSubscriptions();
const post = async (body: string) => {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }));
    const json = await response.json();
    return { status: response.status, error: json.error, errorCode: json.details?.errorCode ?? null };
};
const hook = async (body: string, signed: boolean) => {
    const secret = 'it-secret';
    Deno.env.set('PSP_WEBHOOK_SECRET', secret);
    const key = await crypto.subtle.importKey(
        'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
    const signature = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
    const response = await app.fetch(new Request('http://it/hooks/psp/payment-settled', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(signed ? { 'X-Signature': signature } : {}) },
        body,
    }));
    const json = await response.json();
    return { status: response.status, error: json.error, errorCode: json.details?.errorCode ?? null };
};
console.log(JSON.stringify({
    wrongType: await post(JSON.stringify({ id: 'x', name: 7, email: 'x@example.org' })),
    notJson: await post('{'),
    hookUnsigned: await hook('{}', false),
    hookNotJson: await hook('{', true),
}));
Deno.exit(0);
`;

// An error no route answers keeps the 1003 envelope: a store out of reach is 503, anything else 500 with its errorCode.
const UNANSWERED = `import { app } from './src/http.ts';
class MongoNetworkError extends Error {
    override name = 'MongoNetworkError';
}
app.get('/it/bug', () => {
    throw new TypeError('row.status is undefined');
});
app.get('/it/away', () => {
    throw new MongoNetworkError('connection reset');
});
const answer = async (path: string) => {
    const response = await app.fetch(new Request('http://it' + path));
    const json = response.headers.get('content-type')?.startsWith('application/json') ?? false;
    return { status: response.status, json, body: await response.json() };
};
console.log(JSON.stringify({ bug: await answer('/it/bug'), away: await answer('/it/away') }));
Deno.exit(0);
`;

// The boot probe of the read store (1001 M16): MongoDB answers a ping without credentials, so only a call on
// the app's database tells a missing or wrong login apart.
const READ_PROBE = `import { initMongoDB } from './src/mongodb.ts';
import { probeReadStore } from './src/shared/boot.ts';
import { describe, isMisconfigured } from './src/shared/failure.ts';
initMongoDB();
let answer = 'answered';
try {
    await probeReadStore();
} catch (error) {
    answer = isMisconfigured(error) ? 'misconfigured' : 'other: ' + describe(error);
}
console.log(JSON.stringify(answer));
Deno.exit(0);
`;

Deno.test('the runtime-contract live drivers type-check against the generated apps', async () => {
    for (const target of TARGETS) {
        const external = await filesOf(target, 'external-systems');
        await checkDrivers(external, {
            outbound: driverOf(target, OUTBOUND),
            envelope: driverOf(target, ENVELOPE),
            unanswered: driverOf(target, UNANSWERED),
            readProbe: driverOf(target, READ_PROBE),
        });
        const library = await filesOf(target, 'library');
        await checkDrivers(library, {
            operator: driverOf(target, OPERATOR),
            undecodable: driverOf(target, UNDECODABLE),
        });
    }
});

for (const target of TARGETS) {
    Deno.test({
        name:
            `${target.name}: an outbound call answered 5xx counts and halts at 3; an unreachable provider only retries`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'external-systems'),
                driverOf(target, OUTBOUND),
                liveEnv(target),
            );
            assertEquals(result, {
                listed: [200, 200],
                halted: { state: 'halted', attempts: 3 },
                // Three runs of two rounds of one request each.
                failingCalls: 6,
                failingKeys: ['handler_send_welcome_mail_1:<event>:0'],
                away: { state: 'retrying', attempts: 0 },
                stillAway: { state: 'retrying', attempts: 0 },
                back: 'running',
                keyOfB: 1,
            });
        },
    });

    Deno.test({
        name: `${target.name}: an undecodable event of a handled type halts each reader at 3, never applied`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'library'),
                driverOf(target, UNDECODABLE),
                liveEnv(target),
            );
            const halt = { state: 'halted', attempts: 3, type: 'library.title.title-cataloged' };
            assertEquals(result, { readers: ['titles_1', 'policy_stock_first_copy_1'], halts: [halt, halt], rows: 0 });
        },
    });

    Deno.test({
        name: `${target.name}: an error no route answers is the JSON envelope, 503 STORE_UNAVAILABLE or 500 errorCode`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'external-systems'),
                driverOf(target, UNANSWERED),
                liveEnv(target),
            );
            assertEquals(result, {
                bug: {
                    status: 500,
                    json: true,
                    body: {
                        error: 'INTERNAL_SERVER_ERROR',
                        message: 'Internal server error',
                        details: { errorCode: 'INTERNAL_SERVER_ERROR' },
                    },
                },
                away: {
                    status: 503,
                    json: true,
                    body: {
                        error: 'SERVICE_UNAVAILABLE',
                        message: 'A store gave no answer in time',
                        details: { errorCode: 'STORE_UNAVAILABLE' },
                    },
                },
            });
        },
    });

    Deno.test({
        name: `${target.name}: every refused command input and webhook call names its errorCode`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'external-systems'),
                driverOf(target, ENVELOPE),
                liveEnv(target),
            );
            assertEquals(result, {
                wrongType: { status: 400, error: 'INVALID_INPUT', errorCode: 'INVALID_INPUT' },
                notJson: { status: 400, error: 'INVALID_INPUT', errorCode: 'INVALID_BODY' },
                hookUnsigned: { status: 401, error: 'UNAUTHORIZED', errorCode: 'UNAUTHORIZED' },
                hookNotJson: { status: 400, error: 'INVALID_INPUT', errorCode: 'INVALID_BODY' },
            });
        },
    });
}

for (const target of TARGETS) {
    Deno.test({
        name: `${target.name}: the read store boot probe needs the login, a ping would not`,
        ignore: target.env === null || mongoAuth === undefined,
        fn: async () => {
            const files = await filesOf(target, 'external-systems');
            const probe = async (url: string) =>
                (await runDriver(files, driverOf(target, READ_PROBE), { ...liveEnv(target), MONGO_URL: url })).result;
            const anonymous = mongoAuth!.replace(/\/\/[^@/]*@/, '//');
            const wrong = mongoAuth!.replace(/\/\/([^:@/]*):[^@/]*@/, '//$1:not-the-password@');
            assertEquals(
                { login: await probe(mongoAuth!), anonymous: await probe(anonymous), wrong: await probe(wrong) },
                { login: 'answered', anonymous: 'misconfigured', wrong: 'misconfigured' },
            );
        },
    });
}

Deno.test({
    name: 'DEGRADED after 5 minutes of retrying, ops status exits 1; older process halt documents read and skip',
    ignore: mongo === undefined || esdbUrl === undefined,
    fn: async () => {
        const target = TARGETS[1];
        const { result } = await runDriver(
            await filesOf(target, 'library'),
            driverOf(target, OPERATOR),
            liveEnv(target),
        );
        const { slow } = result.expected as { slow: string; fresh: string };
        const since = 'date';
        const command = (id: string) => ({ id, type: 'charge-fine' });
        assertEquals(result.report, {
            status: { subscriptions: 'DEGRADED', processes: 'OK', worker: 'OK' },
            degraded: [slow],
        });
        assertEquals(result.status, { code: 1, subscriptions: 'DEGRADED' });
        assertEquals(result.calm, 0);
        assertEquals(result.storeError, { code: 3, error: 'STORE_UNAVAILABLE' }, 'ops: a store out of reach exits 3');
        assertEquals(result.shown, [
            {
                id: 'pm_loan_watch_1',
                instance: 'old-flag',
                command: command('c-flag'),
                error: 'unknown',
                attempts: 3,
                since,
            },
            {
                id: 'pm_loan_watch_1',
                instance: 'old-text',
                command: command('c-text'),
                error: 'a command failed',
                attempts: 3,
                since,
            },
        ]);
        assertEquals(result.skipped, { code: 0, command: command('c-flag') });
        assertEquals(result.after, { halted: null, outbox: 0 });
    },
});

// D8: the outbound cursor never moves before the call. A worker killed mid-send restarts and sends the
// same event again with the SAME Idempotency-Key, so the provider sees one logical call, not two.
const RESTART_CALLER = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
import { prepareSubscriptions, subscriptions } from './src/wiring.ts';
import { run } from './src/shared/subscription.ts';
import { statuses } from './src/shared/registry.ts';

const phase = Deno.env.get('RESTART_PHASE')!;
initMongoDB();
initCommandRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await prepareSubscriptions();
const handler = subscriptions.find((s) => s.id === 'handler_send_welcome_mail_1')!;
void run(handler);
const tag = Deno.env.get('RESTART_TAG')!;
const id = 'c-' + tag;
if (phase === 'one') {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, name: 'Firma ' + id, email: id + '@example.org' }),
    }));
    console.log(JSON.stringify({ phase, listed: response.status }));
    // The handler is inside the send now: stay alive until the test kills this process.
    await new Promise(() => {});
}
await new Promise((r) => setTimeout(r, 400));
const status = (await statuses([handler.id]))[0];
console.log(JSON.stringify({ phase: 'two', state: status.state }));
Deno.exit(0);
`;

Deno.test({
    name: 'an outbound send interrupted by a crash is sent again with the same Idempotency-Key',
    ignore: mongo === undefined || esdbUrl === undefined,
    fn: async () => {
        const target = TARGETS[1];
        const files = await filesOf(target, 'external-systems');
        const keys: (string | null)[] = [];
        let hang = true;
        const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
            keys.push(request.headers.get('Idempotency-Key'));
            while (hang) await new Promise((r) => setTimeout(r, 50));
            return new Response('{}', { status: 201 });
        });
        const dir = await writeApp(files, target.store + RESTART_CALLER);
        const tag = crypto.randomUUID().slice(0, 8);
        const phase = (one: boolean) =>
            new Deno.Command('deno', {
                args: ['run', '-A', '--no-check', 'driver.ts'],
                cwd: dir,
                env: {
                    LOG_LEVEL: 'error',
                    ...target.env!,
                    MONGO_DB: 'it_restart_' + tag,
                    POSTBOX_API_KEY: 'key',
                    POSTBOX_BASE_URL: 'http://127.0.0.1:' + (server.addr as Deno.NetAddr).port,
                    RESTART_TAG: tag,
                    RESTART_PHASE: one ? 'one' : 'two',
                },
                stdout: 'piped',
                stderr: 'inherit',
            }).spawn();
        try {
            const first = await phase(true);
            const deadline = Date.now() + 60_000;
            while (keys.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
            if (keys.length === 0) throw new Error('phase one never sent');
            first.kill('SIGKILL');
            await first.status;
            hang = false;
            const second = await phase(false);
            const out = await second.output();
            const line = new TextDecoder().decode(out.stdout).trim().split('\n').pop() ?? '';
            const answer = JSON.parse(line);
            assertEquals(answer.state, 'running');
            assertEquals(keys.length >= 2, true, 'the restart did not send again');
            assertEquals(keys[1], keys[0], 'the re-send carried a different Idempotency-Key');
            assertEquals(new Set(keys).size, 1, 'more than one key for one event: ' + JSON.stringify(keys));
        } finally {
            await server.shutdown();
            await Deno.remove(dir, { recursive: true });
        }
    },
});

// A slow 2xx inside the 10 s request timeout is one call and the handler passes; a request that
// runs past the timeout is a failed attempt with no HTTP answer (transient), never double-sent
// inside one round (1002 section 16).
const SLOW_ANSWER = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
import { prepareSubscriptions, subscriptions } from './src/wiring.ts';
import { run } from './src/shared/subscription.ts';
import { statuses } from './src/shared/registry.ts';

const calls: { key: string | null }[] = [];
let answered = 0;
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
    calls.push({ key: request.headers.get('Idempotency-Key') });
    await new Promise((r) => setTimeout(r, 6_000));
    answered++;
    return new Response('{}', { status: 201 });
});
Deno.env.set('POSTBOX_API_KEY', 'key');
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + (server.addr as Deno.NetAddr).port);
initMongoDB();
initCommandRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await prepareSubscriptions();
const handler = subscriptions.find((s) => s.id === 'handler_send_welcome_mail_1')!;
void run(handler);
const status = async () => (await statuses([handler.id]))[0];
const until = async (ok: () => boolean, ms = 30_000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
};
const list = async (id: string) =>
    (await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, name: 'Firma ' + id, email: id + '@example.org' }),
    }))).status;
const tag = crypto.randomUUID().slice(0, 8);
const listed = await list('s-' + tag);
// The 201 arrives after 6 s: one call in, one answer back, the handler passes with no second send.
await until(() => answered === 1, 60_000);
await new Promise((r) => setTimeout(r, 1_500));
console.log(JSON.stringify({
    listed, slowCalls: calls.length, slowKeys: [...new Set(calls.map((c) => c.key))].length,
    answered, state: (await status()).state,
}));
Deno.exit(0);
`;

Deno.test({
    name: 'a slow 2xx inside the request timeout is one call, never double-sent',
    ignore: mongo === undefined || esdbUrl === undefined,
    fn: async () => {
        const target = TARGETS[1];
        const { result } = await runDriver(await filesOf(target, 'external-systems'), target.store + SLOW_ANSWER, {
            ...liveEnv(target),
        });
        assertEquals(result.listed, 200);
        assertEquals(result.slowCalls, 1, 'a 201 inside the timeout was sent again');
        assertEquals(result.slowKeys, 1);
        assertEquals(result.state, 'running');
    },
});
