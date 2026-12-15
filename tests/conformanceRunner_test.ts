import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { parse } from '@std/yaml';
import {
    converge,
    mergedCompose,
    MOCK_SOURCE,
    outboundRoutes,
    runCompose,
    WEBHOOK_SECRET,
} from '../scripts/conformanceParts.ts';
import {
    clamdConf,
    dc,
    type Stack,
    stackPublishes,
    storeOpen,
    waitHealthy,
    waitPong,
    withClamd,
} from '../scripts/conformanceStores.ts';
import { runSteps, testRun, useScenario } from '../scripts/conformance.ts';
import { compare, comparedBody, orderFreeKeys } from '../scripts/conformanceRules.ts';
import { EXAMPLES, familyApp, type Json, type TargetName, writeFiles } from './family.ts';
import { freePort } from './live.ts';

// The conformance runner itself; its pure steps are in the vectors `runner-*`.

const wiringOf = (side: string, systems: string[]): Json[] =>
    systems.map((system) =>
        parse(Deno.readTextFileSync(`${EXAMPLES}0010-external-systems/external-systems/${side}/${system}.yaml`))
    );
const WIRING = { outbound: wiringOf('outbound', ['postbox', 'psp']), inbound: wiringOf('inbound', ['psp']) };

// blueprint-test: C4-3.override-publishes-only-the-api
for (const target of ['nimbus-esdb', 'nimbus-postgres'] as TargetName[]) {
    Deno.test(`${target}: of the app only the api has a port, and both roles call the mock`, async () => {
        const dir = await writeFiles(await familyApp('0010-external-systems', target));
        const emitted = await mergedCompose(dir, 'c4-runner').finally(() => Deno.remove(dir, { recursive: true }));
        const { services } = runCompose(emitted, { api: 18110, mock: 18114 }, WIRING, '/c4mock.ts');
        const { mock, ...app } = services;
        const published = Object.entries<Json>(app).filter(([, s]) => s.ports !== undefined);
        assertEquals(published.map(([name, s]) => [name, s.ports]), [['api', ['127.0.0.1:18110:3100']]]);
        assertEquals(mock.ports, ['127.0.0.1:18114:9000']);
        for (const role of ['api', 'worker']) {
            const { POSTBOX_BASE_URL, POSTBOX_API_KEY, PSP_BASE_URL, PSP_API_KEY, PSP_WEBHOOK_SECRET, APP_ROLE } =
                services[role].environment;
            assertEquals([POSTBOX_API_KEY, PSP_API_KEY], ['c4-outbound-key', 'c4-outbound-key']);
            assertEquals({ POSTBOX_BASE_URL, PSP_BASE_URL, PSP_WEBHOOK_SECRET, APP_ROLE }, {
                POSTBOX_BASE_URL: 'http://mock:9000/postbox',
                PSP_BASE_URL: 'http://mock:9000/psp',
                PSP_WEBHOOK_SECRET: WEBHOOK_SECRET,
                APP_ROLE: role,
            });
        }
    });
}

// blueprint-test: C4-5.checkpoint-waits-until-it-settles
Deno.test('a checkpoint waits for the row of the step before it', async () => {
    const from = Date.now();
    const server = Deno.serve(
        { hostname: '127.0.0.1', port: 0, onListen: () => {} },
        () => Response.json(Date.now() - from < 2000 ? { items: [], total: 0 } : { items: [{ id: 'a' }], total: 1 }),
    );
    try {
        const read = async () => {
            const response = await fetch(`http://127.0.0.1:${server.addr.port}/tasks/list-tasks`);
            return [{ status: response.status, body: await response.json() }];
        };
        assertEquals(await converge(read), {
            records: [{ status: 200, body: { items: [{ id: 'a' }], total: 1 } }],
            settled: true,
        });
    } finally {
        await server.shutdown();
    }
});

// blueprint-test: C4.mock-fails-the-first-call
Deno.test('the mock fails the first call of a capability and knows its routes', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-mock-' });
    await Deno.writeTextFile(`${dir}/mock.ts`, MOCK_SOURCE);
    const port = freePort();
    const routes = outboundRoutes({ outbound: WIRING.outbound.slice(0, 1), inbound: [] });
    const mock = new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', `${dir}/mock.ts`, JSON.stringify(routes), String(port)],
        stdout: 'null',
        stderr: 'null',
    }).spawn();
    const ask = async (method: string, path: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            body: method === 'POST' ? '{}' : undefined,
        });
        return [response.status, await response.json()];
    };
    try {
        for (let tries = 0;; tries++) {
            const up = await ask('GET', '/mock/postbox/calls').catch(() => null);
            if (up !== null) break;
            if (tries > 100) throw new Error('the mock did not start');
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const statuses = [];
        for (const path of ['/postbox/smtp/email', '/postbox/smtp/email', '/postbox/unknown']) {
            statuses.push((await ask('POST', path))[0]);
        }
        assertEquals(statuses, [500, 200, 404]);
        assertEquals(await ask('GET', '/mock/postbox/calls'), [200, {
            capability: 'send-transactional-template',
            attempts: 2,
        }]);
    } finally {
        mock.kill();
        await mock.status;
        await Deno.remove(dir, { recursive: true });
    }
});

// blueprint-test: C4-7.missing-golden-file-fails
Deno.test('a scenario without a golden file fails the run', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-c4-' });
    try {
        await Deno.mkdir(`${dir}/scenarios`);
        await Deno.writeTextFile(`${dir}/registry.yaml`, 'divergences: []\n');
        // No target of its own: nothing is booted, so only the golden file decides.
        await Deno.writeTextFile(
            `${dir}/scenarios/none.yaml`,
            'app: none\nmodel: esdm-2-nimbus/examples/todo/model\ntargets: []\nsteps: []\ncheckpoints: []\n',
        );
        const run = async () => {
            const out = await new Deno.Command(Deno.execPath(), {
                args: ['run', '-A', new URL('../scripts/conformance.ts', import.meta.url).pathname, 'none'],
                env: { C4_DIR: dir },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            return { code: out.code, text: new TextDecoder().decode(out.stdout) };
        };
        const missing = await run();
        assertEquals(missing.code, 1);
        assertStringIncludes(missing.text, 'no golden file');
        await Deno.mkdir(`${dir}/golden`);
        await Deno.writeTextFile(`${dir}/golden/none.observations.json`, '{"steps":[],"checkpoints":[]}');
        assertEquals((await run()).code, 0);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

// ---- the docker side of the 0.5 step keys, against a small stack of real stores --------------------------

/** A stand-in app: /health/ready, its environment, its files; BOOT_EXIT makes it fail at boot as a bad setting does. */
const FAKE_APP = `if (Deno.env.get('BOOT_EXIT')) {
    console.error('bad setting BOOT_EXIT');
    Deno.exit(Number(Deno.env.get('BOOT_EXIT')));
}
Deno.serve({ hostname: '0.0.0.0', port: 3100 }, async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/health/ready') return Response.json({ ok: true });
    if (url.pathname === '/env') return Response.json(Deno.env.toObject());
    if (url.pathname === '/file') return new Response(await Deno.readTextFile('/app/' + url.searchParams.get('p')));
    return Response.json({}, { status: 404 });
});
`;
const FAKE_OPS = `#!/bin/sh
echo "working on $1"
[ "$1" = write ] && echo hi > "$2"
echo "{\\"verb\\":\\"$1\\"}"
[ "$1" = fail ] && exit 1
exit 0
`;
const ESDB_TOKEN = 'c4-test-token-of-thirty-two-chars-ok';

const liveStack = (dir: string, apiPort: number, esdbPort: number, uploads: string) => ({
    services: {
        personal: {
            image: 'postgres:16-alpine',
            environment: { POSTGRES_PASSWORD: 'c4-secret', POSTGRES_DB: 'app' },
            healthcheck: { test: ['CMD-SHELL', 'pg_isready -U postgres -d app'], interval: '1s', retries: 60 },
        },
        readstore: {
            image: 'mongo:7',
            environment: { MONGO_INITDB_ROOT_USERNAME: 'app', MONGO_INITDB_ROOT_PASSWORD: 'app' },
            healthcheck: {
                test: ['CMD', 'mongosh', '--quiet', '--eval', "db.adminCommand('ping').ok"],
                interval: '1s',
                retries: 60,
            },
        },
        eventstore: {
            image: 'thenativeweb/eventsourcingdb:1.3.0',
            command: [
                'run',
                `--api-token=${ESDB_TOKEN}`,
                '--data-directory=/var/lib/esdb',
                '--http-enabled',
                '--https-enabled=false',
            ],
            volumes: [{ type: 'volume', source: 'esdb-data', target: '/var/lib/esdb' }],
            ports: [`127.0.0.1:${esdbPort}:3000`],
            healthcheck: {
                test: [
                    'CMD',
                    'eventsourcingdb',
                    'diagnostics',
                    '--url',
                    'http://localhost:3000',
                    '--api-token',
                    ESDB_TOKEN,
                ],
                interval: '1s',
                retries: 60,
            },
        },
        api: {
            image: 'denoland/deno:2.9.2',
            command: ['run', '-A', '/app/fake.ts'],
            environment: { APP_ROLE: 'api', SECRET_TOKEN: 's3cret' },
            volumes: [
                { type: 'bind', source: `${dir}/fake.ts`, target: '/app/fake.ts', read_only: true },
                { type: 'bind', source: `${dir}/ops`, target: '/usr/local/bin/ops', read_only: true },
                { type: 'bind', source: uploads, target: '/app/files' },
                { type: 'bind', source: `${dir}/c4-ops`, target: '/c4-ops' },
            ],
            ports: [`127.0.0.1:${apiPort}:3100`],
        },
        worker: { image: 'denoland/deno:2.9.2', command: ['eval', 'setInterval(() => {}, 1e9)'] },
        clamd: withClamd({ services: {} }, `${dir}/clamd.conf`).services.clamd,
    },
    volumes: { 'esdb-data': {} },
});

const esdb = (port: number, path: string, body: Json) =>
    fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ESDB_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
    }).then((r) => r.text());

Deno.test({
    name: 'boot, ops, snapshot and restore, service, store-open and the scanner wait on a stack of real stores',
    ignore: Deno.env.get('ESDM_TEST_TIER') !== 'full' && Deno.env.get('C4_LIVE_KEYS') !== 'true',
    fn: async () => {
        const dir = await Deno.makeTempDir({ prefix: 'esdm-lr-keys-' });
        const uploads = `${dir}/uploads`;
        await Deno.mkdir(uploads);
        await Deno.mkdir(`${dir}/c4-ops`);
        await Deno.chmod(`${dir}/c4-ops`, 0o777);
        await Deno.writeTextFile(`${dir}/fake.ts`, FAKE_APP);
        await Deno.writeTextFile(`${dir}/ops`, FAKE_OPS);
        await Deno.chmod(`${dir}/ops`, 0o755);
        await Deno.writeTextFile(`${dir}/clamd.conf`, clamdConf(10_000_000));
        await Deno.writeTextFile(`${uploads}/a.txt`, 'a');
        const [apiPort, esdbPort] = [freePort(), freePort()];
        const file = liveStack(dir, apiPort, esdbPort, uploads);
        const stack: Stack = { project: `esdm-lr-keys-${apiPort}`, file: `${dir}/compose.json` };
        await Deno.writeTextFile(stack.file, JSON.stringify(file));
        const sql = async (q: string) =>
            (await dc(stack, ['exec', '-T', 'personal', 'psql', '-tA', '-U', 'postgres', '-d', 'app', '-c', q])).stdout
                .trim();
        const mongo = async (q: string) =>
            (await dc(stack, [
                'exec',
                '-T',
                'readstore',
                'mongosh',
                '--quiet',
                '-u',
                'app',
                '-p',
                'app',
                '--authenticationDatabase',
                'admin',
                'app',
                '--eval',
                q,
            ])).stdout.trim();
        const events = async () =>
            (await esdb(esdbPort, 'read-events', { subject: '/', options: { recursive: true } })).split('\n')
                .filter((l) => l.includes('"type":"event"')).length;
        try {
            const up = await dc(stack, ['up', '-d', '--quiet-pull']);
            assertEquals(up.code, 0, up.stderr);
            for (const service of ['personal', 'readstore', 'eventstore']) await waitHealthy(stack, service);
            useScenario({ steps: [{ repeat: 1 }] });
            const run = testRun(apiPort, { stack, file, workDir: dir, uploadDir: uploads });
            const env = (name: string) => ({ name, get: 'env' });

            // boot: env on top (null removes), files in the app folder, an expected exit with its log.
            await runSteps(run, [
                { name: 'boot-a', boot: { env: { A: 'one' } } },
                { ...env('env-a'), expect: { body: { A: 'one', SECRET_TOKEN: 's3cret' } } },
                {
                    name: 'boot-file',
                    boot: { env: { A: null, SECRET_TOKEN: null }, files: { 'conf/auth.yaml': 'hello' } },
                },
                { name: 'file', get: 'file?p=conf/auth.yaml', expect: { status: 200 } },
                { ...env('env-b'), absent: ['"A"', 's3cret'] },
                {
                    name: 'boot-exit',
                    boot: {
                        env: { BOOT_EXIT: '78' },
                        'expect-exit': 78,
                        'log-contains': 'BAD SETTING',
                        'log-absent': ['s3cret'],
                    },
                },
                { name: 'back', boot: {} },
                { ...env('env-c'), expect: { body: { SECRET_TOKEN: 's3cret' } } },
            ]);
            assertEquals(run.raws.get('file'), 'hello');
            assertEquals(run.misses, []);
            const wrong = testRun(apiPort, { stack, file, workDir: dir });
            await runSteps(wrong, [{
                name: 'wrong-exit',
                boot: { env: { BOOT_EXIT: '3' }, 'expect-exit': 78, 'log-contains': 'nothing like this' },
            }]);
            assertEquals(wrong.misses, [
                'wrong-exit: boot exit 3 instead of 78',
                'wrong-exit: boot log-contains: no "nothing like this"',
            ]);
            await runSteps(run, [{ name: 'back-2', boot: {} }]);

            // ops: the exit code, the last JSON line, the output; the files folder at /c4-ops.
            await runSteps(run, [
                {
                    name: 'ops-ok',
                    ops: ['write', '/c4-ops/out.txt'],
                    capture: { V: 'verb' },
                    expect: { exit: 0, verb: 'write', 'output-contains': 'working on write' },
                },
                { name: 'ops-fail', ops: 'fail', expect: { exit: 1, verb: 'fail' } },
            ]);
            assertEquals(run.misses, []);
            assertEquals(run.captures.V, 'write');
            assertEquals((await Deno.readTextFile(`${dir}/c4-ops/out.txt`)).trim(), 'hi');

            // store-open: every store refuses a login without credentials; a store open on purpose lets it in.
            await runSteps(run, [
                { name: 'pg', 'store-open': 'postgres', expect: false },
                { name: 'mongo', 'store-open': 'mongo', expect: false },
                { name: 'es', 'store-open': 'eventstore', expect: false },
            ]);
            assertEquals(run.misses, []);
            const open = { services: { readstore: { image: 'mongo:7' } } };
            const plain: Stack = { project: `${stack.project}-open`, file: `${dir}/open.json` };
            await Deno.writeTextFile(plain.file, JSON.stringify(open));
            try {
                await dc(plain, ['up', '-d', '--quiet-pull']);
                await new Promise((r) => setTimeout(r, 5000));
                assertEquals(await storeOpen(plain, open, 'mongo'), true);
            } finally {
                await dc(plain, ['down', '-v']);
            }

            // snapshot, then restore the personal tables alone, then everything.
            await sql(
                'CREATE TABLE personal_events (id int); CREATE TABLE sign_in_accounts (id int); CREATE TABLE eventstore_x (id int)',
            );
            await sql(
                'INSERT INTO personal_events VALUES (1); INSERT INTO sign_in_accounts VALUES (1); INSERT INTO eventstore_x VALUES (1)',
            );
            await mongo('db.things.insertOne({ n: 1 })');
            await esdb(esdbPort, 'write-events', {
                events: [{ source: 'https://c4.test', subject: '/t/1', type: 'io.c4.thing', data: { n: 1 } }],
            });
            await runSteps(run, [{ name: 'snap', snapshot: 's1' }]);
            await sql(
                'INSERT INTO personal_events VALUES (2); INSERT INTO sign_in_accounts VALUES (2); INSERT INTO eventstore_x VALUES (2)',
            );
            await mongo('db.things.insertOne({ n: 2 })');
            await esdb(esdbPort, 'write-events', {
                events: [{ source: 'https://c4.test', subject: '/t/2', type: 'io.c4.thing', data: { n: 2 } }],
            });
            await Deno.writeTextFile(`${uploads}/b.txt`, 'b');
            run.clockAheadMs = 5000;
            await runSteps(run, [{ name: 'personal', restore: { name: 's1', parts: ['personal'] } }]);
            assertEquals(run.misses, []);
            assertEquals(run.clockAheadMs, 0, 'a restore boots the app, so its clock is back');
            assertEquals(
                [
                    await sql('SELECT count(*) FROM personal_events'),
                    await sql('SELECT count(*) FROM sign_in_accounts'),
                    await sql('SELECT count(*) FROM eventstore_x'),
                ],
                ['1', '1', '2'],
            );
            assertEquals([await mongo('db.things.countDocuments()'), String(await events())], ['2', '2']);
            await runSteps(run, [{ name: 'all', restore: { name: 's1', parts: 'all' } }]);
            assertEquals(run.misses, []);
            assertEquals(
                [await sql('SELECT count(*) FROM personal_events'), await sql('SELECT count(*) FROM eventstore_x')],
                ['1', '1'],
            );
            assertEquals([await mongo('db.things.countDocuments()'), String(await events())], ['1', '1']);
            assertEquals([...Deno.readDirSync(uploads)].map((e) => e.name).sort(), ['a.txt']);

            // service: stop and start one service of the project.
            await runSteps(run, [{ name: 'stop', service: { stop: 'worker' } }]);
            assertEquals((await dc(stack, ['ps', '-q', 'worker'])).stdout.trim(), '');
            await runSteps(run, [{ name: 'start', service: { start: 'worker' } }]);
            assert((await dc(stack, ['ps', '-q', 'worker'])).stdout.trim() !== '');

            // scanner: clamd answers PONG once its signatures are loaded.
            await waitPong(stack);
            assertEquals(run.misses, []);
        } finally {
            await dc(stack, ['down', '-v', '--remove-orphans']);
            await new Deno.Command('docker', {
                args: ['run', '--rm', '-v', `${dir}:/d`, 'denoland/deno:2.9.2', 'chmod', '-R', 'a+rwX', '/d'],
            }).output();
            await Deno.remove(dir, { recursive: true }).catch(() => {});
        }
    },
});

Deno.test('a read that counts the events of a policy compares its window as a set', () => {
    const scenario = {
        checkpoints: [
            { name: 'three', get: '_dev/events', contains: 'acknowledged', expect: { acknowledged: 3 } },
            { name: 'listed', get: '_dev/events', expect: { listed: [{ name: 'A' }] } },
            { name: 'plain', get: '_dev/events' },
        ],
    };
    const orderFree = orderFreeKeys(scenario);
    assertEquals([...orderFree], ['GET _dev/events#three']);
    const row = (id: string, event: string) => ({ aggregate: 'inquiry', aggregateId: id, event, payload: { id } });
    const golden = [row('a', 'acknowledged'), row('b', 'acknowledged'), row('a', 'sent')];
    const got = [row('a', 'acknowledged'), row('a', 'sent'), row('b', 'acknowledged')];
    const observed = (key: string, body: Json) => ({
        kind: 'checkpoint' as const,
        key,
        status: 200,
        body: comparedBody(key, body, orderFree),
    });
    for (const [key, passes] of [['GET _dev/events#three', true], ['GET _dev/events#plain', false]] as const) {
        const outcome = compare([observed(key, golden)], [observed(key, got)], [], 'nimbus-esdb');
        assertEquals(outcome.passed, passes, key);
    }
    // A different set still fails.
    const other = [row('a', 'acknowledged'), row('a', 'sent'), row('c', 'acknowledged')];
    const key = 'GET _dev/events#three';
    assert(!compare([observed(key, golden)], [observed(key, other)], [], 'nimbus-esdb').passed);
});

Deno.test('a port the stack does not publish is closed for it', () => {
    const file = {
        services: {
            proxy: {
                ports: [
                    { target: 443, published: '443', protocol: 'tcp' },
                    { target: 443, published: '443', protocol: 'udp' },
                    { target: 9000, published: '18000-18002', protocol: 'tcp' },
                ],
            },
            postgres: { image: 'postgres:17' },
        },
    };
    assert(stackPublishes(file, 443, 'tcp'));
    assert(stackPublishes(file, 443, 'udp'));
    assert(stackPublishes(file, 18001, 'tcp'));
    assert(!stackPublishes(file, 80, 'tcp'));
    assert(!stackPublishes(file, 5432, 'tcp'));
    assert(!stackPublishes(file, 18001, 'udp'));
    assert(stackPublishes({ services: { db: { network_mode: 'host' } } }, 5432, 'tcp'));
});
