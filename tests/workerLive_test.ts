import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { familyApp, type Json } from './family.ts';
import { freePort, live, type Options } from './live.ts';
import { Proxy } from './proxy.ts';

// The processes of a generated app: boot, probes, heartbeat, health and the maintenance command.

const DIRECTORY: Options = { example: '0008-query-parameters' };
const SEARCH: Options = { example: '0009-search-index' };

const until = async (ask: () => boolean | Promise<boolean>, ms = 60_000): Promise<boolean> => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
        if (await ask()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
};
const exists = (path: string): Promise<boolean> => Deno.stat(path).then(() => true, () => false);

// blueprint-test: S3-app.dead-feed-ends-the-worker
for (const [how, ending] of [['an error', "Promise.reject(new Error('dead'))"], ['a return', 'Promise.resolve()']]) {
    live(`a feed that ends with ${how} ends the worker`, {
        ...SEARCH,
        files: (files) => {
            const wiring = files.get('src/wiring.ts')!;
            const from = "import { checkStore, run, stopFeeds, type Subscription } from './shared/subscription.ts';";
            assert(wiring.includes(from));
            files.set(
                'src/wiring.ts',
                wiring.replace(
                    from,
                    `import { checkStore, run as follow, stopFeeds, type Subscription } from './shared/subscription.ts';
const run = (s: Subscription<StoreEvent>): Promise<unknown> => s.id === 'companies_1' ? follow(s)
    : (async () => {
        const beats = () => Deno.stat(Deno.env.get('OPS_HEARTBEAT')!).then(() => true, () => false);
        while (!(await beats())) await new Promise((resolve) => setTimeout(resolve, 50));
        console.log('beat before the end: true');
        return await ${ending};
    })();`,
                ),
            );
        },
    }, async (app) => {
        const worker = app.start('worker');
        const late = setTimeout(() => void worker.stop(), 120_000);
        const code = await worker.exit;
        clearTimeout(late);
        assertStringIncludes(worker.output(), 'beat before the end: true');
        assertStringIncludes(worker.output(), 'The feed of companies_tuned_1 ended');
        assertEquals([code, await exists(app.env.OPS_HEARTBEAT)], [1, false]);
    });
}

// blueprint-test: R7-10.command-before-start-positions-is-refused
live('a command before the subscriptions have their start is refused and stores nothing', {}, async (app) => {
    const got = await app.ask(`
await boot();
const charge = () => post('/fines/charge-fine', { id: 'f1', loanId: 'l1', readerId: 'r1', amount: 200 });
const early = await charge();
const stored = (await events()).length;
await started();
return { early: [early.status, early.body.details?.errorCode, early.headers.get('retry-after')], stored, after: (await charge()).status < 300, events: (await events()).length };`);
    assertEquals(got, { early: [503, 'STARTING', '1'], stored: 0, after: true, events: 1 });
});

// blueprint-test: R7-10.old-heartbeat-is-removed-before-the-probe
live('the beat of an earlier worker is gone before the stores answer', DIRECTORY, async (app) => {
    const silent = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const held: Deno.Conn[] = [];
    void (async () => {
        for await (const conn of silent) held.push(conn);
    })().catch(() => {});
    const { port } = silent.addr as Deno.NetAddr;
    await Deno.writeTextFile(app.env.OPS_HEARTBEAT, new Date(Date.now() - 1000).toISOString());
    const alive = [(await app.ops('status', '--alive')).code];
    const worker = app.start('worker', {
        ESDB_URL: `http://127.0.0.1:${port}`,
        POSTGRES_URL: `postgres://app:app@127.0.0.1:${port}/app`,
    });
    try {
        assert(await until(() => held.length > 0), worker.output());
        // The probe is open now and has no answer yet.
        const gone = !await exists(app.env.OPS_HEARTBEAT);
        const waited = worker.output().includes('Waiting for');
        alive.push((await app.ops('status', '--alive')).code);
        assertEquals([alive, gone, waited], [[0, 1], true, false]);
    } finally {
        await worker.stop();
        for (const conn of held) conn.close();
        silent.close();
    }
});

// blueprint-test: P1002-13.alive-reads-the-heartbeat
live('ops status --alive goes by the age of the heartbeat only', { ...SEARCH, events: false }, async (app) => {
    const beat = async (age: number) => {
        const at = new Date(Date.now() - age);
        await Deno.writeTextFile(app.env.OPS_HEARTBEAT, at.toISOString() + '\n');
        await Deno.utime(app.env.OPS_HEARTBEAT, at, at);
    };
    const codes: number[] = [];
    await beat(1_000);
    codes.push((await app.ops('status', '--alive')).code);
    await app.ask(`
(await import('./src/mongodb.ts')).initMongoDB();
await ensure('companies_1');
await (await coll('subscriptions')).updateOne({ _id: 'companies_1' }, { $set: { state: 'halted', event_id: '1', event_type: 't', error: 'x', attempts: 3 } });`);
    codes.push((await app.ops('status', '--alive')).code);
    const status = await app.ops('status');
    await beat(31_000);
    codes.push((await app.ops('status', '--alive')).code);
    await Deno.remove(app.env.OPS_HEARTBEAT);
    codes.push((await app.ops('status', '--alive')).code);
    assertEquals({ codes, status: status.code }, { codes: [0, 0, 1, 1], status: 1 });
});

// blueprint-test: S4.api-healthcheck-needs-200
for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
    Deno.test(`${target}: the healthcheck of the api passes on 200 only`, async () => {
        const { parse } = await import('@std/yaml');
        const compose = parse((await familyApp('0008-query-parameters', target)).get('compose.yaml')!) as Json;
        const { test, environment } = {
            test: compose.services.api.healthcheck.test,
            environment: compose.services.api.environment,
        } as Json;
        const port = freePort();
        assertEquals(test.slice(0, 2), ['CMD', 'deno']);
        const run = async () => {
            const args = test.slice(2).map((a: string) => a.replace(`:${environment.HTTP_PORT}/`, `:${port}/`));
            assert(args.join().includes(`:${port}/health`));
            return (await new Deno.Command(Deno.execPath(), { args, stdout: 'null', stderr: 'null' }).output()).code;
        };
        const codes: number[] = [];
        for (const status of [200, 503]) {
            const server = Deno.serve(
                { hostname: '127.0.0.1', port, onListen: () => {} },
                () => new Response('{}', { status }),
            );
            codes.push(await run());
            await server.shutdown();
        }
        codes.push(await run());
        assertEquals([codes[0], codes[1] !== 0, codes[2] !== 0], [0, true, true]);
    });
}

// blueprint-test: P1002-3.unreadable-status-is-error
live('a status that cannot be read is shown as ERROR', SEARCH, async (app) => {
    const got = await app.ask(`
await boot();
await started();
const before = (await get('/health')).body.status;
const { Collection } = await import('mongodb');
const find = Collection.prototype.find;
const findOne = Collection.prototype.findOne;
const refuse = (name) => { if (name === 'subscriptions' || name.startsWith('pm_')) throw Object.assign(new Error('not authorized'), { code: 13 }); };
Collection.prototype.find = function (...args) { refuse(this.collectionName); return find.apply(this, args); };
Collection.prototype.findOne = function (...args) { refuse(this.collectionName); return findOne.apply(this, args); };
const { status, body } = await get('/health');
return { before: [before.subscriptions, before.processes], status, after: [body.status.subscriptions, body.status.processes] };`);
    assertEquals(got, { before: ['OK', 'OK'], status: 200, after: ['ERROR', 'ERROR'] });
});

// blueprint-test: R3-5.no-endpoint-no-telemetry
live('without an endpoint nothing is exported', { ...DIRECTORY, events: false }, async (app) => {
    const dir = app.dir;
    await Deno.writeTextFile(
        `${dir}/quiet.ts`,
        `import net from 'node:net';
const tried: string[] = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args: any[]) { const o = args.flat()[0]; tried.push(String(o?.port ?? o)); return (connect as any).apply(this, args); } as any;
const real = globalThis.fetch;
globalThis.fetch = ((input: any, init: any) => { tried.push(new URL(input instanceof Request ? input.url : input).port); return real(input, init); }) as any;
await import('./src/otel.ts');
const { trace, metrics } = await import('@opentelemetry/api');
const { initMongoDB, upgradeReadModels } = await import('./src/mongodb.ts');
const { connect: store } = await import('./src/eventstore/store.ts');
const { initQueryRouter } = await import('./src/read/queryRouter.ts');
const { initCommandRouter } = await import('./src/write/commandRouter.ts');
initMongoDB(); store(); initQueryRouter(); initCommandRouter();
await upgradeReadModels();
const { app } = await import('./src/http.ts');
const answer = await app.fetch(new Request('http://it/listing/find-companies'));
const span = trace.getTracer('x').startSpan('x');
Deno.writeTextFileSync('quiet.json', JSON.stringify({ status: answer.status, recording: span.isRecording(),
    meter: metrics.getMeter('x').constructor.name, otlp: tried.filter((p) => ['4317', '4318'].includes(p)), tried: tried.length > 0 }));
Deno.exit(0);
`,
    );
    const { OTEL_EXPORTER_OTLP_ENDPOINT: _none, ...env } = app.env;
    const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', 'quiet.ts'],
        cwd: dir,
        env: { LOG_LEVEL: 'critical', ...env },
        stderr: 'piped',
    }).output();
    assert(out.success, new TextDecoder().decode(out.stderr));
    assertEquals(JSON.parse(await Deno.readTextFile(`${dir}/quiet.json`)), {
        status: 200,
        recording: false,
        meter: 'NoopMeter',
        otlp: [],
        tried: true,
    });
});

// blueprint-test: S3-app.read-store-probe-needs-the-login
live('the probe of the read store needs a login with rights', { ...DIRECTORY, events: false }, async (app) => {
    const admin = Deno.env.get('ESDM_IT_MONGO_AUTH_URL')!;
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(admin);
    const user = 'u' + crypto.randomUUID().slice(0, 8);
    await client.db('admin').command({ createUser: user, pwd: 'pw', roles: [{ role: 'read', db: 'elsewhere' }] });
    const at = (login: string) => {
        const url = new URL(admin);
        [url.username, url.password = ''] = login.split(':');
        return url.href.replace('//@', '//');
    };
    try {
        const seen: Json[] = [];
        for (const url of [admin, at(''), at('root:wrong'), at(`${user}:pw`)]) {
            seen.push(
                await app.ask(
                    `import { probeReadStore } from './src/shared/boot.ts';
import { classify, isMisconfigured } from './src/shared/failure.ts';
(await import('./src/mongodb.ts')).initMongoDB();
try { await probeReadStore(); return 'passes'; } catch (error) { return isMisconfigured(error) ? 'misconfigured' : classify(error) + ' ' + error; }`,
                    null,
                    { MONGO_URL: url, MONGO_DB: 'app' },
                ),
            );
        }
        assertEquals(seen, ['passes', 'misconfigured', 'misconfigured', 'misconfigured']);
    } finally {
        await client.db('admin').command({ dropUser: user });
        await client.close();
    }
});

// blueprint-test: R4-1.insufficient-privilege-at-boot-exits-78
live(
    'a role without any grant on the store ends the boot with 78',
    { ...DIRECTORY, targets: ['nimbus-postgres'] },
    async (app) => {
        const { default: postgres } = await import('postgres');
        await app.ask('await boot();');
        const sql = postgres(app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });
        const role = 'bare_' + crypto.randomUUID().slice(0, 8);
        await sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'pw'`);
        const url = new URL(app.env.POSTGRES_URL);
        [url.username, url.password] = [role, 'pw'];
        const started = app.start('worker', { POSTGRES_URL: url.href });
        const late = setTimeout(() => void started.stop(), 120_000);
        try {
            assertEquals(await started.exit, 78, started.output());
            assertStringIncludes(started.output(), 'configuration error: eventStore');
            assertStringIncludes(started.output(), '42501');
        } finally {
            clearTimeout(late);
            await sql.unsafe(`DROP ROLE ${role}`);
            await sql.end();
        }
    },
);

// A connection lost inside the driver, where no query waits for it, must not end the process.
live('a lost PostgreSQL connection never ends the worker', { targets: ['nimbus-postgres'] }, async (app) => {
    const proxy = await Proxy.before(app.env.POSTGRES_URL);
    await app.ask('await boot();');
    const worker = app.start('worker', { POSTGRES_URL: proxy.url });
    let code: number | null = null;
    void worker.exit.then((ended) => code = ended);
    const hits: Record<string, number> = {};
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
        assert(await until(() => exists(app.env.OPS_HEARTBEAT)), worker.output());
        const writing = app.ask(`await boot();
for (let n = 0; n < 60; n++) { await append('library.fine.fine-charged', '/fine/f' + n, { id: 'f' + n, loanId: 'l', readerId: 'r' + n, amount: 1, status: 'open' }); await wait(150); }
return (await events('library.fine.fine-charged')).length;`);
        // In the handshake, in the driver's own queries after it, and in a read and a write of the app.
        for (
            const [text, from] of [['server_version', 'store'], ['pg_type', 'client'], ['begin', 'client'], [
                'eventstore',
                'client',
            ]] as const
        ) {
            const before = proxy.hits;
            proxy.arm(text, 'reset', 3, from);
            for (let i = 0; i < 4; i++) {
                proxy.cut();
                await pause(400);
            }
            // The feed pauses longer after each cut, so its next read may come later.
            if (text === 'server_version' || text === 'eventstore') await until(() => proxy.hits > before, 30_000);
            proxy.disarm();
            hits[text] = proxy.hits - before;
        }
        for (let i = 0; i < 12; i++) {
            proxy.cut();
            await pause(37 * (i % 5) + 5);
        }
        assertEquals([await writing, code], [60, null], worker.output());
        const got = await app.ask(`(await import('./src/mongodb.ts')).initMongoDB();
const rows = await coll('rm_fines');
await until(async () => await rows.countDocuments({}) === 60);
return await rows.countDocuments({});`);
        assertEquals([got, code], [60, null], worker.output());
        assert(hits['server_version'] > 0 && hits['eventstore'] > 0, JSON.stringify(hits));
    } finally {
        await worker.stop();
        await proxy.close();
    }
});
