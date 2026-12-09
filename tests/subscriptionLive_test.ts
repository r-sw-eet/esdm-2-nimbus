import { assert, assertEquals } from '@std/assert';
import { freePort, live, type Options } from './live.ts';

// Subscriptions, their failure rule and their status, in a generated app on real stores.

/** The app knows the subscription of the tests as one of its own, so its maintenance command takes the id. */
const DECLARED: Options = {
    files: (files) => {
        const names = files.get('src/names.ts')!;
        files.set('src/names.ts', names.replace(/(SUBSCRIPTION_IDS[^=]*=\s*\[)/, "$1'rows_1', "));
    },
};

// blueprint-test: R5-3.subscription-count-survives-a-status-outage
live('a failure count the read store loses once is written again: three runs, three counted', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
let lost = 0;
onMongo(({ op, args }) => {
    if (op === 'updateOne' && Object.keys(args[1].$set ?? {}).some((k) => k.startsWith('failures.')) && lost++ === 0) throw lostReadStore();
});
let runs = 0;
subscribe({ handle: () => { runs++; return Promise.reject(new Error('broken')); }, key: () => 'one' });
await untilState('halted');
const { state, attempts } = await status();
return { lost: lost > 1, runs, state, attempts };`);
    assertEquals(got, { lost: true, runs: 3, state: 'halted', attempts: 3 });
});

// blueprint-test: R6-4.any-throw-halts-at-three
live('a rejection with a plain string halts after three runs and the cursor stays before it', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
let runs = 0;
subscribe({ handle: (e) => { if (e.id !== '2') return Promise.resolve(); runs++; return Promise.reject('just a text'); } });
await untilState('halted');
await untilCursor(1);
await wait(300);
const { state, attempts, event } = await status();
return { runs, state, attempts, event: event.id, cursor: await cursor() };`);
    assertEquals(got, { runs: 3, state: 'halted', attempts: 3, event: '2', cursor: 1 });
});

// blueprint-test: R6-4.stray-interrupt-is-transient
live('an abort that is no shutdown is retried and never counted', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
const runs = {};
let attempts = 0;
subscribe({ handle: async (e) => {
    runs[e.id] = (runs[e.id] ?? 0) + 1;
    attempts = Math.max(attempts, (await status()).attempts);
    if (e.id === '2' && runs[2] <= 3) throw new DOMException('cancelled', 'AbortError');
} });
await untilCursor(3);
await untilState('running');
return { runs, cursor: await cursor(), state: (await status()).state, attempts, last: (await status()).attempts };`);
    assertEquals(got, { runs: { 1: 1, 2: 4, 3: 1 }, cursor: 3, state: 'running', attempts: 0, last: 0 });
});

// blueprint-test: R6-4.own-stop-ends-the-lane
live('the shutdown of the app ends a running handler without a retry or a count', {}, async (app) => {
    const first = new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', 'stop.ts'],
        cwd: app.dir,
        env: { ...app.env, APP_ROLE: 'worker', LOG_LEVEL: 'critical', OTEL_SDK_DISABLED: 'true' },
        stdout: 'null',
        stderr: 'null',
    });
    await Deno.writeTextFile(
        `${app.dir}/stop.ts`,
        `// The worker as it is started in a container, with one more subscription.
import { subscriptions } from './src/wiring.ts';
subscriptions.length = 0;
subscriptions.push({ id: 'rows_1', start: 'beginning', subject: '/', types: ['test.row.a'], key: () => 'one',
    handle: async (e: any) => {
        Deno.writeTextFileSync('./runs.txt', e.id + '\\n', { append: true });
        if (e.id !== '2') return;
        // Swallows the stop and goes on.
        for (;;) await new Promise((r) => setTimeout(r, 50));
    } } as any);
await import('./src/main.ts');
`,
    );
    await app.ask('await boot(); await feed3();');
    const worker = first.spawn();
    const runs = () => Deno.readTextFile(`${app.dir}/runs.txt`).then((t) => t.trim().split('\n'), (): string[] => []);
    for (let i = 0; i < 2400 && !(await runs()).includes('2'); i++) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 400));
    const stopped = performance.now();
    worker.kill('SIGTERM');
    const hung = setTimeout(() => worker.kill('SIGKILL'), 30_000);
    assertEquals((await worker.status).code, 0);
    clearTimeout(hung);
    assert(performance.now() - stopped < 20_000, 'the shutdown hung');
    assertEquals(await runs(), ['1', '2']);
    const again = await app.ask(`
initMongo: { await boot(); }
const { failures, state } = await subscriptionRecord();
const handled = [];
subscribe({ handle: (e) => { handled.push(e.id); return Promise.resolve(); } });
await untilCursor(3);
return { failures: failures ?? null, state, handled: handled.sort(), cursor: await cursor() };`);
    assertEquals(again, { failures: null, state: 'running', handled: ['2', '3'], cursor: 3 });
});

// blueprint-test: R6-4.escaped-failure-closes-its-event
live('a failure whose reading throws still closes its event as halted', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
let refused = 0;
onMongo(({ op, args }) => {
    // The store refuses the halt itself with an error that is no outage, twice.
    if (op === 'updateOne' && args[1].$set?.state === 'halted' && refused++ < 2) throw new Error('the halt cannot be built');
});
const { proxy, revoke } = Proxy.revocable({}, {});
revoke();
let runs = 0;
subscribe({ handle: (e) => { if (e.id !== '2') return Promise.resolve(); runs++; return Promise.reject(proxy); } });
await untilState('halted');
await untilCursor(1);
await wait(300);
const { state, event, error } = await status();
return { runs, state, event: event.id, error, cursor: await cursor(), refused: refused > 2, ended: logged('ended').length };`);
    assertEquals(got, {
        runs: 3,
        state: 'halted',
        event: '2',
        error: 'unreadable error',
        cursor: 1,
        refused: true,
        ended: 0,
    });
});

// blueprint-test: R6-7.unreadable-cause-is-fatal
live('an unreadable link behind a refused connection makes the failure fatal', {}, async (app) => {
    const got = await app.ask(`import { reading } from './src/shared/failure.ts';
const refused = lostEventStore();
Object.defineProperty(refused, 'cause', { get() { throw new Error('no reading'); } });
const { kind, text } = reading(new Error('outer', { cause: refused }));
return { kind, text, readable: reading(new Error('outer', { cause: lostEventStore() })).kind };`);
    assertEquals(got, { kind: 'fatal', text: 'unreadable error', readable: 'transient' });
});

// blueprint-test: P1002-1.transient-is-retried-for-ever
live('ten outages are retried with a pause that doubles to 30 s, and nothing is counted', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
const pauses = recordPauses();
let runs = 0;
subscribe({ handle: (e) => e.id === '2' && ++runs <= 10 ? Promise.reject(lostEventStore()) : Promise.resolve() });
await untilCursor(3);
await untilState('running');
const doc = await subscriptionRecord();
return { runs, pauses, state: doc.state, attempts: doc.attempts, failures: doc.failures ?? {} };`);
    assertEquals(got, {
        runs: 11,
        pauses: [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000],
        state: 'running',
        attempts: 0,
        failures: {},
    });
});

// blueprint-test: P1002-2.lane-key-runs-under-the-rule
live('an event whose key cannot be worked out halts after three tries and is never handled', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
const handled = [];
subscribe({
    key: (e) => { if (e.id === '2') throw new Error('no key'); return e.subject; },
    handle: (e) => { handled.push(e.id); return Promise.resolve(); },
});
await untilState('halted');
await untilCursor(1);
await wait(200);
const { attempts, event } = await status();
return { attempts, event: event.id, cursor: await cursor(), handled };`);
    assertEquals(got, { attempts: 3, event: '2', cursor: 1, handled: ['1'] });
});

// blueprint-test: P1002-2.outages-between-neither-count-nor-clear
live('real, outage, real, outage, outage, real halts at the sixth run with three counted', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
const order = ['real', 'outage', 'real', 'outage', 'outage', 'real'];
let runs = 0;
subscribe({ handle: (e) => {
    if (e.id !== '2') return Promise.resolve();
    return Promise.reject(order[runs++] === 'outage' ? lostEventStore() : new Error('broken'));
} });
await untilState('halted');
return { runs, attempts: (await status()).attempts };`);
    assertEquals(got, { runs: 6, attempts: 3 });
});

// blueprint-test: P1002-3.halt-wins-over-a-retry
live('no late status of a slower lane hides a halt', {}, async (app) => {
    const got = await app.ask(`import * as registry from './src/shared/registry.ts';
await boot();
await ensure();
await registry.register('rows_1');
const ref = (id) => ({ id, type: 'test.row.a' });
await registry.retrying('rows_1', ref('1'), 'slow', 0);
await registry.halt('rows_1', ref('2'), 'broken', 3);
const seen = [];
const look = async () => { const { state, event, error, attempts } = await status(); seen.push([state, event?.id, error, attempts]); };
await look();
await registry.retrying('rows_1', ref('1'), 'slow', 1);
await look();
await registry.passed('rows_1', ref('1'));
await look();
// Another worker that does not know of the halt writes its older status late.
registry.forget('rows_1');
await registry.retrying('rows_1', ref('1'), 'late', 0);
await look();
return seen;`);
    assertEquals(got, Array(4).fill(['halted', '2', 'broken', 3]));
});

// blueprint-test: P1002-7.unhandled-event-moves-the-cursor
live('events of other types move the cursor without being decoded', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await append('test.row.a', '/row/1');
await append('test.row.b', '/row/1', 'no object at all');
await append('test.row.b', '/row/2', null);
const handled = [];
const checked = [];
subscribe({ check: (e) => checked.push(e.type), handle: (e) => { handled.push(e.type); return Promise.resolve(); } });
const last = Number((await events()).at(-1).id);
await untilCursor(last);
return { handled, checked, atLast: await cursor() === last, attempts: (await status()).attempts, state: (await status()).state };`);
    assertEquals(got, {
        handled: ['test.row.a'],
        checked: ['test.row.a'],
        atLast: true,
        attempts: 0,
        state: 'running',
    });
});

// blueprint-test: P1002-9.keys-run-side-by-side-one-key-in-order
live('a slow event holds back its own key alone, and the cursor', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
for (let n = 0; n < 5; n++) for (const s of [1, 2, 3, 4]) await append('test.row.a', '/row/' + s, { n });
const all = await events();
const done = [];
let slow = true;
let before = null;
subscribe({ handle: async (e) => {
    if (e.id === all[0].id) { await until(() => done.length === 15); await wait(300); before = await cursor(); slow = false; }
    done.push({ subject: e.subject, id: Number(e.id), slow });
} });
await untilCursor(Number(all.at(-1).id));
const bySubject = (s) => done.filter((d) => d.subject === '/row/' + s).map((d) => d.id);
return {
    others: done.filter((d) => d.slow).length,
    inOrder: [1, 2, 3, 4].every((s) => JSON.stringify(bySubject(s)) === JSON.stringify(bySubject(s).toSorted((a, b) => a - b)) && bySubject(s).length === 5),
    before: before === null || before < Number(all[0].id),
};`);
    assertEquals(got, { others: 15, inOrder: true, before: true });
});

// blueprint-test: P1002-9.halt-stops-its-key
live('a later event of a halted key waits for ops retry, then both run in log order', DECLARED, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
if (!pg) await append('test.row.none', '/none/0');
for (let n = 0; n < 3; n++) await append('test.row.a', '/row/a', { n });
recordPauses();
let broken = true;
const handled = [];
subscribe({ handle: (e) => { if (e.id === '2' && broken) return Promise.reject(new Error('broken')); handled.push(e.id); return Promise.resolve(); } });
await untilState('halted');
await wait(300);
const before = [...handled];
broken = false;
const { code } = await ops('retry', 'rows_1');
await untilCursor(3);
return { before, code, handled };`);
    assertEquals(got, { before: ['1'], code: 0, handled: ['1', '2', '3'] });
});

// blueprint-test: R12-4.restarted-subscription-takes-no-page-of-another
live('a subscription that starts again takes no page that was asked for another one', DECLARED, async (app) => {
    const got = await app.ask(`
import { Proxy } from './proxy.ts';
import { head, storeEventToNimbusEvent } from './src/eventstore/store.ts';
const name = pg ? 'POSTGRES_URL' : 'ESDB_URL';
const proxy = await Proxy.before(Deno.env.get(name));
Deno.env.set(name, proxy.url);
await boot();
await ensure();
await ensure('others_1');
const turns = async (from, to) => { for (let n = from; n < to; n++) for (const kind of ['a', 'b']) await append('test.row.' + kind, '/row/' + kind, { n }); };
await turns(0, 30);
recordPauses();
const handled = { a: [], b: [] };
let broken = true;
const take = (e) => {
    const { n } = storeEventToNimbusEvent(e).data;
    const kind = e.type.at(-1);
    if (kind === 'a' && n === 10 && broken) return Promise.reject(new Error('broken'));
    handled[kind].push(n);
    return Promise.resolve();
};
subscribe({ handle: take });
await untilState('halted');
subscribe({ id: 'others_1', types: ['test.row.b'], handle: take });
await untilCursor(await head(), 'others_1');
// The other feed asks again from event 60 on, and the answer stays away while the first one starts again.
proxy.hold(pg ? 'test.row.b' : 'observe-events');
proxy.cut();
await until(() => proxy.heldParts > 0);
broken = false;
const { code } = await ops('retry', 'rows_1');
await until(() => logged('info', 'rows_1 released').length > 0);
await wait(500);
const underWay = proxy.heldParts > 0;
proxy.release();
await turns(30, 50);
const end = await head();
await untilCursor(end, 'rows_1', 30_000);
await untilCursor(end, 'others_1', 30_000);
return { code, underWay, handled, cursors: [await cursor() === end, await cursor('others_1') === end] };`);
    const all = Array.from({ length: 50 }, (_, n) => n);
    assertEquals(got, { code: 0, underWay: true, handled: { a: all, b: all }, cursors: [true, true] });
});

// blueprint-test: R12-4.subscription-far-behind-loses-nothing
live('a subscription more than three pages behind handles every event beside one at the head', {}, async (app) => {
    const got = await app.ask(`
import { head } from './src/eventstore/store.ts';
await boot();
if (!pg) await append('test.row.none', '/none/0');
const numbers = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
for (const n of numbers(0, 350)) await append('test.row.a', '/row/a', { n });
const start = await head();
await ensure('others_1', 'end');
await ensure();
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: { position: 0 } });
const following = [];
const behind = [];
let appended = false;
subscribe({ id: 'others_1', handle: async (e) => { following.push(Number(e.id)); } });
await wait(500);
subscribe({ key: () => 'one', handle: async (e) => {
    // The new events come while this one is in the middle of its way.
    if (behind.length === 120) await until(() => appended);
    behind.push(Number(e.id));
} });
await until(() => behind.length === 120);
const before = await cursor('others_1');
for (const n of numbers(350, 400)) await append('test.row.a', '/row/a', { n });
await until(() => following.length >= 50, 30_000);
appended = true;
const end = await head();
await untilCursor(end);
await untilCursor(end, 'others_1');
return { start, before, end, behind, following };`);
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    assertEquals(got, { start: 350, before: 350, end: 400, behind: ids(1, 400), following: ids(351, 400) });
});

// blueprint-test: P1002-9.older-events-of-other-keys-finish
live('a halt lets the older event of another key finish', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
const handled = [];
subscribe({ handle: async (e) => {
    if (e.id === '1') await wait(300);
    if (e.id === '2') throw new Error('broken');
    handled.push(e.id);
} });
await untilState('halted');
await untilCursor(1);
await wait(200);
return { one: handled.includes('1'), cursor: await cursor(), event: (await status()).event.id };`);
    assertEquals(got, { one: true, cursor: 1, event: '2' });
});

// blueprint-test: P1002-9.repair-while-another-lane-writes
live('ops retry while another lane is in its write: the subscription goes on', DECLARED, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
if (!pg) await append('test.row.none', '/none/0');
await append('test.row.a', '/row/a');
await append('test.row.a', '/row/b');
recordPauses();
const handled = [];
let broken = true;
let go;
const held = new Promise((r) => go = r);
subscribe({ handle: async (e) => {
    if (e.id === '1') await held;
    if (e.id === '2' && broken) throw new Error('broken');
    handled.push(e.id);
} });
await untilState('halted');
broken = false;
const { code } = await ops('retry', 'rows_1');
go();
await append('test.row.a', '/row/c');
await untilCursor(3);
return { code, handled: handled.toSorted(), state: (await status()).state };`);
    assertEquals(got, { code: 0, handled: ['1', '2', '3'], state: 'running' });
});

// blueprint-test: P1002-10.three-real-read-failures-halt
live('a read the store refuses three times halts at the cursor', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
recordPauses();
const refuse = async () => {
    if (pg) {
        const { default: postgres } = await import('postgres');
        return void await postgres(Deno.env.get('POSTGRES_URL'), { max: 1 })\`ALTER TABLE eventstore ALTER COLUMN event TYPE integer USING 0\`;
    }
    const real = globalThis.fetch;
    globalThis.fetch = (url, init) => String(url).includes('observe') ? Promise.resolve(new Response('invalid request', { status: 400 })) : real(url, init);
};
await refuse();
subscribe();
await untilState('halted');
const first = await status();
await (await coll('subscriptions')).insertOne({ ...(await subscriptionRecord()), _id: 'rows_2', position: 5, state: 'running', failures: {} });
subscribe({ id: 'rows_2' });
await untilState('halted', 'rows_2');
const second = await status('rows_2');
return [first, second].map(({ state, attempts, event }) => ({ state, attempts, event }));`);
    assertEquals(
        got,
        ['start', '5'].map((id) => ({ state: 'halted', attempts: 3, event: { id, type: 'read-after' } })),
    );
});

// blueprint-test: P1002-12.passed-earlier-step-keeps-the-count
live('a key step that passes keeps the stored count of its event', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: { 'failures.2': 1 } });
recordPauses();
let keys = 0;
let runs = 0;
subscribe({
    key: (e) => { if (e.id === '2' && keys++ === 0) throw new Error('no key yet'); return e.subject; },
    handle: (e) => { if (e.id !== '2') return Promise.resolve(); runs++; return Promise.reject(new Error('broken')); },
});
await untilState('halted');
return { runs, keys, attempts: (await status()).attempts };`);
    assertEquals(got, { runs: 1, keys: 2, attempts: 3 });
});

// blueprint-test: S1-failure.kinds-and-states-are-the-family-names
live('the failure kinds and the stored states have the family names', {}, async (app) => {
    const got = await app.ask(`import { classify } from './src/shared/failure.ts';
import { illegalTransition } from './src/shared/errors.ts';
await boot();
await ensure();
await feed3();
recordPauses();
const states = new Set([(await subscriptionRecord()).state]);
let tries = 0;
const look = async () => states.add((await subscriptionRecord()).state);
const eye = setInterval(look, 5);
subscribe({ handle: async (e) => {
    if (e.id !== '2') return;
    if (tries++ < 2) throw lostEventStore();
    await until(async () => (await subscriptionRecord()).state === 'retrying');
    await look();
    throw new Error('broken');
} });
await untilState('halted');
await look();
clearInterval(eye);
return { kinds: [lostEventStore(), illegalTransition('c', 's'), new Error('x')].map(classify), states: [...states] };`);
    assertEquals(got, { kinds: ['transient', 'refusal', 'fatal'], states: ['running', 'retrying', 'halted'] });
});

// blueprint-test: S3-registry.status-names-the-oldest-stuck-event
live('with two stuck keys the status names the older event', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await ensure('halts_1');
await feed3();
recordPauses();
const stuck = { 1: true, 2: true };
let early = 0;
onMongo(({ op, args }) => { if (op === 'updateOne' && args[1].$set?.state === 'running' && stuck[1]) early++; });
subscribe({ handle: (e) => stuck[e.id] ? Promise.reject(lostEventStore()) : Promise.resolve() });
const seen = [];
const look = async () => { const s = await status(); seen.push([s.state, s.event?.id ?? null]); };
await until(async () => (await status()).event?.id === '1');
await wait(200);
await look();
stuck[2] = false;
await wait(300);
await look();
stuck[1] = false;
await untilState('running');
await look();
let first;
const second = new Promise((r) => first = r);
subscribe({ id: 'halts_1', handle: async (e) => { if (e.id === '3') return; if (e.id === '1') await second; throw new Error('broken'); } });
await untilState('halted', 'halts_1');
const one = (await status('halts_1')).event.id;
first();
await wait(500);
return { seen, early, halts: [one, (await status('halts_1')).event.id] };`);
    assertEquals(got, {
        seen: [['retrying', '1'], ['retrying', '1'], ['running', null]],
        early: 0,
        halts: ['2', '2'],
    });
});

// blueprint-test: S3-registry.halt-and-skip-log-critical
live('a halt and an ops skip log one critical line each', {}, async (app) => {
    const got = await app.ask(`import { skip } from './src/shared/registry.ts';
await boot();
await ensure();
await feed3();
recordPauses();
subscribe({ handle: (e) => e.id === '2' ? Promise.reject(new Error('broken')) : Promise.resolve() });
await untilState('halted');
await until(() => logged('critical').length > 0);
const halt = logs.filter((l) => l.level === 'critical').map((l) => l.message);
logs.length = 0;
await skip('rows_1', '2');
const passed = logs.filter((l) => l.level === 'critical').map((l) => l.message);
return [halt, passed].map((lines) => [lines.length, lines[0].includes('rows_1'), /\\b2\\b/.test(lines[0])]);`);
    assertEquals(got, [[1, true, true], [1, true, true]]);
});

// blueprint-test: S3-registry.one-outage-writes-one-status
live('ten retries of one outage write one retrying and one running', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
const writes = [];
onMongo(({ op, collection, args }) => {
    const state = args[1]?.$set?.state;
    if (op === 'updateOne' && collection === 'subscriptions' && state !== undefined) writes.push(state);
});
const runs = {};
subscribe({ handle: (e) => {
    runs[e.id] = (runs[e.id] ?? 0) + 1;
    return e.id !== '1' && runs[e.id] <= 10 ? Promise.reject(lostEventStore()) : Promise.resolve();
}, key: () => 'one' });
await untilCursor(3);
await wait(100);
return { runs, writes };`);
    assertEquals(got, { runs: { 1: 1, 2: 11, 3: 11 }, writes: ['retrying', 'running', 'retrying', 'running'] });
});

// blueprint-test: S3-registry.first-pass-clears-an-older-count
live('an event that passes at once clears the count an earlier worker stored', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: { 'failures.2': 2 } });
recordPauses();
subscribe();
await untilCursor(3);
return (await subscriptionRecord()).failures ?? {};`);
    assertEquals(got, {});
    const again = await app.ask(`
await boot();
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: { position: 1 } });
let runs = 0;
subscribe({ handle: (e) => e.id === '2' && runs++ === 0 ? Promise.reject(new Error('broken')) : Promise.resolve() });
await until(async () => (await subscriptionRecord()).failures?.['2'] !== undefined);
const { state, failures } = await subscriptionRecord();
return { state, failures };`);
    assertEquals(again, { state: 'retrying', failures: { 2: 1 } });
});

// blueprint-test: S3-registry.retry-clears-every-count
live('ops retry clears the counts of every event', DECLARED, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
await append('test.row.a', '/row/4');
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: {
    state: 'halted', event_id: '1', event_type: 'test.row.a', error: 'x', attempts: 3, failures: { 1: 3, 2: 2, 3: 2 },
} });
const { code } = await ops('retry', 'rows_1');
const left = (await subscriptionRecord()).failures ?? {};
const counts = {};
const runs = {};
onMongo(({ op, args }) => {
    for (const [k, v] of Object.entries(args[1]?.$set ?? {})) if (op === 'updateOne' && k.startsWith('failures.')) counts[k.slice(9)] = v;
});
recordPauses();
subscribe({ handle: (e) => {
    runs[e.id] = (runs[e.id] ?? 0) + 1;
    return ['2', '3'].includes(e.id) && runs[e.id] === 1 ? Promise.reject(new Error('broken')) : Promise.resolve();
} });
await untilCursor(4);
return { code, left, counts, state: (await status()).state };`);
    assertEquals(got, { code: 0, left: {}, counts: { 2: 1, 3: 1 }, state: 'running' });
});

// blueprint-test: S3-registry.retrying-left-by-a-stopped-worker-ends
live('a worker that starts on a quiet feed ends the retrying of the one before it', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: {
    position: 3, state: 'retrying', event_id: '3', event_type: 'read-after', error: 'read ECONNRESET', attempts: 0,
} });
const before = (await status()).state;
let handled = 0;
subscribe({ handle: () => { handled++; return Promise.resolve(); } });
await untilState('running');
return { before, after: (await status()).state, handled };`);
    assertEquals(got, { before: 'retrying', after: 'running', handled: 0 });
});

// blueprint-test: R7-8.halted-read-is-retried-never-skipped
live('a halted read is retried and never skipped', DECLARED, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
if (!pg) await append('test.row.none', '/none/0');
for (let n = 1; n <= 8; n++) await append('test.row.a', '/row/' + n);
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: {
    position: 5, state: 'halted', event_id: '5', event_type: 'read-after', error: 'refused', attempts: 3, failures: { 'read:5': 3 },
} });
const halted = await subscriptionRecord();
const skipped = await ops('skip', 'rows_1', '5');
const same = JSON.stringify(await subscriptionRecord()) === JSON.stringify(halted);
const handled = [];
subscribe({ handle: (e) => { handled.push(e.id); return Promise.resolve(); } });
await wait(300);
const before = handled.length;
const retried = await ops('retry', 'rows_1');
await untilCursor(8);
return { skip: [skipped.code, skipped.answer.error ?? skipped.answer.code], same, before, retry: retried.code, state: (await status()).state, handled: handled.toSorted() };`);
    assertEquals(got, {
        skip: [1, 'WRONG_EVENT'],
        same: true,
        before: 0,
        retry: 0,
        state: 'running',
        handled: ['6', '7', '8'],
    });
});

// blueprint-test: R7-8.halt-text-names-the-root-cause
live('the text of a halt names the outer error and its root cause', {}, async (app) => {
    const got = await app.ask(`
await boot();
await started();
await append('library.title.title-cataloged', '/title/t1', { id: 't1' });
recordPauses();
const id = 'titles_1';
subscribe({ id, types: ['library.title.title-cataloged'], handle: () =>
    Promise.reject(new Error('event store refused', { cause: new Error('schema conflict: amount is missing') })) });
await untilState('halted', id);
const stored = (await subscriptionRecord(id)).error;
const shown = (await get('/health')).body.haltedSubscriptions.find((s) => s.id === id)?.error ?? '';
return [stored, shown].map((t) => t.includes('event store refused') && t.includes('schema conflict: amount is missing'));`);
    assertEquals(got, [true, true]);
});

// blueprint-test: R7-8.undeclared-subscription-is-not-listed
live('a halted subscription the app no longer declares is not listed', {}, async (app) => {
    const got = await app.ask(`import { SUBSCRIPTION_IDS } from './src/names.ts';
await boot();
await started();
const rows = await coll('subscriptions');
await rows.insertOne({ ...(await subscriptionRecord(SUBSCRIPTION_IDS[0])), _id: 'old_rows_1', state: 'halted', event_id: '1', event_type: 't', error: 'x', attempts: 3 });
const health = (await get('/health')).body;
const listed = (await get('/health/subscriptions')).body.subscriptions;
await rows.deleteOne({ _id: SUBSCRIPTION_IDS[0] });
const status_ = await ops('status');
const text = JSON.stringify([health, listed, status_.answer]);
return {
    named: text.includes('old_rows_1'), halted: health.haltedSubscriptions, overall: health.status.subscriptions, code: status_.code,
    http: listed.map((s) => s.id).toSorted().join() === [...SUBSCRIPTION_IDS].toSorted().join() && listed.every((s) => s.state === 'running'),
    cli: status_.answer.subscriptions.map((s) => s.id).toSorted().join() === [...SUBSCRIPTION_IDS].toSorted().join()
        && status_.answer.subscriptions.every((s) => s.state === 'running'),
};`);
    assertEquals(got, { named: false, halted: [], overall: 'OK', code: 0, http: true, cli: true });
});

const STUCK = `
await boot();
await ensure();
await feed3();
recordPauses();
const runs = {};
let release;
const open = new Promise((resolve, reject) => release = { resolve, reject });
let from = 0;
const work = async (e) => {
    runs[e.id] = (runs[e.id] ?? 0) + 1;
    if (e.id !== '2') return;
    if (runs[2] === 1) from = Date.now();
    await open;
};
const { degraded, statuses } = await import('./src/shared/registry.ts');
subscribe({ handle: work });
await until(() => runs[1] && runs[2] && runs[3]);
`;

// blueprint-test: R8-15.event-without-an-answer-shows-as-retrying
live('an event without an answer for 30 s shows as retrying until it passes', {}, async (app) => {
    const got = await app.ask(`${STUCK}
advance(15_000);
await wait(500);
const early = (await status()).state;
advance(15_000);
await untilState('retrying');
const { event, error, attempts, since } = await status();
const shown = { event: event.id, error, attempts, since: Math.abs(Date.parse(since) - from) < 2000, counted: 'failures' in (await subscriptionRecord()) };
advance(200_000);
const slow = async () => degraded(await statuses(['rows_1']), Date.now()).map((s) => s.id);
const before = await slow();
advance(70_000);
const after = await slow();
release.resolve();
await untilCursor(3);
await untilState('running');
await wait(500);
return { early, shown, before, after, last: await status(), runs };`);
    assertEquals({ ...got, last: [got.last.state, got.last.error] }, {
        early: 'running',
        shown: { event: '2', error: 'no progress for 30 s', attempts: 0, since: true, counted: false },
        before: [],
        after: ['rows_1'],
        last: ['running', null],
        runs: { 1: 1, 2: 1, 3: 1 },
    });
});

// blueprint-test: R8-15.standstill-ends-in-the-real-failure
live('a standstill that ends in an error counts only the error', {}, async (app) => {
    const got = await app.ask(`${STUCK}
advance(30_000);
await untilState('retrying');
release.reject(new Error('broken'));
await untilState('halted');
const { event, error, attempts } = await status();
return { event: event.id, error: error.includes('broken') && !error.includes('no progress'), attempts, runs: runs[2] };`);
    assertEquals(got, { event: '2', error: true, attempts: 3, runs: 3 });
    const outage = await app.ask(
        `${
            STUCK.replaceAll('rows_1', 'rows_2').replace('ensure()', "ensure('rows_2')").replace('await feed3();\n', '')
                .replace('subscribe({', "subscribe({ id: 'rows_2',")
        }
advance(30_000);
await untilState('retrying', 'rows_2');
release.reject(lostReadStore());
const replaced = await until(async () => !(await status('rows_2')).error.includes('no progress'));
const { state, attempts } = await status('rows_2');
return { state, attempts, replaced };`,
    );
    assertEquals(outage, { state: 'retrying', attempts: 0, replaced: true });
});

/** One connection in each pool, beside the one that listens for news. */
const SMALL_POOLS: Options = {
    files: (files) => {
        const one = (path: string, from: RegExp) => {
            const text = files.get(path);
            if (text === undefined) return;
            assert(from.test(text), path);
            files.set(path, text.replaceAll(new RegExp(from, 'g'), '$1 1'));
        };
        one('src/mongodb.ts', /(maxPoolSize:) 100/);
        one('src/eventstore/db.ts', /(new Pool\(open,) (reads|3)\b/);
    },
};

// blueprint-test: R8-16.more-work-than-connections-ends
live('more commands and steps than connections all end', SMALL_POOLS, async (app) => {
    const port = freePort();
    await app.ask('await boot();\nawait started();\nreturn 0;');
    const all = app.start('all', { HTTP_PORT: String(port) });
    const url = `http://127.0.0.1:${port}`;
    const post = async (command: string, data: Record<string, string>) => {
        const response = await fetch(`${url}/circulation/${command}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...data, dueAt: '2099-01-01T00:00:00.000Z', remindAt: '2098-01-01T00:00:00.000Z' }),
        });
        const text = await response.text();
        assert(response.ok, text + all.output().slice(-2000));
        return JSON.parse(text);
    };
    try {
        for (let i = 0; i < 600; i++) {
            const up = await fetch(url + '/health').then(async (r) => (await r.body?.cancel(), r.ok), () => false);
            if (up) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const from = performance.now();
        const opened = await Promise.all(
            Array.from(
                { length: 32 },
                (_, n) => post('open-loan', { copyId: 'c' + n, readerId: 'r' + n, email: 'a@b.example', title: 'T' }),
            ),
        );
        await Promise.all(opened.map(({ id }) => post('renew-loan', { id })));
        const got = await app.ask(`(await import('./src/mongodb.ts')).initMongoDB();
const rows = await coll('pm_loan_watch');
await until(async () => await rows.countDocuments({}) === 32);
return { counted: await rows.countDocuments({ $or: [{ failures: { $gt: 0 } }, { stepFailures: { $gt: 0 } }] }),
    subscriptions: await (await coll('subscriptions')).countDocuments({ $or: [{ failures: { $exists: true } }, { state: 'halted' }] }) };`);
        const ms = performance.now() - from;
        // With a deadlock between the pools nothing ends at all.
        assert(ms < 60_000, String(ms));
        assertEquals(got, { counted: 0, subscriptions: 0 });
    } finally {
        await all.stop();
    }
});
