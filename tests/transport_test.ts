import { assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { runEmitted, runEmittedRaw } from './emittedApp.ts';
import { checkDrivers, runDriver } from './liveStores.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';

// The emitted event store module against a stand-in store that breaks its connections on purpose.

let library: Promise<Map<string, string>> | null = null;
const libraryFiles = () =>
    library ??= (async () => {
        const dir = new URL('../examples/library/model', import.meta.url).pathname;
        const model = createModel(await loadDirectory(dir));
        model.wiring = await loadWiring(dir, null);
        return new NimbusEventSourcingDbAdapter().generate(model, { appName: 'library' }).files();
    })();

// Each feed request takes the next step of the plan: drop (close before the answer is complete), cut (one event, then the
// chunked body breaks off), eof (one event, then a body without length ends mid-line), garbage (no HTTP at all),
// ok (every event, then the stream stays open).
const feed = (plan: string[]) =>
    `import { ensure, load } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const enc = new TextEncoder();
const dec = new TextDecoder();
const tls = Deno.env.get('W_TLS_CERT');
const listener = tls === undefined
    ? Deno.listen({ hostname: '127.0.0.1', port: 0 })
    : Deno.listenTls({ hostname: '127.0.0.1', port: 0, cert: tls, key: Deno.env.get('W_TLS_KEY')! });
Deno.env.set('ESDB_URL', (tls === undefined ? 'http' : 'https') + '://127.0.0.1:' + (listener.addr as Deno.NetAddr).port);
Deno.env.set('ESDB_API_TOKEN', 'stand-in');
const stored = ['1', '2', '3'].map((id) => ({
    specversion: '1.0', id, time: new Date().toISOString(), source: 'https://it', subject: '/row/' + id, type: 't.a',
    datacontenttype: 'application/json', data: {}, hash: 'h', predecessorhash: 'p',
}));
const plan = ${JSON.stringify(plan)};
let requests = 0;
const request = async (conn: Deno.Conn) => {
    const buf = new Uint8Array(65536);
    let text = '';
    for (;;) {
        const n = await conn.read(buf);
        if (n === null) return null;
        text += dec.decode(buf.subarray(0, n));
        const end = text.indexOf('\\r\\n\\r\\n');
        if (end < 0) continue;
        const length = Number(/content-length: *(\\d+)/i.exec(text)?.[1] ?? 0);
        if (text.length - end - 4 < length) continue;
        return { path: text.split(' ')[1], body: JSON.parse(text.slice(end + 4, end + 4 + length) || '{}') };
    }
};
const line = (event: unknown) => JSON.stringify({ type: 'event', data: event }) + '\\n';
const chunk = (text: string) => enc.encode(enc.encode(text).length.toString(16) + '\\r\\n' + text + '\\r\\n');
const serve = async (conn: Deno.Conn) => {
    const req = await request(conn);
    if (req === null) return conn.close();
    if (req.path !== '/api/v2/data/observe-events') {
        // A read of the head, or of the event at one position.
        const read = req.path === '/api/v2/data/read-events'
            ? line(stored[Number(req.body.options.lowerBound?.id ?? stored.length) - 1]) + '{"type":"end","data":{}}\\n'
            : '';
        await conn.write(enc.encode('HTTP/1.1 200 OK\\r\\ncontent-length: ' + read.length + '\\r\\nconnection: close\\r\\n\\r\\n' + read));
        return conn.close();
    }
    const after = Number(req.body.options?.lowerBound?.id ?? 0);
    const pending = stored.filter((e) => Number(e.id) > after);
    const first = pending.length > 0 ? line(pending[0]) : '';
    const step = plan[requests++] ?? 'ok';
    if (step === 'drop') {
        // Half a status line, then the connection goes: the request fails before any answer.
        await conn.write(enc.encode('HTTP/1.1 2'));
        return conn.close();
    }
    if (step === 'garbage') {
        await conn.write(enc.encode('NOT HTTP AT ALL\\r\\n\\r\\n'));
        return conn.close();
    }
    if (step === 'eof') {
        await conn.write(enc.encode('HTTP/1.1 200 OK\\r\\nconnection: close\\r\\n\\r\\n' + first + '{"type":"ev'));
        return conn.close();
    }
    await conn.write(enc.encode('HTTP/1.1 200 OK\\r\\ntransfer-encoding: chunked\\r\\n\\r\\n'));
    if (step === 'cut') {
        await conn.write(chunk(first + '{"type":"ev'));
        await sleep(20);
        return conn.close();
    }
    // An empty chunk would end the body.
    if (pending.length > 0) await conn.write(chunk(pending.map(line).join('')));
    for (;;) {
        await sleep(500);
        await conn.write(chunk(JSON.stringify({ type: 'heartbeat', data: {} }) + '\\n'));
    }
};
(async () => {
    for await (const conn of listener) serve(conn).catch(() => {});
})();
await ensure([{ id: 'rows_1', start: 'beginning' }], () => Promise.resolve(null));
const applied: string[] = [];
const handle = (e: { id: string }) => {
    applied.push(e.id);
    return Promise.resolve();
};
void run({ id: 'rows_1', start: 'beginning', subject: '/row', types: ['t.a'], key: (e: { subject: string }) => e.subject, handle });
let maxAttempts = 0;
const seen = new Set<string>();
const end = Date.now() + 60_000;
for (;;) {
    const status = (await statuses(['rows_1']))[0];
    maxAttempts = Math.max(maxAttempts, status.attempts);
    seen.add(status.state);
    if (status.state === 'halted' || ((await load('rows_1')) === 3 && status.state === 'running') || Date.now() > end) break;
    await sleep(20);
}
const status = (await statuses(['rows_1']))[0];
console.log(JSON.stringify({
    applied: [...new Set(applied)].sort(), requests, cursor: await load('rows_1'), state: status.state,
    attempts: status.attempts, maxAttempts, retried: seen.has('retrying'),
}));
Deno.exit(0);
`;

const runPlan = async (plan: string[]) => runEmitted(await libraryFiles(), feed(plan));

const openssl = async (cwd: string, ...args: string[]) => {
    const out = await new Deno.Command('openssl', { args, cwd, stderr: 'piped' }).output();
    if (!out.success) throw new Error(`openssl ${args[0]}: ${new TextDecoder().decode(out.stderr)}`);
};

/** A throwaway CA and a 127.0.0.1 certificate it signed, made per run so no key is kept in the repo. */
const testTls = async (dir: string) => {
    await openssl(
        dir,
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=test ca',
        '-keyout',
        'ca.key',
        '-out',
        'ca.pem',
    );
    await openssl(
        dir,
        'req',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-subj',
        '/CN=127.0.0.1',
        '-keyout',
        'key.pem',
        '-out',
        'cert.csr',
    );
    await Deno.writeTextFile(
        dir + '/ext.cnf',
        'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n',
    );
    await openssl(
        dir,
        'x509',
        '-req',
        '-in',
        'cert.csr',
        '-CA',
        'ca.pem',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-days',
        '1',
        '-extfile',
        'ext.cnf',
        '-out',
        'cert.pem',
    );
    return { cert: await Deno.readTextFile(dir + '/cert.pem'), key: await Deno.readTextFile(dir + '/key.pem') };
};

/** The plan over TLS; `trusted` false leaves the CA out, so every handshake fails on the certificate. */
const runTlsPlan = async (plan: string[], trusted: boolean) => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-tls-' });
    try {
        const { cert, key } = await testTls(dir);
        const out = await runEmittedRaw(await libraryFiles(), feed(plan), {}, [], {
            W_TLS_CERT: cert,
            W_TLS_KEY: key,
            ...(trusted ? { DENO_CERT: dir + '/ca.pem' } : {}),
        });
        if (out.code !== 0) throw new Error(out.stderr);
        return JSON.parse(out.stdout.split('\n').at(-1)!);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

// Catches a transport failure of the feed counted against the read cursor: three of them halted the subscription.
const TRANSPORT_PLANS: [string, string[]][] = [
    // The HTTP client sends a request that failed before its answer once more by itself, so a drop takes two.
    ['a dropped request, then a body cut off twice', ['drop', 'drop', 'cut', 'cut']],
    ['a body that ends mid-line, twice', ['eof', 'eof']],
];
for (const [name, plan] of TRANSPORT_PLANS) {
    // blueprint-test: R6-7.feed-transport-failure-is-transient
    Deno.test(`R6-7.feed-transport-failure-is-transient: ${name}, then the feed runs uncounted`, async () => {
        const answer = await runPlan(plan);
        assertEquals(answer, {
            applied: ['1', '2', '3'],
            requests: plan.length + 1,
            cursor: 3,
            state: 'running',
            attempts: 0,
            maxAttempts: 0,
            retried: true,
        });
    });
}

// Catches a peer that closes an established TLS connection read as a TLS failure: it is the transport, an outage.
// blueprint-test: R6-7.tls-peer-close-is-transient
Deno.test('R6-7.tls-peer-close-is-transient: nimbus, a dropped request and a body cut off twice', async () => {
    const plan = ['drop', 'drop', 'cut', 'cut'];
    const answer = await runTlsPlan(plan, true);
    assertEquals(answer, {
        applied: ['1', '2', '3'],
        requests: plan.length + 1,
        cursor: 3,
        state: 'running',
        attempts: 0,
        maxAttempts: 0,
        retried: true,
    });
});

// Catches a failed TLS handshake read as an outage: a certificate the client does not trust must count.
// blueprint-test: R6-7.feed-protocol-violation-counts
Deno.test('R6-7.feed-protocol-violation-counts: a TLS handshake on an untrusted certificate halts at 3', async () => {
    const answer = await runTlsPlan([], false);
    assertEquals({ state: answer.state, attempts: answer.attempts, applied: answer.applied }, {
        state: 'halted',
        attempts: 3,
        applied: [],
    });
});

// Catches a protocol violation read as an outage: an answer that is no HTTP must count, and halts at 3.
// blueprint-test: R6-7.feed-protocol-violation-counts
Deno.test('R6-7.feed-protocol-violation-counts: an answer that is not HTTP halts the subscription at 3', async () => {
    const answer = await runPlan(['garbage', 'garbage', 'garbage']);
    assertEquals({ state: answer.state, attempts: answer.attempts, applied: answer.applied }, {
        state: 'halted',
        attempts: 3,
        applied: [],
    });
});

const pgUrl = Deno.env.get('ESDM_IT_POSTGRES_URL');
const mongoUrl = Deno.env.get('ESDM_IT_MONGO_URL');

// A proxy in front of PostgreSQL that breaks the feed's reads: drop closes the connection when a feed read (a Bind
// on a connection that prepared the feed query) arrives, cut sends the read on and passes half of the answer before it closes.
const PG_FEED = (faults: string[]) =>
    `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { head as storeHead, type StoreEvent, writeEvents } from './src/eventstore/store.ts';
import { initMongoDB } from './src/mongodb.ts';
import { ensure, load } from './src/shared/cursor.ts';
import { statuses } from './src/shared/registry.ts';
import { run } from './src/shared/subscription.ts';

const target = new URL(Deno.env.get('POSTGRES_URL')!);
const faults: string[] = ${JSON.stringify(faults)};
let injected = 0;
const dec = new TextDecoder();
const hasBind = (bytes: Uint8Array) => {
    for (let at = 0; at + 5 <= bytes.length;) {
        if (bytes[at] === 0x42) return true;
        at += 1 + new DataView(bytes.buffer, bytes.byteOffset + at + 1, 4).getUint32(0);
    }
    return false;
};
const cert = Deno.env.get('W_TLS_CERT');
const open = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const listener: Deno.Listener = cert === undefined
    ? open
    : Deno.listenTls({ hostname: '127.0.0.1', port: 0, cert, key: Deno.env.get('W_TLS_KEY')! });
let secured = 0;
if (cert !== undefined) {
    // PostgreSQL asks for TLS inside its own protocol: a yes, then the bytes go to the TLS listener as they are.
    void (async () => {
        for await (const conn of open) {
            void (async () => {
                await conn.read(new Uint8Array(8));
                await conn.write(new TextEncoder().encode('S'));
                const inner = await Deno.connect({ hostname: '127.0.0.1', port: (listener.addr as Deno.NetAddr).port });
                secured++;
                await Promise.all([
                    conn.readable.pipeTo(inner.writable).catch(() => {}),
                    inner.readable.pipeTo(conn.writable).catch(() => {}),
                ]);
            })().catch(() => {});
        }
    })();
}
(async () => {
    for await (const conn of listener) {
        const upstream = await Deno.connect({ hostname: target.hostname, port: Number(target.port || 5432) });
        const close = () => {
            try { conn.close(); } catch { /* closed */ }
            try { upstream.close(); } catch { /* closed */ }
        };
        let cutting = false;
        let feedConn = false;
        (async () => {
            const buf = new Uint8Array(65536);
            let first = true;
            for (;;) {
                const n = await conn.read(buf).catch(() => null);
                if (n === null) return close();
                const bytes = buf.slice(0, n);
                // Only the feed's own read: the driver's type lookup on a new connection binds too.
                feedConn ||= dec.decode(bytes).includes('ids AS MATERIALIZED');
                if (!first && feedConn && hasBind(bytes) && injected < faults.length) {
                    const fault = faults[injected++];
                    if (fault === 'drop') return close();
                    cutting = true;
                }
                first = false;
                await upstream.write(bytes).catch(close);
            }
        })();
        (async () => {
            const buf = new Uint8Array(65536);
            for (;;) {
                const n = await upstream.read(buf).catch(() => null);
                if (n === null) return close();
                if (cutting) {
                    await conn.write(buf.slice(0, Math.max(1, n >> 1))).catch(() => {});
                    return close();
                }
                await conn.write(buf.slice(0, n)).catch(close);
            }
        })();
    }
})();
const proxied = new URL(target.href);
proxied.hostname = '127.0.0.1';
proxied.port = String((open.addr as Deno.NetAddr).port);
if (cert !== undefined) proxied.searchParams.set('sslmode', 'verify-full');

setupEventStore(target.href);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
for (let i = 1; i <= 3; i++) {
    await writeEvents([{
        specversion: '1.0', id: crypto.randomUUID(), correlationid: crypto.randomUUID(), time: new Date().toISOString(),
        source: 'it', type: 'it.tick', subject: '/it/s' + i, data: {},
    } as never]);
}
initMongoDB();
await (await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!)).dropDatabase();
await ensure([{ id: 'it_1', start: 'beginning' }], storeHead);
setupEventStore(proxied.href);
const applied = new Set<string>();
void run({
    id: 'it_1', start: 'beginning', subject: '/', types: ['it.tick'],
    key: (e: StoreEvent) => e.subject,
    handle: (e: StoreEvent) => { applied.add(e.subject); return Promise.resolve(); },
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let maxAttempts = 0;
const seen = new Set<string>();
const end = Date.now() + 60_000;
for (;;) {
    const s = (await statuses(['it_1']))[0];
    maxAttempts = Math.max(maxAttempts, s.attempts);
    seen.add(s.state);
    if (s.state === 'halted' || ((await load('it_1')) === 3 && s.state === 'running' && injected === faults.length)) break;
    if (Date.now() > end) break;
    await sleep(20);
}
const s = (await statuses(['it_1']))[0];
console.log(JSON.stringify({
    applied: applied.size, injected, cursor: await load('it_1'), state: s.state, attempts: s.attempts, maxAttempts,
    retried: seen.has('retrying'), error: s.error ?? null, secured: secured > 0,
}));
Deno.exit(0);
`;

let pgLibrary: Promise<Map<string, string>> | null = null;
const pgFiles = () =>
    pgLibrary ??= (async () => {
        const dir = new URL('../examples/library/model', import.meta.url).pathname;
        return new NimbusPostgresAdapter().generate(createModel(await loadDirectory(dir)), { appName: 'it' }).files();
    })();

const pgFeed = async (env: Record<string, string>, secured: boolean) => {
    const { line, result } = await runDriver(await pgFiles(), PG_FEED(['drop', 'cut', 'cut']), {
        POSTGRES_URL: pgUrl!,
        MONGO_URL: mongoUrl!,
        MONGO_DB: 'esdm_it_transport',
        ...env,
    });
    assertEquals(
        { ...result, error: undefined },
        {
            applied: 3,
            injected: 3,
            cursor: 3,
            state: 'running',
            attempts: 0,
            maxAttempts: 0,
            retried: true,
            error: undefined,
            secured,
        },
        line,
    );
};

// Catches a lost PostgreSQL connection counted against the read cursor instead of retried as an outage.
// blueprint-test: R6-7.feed-transport-failure-is-transient
Deno.test({
    name: 'R6-7.feed-transport-failure-is-transient: nimbus-postgres, a dropped read and a cut answer twice',
    ignore: pgUrl === undefined || mongoUrl === undefined,
    fn: () => pgFeed({}, false),
});

// blueprint-test: R6-7.tls-peer-close-is-transient
Deno.test({
    name: 'R6-7.tls-peer-close-is-transient: nimbus-postgres, a dropped read and a cut answer twice',
    ignore: pgUrl === undefined || mongoUrl === undefined,
    fn: async () => {
        const dir = await Deno.makeTempDir({ prefix: 'esdm-tls-' });
        try {
            const { cert, key } = await testTls(dir);
            await pgFeed({ W_TLS_CERT: cert, W_TLS_KEY: key, DENO_CERT: dir + '/ca.pem' }, true);
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    },
});

Deno.test('R6-7 live drivers type-check against the generated app', async () => {
    await checkDrivers(await pgFiles(), { PG_FEED: PG_FEED([]) });
});
