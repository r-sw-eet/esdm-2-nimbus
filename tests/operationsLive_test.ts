import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { familyApp, type Json, writeFiles } from './family.ts';
import { BOTH, freePort, live, type Options, type Started } from './live.ts';
import { FULL } from './stores.ts';

// Running an app in production: large bodies, stopping, missing settings, a silent worker, a store that is away.

const until = async (ask: () => boolean | Promise<boolean>, ms = 60_000): Promise<boolean> => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
        if (await ask()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
};

const EXTERNAL: Options = { example: '0010-external-systems' };
const SEARCH: Options = { example: '0009-search-index' };
const MIB = 1_048_576;

const refused = (message: string, code = 'INVALID_BODY') => ({
    error: 'INVALID_INPUT',
    message,
    details: { errorCode: code },
});
const TOO_LARGE = {
    error: 'BODY_TOO_LARGE',
    message: 'The request body has more than 1048576 bytes',
    details: { errorCode: 'BODY_TOO_LARGE' },
};
const UNAVAILABLE = {
    error: 'SERVICE_UNAVAILABLE',
    message: 'A store gave no answer in time',
    details: { errorCode: 'STORE_UNAVAILABLE' },
};

/** The api in a process of its own, on a port of its own, once it answers. */
const serving = async (
    app: { start: (role: 'api', env: Record<string, string>) => Started },
    env: Record<string, string> = {},
): Promise<Started & { url: string }> => {
    const port = freePort();
    const url = `http://127.0.0.1:${port}`;
    const api = app.start('api', { HTTP_PORT: String(port), ...env });
    const ready = async () => {
        const answer = await fetch(url + '/health/ready').catch(() => null);
        await answer?.body?.cancel();
        return answer?.ok === true;
    };
    if (!await until(ready, 60_000)) throw new Error('the api does not start: ' + api.output());
    return { ...api, url };
};

// blueprint-test: R11-20.body-above-the-limit-is-413
live('a body of 1 MiB is taken, one byte more is not', EXTERNAL, async (app) => {
    await app.ask('await boot(); await started();');
    const api = await serving(app);
    const bodyOf = (id: string, size: number): string => {
        const body = JSON.stringify({ id, name: 'Firma', email: 'a@example.org' });
        return body + ' '.repeat(size - body.length);
    };
    const send = async (path: string, body: BodyInit) => {
        const response = await fetch(api.url + path, {
            method: 'POST',
            body,
            headers: { 'content-type': 'application/json' },
        });
        return { status: response.status, body: await response.json() };
    };
    // Without a Content-Length, in parts of 64 KiB.
    const streamed = (text: string) => new Blob([text]).stream();
    try {
        const path = '/listing/list-company';
        assertEquals((await send(path, bodyOf('a', MIB))).status, 200);
        assertEquals((await send(path, streamed(bodyOf('b', MIB)))).status, 200);
        assertEquals(await send(path, bodyOf('c', MIB + 1)), { status: 413, body: TOO_LARGE });
        assertEquals(await send(path, streamed(bodyOf('d', MIB + 1))), { status: 413, body: TOO_LARGE });
        assertEquals(await send(path, bodyOf('e', 17 * MIB)), { status: 413, body: TOO_LARGE });
        // Before the signature is looked at.
        assertEquals(await send('/hooks/psp/payment-settled', bodyOf('f', MIB + 1)), { status: 413, body: TOO_LARGE });
        assertEquals((await fetch(api.url + '/health').then((r) => r.json())).status.httpApi, 'OK');
    } finally {
        await api.stop();
    }
    assertEquals(await app.ask('await boot(); return (await events()).map((e) => e.data.id).sort();'), ['a', 'b']);
});

// blueprint-test: R11-36.body-that-is-no-utf-8-is-400
live('a body that is no UTF-8 is refused', EXTERNAL, async (app) => {
    const got = await app.ask(`await boot();
await started();
const around = (bytes) => new Uint8Array([...new TextEncoder().encode('{"id":"a","name":"'), ...bytes, ...new TextEncoder().encode('","email":"a@example.org"}')]);
const http = (await import('./src/http.ts')).app;
const send = async (path, bytes) => { const r = await http.fetch(new Request('http://it' + path, { method: 'POST', body: around(bytes) })); return [r.status, (await r.json())]; };
const bad = [];
for (const bytes of [[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]]) bad.push(await send('/listing/list-company', bytes));
return { bad, good: (await send('/listing/list-company', [0xc3, 0xa4]))[0], names: (await events()).map((e) => e.data.name) };`);
    const answer = [400, refused('The request body is not valid JSON')];
    assertEquals(got, { bad: [answer, answer, answer, answer, answer], good: 200, names: ['ä'] });
});

// blueprint-test: R11-36.marked-or-encoded-body-is-400
live('a body with a byte order mark or an encoding is refused', EXTERNAL, async (app) => {
    await app.ask('await boot(); await started();');
    const secret = 'it-secret';
    const api = await serving(app, { PSP_WEBHOOK_SECRET: secret });
    const bytes = (text: string) => new TextEncoder().encode(text);
    const gzip = async (text: string) =>
        new Uint8Array(
            await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(),
        );
    const marked = (text: string) => new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(text)]);
    const signed = async (body: Uint8Array<ArrayBuffer>) => {
        const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
            'sign',
        ]);
        return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, body))].map((b) =>
            b.toString(16).padStart(2, '0')
        ).join('');
    };
    const send = async (path: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => {
        const response = await fetch(api.url + path, { method: 'POST', body, headers });
        return [response.status, (await response.json()).details?.errorCode ?? null];
    };
    const company = (id: string) => JSON.stringify({ id, name: 'Firma', email: 'a@example.org' });
    const hook = (id: string) => JSON.stringify({ paymentId: id, amount: 5 });
    const packed = { 'content-encoding': 'gzip' };
    try {
        const list = '/listing/list-company';
        const settled = '/hooks/psp/payment-settled';
        const hookGzip = await gzip(hook('b'));
        const got = [
            await send(list, marked(company('a'))),
            await send(list, await gzip(company('b')), packed),
            await send(list, bytes(company('c')), packed),
            await send(list, await gzip(company('d') + ' '.repeat(50 * MIB)), packed),
            await send(settled, marked(hook('a')), { 'x-signature': await signed(marked(hook('a'))) }),
            await send(settled, hookGzip, { ...packed, 'x-signature': await signed(hookGzip) }),
            await send(list, bytes(company('e')), { 'content-encoding': 'identity' }),
        ];
        assertEquals(got, [...Array(6).fill([400, 'INVALID_BODY']), [200, null]]);
    } finally {
        await api.stop();
    }
    assertEquals(await app.ask('await boot(); return (await events()).map((e) => e.data.id);'), ['e']);
});

// blueprint-test: R11-20.event-above-the-limit-of-the-store-is-413
for (
    const [example, path, body] of [
        ['0010-external-systems', '/listing/list-company', { id: 'a', name: '#', email: 'a@example.org' }],
        ['courses', '/enrolment/book-seat', { course: '@', student: '#', price: 1 }],
    ] as const
) {
    live(
        `an event above the limit of the store is 413 (${example})`,
        { example, targets: ['nimbus-esdb'] },
        async (app) => {
            const got = await app.ask(
                `await boot();
await started();
const course = input.path.startsWith('/enrolment') ? (await post('/enrolment/open-course', { title: 'T', seats: 5 })).body.id : '';
const before = (await events()).length;
const send = async (text) => { const { status, body } = await post(input.path, JSON.stringify(input.body).replace('@', course).replace('#', text)); return [status, body.error ? body : null, (await events()).length - before]; };
return [await send('x'.repeat(100_000)), await send('short')];`,
                { path, body },
            );
            assertEquals(got, [[413, {
                ...TOO_LARGE,
                message: 'An event of this command is larger than the event store accepts',
            }, 0], [200, null, 1]]);
        },
    );
}

// blueprint-test: R11-20.event-above-the-limit-of-the-store-is-413
live(
    'a query too long in the precondition of a write is 413',
    { example: 'courses', targets: ['nimbus-esdb'] },
    async (app) => {
        const got = await app.ask(`await boot();
await started();
const course = (await post('/enrolment/open-course', { title: 'T', seats: 5 })).body.id;
const student = 's'.repeat(40_000);
const codes = [];
const own = globalThis.fetch;
// The read of this boundary would reach its limit first, so it asks for a short student.
globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const response = await own(url, path.endsWith('/run-eventql-query') ? { ...init, body: init.body.replaceAll(student, 's') } : init);
    if (path.endsWith('/write-events')) codes.push([response.status, /errors.([a-z-]+)/.exec(await response.clone().text())?.[1]]);
    return response;
};
const { status, body } = await post('/enrolment/book-seat', { course, student, price: 1 });
return { status, body, codes, stored: (await events()).length };`);
        assertEquals(got, {
            status: 413,
            body: { ...TOO_LARGE, message: 'An event of this command is larger than the event store accepts' },
            codes: [[200, 'query-too-long']],
            stored: 1,
        });
    },
);

// blueprint-test: R11-20.too-large-event-of-a-reaction-counts
live(
    'an event of a reaction that is too large counts as a failure',
    { targets: ['nimbus-esdb'], example: 'courses' },
    async (app) => {
        const got = await app.ask(`
import { createCommand, getRouter } from '@nimbus-cqrs/core';
import { classify } from './src/shared/failure.ts';
import { skip } from './src/shared/registry.ts';
await boot();
await started();
await ensure();
// As a policy sends: a refusal of the domain is the end of it.
const send = (text) => getRouter('commandRouter').route(createCommand({ type: 'courses.notice.add-notice', source: 'https://it', data: { course: 'c', student: 's', text } }))
    .catch((error) => { if (classify(error) !== 'refusal') throw error; });
for (const n of [1, 2, 3]) await append('test.row.a', '/row/' + n);
const ids = (await events()).map((e) => e.id);
recordPauses();
const done = [];
subscribe({ handle: async (e) => {
    if (e.id === ids[1]) await send('x'.repeat(100_000));
    done.push(e.id);
} });
await untilState('halted');
const { attempts, error } = await status();
const skipped = await skip('rows_1', ids[1]);
await until(() => done.includes(ids[2]));
await untilState('running');
return { attempts, named: error.includes('event is too large'), skipped: skipped.ok, done: done.map((id) => ids.indexOf(id)) };`);
        assertEquals(got, { attempts: 3, named: true, skipped: true, done: [0, 2] });
    },
);

// blueprint-test: R11-21.feed-page-ends-at-its-size
live('a page of the feed ends at 8 MiB and has one event at least', { targets: ['nimbus-postgres'] }, async (app) => {
    const got = await app.ask(`import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { observe } from './src/eventstore/store.ts';
await boot();
const big = async (n, mib) => await append('test.row.a', '/row/' + n, { n, text: 'x'.repeat(mib * 1048576) });
await big(1, 9);
await big(2, 5);
await big(3, 5);
await big(4, 5);
await append('test.row.a', '/row/5', { n: 5, text: '' });
// Each event is marked as read when its predecessor is handed over: one that comes unmarked was read before.
const seen = [];
for await (const item of observe(null, { subject: '/', types: ['test.row.a'] }, new AbortController().signal)) {
    if (item.event == null) continue;
    seen.push([item.event.payload.n, item.event.payload.text.length, item.event.payload.marked ?? 0]);
    if (item.event.payload.n === 5) break;
    await getSql()\`UPDATE eventstore SET payload = payload || \${getSql().json({ marked: item.event.payload.n })} WHERE id > \${item.position}\`;
}
return seen.map(([n, length, marked]) => [n, length / 1048576, marked]);`);
    assertEquals(got, [[1, 9, 0], [2, 5, 1], [3, 5, 1], [4, 5, 3], [5, 0, 3]]);
});

const SLOW_APPEND: Options = {
    ...EXTERNAL,
    env: { APP_CPUS: '2' },
    files: (files) => {
        const path = 'src/eventstore/store.ts';
        const store = files.get(path)!.replace('export const append =', 'const appendNow =');
        assertStringIncludes(store, 'const appendNow =');
        files.set(
            path,
            store + `
export const append: typeof appendNow = async (...args) => {
    const stored = await appendNow(...args);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return stored;
};
`,
        );
    },
};

// blueprint-test: R11-22.stored-commands-are-answered-on-a-stop
live('a stop answers the commands that are stored', SLOW_APPEND, async (app) => {
    await app.ask('await boot(); await started();');
    const api = await serving(app);
    const answered = new Set<string>();
    const lost: string[] = [];
    let stopped = false;
    const client = async (c: number) => {
        for (let n = 0; !stopped; n++) {
            const id = `c${c}-${n}`;
            try {
                const response = await fetch(api.url + '/listing/list-company', {
                    method: 'POST',
                    body: JSON.stringify({ id, name: 'Firma', email: 'a@example.org' }),
                });
                await response.body?.cancel();
                if (response.status === 200) answered.add(id);
            } catch {
                lost.push(id);
            }
        }
    };
    const clients = Array.from({ length: 40 }, (_, c) => client(c));
    await until(() => answered.size > 60);
    api.signal('SIGTERM');
    const code = await api.exit;
    stopped = true;
    await Promise.all(clients);
    const stored: string[] = await app.ask('await boot(); return (await events()).map((e) => e.data.id);');
    assertEquals({ code, unanswered: stored.filter((id) => !answered.has(id)) }, { code: 0, unanswered: [] });
});

// blueprint-test: R11-22.stop-ends-at-its-deadline
live('a request that never ends does not hold up the stop', { ...EXTERNAL, env: { APP_CPUS: '2' } }, async (app) => {
    await app.ask('await boot(); await started();');
    const api = await serving(app);
    const { hostname, port } = new URL(api.url);
    const slow = await Deno.connect({ hostname, port: Number(port) });
    await slow.write(
        new TextEncoder().encode('POST /listing/list-company HTTP/1.1\r\nhost: x\r\ncontent-length: 50\r\n\r\n{'),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const from = performance.now();
    api.signal('SIGTERM');
    const code = await api.exit;
    const took = performance.now() - from;
    slow.close();
    assertEquals([code, took > 7_500 && took < 15_000], [0, true], `${took} ms`);
});

const docker = async (cwd: string, args: string[], env: Record<string, string> = {}) => {
    const inherited = Object.fromEntries(
        Object.entries(Deno.env.toObject()).filter(([name]) => !['ESDB_API_TOKEN', 'POSTGRES_PASSWORD'].includes(name)),
    );
    const out = await new Deno.Command('docker', { args, cwd, env: { ...inherited, ...env }, clearEnv: true }).output();
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    return { code: out.code, stdout: text(out.stdout), text: text(out.stdout) + text(out.stderr) };
};

for (const target of BOTH) {
    // blueprint-test: R11-23.compose-needs-its-secret
    Deno.test(`${target}: compose.yaml starts nothing without its secret, both files together need none`, async () => {
        const dir = await writeFiles(await familyApp('library', target));
        const name = target === 'nimbus-esdb' ? 'ESDB_API_TOKEN' : 'POSTGRES_PASSWORD';
        const secret = crypto.randomUUID() + crypto.randomUUID();
        // On PostgreSQL the owner role of the schema has a secret of its own (R15-35).
        const secrets: Record<string, string> = target === 'nimbus-esdb'
            ? { [name]: secret }
            : { [name]: secret, POSTGRES_OWNER_PASSWORD: crypto.randomUUID() + crypto.randomUUID() };
        const migrate = target === 'nimbus-esdb' ? {} : { migrate: [] };
        const project = `${Deno.env.get('ESDM_IT_PREFIX') ?? 'esdm-nimbus-it'}-${crypto.randomUUID().slice(0, 8)}`;
        const compose = (...args: string[]) => ['compose', '-p', project, ...args];
        const deployed = (...args: string[]) => compose('-f', 'compose.yaml', ...args);
        const config = async (args: string[], env = {}) => {
            const out = await docker(dir, [...args, 'config', '--format', 'json'], env);
            assertEquals(out.code, 0, out.text);
            return JSON.parse(out.stdout).services as Json;
        };
        try {
            const none = await docker(dir, deployed('up', '-d', 'eventstore'));
            assert(none.code !== 0, 'it started');
            assertStringIncludes(none.text, name);
            const empty = await docker(
                dir,
                deployed('up', '-d', '--wait', '--wait-timeout', '10', 'eventstore'),
                { [name]: '' },
            );
            assert(empty.code !== 0, 'it started with an empty secret');
            const given = await docker(dir, deployed('up', '-d', '--wait', 'eventstore'), secrets);
            assertEquals(given.code, 0, given.text);

            const ports = (services: Json) =>
                Object.fromEntries(
                    Object.entries<Json>(services).map((
                        [service, { ports }],
                    ) => [service, (ports ?? []).map((p: Json) => `${p.host_ip ?? '*'}:${p.target}`)]),
                );
            const production = await config(deployed(), secrets);
            assertEquals(ports(production), {
                eventstore: [],
                readstore: [],
                ...migrate,
                api: ['127.0.0.1:3100'],
                worker: [],
            });
            const local = await config(compose());
            const store = target === 'nimbus-esdb' ? '127.0.0.1:3000' : '127.0.0.1:5432';
            assertEquals(ports(local), {
                eventstore: [store],
                readstore: ['127.0.0.1:27017'],
                ...migrate,
                api: ['127.0.0.1:3100'],
                worker: [],
            });
            for (const [services, value] of [[production, secret], [local, /(dev-insecure|:app@)/]] as const) {
                for (const role of ['api', 'worker']) {
                    const { ESDB_API_TOKEN, POSTGRES_URL } = services[role].environment;
                    assert(String(ESDB_API_TOKEN ?? POSTGRES_URL).match(value) !== null, role);
                }
            }
        } finally {
            await docker(dir, deployed('down', '-v', '--remove-orphans'), secrets);
            await Deno.remove(dir, { recursive: true });
        }
    });
}

// blueprint-test: R11-23.empty-password-ends-the-app
live('an app with an empty password ends', { targets: ['nimbus-postgres'] }, async (app) => {
    const name = `${Deno.env.get('ESDM_IT_PREFIX') ?? 'esdm-nimbus-it'}-trust-${crypto.randomUUID().slice(0, 8)}`;
    const at = async (args: string[]) => {
        const out = await docker(app.dir, args);
        assertEquals(out.code, 0, out.text);
        return out.stdout.trim();
    };
    const user = ['-e', 'POSTGRES_USER=app', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust'];
    await at([
        'run',
        '-d',
        '--rm',
        '--name',
        name,
        ...user,
        '-p',
        '127.0.0.1::5432',
        '--tmpfs',
        '/var/lib/postgresql/data',
        'postgres:16-alpine',
    ]);
    try {
        const host = (await at(['port', name, '5432/tcp'])).split('\n')[0];
        const ready = async () =>
            (await docker(app.dir, ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'app'])).code === 0;
        assert(await until(ready));
        await app.ask('await boot();', null, { POSTGRES_URL: `postgres://app:any@${host}/app` });
        const query = `SELECT sessions FROM pg_stat_database WHERE datname = 'app'`;
        const sessions = async () =>
            Number(await at(['exec', name, 'psql', '-U', 'app', '-d', 'postgres', '-Atc', query]));
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        const before = await sessions();
        for (const role of ['api', 'worker'] as const) {
            const process = app.start(role, {
                POSTGRES_URL: `postgres://app:@${host}/app`,
                HTTP_PORT: String(freePort()),
            });
            const code = await Promise.race([
                process.exit,
                new Promise((resolve) => setTimeout(resolve, 60_000, 'still there')),
            ]);
            await process.stop();
            assertEquals(code, 78, process.output());
            assertStringIncludes(
                process.output(),
                'configuration error: eventStore: Misconfigured: POSTGRES_URL must have a password',
            );
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        assertEquals(await sessions(), before);
    } finally {
        await docker(app.dir, ['rm', '-f', '-v', name]);
    }
});

live('a setting that is missing or no URL ends the app with 78', { events: false }, async (app) => {
    const store = app.target === 'nimbus-esdb' ? ['ESDB_URL', 'ESDB_API_TOKEN'] : ['POSTGRES_URL'];
    const cases = [...store.map((name) => [name, '']), [store[0], 'nowhere'], ['MONGO_URL', '']];
    const codes = await Promise.all(cases.map(async ([name, value]) => {
        const api = app.start('api', { [name]: value, HTTP_PORT: String(freePort()) });
        const code = await Promise.race([
            api.exit,
            new Promise((resolve) => setTimeout(resolve, 60_000, 'still there')),
        ]);
        await api.stop();
        return [name, code, api.output().includes('configuration error: ') && api.output().includes(name)];
    }));
    assertEquals(codes, cases.map(([name]) => [name, 78, true]));
});

live('a bulk write to a read store that is away never counts', { events: false }, async (app) => {
    const got = await app.ask(`
import { MongoClient } from 'mongodb';
import { Proxy as Away } from './proxy.ts';
import { classify } from './src/shared/failure.ts';
const proxy = await Away.before(Deno.env.get('MONGO_URL'));
const client = new MongoClient(proxy.url, { serverSelectionTimeoutMS: 1000 });
const rows = client.db(Deno.env.get('MONGO_DB')).collection('rows');
const bulk = () => rows.bulkWrite([{ insertOne: { document: {} } }], { ordered: false }).then(() => 'passes', classify);
const out = [await bulk()];
proxy.arm('insert', 'reset', 5);
out.push(await bulk());
proxy.sever();
out.push(await bulk());
await client.close();
return out;`);
    assertEquals(got, ['passes', 'transient', 'transient']);
});

// blueprint-test: R11-24.call-without-its-key-is-not-sent
live('a call whose key or address is not set is not sent', EXTERNAL, async (app) => {
    const got = await app.ask(`import { createCharge, sendTransactionalTemplate } from './src/external/calls.ts';
const server = await standIn((_, wire) => wire.send(201, {}));
const ID = 'handler_send_welcome_mail_1';
Deno.env.set('POSTBOX_BASE_URL', server.url);
Deno.env.set('PSP_BASE_URL', server.url);
const told = async (call) => await call().then(() => 'sent', (e) => [e.message, e.transient]);
const mail = () => told(() => sendTransactionalTemplate({ event: { email: 'a@example.org' } }));
const charge = () => told(() => createCharge({ command: { amount: 1, currency: 'EUR' } }));
const out = {};
Deno.env.delete('POSTBOX_API_KEY');
out.unset = await mail();
Deno.env.set('POSTBOX_API_KEY', '');
out.empty = await mail();
Deno.env.delete('PSP_BASE_URL');
out.address = await charge();
await boot();
await started();
await feed(ID);
recordPauses();
await post('/listing/list-company', { id: 'a', name: 'Firma', email: 'a@example.org' });
await untilState('halted', ID);
const { attempts, error } = await status(ID);
out.halt = [attempts, error.endsWith(out.empty[0])];
out.requests = server.asked.length;
Deno.env.set('POSTBOX_API_KEY', 'key');
await ops('retry', ID);
await settled(ID);
out.after = [(await status(ID)).state, server.asked.length];
return out;`);
    const mail = ['postbox.send-transactional-template POST /smtp/email: POSTBOX_API_KEY is not set', false];
    assertEquals(got, {
        unset: mail,
        empty: mail,
        address: ['psp.create-charge POST /charges: PSP_BASE_URL is not set', false],
        halt: [3, true],
        requests: 0,
        after: ['running', 1],
    });
});

const LARGE_ROWS = `await boot();
await started();
const rows = await coll('rm_companies');
const size = input.mib * 1048576;
for (let n = 0; n < input.rows; n++) {
    await rows.insertOne({ id: 'c' + String(n).padStart(3, '0'), name: 'Firma', city: 'Probehausen', description: 'x'.repeat(size), _position: n, _sort: {} });
}
const { status, body } = await get('/listing/find-companies?pageSize=50');
const near = await get('/listing/find-companies?pageSize=50&near=51,7&sort=distance');
const page = await get('/listing/find-companies?pageSize=2&page=2');
const short = (answer) => [answer.status, answer.body.total ?? answer.body, answer.body.items?.map((i) => i.id.slice(1)).map(Number), answer.body.items?.every((i) => i.description.length === size && !('_id' in i) && !('_position' in i))];
return [short({ status, body }), short(near), short(page)];`;

for (const [tier, input] of [['core', { rows: 5, mib: 4 }], ['full', { rows: 28, mib: 4 }]] as const) {
    if (tier === 'full' && !FULL) continue;
    // blueprint-test: R11-25.page-of-large-rows-answers
    live(`a page of ${input.rows} rows of 4 MiB answers`, { ...SEARCH, events: false }, async (app) => {
        const all = Array.from({ length: input.rows }, (_, n) => n);
        const got = await app.ask(LARGE_ROWS, input);
        assertEquals([got[0], got[2]], [[200, input.rows, all, true], [200, input.rows, [2, 3], true]]);
        assertEquals(got[1].slice(0, 2), [200, input.rows]);
    });
}

// blueprint-test: R11-26.vocabulary-above-16-mb-starts
live('an app whose search words are more than one document holds starts', { ...SEARCH, events: false }, async (app) => {
    const got = await app.ask(`await boot();
const rows = await coll('rm_companies');
// 200 rows with 100 words of 1 000 letters each: 20 MB.
const word = (n) => String(n).padStart(6, '0').replace(/./g, (d) => 'bcdfghjklm'[d]) + 'x'.repeat(994);
for (let r = 0; r < 200; r++) {
    const words = Array.from({ length: 100 }, (_, w) => word(r * 100 + w));
    await rows.insertOne({ id: 'c' + r, name: 'Firma', description: words.join(' '), _position: r, _words: { description: words }, _second: {}, _sort: {} });
}
await (await coll('derived_fields')).deleteMany({});
const vocabulary = await coll('rm_companies_vocabulary');
const counts = [];
for (const run of [1, 2]) {
    if (run === 2) await vocabulary.deleteMany({ _id: { $type: 'string' } });
    await (await import('./src/mongodb.ts')).upgradeReadModels();
    counts.push(await vocabulary.countDocuments({ _id: { $type: 'string' } }) >= 20_000);
}
return counts;`);
    assertEquals(got, [true, true]);
});

// blueprint-test: R11-27.third-failure-at-boot-ends-the-process
live(
    'a boot step that the store refuses ends the process at the third try',
    { ...SEARCH, events: false },
    async (app) => {
        await app.ask(`(await import('./src/mongodb.ts')).initMongoDB();
await (await db()).createCollection('derived_fields', { validator: { never: 1 } });`);
        const worker = app.start('worker');
        const code = await Promise.race([
            worker.exit,
            new Promise((resolve) => setTimeout(resolve, 120_000, 'still there')),
        ]);
        await worker.stop();
        const tries = worker.output().split('Waiting for readStore rows').length;
        assertEquals([code, tries], [1, 3], worker.output());
        assertStringIncludes(worker.output(), 'boot failed: readStore rows: ');
        assertStringIncludes(worker.output(), 'Document failed validation');
    },
);

/** Code that runs in the process of the app before its own. */
const before = (code: string) => (files: Map<string, string>): void => {
    files.set('src/planted.ts', code);
    files.set('src/main.ts', "import './planted.ts';\n" + files.get('src/main.ts')!);
};

// blueprint-test: R11-27.outage-at-any-step-is-waited-out
live('an outage while the start positions are stored is waited out', {
    files: before(`import { Collection, MongoNetworkError } from 'mongodb';
let left = 3;
const proto = Collection.prototype as any;
for (const op of ['updateOne', 'insertOne', 'bulkWrite', 'findOneAndUpdate', 'replaceOne', 'updateMany', 'insertMany']) {
    const real = proto[op];
    proto[op] = function (...args: unknown[]) {
        if (this.collectionName === 'subscriptions' && left-- > 0) return Promise.reject(new MongoNetworkError('planted'));
        return real.apply(this, args);
    };
}
`),
}, async (app) => {
    const worker = app.start('worker');
    try {
        const running = await app.ask(`import * as store from './src/eventstore/store.ts';
store.connect();
(await import('./src/mongodb.ts')).initMongoDB();
return await until(async () => {
    const { code, answer } = await ops('status');
    return code === 0 && answer.subscriptions.length > 0 && answer.subscriptions.every((s) => s.state === 'running') && (await (await subscriptionDocsOf()).countDocuments({})) >= answer.subscriptions.length;
});`.replace('(await subscriptionDocsOf())', "(await coll('subscriptions'))"));
        assertEquals(running, true, worker.output());
        assertStringIncludes(worker.output(), 'Waiting for subscriptions');
    } finally {
        await worker.stop();
    }
});

// blueprint-test: R11-28.worker-beats-during-the-upgrade
live('the worker beats while it upgrades the rows', {
    ...SEARCH,
    files: (files) => {
        const main = files.get('src/main.ts')!;
        const held = main.replace(
            "atBoot('readStore rows', upgradeReadModels)",
            `atBoot('readStore rows', async () => {
        while (!await Deno.stat('release').then(() => true, () => false)) await new Promise((r) => setTimeout(r, 50));
        await upgradeReadModels();
    })`,
        );
        assert(held !== main);
        files.set('src/main.ts', held);
    },
}, async (app) => {
    const worker = app.start('worker');
    try {
        const got = await app.ask(`import * as store from './src/eventstore/store.ts';
store.connect();
(await import('./src/mongodb.ts')).initMongoDB();
const beats = await coll('heartbeats');
const at = async () => (await beats.findOne({ _id: 'worker' }))?.at.getTime() ?? 0;
const first = await until(at);
const next = (than) => until(async () => { const now = await at(); return now > than && now; });
const third = await next(await next(first));
const alive = await ops('status', '--alive');
const handled = await (await coll('subscriptions')).countDocuments({ cursor: { $gt: 0 } });
Deno.writeTextFileSync('release', '');
const running = await until(async () => { const { answer } = await ops('status'); return answer.subscriptions.length > 0 && answer.subscriptions.every((s) => s.state === 'running'); });
return { beats: third > first, alive: alive.code, handled, running };`);
        assertEquals(got, { beats: true, alive: 0, handled: 0, running: true }, worker.output());
    } finally {
        await worker.stop();
    }
});

// blueprint-test: R11-28.silent-worker-is-degraded
live('/health names a worker that has not been heard of for 60 s', { ...SEARCH, events: false }, async (app) => {
    const got = await app.ask(`await boot();
await started();
const beats = await coll('heartbeats');
const shown = async (age) => {
    if (age !== null) await beats.updateOne({ _id: 'worker' }, { $set: { at: new Date(Date.now() - age) } }, { upsert: true });
    const { status, body } = await get('/health');
    const at = (await beats.findOne({ _id: 'worker' }))?.at.toISOString();
    return [status, body.status.worker, body.status.subscriptions, body.degraded.map((d) => ({ ...d, since: d.since === at }))];
};
const out = [await shown(null), await shown(50_000), await shown(70_000)];
const ops1 = await ops('status');
return { out, ops: [ops1.code, ops1.answer.status.worker] };`);
    assertEquals(got, {
        out: [
            [200, 'OK', 'OK', []],
            [200, 'OK', 'OK', []],
            [200, 'DEGRADED', 'OK', [{ id: 'worker', since: true, error: 'no heartbeat for 60 s' }]],
        ],
        ops: [1, 'DEGRADED'],
    });
});

// blueprint-test: R11-28.worker-beats-in-the-read-store
live('the worker writes its heartbeat every 10 s', SEARCH, async (app) => {
    const worker = app.start('worker');
    try {
        const ages: number[] = await app.ask(`(await import('./src/mongodb.ts')).initMongoDB();
const beats = await coll('heartbeats');
const at = async () => (await beats.findOne({ _id: 'worker' }))?.at.getTime() ?? 0;
const first = await until(at, 60_000);
const second = await until(async () => { const now = await at(); return now > first && now; });
return [second - first];`);
        assert(ages[0] > 8_000 && ages[0] < 30_000, String(ages));
    } finally {
        await worker.stop();
    }
});

if (FULL) {
    // blueprint-test: R11-29.worker-that-stands-still-ends-itself
    live('a worker whose loop stands still ends itself', {
        ...SEARCH,
        files: (files) => {
            const main = files.get('src/main.ts')!;
            files.set(
                'src/main.ts',
                main + "\nsetTimeout(() => {\n    console.error('it stands');\n    for (;;);\n}, 3_000);\n",
            );
        },
    }, async (app) => {
        const worker = app.start('worker');
        assert(await until(() => worker.output().includes('it stands'), 60_000), worker.output());
        const from = performance.now();
        const code = await Promise.race([worker.exit, new Promise((r) => setTimeout(r, 120_000, 'still there'))]);
        const took = performance.now() - from;
        await worker.stop();
        assert(typeof code === 'number' && code !== 0 && took > 25_000 && took < 90_000, `${code} after ${took} ms`);
        assertStringIncludes(worker.output(), 'stands still for 30 s');
    });
}

// blueprint-test: R11-30.part-that-cannot-serve-ends-the-process
live('an api that cannot listen ends with exit 1', { ...SEARCH, events: false }, async (app) => {
    await app.ask('await boot(); await started();');
    const taken = Deno.listen({ hostname: '0.0.0.0', port: 0 });
    try {
        for (const workers of ['0', '2']) {
            const api = app.start('api', {
                HTTP_PORT: String((taken.addr as Deno.NetAddr).port),
                HTTP_WORKERS: workers,
            });
            const code = await Promise.race([api.exit, new Promise((r) => setTimeout(r, 120_000, 'still there'))]);
            await api.stop();
            assertEquals(code, 1, `${workers} workers: ${api.output()}`);
        }
    } finally {
        taken.close();
    }
});

// blueprint-test: R11-31.lost-read-store-answers-503-in-5-s
// blueprint-test: R11-33.answers-name-no-host
live('without its read store a query answers 503 after 5 s, and nothing about the store', SEARCH, async (app) => {
    const got = await app.ask(`import { Proxy } from './proxy.ts';
const proxy = await Proxy.before(Deno.env.get('MONGO_URL'));
Deno.env.set('MONGO_URL', proxy.url);
await boot();
await started();
const before = (await get('/listing/find-companies')).status;
proxy.sever();
const timed = async (path) => { const from = performance.now(); const { status, body } = await get(path); return [status, body, performance.now() - from]; };
await timed('/listing/find-companies');
const query = await timed('/listing/find-companies');
const subscriptions = await timed('/health/subscriptions');
const health = await get('/health');
return { before, query, subscriptions, health: [health.status, health.body.status.readStore, health.body.status.worker], logged: logs.filter((l) => /127\\.0\\.0\\.1:\\d+/.test(l.message + String(l.error ?? ''))).length > 0 };`);
    const [status, body, took] = got.query;
    // The driver alone waits 30 s.
    assert(took > 4_000 && took < 20_000, `${took} ms`);
    assertEquals([got.before, status, body], [200, 503, UNAVAILABLE]);
    assertEquals(got.subscriptions.slice(0, 2), [503, UNAVAILABLE]);
    assertEquals([got.health, got.logged], [[200, 'ERROR', 'ERROR'], true]);
});

// blueprint-test: R11-32.span-has-no-query
live('the span of a request has the path without the query', { ...SEARCH, events: false }, async (app) => {
    const got = await app.ask(`await boot();
await started();
await get('/listing/find-companies?q=geheim&city=Probehausen');
await get('/nothing?card=4711');
return spans().filter((s) => s.kind === 'SERVER').map((s) => [s.name, s.attributes['http.target'], s.attributes['url.path'], /geheim|4711|Probehausen/.test(JSON.stringify(s.attributes))]);`);
    assertEquals(got, ['/listing/find-companies', '/nothing'].map((path) => ['HTTP GET ' + path, path, path, false]));
});

// blueprint-test: R11-34.id-has-a-maximum
live('an id of a create from outside has 200 characters at most', EXTERNAL, async (app) => {
    const got = await app.ask(`import { getRouter } from '@nimbus-cqrs/core';
import { LIST_COMPANY_COMMAND_TYPE } from './src/write/listing/company/core/commands/listCompany.command.ts';
await boot();
await started();
const list = async (id) => { const { status, body } = await post('/listing/list-company', { id, name: 'Firma', email: 'a@example.org' }); return [status, body]; };
const out = { most: (await list('b'.repeat(200)))[0], long: await list('a'.repeat(201)), both: await list('/'.repeat(201)) };
// A reaction passes on an id from before the limit.
await getRouter('commandRouter').route({ specversion: '1.0', id: 'x', time: new Date().toISOString(), type: LIST_COMPANY_COMMAND_TYPE, source: 'https://it', correlationid: 'c', data: { id: 'c'.repeat(300), name: 'Firma', email: 'a@example.org' } });
return { ...out, stored: (await events()).map((e) => e.data.id.length) };`);
    assertEquals(got, {
        most: 200,
        long: [400, refused('The id may have at most 200 characters', 'INVALID_ID')],
        both: [400, refused('The id may only hold ASCII letters, digits, underscore and hyphen', 'INVALID_ID')],
        stored: [200, 300],
    });
});

// blueprint-test: R11-34.longer-id-of-before-still-works
live('an aggregate with a longer id can still be changed', {}, async (app) => {
    const got = await app.ask(`await boot();
await started();
const id = 'o'.repeat(300);
await append('library.fine.fine-charged', '/fine/' + id, { id, loanId: 'l1', readerId: 'r1', amount: 200 });
const { status, body } = await post('/fines/pay-fine', { id, paidOn: '2026-01-01' });
return [status, body, (await events()).map((e) => [e.type, e.subject.length])];`);
    assertEquals(
        [got[0], got[2]],
        [200, [['library.fine.fine-charged', 306], ['library.fine.fine-paid', 306]]],
        String(got[1]),
    );
});

// blueprint-test: R11-37.correlation-header-counts-when-it-is-plain
live('a correlation header counts with 1 to 200 visible ASCII characters', EXTERNAL, async (app) => {
    const got = await app.ask(`await boot();
await started();
const sent = async (id, headers) => {
    const answer = await post('/listing/list-company', { id, name: 'Firma', email: 'a@example.org' }, headers);
    const given = answer.headers.get('x-correlation-id');
    const stored = (await events()).findLast((e) => e.data.id === id).correlation;
    return given !== stored ? 'differs' : /^[0-9A-HJKMNP-TV-Z]{26}$/.test(given) ? 'minted' : given;
};
return [
    await sent('a', { 'x-correlation-id': 'c'.repeat(200) }),
    await sent('b', { 'x-correlation-id': 'c'.repeat(201) }),
    await sent('c', { 'x-correlation-id': '', 'x-request-id': 'second' }),
    await sent('d', { 'x-correlation-id': 'two words', 'request-id': 'third' }),
    await sent('e', { 'x-correlation-id': 'caf\\u00e9' }),
    await sent('f', {}),
];`);
    assertEquals(got, ['c'.repeat(200), 'minted', 'second', 'third', 'minted', 'minted']);
});
