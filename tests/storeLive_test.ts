import { assert, assertEquals } from '@std/assert';
import type { Json } from './family.ts';
import { live, type Options, STORE_CALLS, withApp } from './live.ts';
import { FULL } from './stores.ts';

// The event store module of a generated app: errors, silence, locks and shared transactions.

const PG: Options = { targets: ['nimbus-postgres'] };
const ESDB: Options = { targets: ['nimbus-esdb'] };
const NO_EVENTS: Options = { ...ESDB, events: false };

const JUDGE = `import { classify, isMisconfigured } from './src/shared/failure.ts';
const judge = async (call) => {
    const from = performance.now();
    try { await call(); return ['passes', performance.now() - from]; }
    catch (error) { return [isMisconfigured(error) ? 'misconfigured' : classify(error), performance.now() - from, error.kind ?? null, String(error)]; }
};
const serve = async (answer) => { const server = await standIn(answer); Deno.env.set('ESDB_URL', server.url); store.connect(); return server; };
const store = await import('./src/eventstore/store.ts');
`;

// blueprint-test: R3-9.probe-knows-the-store-by-its-token-answer
live('the probe knows the store by its answer to the token', NO_EVENTS, async (app) => {
    const got = await app.ask(`${JUDGE}
const answers = [
    (wire) => wire.send(200, 'ok'),
    (wire) => wire.send(200, { type: 'something.else' }, { server: 'EventSourcingDB/1.3.0' }),
    (wire) => wire.send(200, VERIFIED),
    (wire) => wire.send(401, 'unauthorized'),
    (wire) => wire.open(),
];
let next = 0;
const server = await serve((_, wire) => answers[next](wire));
const seen = [];
for (; next < answers.length; next++) seen.push(await judge(store.probe));
return { seen: seen.map((s) => s[0]), late: seen[4][1], paths: [...new Set(server.asked.map((a) => a.method + ' ' + a.path))] };`);
    assertEquals(got.seen, ['misconfigured', 'misconfigured', 'passes', 'misconfigured', 'transient']);
    assert(got.late >= 9_900 && got.late < 19_000, String(got.late));
    assertEquals(got.paths, ['POST /api/v2/system/verify-token']);
});

// blueprint-test: R3-9.answers-are-classified-by-status-and-body
live('an answer is classified by its status and its body', NO_EVENTS, async (app) => {
    const got = await app.ask(`${JUDGE}
const cut = JSON.stringify({ type: 'event', data: { id: '1' } }) + '\\n';
const answers = [[200, refusedWith('precondition-violated')], [200, refusedWith('event-schema-violated')], [200, refusedWith('capacity-exceeded')],
    [200, cut], [401, 'unauthorized'], [429, 'slow down'],
    [503, 'away', { server: 'EventSourcingDB/1.3.0' }], [503, 'away'], [400, 'bad request']];
let next = 0;
await serve((_, wire) => wire.send(...answers[next]));
const seen = [];
for (; next < answers.length; next++) { const [kind, , failure] = await judge(() => append('test.row.a', '/row/1')); seen.push([kind, failure]); }
return seen;`);
    assertEquals(got, [
        ['transient', 'conflict'],
        ['fatal', 'refused'],
        ['misconfigured', 'misconfigured'],
        ['transient', 'unreachable'],
        ['misconfigured', 'misconfigured'],
        ['transient', 'unreachable'],
        ['transient', 'unreachable'],
        ['transient', 'unreachable'],
        ['fatal', 'refused'],
    ]);
});

// blueprint-test: R14-1.answer-without-its-end-is-cut-off
live('an answer without its end item was cut off, with an error item it failed', NO_EVENTS, async (app) => {
    const got = await app.ask(`${JUDGE}
const event = JSON.stringify({ type: 'event', data: { id: '1' } }) + '\\n';
const row = JSON.stringify({ type: 'row', data: { value: {} } }) + '\\n';
let body = '';
await serve((_, wire) => wire.send(200, body));
const all = async (items) => { for await (const _ of items); };
const calls = [() => all(store.load('/row/1')), () => store.hashAt(1), () => all(store.query('q')), () => store.head()];
const seen = [];
for (body of ['', event, row, event + refusedWith('store-failed'), refusedWith('query-malformed'), event + finished()]) {
    seen.push((await Promise.all(calls.map(judge))).map(([kind]) => kind));
}
body = event;
seen.push([(await judge(() => append('test.row.a', '/row/1')))[0]]);
return seen;`);
    // The newest event is known with the first item, so the head needs no end after it.
    assertEquals(got, [
        ['transient', 'transient', 'transient', 'transient'],
        ['transient', 'transient', 'transient', 'passes'],
        ['transient', 'transient', 'transient', 'transient'],
        ['transient', 'transient', 'transient', 'passes'],
        ['fatal', 'fatal', 'fatal', 'fatal'],
        ['passes', 'passes', 'passes', 'passes'],
        ['transient'],
    ]);
});

// blueprint-test: R3-9.probe-passes-on-the-real-store
live('the probe passes on the real store with the right token only', ESDB, async (app) => {
    const ask = (env: Record<string, string>) =>
        app.ask(
            `${JUDGE}
store.connect();
return (await judge(store.probe))[0];`,
            null,
            env,
        );
    assertEquals([await ask({}), await ask({ ESDB_API_TOKEN: 'not-the-token' })], ['passes', 'misconfigured']);
});

// blueprint-test: R3-9.ping-is-never-called
live('neither the boot nor /health calls a ping or the API v1', {
    ...NO_EVENTS,
    example: '0008-query-parameters',
}, async (app) => {
    const got = await app.ask(`
const server = await standIn(async ({ path }, wire) => {
    if (path === '/api/v2/system/verify-token') return await wire.send(200, VERIFIED);
    return await wire.send(200, finished());
});
Deno.env.set('ESDB_URL', server.url);
await boot();
await started();
const atBoot = server.asked.length;
const { status, body } = await get('/health');
return { status, stores: body.status.eventStore ?? Object.values(body.status)[0], atBoot: atBoot > 0, atHealth: server.asked.length > atBoot, stray: server.asked.some((a) => a.path.endsWith('/ping') || a.path.startsWith('/api/v1')) };`);
    assertEquals(got, { status: 200, stores: 'OK', atBoot: true, atHealth: true, stray: false });
});

// blueprint-test: R3-1.other-store-errors-stay-errors
live('a store error on a mutate is never an unknown id', { ...NO_EVENTS, example: 'orders' }, async (app) => {
    const got = await app.ask(`
const answers = [(wire) => wire.send(400, 'invalid event type'), (wire) => wire.send(500, 'broken'), (wire) => wire.reset()];
let next = null;
const server = await standIn(async ({ path }, wire) => {
    if (next !== null) return answers[next](wire);
    return path === '/api/v2/system/verify-token' ? await wire.send(200, VERIFIED) : await wire.send(200, finished());
});
Deno.env.set('ESDB_URL', server.url);
await boot();
await started();
const seen = [];
for (next = 0; next < 3; next++) {
    const { status, body } = await post('/orders/pay-order', { id: 'x1', paidAmount: 5 });
    seen.push([status, body.error, body.details.errorCode]);
}
return seen;`);
    const away = [503, 'SERVICE_UNAVAILABLE', 'STORE_UNAVAILABLE'];
    assertEquals(got, [[500, 'INTERNAL_SERVER_ERROR', 'INTERNAL_SERVER_ERROR'], away, away]);
});

const SCHEMAS = `
await boot();
await started();
const register = async (type) => {
    const response = await fetch(Deno.env.get('ESDB_URL') + '/api/v2/data/register-event-schema', { method: 'POST',
        headers: { authorization: 'Bearer ' + Deno.env.get('ESDB_API_TOKEN'), 'content-type': 'application/json' }, body: JSON.stringify({ type, schema: { type: 'object', properties: { payload: { type: 'object', properties: { grade: { type: 'string' } }, required: ['grade'] } }, required: ['payload'] } }) });
    const answer = await response.text();
    if (!response.ok || answer.includes('"type":"error"') || !answer.includes('"type":"end"')) throw new Error(response.status + ' ' + answer);
};
let appends = [];
onStore({ append: (events) => { appends.push(events[0].type); } });
recordPauses();
`;

// blueprint-test: P1002-14.schema-conflict-of-a-reaction-counts
live('a schema conflict of a reaction counts and halts at three', { ...ESDB, files: STORE_CALLS }, async (app) => {
    const got = await app.ask(`${SCHEMAS}
await register('library.fine.fine-charged');
await register('library.copy.copy-added');
const pm = await loanWatch();
await pm.put(base({ outbox: [CHARGE] }));
for (let i = 0; i < 6; i++) { await pm.tick(); await pm.idle(); advance(60_000); }
const instance = await until(async () => { const d = await pm.doc(); return d.halted ? d : null; });
const charged = appends.filter((t) => t === 'library.fine.fine-charged').length;
await feed('policy_stock_first_copy_1');
await append('library.title.title-cataloged', '/title/t1', { id: 't1', title: 'T', authors: 'A', isbn: 'i', year: 2020, subjects: ['S'], genre: 'g', branch: 'b', lat: 1, lng: 2, inventoryNumber: 'n', shelfMark: 's' });
await untilState('halted', 'policy_stock_first_copy_1');
const s = await status('policy_stock_first_copy_1');
return { charged, pm: [instance?.halted.attempts, /schema/.test(instance?.halted.error)], added: appends.filter((t) => t === 'library.copy.copy-added').length, policy: [s.state, s.attempts, /schema/.test(s.error)] };`);
    assertEquals(got, { charged: 3, pm: [3, true], added: 3, policy: ['halted', 3, true] });
});

// blueprint-test: P1002-14.schema-conflict-is-not-a-lost-race
live('a schema conflict of a command is one append and a 500', { ...ESDB, files: STORE_CALLS }, async (app) => {
    const got = await app.ask(`${SCHEMAS}
await register('library.fine.fine-charged');
const { status, body } = await post('/fines/charge-fine', { id: 'f1', loanId: 'l1', readerId: 'r1', amount: 200 });
return { status, error: body.error, appends };`);
    assertEquals(got, { status: 500, error: 'INTERNAL_SERVER_ERROR', appends: ['library.fine.fine-charged'] });
});

// blueprint-test: S4.silent-eventsourcingdb-ends-the-call
live('a silent EventSourcingDB ends every call after ten seconds', NO_EVENTS, async (app) => {
    const got = await app.ask(`${JUDGE}
await serve((_, wire) => wire.hold());
const first = async (items) => { for await (const _ of items) return; };
const calls = {
    load: () => first(store.load('/row/1')), append: () => append('test.row.a', '/row/1'), query: () => first(store.query('FROM e IN events PROJECT INTO e')),
    head: store.head, recent: () => store.recent(50), probe: store.probe, feed: () => first(store.observe(null, { subject: '/', types: ['test.row.a'] }, new AbortController().signal)),
};
const seen = await Promise.all(Object.entries(calls).map(async ([name, call]) => { const [kind, ms] = await judge(call); return [name, kind, ms >= 9_900 && ms < 19_000]; }));
return seen;`);
    assertEquals(
        got,
        ['load', 'append', 'query', 'head', 'recent', 'probe', 'feed'].map((n) => [n, 'transient', true]),
    );
});

// blueprint-test: S4.silent-eventsourcingdb-ends-the-call
// blueprint-test: R14-1.write-ends-in-time-with-heartbeats
live('heartbeats are no refusal of a write and do not keep it open', NO_EVENTS, async (app) => {
    const got = await app.ask(`${JUDGE}
let slow = true;
await serve(async (_, wire) => {
    await wire.open();
    for (let n = 0; slow ? n < 30 : n < 2; n++) { await wire.line({ type: 'heartbeat', data: {} }); await wait(500); }
    await wire.line({ type: 'event', data: {} });
    await wire.line({ type: 'end', data: {} });
    await wire.last();
});
const open = await judge(() => append('test.row.a', '/row/1'));
slow = false;
return { open: open.slice(0, 2), passes: (await judge(() => append('test.row.a', '/row/1')))[0] };`);
    assertEquals([got.open[0], got.passes], ['transient', 'passes']);
    assert(got.open[1] >= 9_900 && got.open[1] < 14_000, String(got.open[1]));
});

// blueprint-test: R14-1.dropped-write-is-sent-once
live('a write whose answer is lost is sent once, a read only as a read', ESDB, async (app) => {
    const got = await app.ask(`import { Proxy as Broken } from './proxy.ts';
${JUDGE}
const proxy = await Broken.before(Deno.env.get('ESDB_URL'));
Deno.env.set('ESDB_URL', proxy.url);
await boot();
let sent = '';
proxy.seen = (from, chunk) => { if (from === 'client') sent += chunk; };
const seen = [];
// On a connection that was used before, then on a new one.
for (const how of ['reset', 'close']) {
    for (const warm of [true, false]) {
        if (warm) await append('test.row.warm', '/warm/1'); else { proxy.cut(); await wait(100); }
        sent = '';
        proxy.arm('HTTP/1.1 200', how, 1, 'store');
        const [kind] = await judge(() => append('test.row.a', '/row/1'));
        seen.push([kind, sent.split('POST /api/v2/data/write-events').length - 1]);
    }
}
sent = '';
proxy.arm('HTTP/1.1 200', 'reset', 2, 'store');
const [read] = await judge(store.head);
proxy.disarm();
return { seen, read, methods: [...new Set(sent.match(/[A-Z]+ (?=\\/api\\/)/g))], stored: (await events('test.row.a')).length };`);
    assertEquals(got, {
        seen: Array(4).fill(['transient', 1]),
        read: 'transient',
        methods: ['QUERY '],
        stored: 4,
    });
});

live('a good and a refused write leave the connection for the next one', ESDB, async (app) => {
    const got = await app.ask(`import { Proxy as Broken } from './proxy.ts';
${JUDGE}
const proxy = await Broken.before(Deno.env.get('ESDB_URL'));
Deno.env.set('ESDB_URL', proxy.url);
await boot();
const before = proxy.taken;
const ends = {};
for (let n = 0; n < 200; n++) {
    const refused = n % 2 === 1 ? [store.isSubjectPristine('/row/1')] : [];
    const [kind] = await judge(() => append('test.row.a', '/row/1', {}, {}, refused));
    ends[kind] = (ends[kind] ?? 0) + 1;
}
return { ends, opened: proxy.taken - before };`);
    assertEquals(got.ends, { passes: 100, transient: 100 });
    assert(got.opened <= 1, `${got.opened} new connections`);
});

// blueprint-test: S4.silent-eventsourcingdb-ends-the-call
live('a quiet feed of a real EventSourcingDB stays open on its heartbeats', ESDB, async (app) => {
    const got = await app.ask(`${JUDGE}
await boot();
let connected = 0;
let ended = null;
const feed = (async () => { for await (const item of store.observe(null, { subject: '/', types: ['test.row.a'] }, new AbortController().signal)) { if ('connected' in item) connected++; else return 'event'; } })()
    .then((r) => ended = r, (e) => ended = String(e));
await wait(25_000);
const quiet = ended;
await append('test.row.a', '/row/1');
await until(() => ended !== null);
return { connected, quiet, ended };`);
    assertEquals(got, { connected: 1, quiet: null, ended: 'event' });
});

// blueprint-test: S4.silent-postgres-ends-the-call
live('a PostgreSQL that falls silent ends the call, and the next ones work', PG, async (app) => {
    const got = await app.ask(`import { Proxy as Broken } from './proxy.ts';
${JUDGE}
const proxy = await Broken.before(Deno.env.get('POSTGRES_URL'));
Deno.env.set('POSTGRES_URL', proxy.url);
await boot();
await append('test.row.a', '/row/1', { a: 1 });
const first = async (items) => { for await (const item of items) if (!('connected' in item)) return; };
const calls = {
    feed: () => first(store.observe(null, { subject: '/', types: ['test.row.a'] }, new AbortController().signal)),
    load: () => first(store.load('/row/1')), head: store.head, boundary: () => store.query([{ type: 'test.row.a', data: { a: 1 } }]),
    append: () => append('test.row.a', '/row/2'), recent: () => store.recent(50), probe: store.probe, verify: store.verify,
};
for (const call of Object.values(calls)) await call();
// Every later call finds an open connection: a new one would end at the shorter bound of the handshake.
await Promise.all(Array.from({ length: 40 }, store.head));
proxy.freeze();
const silent = await Promise.all(Object.entries(calls).map(async ([name, call]) => { const [kind, ms] = await judge(call); return [name, kind, Math.round(ms)]; }));
proxy.thaw();
const after = [];
for (const [name, call] of Object.entries(calls)) after.push([name, (await judge(call))[0]]);
return { silent, after };`);
    for (const [name, kind, ms] of got.silent) {
        assertEquals(kind, 'transient', name);
        assert(ms >= 9_900 && ms < (name === 'append' ? 35_000 : 19_000), `${name}: ${ms}`);
    }
    const names = ['feed', 'load', 'head', 'boundary', 'append', 'recent', 'probe', 'verify'];
    assertEquals(got.after, names.map((n) => [n, 'passes']));
});

// blueprint-test: S4.silent-postgres-ends-the-schema-change
live('a schema change that PostgreSQL does not answer ends as an outage', PG, async (app) => {
    const got = await app.ask(`import { Proxy as Broken } from './proxy.ts';
${JUDGE}
const proxy = await Broken.before(Deno.env.get('POSTGRES_URL'));
Deno.env.set('POSTGRES_URL', proxy.url);
store.connect();
let frozen = false;
proxy.seen = (from, chunk) => { if (from === 'client' && chunk.includes('CREATE TABLE')) { frozen = true; proxy.freeze(); } };
const [kind, ms] = await judge(store.prepare);
proxy.seen = null;
proxy.thaw();
await boot();
await append('test.row.a', '/row/1');
return { frozen, kind, ms, stored: (await events()).length };`);
    assertEquals([got.frozen, got.kind, got.stored], [true, 'transient', 1]);
    assert(got.ms >= 19_900 && got.ms < 35_000, String(got.ms));
});

// blueprint-test: S3-store.lost-answer-is-not-sent-again
live('a batch whose answer is lost is not sent again', PG, async (app) => {
    const got = await app.ask(`import { Proxy as Broken } from './proxy.ts';
${JUDGE}
const proxy = await Broken.before(Deno.env.get('POSTGRES_URL'));
Deno.env.set('POSTGRES_URL', proxy.url);
await boot();
await append('test.row.a', '/row/0');
// The first append is under way alone, so the next two share a transaction; its answer names two results.
proxy.arm('[null, null', 'reset', 1, 'store');
const ends = await Promise.all([1, 2, 3].map(async (n) => (await judge(() => append('test.row.a', '/row/' + n)))[0]));
await append('test.row.a', '/row/4');
return { hits: proxy.hits, ends, stored: (await events('test.row.a')).map((e) => e.subject) };`);
    assertEquals(got, {
        hits: 1,
        ends: ['passes', 'transient', 'transient'],
        stored: ['/row/0', '/row/1', '/row/2', '/row/3', '/row/4'],
    });
});

// blueprint-test: S3-store.answer-after-a-broken-one-is-whole
live('the answer after one that broke off between two rows is whole', PG, async (app) => {
    const got = await app.ask(`import { Proxy as Broken } from './proxy.ts';
${JUDGE}
const proxy = await Broken.before(Deno.env.get('POSTGRES_URL'));
Deno.env.set('POSTGRES_URL', proxy.url);
store.connect(1);
await store.prepare();
for (const n of [1, 2, 3]) await append('test.row.a', '/row/1', { n });
const all = async (items, n) => { const seen = []; for await (const item of items) { if ('connected' in item) continue; seen.push(Number(item.position ?? item.id)); if (seen.length === n) break; } return seen; };
const calls = {
    load: () => all(store.load('/row/1')),
    feed: () => all(store.observe(null, { subject: '/', types: ['test.row.a'] }, new AbortController().signal), 3),
    boundary: async () => (await store.query([{ type: 'test.row.a', data: {} }])).map((e) => e.type),
    recent: async () => (await store.recent(3)).length,
    head: store.head,
    append: () => append('test.row.a', '/row/2').then(() => 'stored'),
};
const answers = {};
for (const [name, call] of Object.entries(calls)) {
    // On one connection that both calls use: the feeds have their own, and so have the appends.
    proxy.breakAfterRow = 2;
    const [broken] = await judge(name === 'feed' ? calls.feed : calls.load);
    answers[name] = [broken, await call()];
}
return { answers, hits: proxy.hits };`);
    assertEquals(got, {
        answers: {
            load: ['transient', [1, 2, 3]],
            feed: ['transient', [1, 2, 3]],
            boundary: ['transient', Array(3).fill('test.row.a')],
            recent: ['transient', 3],
            head: ['transient', 3],
            append: ['transient', 'stored'],
        },
        hits: 6,
    });
});

// blueprint-test: S4.append-waits-for-the-lock-up-to-20-seconds
Deno.test({
    name: 'nimbus-postgres: an append waits for the lock up to 20 seconds',
    ignore: !FULL,
    fn: () =>
        withApp('nimbus-postgres', {}, async (app) => {
            const got = await app.ask(`import postgres from 'postgres';
${JUDGE}
await boot();
const other = postgres(Deno.env.get('POSTGRES_URL'), { max: 1 });
const behind = async (seconds) => {
    let held;
    const taken = new Promise((resolve) => held = resolve);
    const holding = other.begin(async (tx) => { await tx\`SELECT pg_advisory_xact_lock(4711)\`; held(); await tx\`SELECT pg_sleep(\${seconds})\`; });
    await taken;
    const [kind, ms] = await judge(() => append('test.row.a', '/row/' + seconds));
    await holding;
    return [kind, ms / 1000];
};
const short = await behind(13);
const long = await behind(60);
return { short, long, stored: (await events('test.row.a')).filter((e) => e.subject === '/row/13').length };`);
            assertEquals([got.short[0], got.stored, got.long[0]], ['passes', 1, 'transient']);
            assert(got.short[1] > 11, String(got.short[1]));
            assert(got.long[1] >= 19.9 && got.long[1] < 35, String(got.long[1]));
        }),
});

// blueprint-test: S3-store.real-store-errors-are-classified
live('the errors of a real PostgreSQL are classified', PG, async (app) => {
    const got = await app.ask(`import postgres from 'postgres';
${JUDGE}
await boot();
const url = Deno.env.get('POSTGRES_URL');
const sql = postgres(url, { max: 1 });
const at = (change) => { const u = new URL(url); change(u); const c = postgres(u.href, { max: 1 }); return async () => { try { await c\`SELECT 1\`; } finally { await c.end({ timeout: 1 }).catch(() => {}); } }; };
await sql.unsafe('CREATE TABLE probe (n integer NOT NULL)');
const killed = async () => {
    const admin = postgres(url, { max: 1 });
    const [{ pid }] = await sql\`SELECT pg_backend_pid() AS pid\`;
    const query = sql\`SELECT pg_sleep(20)\`;
    query.catch(() => {});
    await wait(200);
    await admin\`SELECT pg_terminate_backend(\${pid})\`;
    await admin.end();
    await query;
};
const calls = [() => sql.unsafe("INSERT INTO probe VALUES ('text')"), () => sql.unsafe('INSERT INTO probe VALUES (NULL)'), at((u) => u.password = 'wrong'), at((u) => u.pathname = '/nowhere'),
    () => sql.unsafe('SELECT * FROM not_there'), killed];
const seen = [];
for (const call of calls) seen.push((await judge(call))[0]);
return seen;`);
    assertEquals(got, ['fatal', 'fatal', 'misconfigured', 'misconfigured', 'misconfigured', 'transient']);
});

const SHARED = `
await boot();
const { verifyEventChain } = await import('./src/eventstore/db.ts');
const { default: postgres } = await import('postgres');
const own = postgres(Deno.env.get('POSTGRES_URL'), { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
const { isSubjectPristine, append: write } = await import('./src/eventstore/store.ts');
await getSql().unsafe(\`CREATE TABLE transactions (id text);
CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO transactions VALUES (pg_current_xact_id()::text); RETURN NULL; END $$;
CREATE TRIGGER note AFTER INSERT ON eventstore FOR EACH STATEMENT EXECUTE FUNCTION note()\`);
const commits = async () => Number((await getSql()\`SELECT count(DISTINCT id) AS n FROM transactions\`)[0].n);
const one = (subject, data, preconditions = []) => write([{ source: 'https://it', subject, type: 'test.row.a', correlationid: 'c', data }], preconditions).then(() => 'stored', (error) => error.details?.errorCode ?? error.code ?? String(error));
// PostgreSQL has no NUL in a jsonb text.
const mixed = (count) => Promise.all(Array.from({ length: count }, (_, i) => i % 8 === 0 && i < 64 ? one('/row/same', { i }, [isSubjectPristine('/row/same')]) : i === 5 ? one('/row/nul', { text: 'a\\u0000b' }) : one('/row/r' + i, { i })));
const results = await mixed(input);
const stored = (await getSql()\`SELECT count(*) AS n FROM eventstore\`)[0].n;
const same = results.filter((_, i) => i % 8 === 0 && i < 64);
return { commits: await commits(), same: [same.filter((r) => r === 'stored').length, same.filter((r) => r === 'SUBJECT_NOT_PRISTINE').length], nul: results[5],
    others: results.filter((r, i) => !(i % 8 === 0 && i < 64) && i !== 5).every((r) => r === 'stored'), stored: Number(stored), chain: await verifyEventChain() };`;

const shared = async (app: { ask: (body: string, input: Json) => Promise<Json> }, count: number, most: number) => {
    const { commits, ...got } = await app.ask(SHARED, count);
    const stored = count - 7 - 1;
    assert(commits <= most, `${commits} commits`);
    assertEquals(got, {
        same: [1, 7],
        nul: '22P05',
        others: true,
        stored,
        chain: { intact: true, brokenAt: null, checked: stored, unchecked: 0 },
    });
};

// blueprint-test: S3-store.appends-share-transactions
live('appends share transactions and fail alone', PG, (app) => shared(app, 64, 32));

// blueprint-test: S3-store.appends-hold-under-load
Deno.test({
    name: 'nimbus-postgres: 320 appends at once hold',
    ignore: !FULL,
    fn: () => withApp('nimbus-postgres', {}, (app) => shared(app, 320, 80)),
});

// blueprint-test: S5.postgres-append-is-one-round-trip
live('an append is one round trip', PG, async (app) => {
    const got = await app.ask(`import { Proxy as Counting } from './proxy.ts';
import postgres from 'postgres';
const real = Deno.env.get('POSTGRES_URL');
const proxy = await Counting.before(real);
Deno.env.set('POSTGRES_URL', proxy.url);
await boot();
// The first append prepares its statement on the connection, later ones only run it.
for (let i = 0; i < 12; i++) await append('test.row.a', '/row/0');
const listener = postgres(real, { max: 1 });
// Not through the proxy, which counts what the app sends for the append.
const direct = postgres(real, { max: 1 });
let told = null;
await listener.listen('eventstore', async () => { told ??= Number((await direct\`SELECT max(id) AS id FROM eventstore\`)[0].id); });
const turns = [];
proxy.seen = (from) => { if (turns.at(-1) !== from) turns.push(from); };
await append('test.row.a', '/row/1');
proxy.seen = null;
await until(() => told !== null);
return { turns, told: told === 13 };`);
    assertEquals(got, { turns: ['client', 'store'], told: true });
});

// blueprint-test: S5.each-command-is-one-write-request
live('every command of a policy is a write request of its own', {
    ...ESDB,
    // A reader may be blocked again, so each event leads to a write.
    edits: [{
        file: 'model/reader.statemachine.yaml',
        from: '{ command: block-reader, from: [active] }',
        to: '{ command: block-reader, from: [active, blocked] }',
    }],
}, async (app) => {
    const got = await app.ask(`import { Proxy as Recording } from './proxy.ts';
const proxy = await Recording.before(Deno.env.get('ESDB_URL'));
Deno.env.set('ESDB_URL', proxy.url);
await boot();
await started();
for (const id of ['r1', 'r2']) {
    await append('library.reader.reader-registered', '/reader/' + id, { id, name: 'R', email: id + '@example.org' });
    await append('library.reader.card-issued', '/reader/' + id, { id });
}
for (const [i, readerId] of ['r1', 'r2', 'r1', 'r2', 'r1'].entries()) await append('library.fine.fine-charged', '/fine/f' + i, { id: 'f' + i, loanId: 'l', readerId, amount: 1 });
const charged = (await events('library.fine.fine-charged')).map((e) => e.id);
let text = '';
proxy.seen = (from, chunk) => { if (from === 'client') text += chunk.toString(); };
await feed('policy_block_on_fee_1');
await settled('policy_block_on_fee_1');
proxy.seen = null;
const requests = text.split(/POST |QUERY /).filter((r) => r.startsWith('/api/v2/data/write-events'));
const of = (id) => requests.filter((r) => r.includes('"/reader/' + id + '"')).map((r) => charged.indexOf(/policy_block_on_fee_1:(\\d+):0/.exec(r)[1]));
return { each: requests.map((r) => r.split('"type":"library.reader.reader-blocked"').length - 1), r1: of('r1'), r2: of('r2') };`);
    assertEquals(got, { each: [1, 1, 1, 1, 1], r1: [0, 2, 4], r2: [1, 3] });
});

// blueprint-test: R8-14.idle-transaction-loses-the-append-lock
live('a process that stands still in a transaction loses the append lock', PG, async (app) => {
    const holder = app.ask(`
await boot();
const { appends } = await import('./src/eventstore/db.ts');
const { lent } = await appends().call((sql) => sql\`SELECT 1\`.then(() => ({ lent: sql })), 10_000);
const held = await lent.reserve();
await until(async () => await (await coll('ready')).countDocuments({}) === 1);
await held.unsafe('BEGIN');
await held.unsafe('SELECT pg_advisory_xact_lock(4711)');
await (await coll('signal')).insertOne({ held: true });
await until(async () => await (await coll('signal')).countDocuments({}) === 2);
return await append('test.row.a', '/row/2').then(() => true, String);`);
    const other = app.ask(`
await boot();
// Told before the lock is taken, as the other process loses it after 5 s.
await (await coll('ready')).insertOne({ ready: true });
await until(async () => await (await coll('signal')).countDocuments({}) === 1);
const from = performance.now();
const stored = await append('test.row.a', '/row/1').then(() => true, String);
const ms = performance.now() - from;
await (await coll('signal')).insertOne({ done: true });
return { stored, ms };`);
    const [next, { stored, ms }] = await Promise.all([holder, other]);
    assertEquals([stored, next], [true, true]);
    assert(ms >= 1_000 && ms < 20_000, String(ms));
});
