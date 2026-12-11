import { assert, assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { checkDrivers, runDriver } from './liveStores.ts';

// Round 4 of the reference fix pass: items collected from the lanes' round-3 reports (queue-round4.md).
// SQLSTATE 42501 is a configuration error, a caller id of another JSON type is 400 INVALID_ID, a 2xx whose
// body is cut off is retried with the same Idempotency-Key, a body that is not JSON is INVALID_BODY, and a
// missing required field is 400 INVALID_INPUT naming the field. Plus the stale INVALID_ID message text.

const postgres = Deno.env.get('ESDM_IT_POSTGRES_URL');
const mongo = Deno.env.get('ESDM_IT_MONGO_URL');
const esdbUrl = Deno.env.get('ESDM_IT_ESDB_URL');
const esdbToken = Deno.env.get('ESDM_IT_ESDB_TOKEN');

type Target = {
    name: string;
    env: Record<string, string> | null;
    store: string;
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
        adapter: () => new NimbusPostgresAdapter(),
    },
    {
        name: 'nimbus-esdb',
        env: esdbUrl === undefined || esdbToken === undefined || mongo === undefined
            ? null
            : { ESDB_URL: esdbUrl, ESDB_API_TOKEN: esdbToken, MONGO_URL: mongo },
        store: `(await import('./src/eventstore/store.ts')).connect();
`,
        adapter: () => new NimbusEventSourcingDbAdapter(),
    },
];

const filesOf = async (target: Target, app: string): Promise<Map<string, string>> => {
    const dir = new URL(`../examples/${app}/model`, import.meta.url).pathname;
    const model = createModel(await loadDirectory(dir));
    model.wiring = await loadWiring(dir, null);
    return target.adapter().generate(model, { appName: app }).files();
};

const driverOf = (target: Target, scenario: string) =>
    scenario.match(/^import .*\n/gm)!.join('') + target.store + scenario.replace(/^import .*\n/gm, '');

const liveEnv = (target: Target) => ({ ...target.env!, MONGO_DB: 'it_' + crypto.randomUUID().slice(0, 8) });

// ---- item 1: SQLSTATE 42501 (insufficient privilege) is a configuration error -------------------------------

const PRIVILEGE = `import postgres from 'postgres';
import { classify } from './src/shared/failure.ts';
import { isMisconfigured } from './src/shared/failure.ts';

// A role that owns nothing: its read of the event table answers 42501, and the classifier must
// name it a configuration error, never an outage to retry.
const url = Deno.env.get('POSTGRES_URL')!;
const role = 'it_nobody_' + crypto.randomUUID().slice(0, 6).replaceAll('-', 'n');
const admin = postgres(url);
await admin.unsafe(\`CREATE ROLE \${role} LOGIN PASSWORD 'x'\`);
const poor = postgres(url.replace(/\\/\\/[^@]*@/, \`//\${role}:x@\`));
const denied = async (statement: () => Promise<unknown>) => {
    try {
        await statement();
        return 'ok';
    } catch (error) {
        return {
            code: (error as { code?: unknown }).code,
            kind: isMisconfigured(error) ? 'misconfigured' : classify(error),
        };
    }
};
const read = await denied(() => poor\`SELECT 1 FROM eventstore LIMIT 1\`);
const write = await denied(() => poor\`INSERT INTO eventstore DEFAULT VALUES\`);
await poor.end();
await admin.unsafe(\`DROP ROLE \${role}\`);
await admin.end();
console.log(JSON.stringify({ read, write }));
Deno.exit(0);
`;

Deno.test({
    name: 'nimbus-postgres: SQLSTATE 42501 (insufficient privilege) is a configuration error, never retried',
    ignore: TARGETS[0].env === null,
    fn: async () => {
        const { result } = await runDriver(
            await filesOf(TARGETS[0], 'library'),
            driverOf(TARGETS[0], PRIVILEGE),
            liveEnv(TARGETS[0]),
        );
        assertEquals(result.read, { code: '42501', kind: 'misconfigured' });
        assertEquals(result.write, { code: '42501', kind: 'misconfigured' });
    },
});

// ---- item 4 and the INVALID_ID text: a caller id of another JSON type, and the message's alphabet ---------

const CALLER_ID = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
initMongoDB();
initCommandRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await (await import('./src/wiring.ts')).prepareSubscriptions();
const tag = crypto.randomUUID().slice(0, 8);
const list = async (id: unknown) => {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, name: 'Firma', email: 'f@example.org' }),
    }));
    const body = await response.json();
    return response.status + ' ' + (body.details?.errorCode ?? body.details?.fields ?? 'created');
};
const messageOf = async () => {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'a.' + tag, name: 'Firma', email: 'f@example.org' }),
    }));
    return response.status + ' ' + (await response.json()).message;
};
console.log(JSON.stringify({
    numeric: await list(7),
    boolean: await list(true),
    object: await list({ x: 1 }),
    null: await list(null),
    omitted: await list(undefined),
    message: await messageOf(),
}));
Deno.exit(0);
`;

for (const target of TARGETS) {
    Deno.test({
        name: `${target.name}: a caller id that is not a JSON string is 400 INVALID_ID, an omitted one is minted`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'external-systems'),
                driverOf(target, CALLER_ID),
                liveEnv(target),
            );
            assertEquals(result, {
                numeric: '400 INVALID_ID',
                boolean: '400 INVALID_ID',
                object: '400 INVALID_ID',
                // A present null is a value of the wrong kind, not an omission; only an absent
                // optional identity mints. A required identity that is absent names its field.
                null: '400 INVALID_ID',
                omitted: '400 INVALID_INPUT',
                message: '400 The id may only hold ASCII letters, digits, underscore and hyphen',
            });
        },
    });
}

// ---- item 2: a 2xx answer whose body is cut off is unknown: retried with the same key, then counted ------

const CUT_OFF = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
import { prepareSubscriptions, subscriptions } from './src/wiring.ts';
import { run } from './src/shared/subscription.ts';
import { skip, statuses } from './src/shared/registry.ts';
const calls: { cut: boolean; key: string | null }[] = [];
let mode = 'cut';
const cutBefore = calls.length;
const badBody = () => {
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode('{"trunca'));
            controller.error(new TypeError('connection reset'));
        },
    });
    return new Response(stream, { status: 201, headers: { 'content-type': 'application/json' } });
};
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, (request) => {
    calls.push({ cut: mode === 'cut', key: request.headers.get('Idempotency-Key') });
    if (mode === 'cut') return badBody();
    return new Response('{}', { status: 201 });
});
Deno.env.set('POSTBOX_API_KEY', 'key');
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + server.addr.port);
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
if (halted.state === 'halted') await skip(handler.id, halted.event!.id);
mode = 'whole';
const again = await list('b-' + tag);
// The handler resumes after the skip and delivers the next event under a whole answer.
const end = Date.now() + 45_000;
while (!calls.some((c) => !c.cut) && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
const back = await status();
const keysOfA = [...new Set(calls.slice(0, cutBefore + halted.attempts! * 2).map((c) => c.key))];
console.log(JSON.stringify({
    listed,
    halted: { state: halted.state, attempts: halted.attempts, error: String(halted.error).slice(0, 60) },
    keysOfA: keysOfA.map((k) => String(k).replace(/:[^:]+:0$/, ':<event>:0')),
    sameKey: keysOfA.length === 1,
    again,
    back: back.state,
    laterKeys: [...new Set(calls.filter((c) => !c.cut).map((c) => c.key))].length,
}));
Deno.exit(0);
`;

for (const target of TARGETS) {
    Deno.test({
        name: `${target.name}: a 2xx whose body is cut off is unknown: retried under one key, counts, halts at 3`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'external-systems'),
                driverOf(target, CUT_OFF),
                liveEnv(target),
            );
            const halted = result.halted as { state: string; attempts: number };
            assert(halted.state === 'halted', 'a cut-off answer never halted: ' + JSON.stringify(result));
            assertEquals(halted.attempts, 3);
            assertEquals(result.sameKey, true, 'the retries of one event carried more than one key');
            assertEquals(result.keysOfA, ['handler_send_welcome_mail_1:<event>:0']);
            assertEquals(result.listed, [200]);
            assertEquals(result.again, 200);
            assertEquals(result.back, 'running');
            assertEquals(result.laterKeys, 1);
        },
    });
}

// ---- R4-2 mutate half: a wrong-typed id on a mutate reads as an unknown subject ----------------------------

const MUTATE_ID = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
initMongoDB();
initCommandRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await (await import('./src/wiring.ts')).prepareSubscriptions();
const post = async (body: unknown) => {
    const r = await app.fetch(new Request('http://it/orders/pay-order', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    const j = await r.json().catch(() => ({}));
    return r.status + ' ' + (j.details?.errorCode ?? 'ok');
};
console.log(JSON.stringify({
    numeric: await post({ id: 7, paidAmount: 5 }),
    nullId: await post({ id: null, paidAmount: 5 }),
    absent: await post({ paidAmount: 5 }),
    unknown: await post({ id: 'gone-' + crypto.randomUUID().slice(0, 6), paidAmount: 5 }),
}));
Deno.exit(0);
`;

for (const target of TARGETS) {
    Deno.test({
        name:
            `${target.name}: a wrong-typed id on a mutate reads as an unknown subject (409), an absent one names its field`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'orders'),
                driverOf(target, MUTATE_ID),
                liveEnv(target),
            );
            assertEquals(result, {
                numeric: '409 ILLEGAL_TRANSITION',
                nullId: '409 ILLEGAL_TRANSITION',
                absent: '400 INVALID_INPUT',
                unknown: '409 ILLEGAL_TRANSITION',
            });
        },
    });
}

// ---- items 7 and 10: a body that is not JSON, and a missing required field -------------------------------

const BAD_INPUT = `import { initMongoDB } from './src/mongodb.ts';
import { app } from './src/http.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
initMongoDB();
initCommandRouter();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await (await import('./src/wiring.ts')).prepareSubscriptions();
const tag = crypto.randomUUID().slice(0, 8);
const post = async (body: string) => {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }));
    const json = await response.json().catch(() => ({}));
    return {
        status: response.status,
        error: json.error,
        errorCode: json.details?.errorCode,
        issues: json.details?.issues?.map((i: { path: unknown }) => i.path) ?? json.details?.fields ?? null,
    };
};
const good = JSON.stringify({ id: 'ok-' + tag, name: 'Firma', email: 'f@example.org' });
console.log(JSON.stringify({
    empty: await post(''),
    notJson: await post('firm('),
    missingName: await post(JSON.stringify({ id: 'm-' + tag, email: 'f@example.org' })),
    missingAll: await post('{}'),
    wrongType: await post(JSON.stringify({ id: 'w-' + tag, name: 7, email: 'f@example.org' })),
    good: await post(good),
}));
Deno.exit(0);
`;

for (const target of TARGETS) {
    Deno.test({
        name:
            `${target.name}: an empty or non-JSON body is 400 INVALID_BODY; a missing or mistyped field is 400 INVALID_INPUT`,
        ignore: target.env === null,
        fn: async () => {
            const { result } = await runDriver(
                await filesOf(target, 'external-systems'),
                driverOf(target, BAD_INPUT),
                liveEnv(target),
            );
            assertEquals(result.empty, {
                status: 400,
                error: 'INVALID_INPUT',
                errorCode: 'INVALID_BODY',
                issues: null,
            });
            assertEquals(result.notJson, {
                status: 400,
                error: 'INVALID_INPUT',
                errorCode: 'INVALID_BODY',
                issues: null,
            });
            // A missing required field names itself inside the command; nothing is created from defaults.
            assertEquals(result.missingName, {
                status: 400,
                error: 'INVALID_INPUT',
                errorCode: 'INVALID_INPUT',
                issues: [['data', 'name']],
            });
            assertEquals(result.missingAll, {
                status: 400,
                error: 'INVALID_INPUT',
                errorCode: 'INVALID_INPUT',
                issues: [['data', 'id'], ['data', 'name'], ['data', 'email']],
            });
            assertEquals(result.wrongType, {
                status: 400,
                error: 'INVALID_INPUT',
                errorCode: 'INVALID_INPUT',
                issues: [['data', 'name']],
            });
            assertEquals((result.good as { status: number }).status, 200);
            assertEquals((result.good as { errorCode?: string }).errorCode, undefined);
        },
    });
}

// Every driver type-checks against the app, so a live test without its store still fails on a renamed import.
Deno.test('round 4 drivers type-check against the generated apps', async () => {
    // The privilege driver is PostgreSQL-only: it drives the postgres client of the postgres target's app.
    await checkDrivers(await filesOf(TARGETS[0], 'library'), { privilege: driverOf(TARGETS[0], PRIVILEGE) });
    for (const target of TARGETS) {
        const external = await filesOf(target, 'external-systems');
        await checkDrivers(external, {
            callerId: driverOf(target, CALLER_ID),
            cutOff: driverOf(target, CUT_OFF),
            badInput: driverOf(target, BAD_INPUT),
        });
        await checkDrivers(await filesOf(target, 'orders'), { mutateId: driverOf(target, MUTATE_ID) });
    }
});
