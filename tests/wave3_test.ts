import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { opsWithMigrate } from '../src/adapter/nimbus/storeEmitter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { runEmitted, runEmittedRaw } from './emittedApp.ts';
import type { Doc } from './fakeMongo.ts';

// Wave 3 (1002 sections 10 to 17, 1001 M1 to M16): one runner for every feed that never ends silently, durable
// counts and halts, repair without a restart, roles apart, the store's own answer read, outbound calls under the rule.

const example = (name: string) => new URL(`../examples/${name}/model`, import.meta.url).pathname;
const generated = new Map<string, Promise<{ esdb: Map<string, string>; pg: Map<string, string> }>>();
const appFiles = (app: string) => {
    let files = generated.get(app);
    if (files === undefined) {
        files = (async () => {
            const model = createModel(await loadDirectory(example(app)));
            model.wiring = await loadWiring(example(app), null);
            return {
                esdb: new NimbusEventSourcingDbAdapter().generate(model, { appName: app }).files(),
                pg: new NimbusPostgresAdapter().generate(model, { appName: app }).files(),
            };
        })();
        generated.set(app, files);
    }
    return files;
};

// The drivers wait out real backoff pauses, so they all start at once and each test awaits its own.
const started = new Map<string, Promise<Doc>>();
const once = (name: string, run: () => Promise<Doc>): Promise<Doc> => {
    let running = started.get(name);
    if (running === undefined) {
        running = run();
        started.set(name, running);
    }
    return running;
};

// An event store in memory with the M1 face the runner reads: a feed that can break and fail to open.
const FAKE_STORE = `export class StoreFailure extends Error {
    constructor(readonly kind: string, message: string) {
        super(message);
        this.name = 'StoreFailure';
    }
}
export const classify = (e: unknown) =>
    e instanceof StoreFailure ? (e.kind === 'unreachable' ? 'transient' : e.kind === 'misconfigured' ? 'misconfigured' : 'fatal') : null;
export type FeedItem<E> = { connected: true } | { position: number; hash: string | null; event: E | null; bytes: number };
export const log: { id: string; type: string; subject: string; data: Record<string, unknown> }[] = [];
export const control = { opened: 0, failOpen: 0, breakBefore: [] as number[], probe: null as unknown };
export const write = (type: string, subject: string, data: Record<string, unknown> = {}) => {
    log.push({ id: String(log.length + 1), type, subject, data });
};
export async function* observe(after: number | null, filter: { subject: string }, signal: AbortSignal) {
    control.opened++;
    if (control.failOpen > 0) {
        control.failOpen--;
        throw new StoreFailure('unreachable', 'connect ECONNREFUSED');
    }
    yield { connected: true } as const;
    let position = after ?? 0;
    while (!signal.aborted) {
        const next = log.find((e) => Number(e.id) > position && e.subject.startsWith(filter.subject));
        if (next === undefined) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            continue;
        }
        if (control.breakBefore.includes(Number(next.id))) {
            control.breakBefore = control.breakBefore.filter((p) => p !== Number(next.id));
            throw new StoreFailure('unreachable', 'the connection was closed');
        }
        position = Number(next.id);
        yield { position, hash: 'h' + next.id, event: next, bytes: 0 };
    }
}
export const storeEventToNimbusEvent = (e: { data: Record<string, unknown> }) => ({ ...e, data: e.data });
export const head = () => Promise.resolve(log.length === 0 ? null : log.length);
export const newest = head;
export const hashAt = (position: number) => Promise.resolve(log[position - 1] === undefined ? null : 'h' + position);
export const prepare = (): Promise<void> => Promise.resolve();
export const probe = () => (control.probe === null ? Promise.resolve() : Promise.reject(control.probe));
`;

const HELPERS = `const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean | Promise<boolean>, ms = 60_000) => {
    const end = Date.now() + ms;
    while (!(await test()) && Date.now() < end) await sleep(10);
};
`;

// ---- M8: one runner, feeds that never end silently, halts that are kept and repaired ----------

const RUNNER_DRIVER = `import { control, write } from './eventstore/store.ts';
import { ensure, load } from './shared/cursor.ts';
import { retry, skip, statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
class MongoNetworkError extends Error {
    override name = 'MongoNetworkError';
}
const handled: string[] = [];
const tries: Record<string, number> = {};
let broken = true;
await ensure([{ id: 'rows_1', start: 'beginning' }], () => Promise.resolve(null));
write('t.a', '/row/a');
write('t.other', '/row/a');
write('t.a', '/row/b');
// The first connect is refused and the feed breaks before event 3: both are a store out of reach.
control.failOpen = 1;
control.breakBefore = [3];
void run({
    id: 'rows_1', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: (e: { id: string }) => {
        tries[e.id] = (tries[e.id] ?? 0) + 1;
        if (e.id === '3' && tries[e.id] === 1) throw new MongoNetworkError('connection 3 to readstore:27017 closed');
        if (e.id === '4' && broken) throw new TypeError('row.status is undefined');
        handled.push(e.id);
        return Promise.resolve();
    },
});
await until(() => handled.length === 2);
write('t.a', '/row/c');
write('t.a', '/row/c');
await until(async () => (await statuses(['rows_1']))[0].state === 'halted');
await sleep(300);
const atHalt = { status: (await statuses(['rows_1']))[0], cursor: await load('rows_1'), handled: [...handled] };
const wrongSkip = await skip('rows_1', '5');
broken = false;
const repaired = await retry('rows_1');
await until(() => handled.length === 4);
write('t.a', '/row/d');
await until(() => handled.length === 5);
await sleep(300);
console.log(JSON.stringify({
    atHalt, wrongSkip, repaired, handled, tries, opened: control.opened,
    after: (await statuses(['rows_1']))[0].state, cursor: await load('rows_1'),
}));
Deno.exit(0);
`;

// Catches the feed that ended for good on a closed connection with /health still OK (EventSourcingDB and
// PostgreSQL both), a halt that needed a restart to clear, and a cursor that moved past the halted event.
Deno.test('a broken or refused feed read reconnects; a halt keeps the cursor and ops retry resumes without a restart', async () => {
    const answer = await once('runner', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, RUNNER_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assert(answer.opened >= 3, `the feed was opened ${answer.opened} times, so it never reconnected`);
    assertEquals(answer.tries['3'], 2, 'a store out of reach counts nothing and is tried again');
    assertEquals(answer.atHalt.handled, ['1', '3'], 'the passed-over type was handled, or an event behind the halt');
    assertEquals(answer.atHalt.status.state, 'halted');
    assertEquals(answer.atHalt.status.event, { id: '4', type: 't.a' });
    assertEquals(answer.atHalt.status.attempts, 3);
    assertEquals(answer.atHalt.status.error, 'TypeError: row.status is undefined');
    assertEquals(answer.atHalt.cursor, 3, 'the cursor moved past the halted event');
    assertEquals(answer.wrongSkip.code, 'WRONG_EVENT');
    assertEquals(answer.repaired, { ok: true, event: { id: '4', type: 't.a' } });
    assertEquals(answer.handled, ['1', '3', '4', '5', '6'], 'after the retry the halted event and the ones behind it');
    assertEquals(answer.after, 'running');
    assertEquals(answer.cursor, 6);
});

const RESTART_DRIVER = `import { db } from './stubs.ts';
import { write } from './eventstore/store.ts';
import { load } from './shared/cursor.ts';
import { skip, statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
// What an earlier run of the worker stored: two failures of event 2 counted, then the process died.
db.collection('subscriptions').docs.push({
    _id: 'rows_1', position: 1, state: 'retrying', event_id: '2', event_type: 't.a',
    error: 'TypeError: row.status is undefined', attempts: 2, since: new Date().toISOString(), failures: { '2': 2 },
});
write('t.a', '/row/a');
write('t.a', '/row/b');
write('t.a', '/row/c');
const handled: string[] = [];
let tries = 0;
void run({
    id: 'rows_1', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: (e: { id: string }) => {
        if (e.id === '2') {
            tries++;
            throw new TypeError('row.status is undefined');
        }
        handled.push(e.id);
        return Promise.resolve();
    },
});
await until(async () => (await statuses(['rows_1']))[0].state === 'halted');
const status = (await statuses(['rows_1']))[0];
const skipped = await skip('rows_1', '2');
await until(async () => handled.includes('3') && (await load('rows_1')) === 3);
console.log(JSON.stringify({ tries, status, skipped, handled, cursor: await load('rows_1') }));
Deno.exit(0);
`;

// Catches failures counted in memory only: a worker restarted in a crash loop gave the event three fresh tries
// each time and never halted.
Deno.test('failures counted before a restart still count: the third failure in all halts, ops skip passes it over', async () => {
    const answer = await once('restart', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, RESTART_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.tries, 1, 'the counts of the earlier run were forgotten');
    assertEquals(answer.status.state, 'halted');
    assertEquals(answer.status.attempts, 3);
    assertEquals(answer.skipped, { ok: true, event: { id: '2', type: 't.a' } });
    // An event of another lane may have been handled before the halt; it is handled again from the cursor.
    assert(
        answer.handled.length >= 1 && answer.handled.every((id: string) => id === '3'),
        'the skipped event was handled',
    );
    assertEquals(answer.cursor, 3);
});

const KEY_DRIVER = `import { write } from './eventstore/store.ts';
import { ensure, load } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
await ensure([{ id: 'rows_1', start: 'beginning' }], () => Promise.resolve(null));
for (const id of ['a', 'b', 'c', 'd']) write('t.a', '/row/' + id);
const applied: string[] = [];
let keyTries = 0;
void run({
    id: 'rows_1', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { id: string; subject: string }) => {
        if (e.id === '3') {
            keyTries++;
            throw new TypeError("Cannot read properties of undefined (reading 'readerId')");
        }
        return e.subject;
    },
    handle: (e: { id: string }) => {
        applied.push(e.id);
        return Promise.resolve();
    },
});
await until(async () => (await statuses(['rows_1']))[0].state === 'halted');
await sleep(300);
const status = (await statuses(['rows_1']))[0];
console.log(JSON.stringify({ applied, keyTries, cursor: await load('rows_1'), status: { state: status.state, event: status.event, attempts: status.attempts } }));
Deno.exit(0);
`;

// Catches a key worked out outside the failure rule: the event was skipped, or the subscription ended unhalted.
Deno.test('an event whose key cannot be worked out halts the subscription after three tries', async () => {
    const answer = await once('key', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, KEY_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.applied, ['1', '2']);
    assertEquals(answer.keyTries, 3);
    assertEquals(answer.cursor, 2, 'the cursor stays before the halted event');
    assertEquals(answer.status, { state: 'halted', event: { id: '3', type: 't.a' }, attempts: 3 });
});

const LANES_DRIVER = `import { write } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
class MongoNetworkError extends Error {
    override name = 'MongoNetworkError';
}
await ensure([{ id: 'rows_1', start: 'beginning' }], () => Promise.resolve(null));
const handled: string[] = [];
const tries: Record<string, number> = {};
let away = true;
write('t.a', '/row/a');
write('t.a', '/row/b');
void run({
    id: 'rows_1', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: (e: { id: string }) => {
        const n = tries[e.id] = (tries[e.id] ?? 0) + 1;
        if (e.id === '1' && away) throw new MongoNetworkError('readstore away');
        if (e.id === '2' && n === 1) throw new MongoNetworkError('readstore away');
        if (e.id === '3' && n === 1) throw new MongoNetworkError('readstore away');
        if (e.id === '3' || e.id === '4') throw new TypeError('bad ' + e.id);
        handled.push(e.id);
        return Promise.resolve();
    },
});
await until(() => handled.includes('2'));
await sleep(300);
const whileOneRetries = (await statuses(['rows_1']))[0];
away = false;
await until(() => handled.includes('1'));
await sleep(300);
const afterBoth = (await statuses(['rows_1']))[0].state;
write('t.a', '/row/c');
write('t.a', '/row/d');
await until(async () => (await statuses(['rows_1']))[0].state === 'halted');
await sleep(300);
const twoHalts = (await statuses(['rows_1']))[0];
console.log(JSON.stringify({ whileOneRetries, afterBoth, twoHalts, tries }));
Deno.exit(0);
`;

// Catches a status that names the lane that failed last: a later event passing showed running (or itself) while
// an earlier one was still stuck. Behind the first halt the other lane is not tried again; it comes after the repair.
Deno.test('with two failing lanes the status names the oldest stuck event, and the first halt stays', async () => {
    const answer = await once('lanes', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, LANES_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.whileOneRetries.state, 'retrying', 'a later lane passing showed the subscription running');
    assertEquals(answer.whileOneRetries.event, { id: '1', type: 't.a' });
    assertEquals(answer.afterBoth, 'running');
    assertEquals(answer.twoHalts.state, 'halted');
    assertEquals(answer.twoHalts.event, { id: '4', type: 't.a' }, 'another lane went on behind the halt');
    assertEquals(answer.twoHalts.attempts, 3);
});

const KEY_ORDER_DRIVER = `import { write } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { retry, statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
const handled: string[] = [];
let broken = true;
await ensure([{ id: 'rows_3', start: 'beginning' }], () => Promise.resolve(null));
// Three events of one key arrive together, so 2 and 3 are queued behind 1 while 1 fails.
write('t.a', '/row/a');
write('t.a', '/row/a');
write('t.a', '/row/a');
void run({
    id: 'rows_3', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: (e: { id: string }) => {
        if (e.id === '1' && broken) throw new TypeError('row.status is undefined');
        handled.push(e.id);
        return Promise.resolve();
    },
});
await until(async () => (await statuses(['rows_3']))[0].state === 'halted');
await sleep(500);
const whileHalted = [...handled];
broken = false;
await retry('rows_3');
await until(() => handled.length === 3);
console.log(JSON.stringify({ whileHalted, handled }));
Deno.exit(0);
`;

// Catches a halted lane that still ran the next queued event of its key: event 2 applied ahead of event 1.
Deno.test('a halted key handles none of its later events before ops retry, then all in log order', async () => {
    const answer = await once('key-order', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, KEY_ORDER_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.whileHalted, [], 'a later event of the halted key was handled');
    assertEquals(answer.handled, ['1', '2', '3']);
});

const FINE_CHARGED_SCHEMA = `export const fineChargedEventDataSchema = {
    safeParse: (data: { id?: unknown; amount?: unknown }) =>
        typeof data.id === 'string' && typeof data.amount === 'number'
            ? { success: true }
            : { success: false, error: 'id: expected string; amount: expected number' },
};
`;

const MALFORMED_DRIVER = `import { write } from './eventstore/store.ts';
import { checkEvent } from './events.ts';
import { ensure } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
const handled: string[] = [];
await ensure([{ id: 'fines_9', start: 'beginning' }], () => Promise.resolve(null));
const type = 'library.fine.fine-charged';
write(type, '/fine/a', { id: 'a', readerId: 'r', loanId: 'l', amount: 5 });
write(type, '/fine/b', { id: 12345, readerId: 'r', loanId: 'l', amount: 'ct-not-a-number' });
write(type, '/fine/c', { id: 'c', readerId: 'r', loanId: 'l', amount: 7 });
void run({
    id: 'fines_9', start: 'beginning', subject: '/fine', types: [type],
    key: (e: { subject: string }) => e.subject,
    handle: (e: { id: string }) => {
        handled.push(e.id);
        return Promise.resolve();
    },
    check: checkEvent as never,
});
await until(async () => (await statuses(['fines_9']))[0].state === 'halted');
await sleep(300);
const status = (await statuses(["fines_9"]))[0];
console.log(JSON.stringify({ handled, status: { state: status.state, event: status.event, attempts: status.attempts } }));
Deno.exit(0);
`;

// Catches a stored event of a handled type whose fields have the wrong JSON types, applied as if it were whole.
Deno.test('a stored event that breaks its schema halts its subscription after three tries and is never applied', async () => {
    for (const store of ['esdb', 'pg'] as const) {
        const answer = await runEmitted((await appFiles('library'))[store], MALFORMED_DRIVER, {
            'eventstore/store.ts': FAKE_STORE,
            // The harness stubs every package, zod too: a stand-in schema with zod's safeParse face.
            'write/fines/fine/core/events/fineCharged.event.ts': FINE_CHARGED_SCHEMA,
        });
        assertEquals(answer.status.state, 'halted', store);
        assertEquals(answer.status.event, { id: '2', type: 'library.fine.fine-charged' }, store);
        assertEquals(answer.status.attempts, 3, store);
        assertEquals(answer.handled.includes('2'), false, `${store}: the malformed event was applied`);
    }
});

const MID_WRITE_DRIVER = `import { write } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { retry, statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
const handled: string[] = [];
let broken = true;
let release!: () => void;
const released = new Promise<void>((resolve) => release = resolve);
await ensure([{ id: 'rows_4', start: 'beginning' }], () => Promise.resolve(null));
write('t.a', '/row/slow');
write('t.a', '/row/bad');
void run({
    id: 'rows_4', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: async (e: { id: string; subject: string }) => {
        if (e.subject === '/row/bad' && broken) throw new TypeError('row.status is undefined');
        // The other lane is still writing to the read store when the halt comes.
        if (e.id === '1') await released;
        handled.push(e.id);
    },
});
await until(async () => (await statuses(['rows_4']))[0].state === 'halted');
const slowDoneAtHalt = handled.includes('1');
await sleep(300);
release();
broken = false;
await retry('rows_4');
write('t.a', '/row/next');
await until(() => handled.includes('3'), 60_000);
console.log(JSON.stringify({ slowDoneAtHalt, handled: [...handled].sort(), state: (await statuses(['rows_4']))[0].state }));
Deno.exit(0);
`;

// Catches a stop that waited for ever on a lane caught mid-write, so the halted subscription never resumed.
Deno.test('a halt while another lane is mid-write: ops retry resumes and the next event is handled', async () => {
    const answer = await once('mid-write', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, MID_WRITE_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.slowDoneAtHalt, false, 'the halt did not come while the other lane was writing');
    assertEquals(answer.handled, ['1', '2', '3']);
    assertEquals(answer.state, 'running');
});

const PM_ANSWERS_DRIVER = `import { db, wiring } from './stubs.ts';
import { concurrencyConflict, illegalTransition, invalidId } from './shared/errors.ts';
import { startProcessManager } from './process/engine.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';
${HELPERS}
const base = { state: {}, position: 1, retired: false, retiredAt: null, timers: {}, nextDue: null, halted: null };
const instances = db.collection('pm_loan_watch');
for (const [id, type] of [['l1', 't.domain'], ['l2', 't.self'], ['l3', 't.race']]) {
    instances.docs.push({ _id: id, ...base, outbox: [{ id: 'loan-watch:' + id + ':7:0', command: type.slice(2), type, data: {} }] });
}
const sent: Record<string, number> = {};
wiring.route = (command: { type: string }) => {
    sent[command.type] = (sent[command.type] ?? 0) + 1;
    if (command.type === 't.domain') return Promise.reject(illegalTransition('domain', 'closed'));
    if (command.type === 't.self') return Promise.reject(invalidId());
    return sent[command.type] <= 2 ? Promise.reject(concurrencyConflict('race', 3)) : Promise.resolve();
};
startProcessManager(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const doc = (id: string) => instances.docs.find((d: { _id: string }) => d._id === id);
await until(() => doc('l2').halted !== null && doc('l3').outbox.length === 0 && doc('l1').outbox.length === 0, 60_000);
await sleep(1500);
console.log(JSON.stringify({
    sent,
    domain: { halted: doc('l1').halted, outbox: doc('l1').outbox.length },
    self: { halted: doc('l2').halted, outbox: doc('l2').outbox.length },
    race: { halted: doc('l3').halted, outbox: doc('l3').outbox.length, failures: doc('l3').failures ?? 0 },
}));
Deno.exit(0);
`;

// Catches a refusal of the command itself (invalid id, malformed payload) taken as a final domain answer and
// dropped after one send, and a domain refusal or a lost race counted toward a halt (D12).
Deno.test('process manager commands: a domain refusal is final after one send, its own refusal halts after three, a lost race never counts', async () => {
    const answer = await once(
        'pm-answers',
        async () => runEmitted((await appFiles('library')).esdb, PM_ANSWERS_DRIVER),
    );
    assertEquals(answer.sent['t.domain'], 1, 'a domain refusal was sent again');
    assertEquals(answer.domain, { halted: null, outbox: 0 });
    assertEquals(answer.sent['t.self'], 3, 'a refusal of the command itself is sent exactly three times');
    assertEquals(answer.self.halted.command, { id: 'loan-watch:l2:7:0', type: 'self' });
    assertEquals(answer.self.halted.attempts, 3);
    assertEquals(answer.self.outbox, 1, 'the halted instance keeps the command it owes');
    assertEquals(answer.sent['t.race'], 3);
    assertEquals(answer.race, { halted: null, outbox: 0, failures: 0 });
});

const PM_LATER_EVENT_DRIVER = `import { db, wiring } from './stubs.ts';
import { invalidId } from './shared/errors.ts';
import { handleFeedEvent, startProcessManager } from './process/engine.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';
${HELPERS}
const instances = db.collection('pm_loan_watch');
instances.docs.push({
    _id: 'l1', state: { id: 'l1' }, position: 1, retired: false, retiredAt: null, timers: {}, nextDue: null, halted: null,
    outbox: [{ id: 'loan-watch:l1:1:0', command: 'self', type: 't.self', data: {} }],
});
let sent = 0;
wiring.route = () => {
    sent++;
    return Promise.reject(invalidId());
};
startProcessManager(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const doc = () => instances.docs.find((d: { _id: string }) => d._id === 'l1');
await until(() => sent === 2 && doc().failures === 2, 60_000);
await handleFeedEvent(loanWatchProcessManager, 'test')({
    id: '5', position: 5, type: 'library.loan.loan-renewed', time: new Date().toISOString(), data: { id: 'l1', dueAt: 'd5' },
});
const afterEvent = { failures: doc().failures ?? 0, position: doc().position };
await until(() => doc().halted !== null, 60_000);
await sleep(1500);
console.log(JSON.stringify({ sent, afterEvent, halted: doc().halted, outbox: doc().outbox.length }));
Deno.exit(0);
`;

// Catches a later event of the instance that cleared the count of a command still failing in its outbox, so the
// command was sent more than three times (and three more after a restart).
Deno.test('a later event of a process instance keeps the failure count of the command still in its outbox', async () => {
    const answer = await once(
        'pm-later-event',
        async () => runEmitted((await appFiles('library')).esdb, PM_LATER_EVENT_DRIVER),
    );
    assertEquals(answer.afterEvent, { failures: 2, position: 5 }, 'the applied event reset the count');
    assertEquals(answer.sent, 3, 'the failing command is sent exactly three times');
    assertEquals(answer.halted.command, { id: 'loan-watch:l1:1:0', type: 'self' });
    assertEquals(answer.halted.attempts, 3);
    assertEquals(answer.outbox, 1);
});

const POLICY_ANSWERS_DRIVER = `import { write } from './eventstore/store.ts';
import { wiring } from './stubs.ts';
import { illegalTransition, invalidId } from './shared/errors.ts';
import { ensure } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
import { keyBlockOnFee, onBlockOnFee } from './policies/blockOnFee.policy.ts';
${HELPERS}
const type = 'library.fine.fine-charged';
await ensure([{ id: 'policy_block_on_fee_1', start: 'beginning' }], () => Promise.resolve(null));
write(type, '/fine/f1', { id: 'f1', readerId: 'closed-reader', loanId: 'l', amount: 5 });
write(type, '/fine/f2', { id: 'f2', readerId: 'bad-reader', loanId: 'l', amount: 5 });
const sent: Record<string, number> = {};
wiring.route = (command: { data: { id: string } }) => {
    sent[command.data.id] = (sent[command.data.id] ?? 0) + 1;
    return Promise.reject(command.data.id === 'closed-reader' ? illegalTransition('block-reader', 'closed') : invalidId());
};
void run({
    id: 'policy_block_on_fee_1', start: 'beginning', subject: '/fine', types: [type],
    key: keyBlockOnFee as never, handle: onBlockOnFee as never,
});
await until(async () => (await statuses(['policy_block_on_fee_1']))[0].state === 'halted');
await sleep(500);
const status = (await statuses(['policy_block_on_fee_1']))[0];
console.log(JSON.stringify({ sent, status: { state: status.state, event: status.event, attempts: status.attempts } }));
Deno.exit(0);
`;

// The same three answers for a policy: a domain refusal ends the reaction, the command's own refusal halts at three.
Deno.test('policy commands: a domain refusal is final after one send, a refusal of the command itself halts after three', async () => {
    for (const store of ['esdb', 'pg'] as const) {
        const answer = await runEmitted((await appFiles('library'))[store], POLICY_ANSWERS_DRIVER, {
            'eventstore/store.ts': FAKE_STORE,
        });
        assertEquals(answer.sent['closed-reader'], 1, `${store}: a domain refusal was sent again`);
        assertEquals(answer.sent['bad-reader'], 3, `${store}: the command's own refusal is sent exactly three times`);
        assertEquals(answer.status, {
            state: 'halted',
            event: { id: '2', type: 'library.fine.fine-charged' },
            attempts: 3,
        });
    }
});

const WRAPPED_DRIVER = `import { StoreFailure, write } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
await ensure([{ id: 'rows_5', start: 'beginning' }], () => Promise.resolve(null));
write('t.a', '/row/a');
void run({
    id: 'rows_5', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: () => {
        const store = new StoreFailure('refused', 'schema conflict: data does not match the event schema');
        return Promise.reject(new Error('the projection could not write its row', { cause: store }));
    },
});
await until(async () => (await statuses(['rows_5']))[0].state === 'halted');
console.log(JSON.stringify((await statuses(['rows_5']))[0]));
Deno.exit(0);
`;

// Catches a halt that names only the wrapper: the operator cannot tell a lost race from a broken command.
Deno.test('a halt on a wrapped error stores the root cause: the schema conflict is named', async () => {
    const answer = await once('wrapped', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, WRAPPED_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.state, 'halted');
    assertStringIncludes(answer.error, 'Error: the projection could not write its row');
    assertStringIncludes(answer.error, 'StoreFailure: schema conflict: data does not match the event schema');
});

// ---- M1: the store's own answer, read on both stores ------------------------------------------

const ESDB_DRIVER = `import { append, classify, head, observe, probe, StoreFailure } from './eventstore/store.ts';
import { isMisconfigured } from './shared/failure.ts';
import { lostRace } from './write/decide.ts';

let answer: { status: number; body: string; server?: string | null } = { status: 200, body: '' };
let stream: string[] = [];
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, (request) => {
    const headers = new Headers({ 'content-type': 'application/x-ndjson' });
    if (answer.server !== null) headers.set('server', answer.server ?? 'EventSourcingDB/1.3.0');
    if (new URL(request.url).pathname.endsWith('observe-events') || new URL(request.url).pathname.endsWith('read-events')) {
        return new Response(stream.join('\\n') + '\\n', { status: 200, headers });
    }
    return new Response(answer.body, { status: answer.status, headers });
});
Deno.env.set('ESDB_URL', 'http://127.0.0.1:' + server.addr.port);
Deno.env.set('ESDB_API_TOKEN', 'token');

const failure = async (status: number, body: string, server?: string | null) => {
    answer = { status, body, server };
    try {
        await append([{ type: 't.a', subject: '/a', source: 's', data: {} } as never], []);
        return 'written';
    } catch (error) {
        return { kind: error instanceof StoreFailure ? error.kind : String(error), classified: classify(error), lostRace: lostRace(error), misconfigured: isMisconfigured(error) };
    }
};
const END = JSON.stringify({ type: 'end', data: {} });
const refused = (code: string) =>
    JSON.stringify({ type: 'error', data: { code: 'https://docs.eventsourcingdb.io/errors/' + code, description: 'x' } }) + '\\n' + END + '\\n';
const lost = await failure(200, refused('precondition-violated'));
const schema = await failure(200, refused('event-schema-violated'));
const stored = await failure(200, JSON.stringify({ type: 'event', data: {} }) + '\\n' + END + '\\n');
const token = await failure(401, 'unauthorized');
const busy = await failure(503, 'service unavailable');
// A proxy in front of the store answers without the store's header: an outage, never a configuration error.
const proxy = await failure(503, 'bad gateway', null);
const probeOf = async (status: number, body: string, server?: string | null) => {
    answer = { status, body, server };
    try {
        await probe();
        return 'passed';
    } catch (error) {
        return isMisconfigured(error) ? 'misconfigured' : String(classify(error));
    }
};
const verified = JSON.stringify({ type: 'event', data: { type: 'io.eventsourcingdb.api.token-verified', data: {} } });
const stranger = await probeOf(200, 'ok', null);
const strangerWithHeader = await probeOf(200, '{"type":"something.else"}');
const bareStore = await probeOf(200, verified, null);
answer = { status: 200, body: '' };

const event = (id: string) => JSON.stringify({ type: 'event', data: { id, type: 't.a', subject: '/a', data: {} } });
stream = [event('1'), JSON.stringify({ type: 'heartbeat', data: {} }), event('2')];
const fed: unknown[] = [];
let end = 'none';
try {
    for await (const item of observe(null, { subject: '/', types: ['t.a'] }, new AbortController().signal)) {
        fed.push('connected' in item ? 'connected' : item.position);
    }
} catch (error) {
    end = String(classify(error));
}
stream = [event('7'), END];
const newest = await head();
answer = { status: 401, body: 'unauthorized' };
let probed = 'passed';
try {
    await probe();
} catch (error) {
    probed = isMisconfigured(error) ? 'misconfigured' : String(error);
}
await server.shutdown();
console.log(JSON.stringify({ lost, schema, stored, token, busy, proxy, stranger, strangerWithHeader, bareStore, fed, end, newest, probed }));
`;

// Catches a schema violation retried as a lost race (its code was not read), a wrong token retried as an
// outage, and a stream the store closed taken as the end of the feed.
Deno.test('EventSourcingDB: the answer of the store tells a lost race, a refusal, a bad token and an outage apart', async () => {
    const answer = await once('esdbStore', async () => runEmitted((await appFiles('library')).esdb, ESDB_DRIVER));
    assertEquals(answer.lost, { kind: 'conflict', classified: 'transient', lostRace: true, misconfigured: false });
    assertEquals(answer.schema, { kind: 'refused', classified: 'fatal', lostRace: false, misconfigured: false });
    assertEquals(answer.stored, 'written');
    assertEquals(answer.token, {
        kind: 'misconfigured',
        classified: 'misconfigured',
        lostRace: false,
        misconfigured: true,
    });
    assertEquals(answer.busy, { kind: 'unreachable', classified: 'transient', lostRace: false, misconfigured: false });
    assertEquals(answer.proxy, { kind: 'unreachable', classified: 'transient', lostRace: false, misconfigured: false });
    // The probe knows the store by the token answer every SDK reads, never by a header an SDK cannot see.
    assertEquals(answer.stranger, 'misconfigured', 'a server that is not EventSourcingDB was trusted');
    assertEquals(answer.strangerWithHeader, 'misconfigured');
    assertEquals(answer.bareStore, 'passed');
    assertEquals(answer.fed, ['connected', 1, 2]);
    assertEquals(answer.end, 'transient', 'a closed stream must be read as an outage, never as the end');
    assertEquals(answer.newest, 7);
    assertEquals(answer.probed, 'misconfigured');
});

const PG_CLASSIFY_DRIVER = `import { Exception } from './stubs.ts';
import { classify, isMisconfigured } from './shared/failure.ts';

const coded = (message: string, code: unknown) => Object.assign(new Error(message), { code });
const kinds = (error: unknown) => isMisconfigured(error) ? 'misconfigured' : classify(error);
console.log(JSON.stringify({
    connectionClosed: kinds(coded('write CONNECTION_CLOSED postgres:5432', 'CONNECTION_CLOSED')),
    connectTimeout: kinds(coded('write CONNECT_TIMEOUT postgres:5432', 'CONNECT_TIMEOUT')),
    connectionFailure: kinds(coded('the connection was lost', '08006')),
    adminShutdown: kinds(coded('terminating connection due to administrator command', '57P01')),
    startingUp: kinds(coded('the database system is starting up', '57P03')),
    deadlock: kinds(coded('deadlock detected', '40P01')),
    serialization: kinds(coded('could not serialize access', '40001')),
    refused: kinds(coded('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED')),
    nameLookupLater: kinds(coded('getaddrinfo EAI_AGAIN postgres', 'EAI_AGAIN')),
    wrongPassword: kinds(coded('password authentication failed for user "app"', '28P01')),
    noDatabase: kinds(coded('database "app" does not exist', '3D000')),
    lostRace: kinds(new Exception('CONFLICT', 'moved', { errorCode: 'CONCURRENCY_CONFLICT' }, 409)),
    refusal: kinds(new Exception('CONFLICT', 'not allowed', { errorCode: 'ILLEGAL_TRANSITION' }, 409)),
    mongoAway: kinds(Object.assign(new Error('closed'), { name: 'MongoNetworkError' })),
    mongoAuth: kinds(Object.assign(new Error('auth'), { name: 'MongoServerError', code: 18 })),
    uniqueViolation: kinds(coded('duplicate key value violates unique constraint', '23505')),
    badJson: kinds(coded('invalid input syntax for type json', '22P02')),
    numericCode: kinds(coded('unrecognized stage', 40001)),
    typeError: kinds(new TypeError('row.status is undefined')),
}));
`;

// Catches a wrong password or a missing database retried without end, and a store restart that halted feeds.
Deno.test('PostgreSQL: a lost connection is transient, a bad login is misconfigured, a refused statement is fatal', async () => {
    const answer = await once('pgClassify', async () => {
        const { pg } = await appFiles('library');
        return runEmitted(pg, PG_CLASSIFY_DRIVER);
    });
    assertEquals(answer, {
        connectionClosed: 'transient',
        connectTimeout: 'transient',
        connectionFailure: 'transient',
        adminShutdown: 'transient',
        startingUp: 'transient',
        deadlock: 'transient',
        serialization: 'transient',
        refused: 'transient',
        nameLookupLater: 'transient',
        wrongPassword: 'misconfigured',
        noDatabase: 'misconfigured',
        lostRace: 'transient',
        refusal: 'refusal',
        mongoAway: 'transient',
        mongoAuth: 'misconfigured',
        uniqueViolation: 'fatal',
        badJson: 'fatal',
        numericCode: 'fatal',
        typeError: 'fatal',
    });
});

// ---- M16: roles, boot probes, the ops CLI -----------------------------------------------------

const BOOT_DRIVER = `import { control } from './eventstore/store.ts';
import { Misconfigured } from './shared/errors.ts';
import { probeStores, role } from './shared/boot.ts';

if (Deno.args[0] === 'role') {
    console.log(JSON.stringify({ role: role() }));
} else {
    control.probe = new Misconfigured('the token was refused');
    await probeStores();
    console.log(JSON.stringify({ booted: true }));
}
`;

// Catches an app that boots as both roles when APP_ROLE is missing, and one that waits for ever on a wrong token.
Deno.test('boot: an unset role exits 64, a store set up wrong exits 78 with the store named', async () => {
    const { esdb } = await appFiles('library');
    const extra = { 'eventstore/store.ts': FAKE_STORE };
    const unset = await runEmittedRaw(esdb, BOOT_DRIVER, extra, ['role'], { APP_ROLE: '' });
    assertEquals(unset.code, 64);
    assertStringIncludes(unset.stderr, 'APP_ROLE must be one of api, worker, all');
    const worker = await runEmittedRaw(esdb, BOOT_DRIVER, extra, ['role'], { APP_ROLE: 'worker' });
    assertEquals(JSON.parse(worker.stdout), { role: 'worker' });
    const wrong = await runEmittedRaw(esdb, BOOT_DRIVER, extra, ['probe'], { APP_ROLE: 'api' });
    assertEquals(wrong.code, 78);
    assertStringIncludes(wrong.stderr, 'configuration error: eventStore: ');
});

// The registry store starts answering something no retry fixes: the feed task ends, so must the worker.
const DEAD_FEED_DRIVER = `import { db } from './stubs.ts';
import { write } from './eventstore/store.ts';
import { startHeartbeat } from './shared/heartbeat.ts';
import { startWorker } from './wiring.ts';
${HELPERS}
const file = Deno.env.get('OPS_HEARTBEAT')!;
const beating = () => {
    try {
        Deno.statSync(file);
        return true;
    } catch {
        return false;
    }
};
await startWorker(startHeartbeat());
await until(beating, 60_000);
console.log(JSON.stringify({ beating: beating() }));
db.hooks.before = (turn: { collection: string }) => {
    if (turn.collection === 'subscriptions') throw new TypeError('the registry answered nonsense');
};
write('library.fine.fine-charged', '/fine/a', { id: 'a', readerId: 'r', loanId: 'l', amount: 5 });
await sleep(60_000);
console.log(JSON.stringify({ stillRunning: true, beating: beating() }));
Deno.exit(0);
`;

// Catches a worker whose feed died while its heartbeat kept `ops status --alive` at 0, so nothing restarted it.
Deno.test('worker: a feed task that ends stops the heartbeat and ends the process with exit 1', async () => {
    const { esdb } = await appFiles('library');
    const beat = await Deno.makeTempFile({ prefix: 'esdm-beat-' });
    try {
        const out = await runEmittedRaw(esdb, DEAD_FEED_DRIVER, { 'eventstore/store.ts': FAKE_STORE }, [], {
            APP_ROLE: 'worker',
            OPS_HEARTBEAT: beat,
        });
        assertEquals(out.stdout.split('\n'), [JSON.stringify({ beating: true })], out.stderr);
        assertEquals(out.code, 1, out.stderr);
        assertEquals(await Deno.stat(beat).then(() => true, () => false), false);
    } finally {
        await Deno.remove(beat).catch(() => {});
    }
});

const UNRESOLVED_DRIVER = `import { probe } from './eventstore/store.ts';
import { probeReadStore } from './shared/boot.ts';
import { isMisconfigured } from './shared/failure.ts';

const kind = async (call: () => Promise<void>) => {
    try {
        await call();
        return 'answered';
    } catch (error) {
        return isMisconfigured(error) ? 'misconfigured' : 'waits';
    }
};
console.log(JSON.stringify({ eventStore: await kind(probe), readStore: await kind(probeReadStore) }));
Deno.exit(0);
`;

// Catches a boot that waited for ever on a stopped store: a missing service name answers EAI_AGAIN, not ENOTFOUND.
Deno.test('boot: a store host name that does not resolve is a configuration error on both stores', async () => {
    const { esdb, pg } = await appFiles('library');
    const env = {
        ESDB_URL: 'http://w3-no-such-store:3000',
        ESDB_API_TOKEN: 'token',
        POSTGRES_URL: 'postgres://app:pw@w3-no-such-store:5432/app',
        MONGO_URL: 'mongodb://w3-no-such-store:27017',
        MONGO_DB: 'app',
    };
    for (const files of [esdb, pg]) {
        const out = await runEmittedRaw(files, UNRESOLVED_DRIVER, {}, [], env);
        assertEquals(JSON.parse(out.stdout), { eventStore: 'misconfigured', readStore: 'misconfigured' }, out.stderr);
    }
});

const SCHEMA_CONFLICT_DRIVER = `import { db } from './stubs.ts';
import { ensureIndexes } from './mongodb.ts';
import { atBoot } from './shared/boot.ts';
import { classify, isMisconfigured } from './shared/failure.ts';

const coded = (message: string, code: unknown) => Object.assign(new Error(message), { code });
const kinds = (error: unknown) => isMisconfigured(error) ? 'misconfigured' : classify(error);
console.error(JSON.stringify({
    pgTableExists: kinds(coded('relation "eventstore_payload" already exists', '42P07')),
    pgObjectExists: kinds(coded('constraint "eventstore_unique" already exists', '42710')),
    mongoOptions: kinds(Object.assign(new Error('Index already exists with different options'), { name: 'MongoServerError', code: 85 })),
    mongoKeys: kinds(Object.assign(new Error('Index already exists with a different name'), { name: 'MongoServerError', code: 86 })),
    mongoExists: kinds(Object.assign(new Error('Index with name: by_email already exists'), { name: 'MongoServerError', code: 68 })),
}));
// A stale index of the same name with other options is left in the read store.
const stale = db.collection('rm_loans');
stale.createIndexes = () =>
    Promise.reject(Object.assign(new Error('An existing index has the same name as the requested index'), { name: 'MongoServerError', code: 85 }));
await atBoot('readStore indexes', ensureIndexes);
console.log('booted');
`;

// Catches a schema the app cannot create (an index or object that already exists otherwise) logged and skipped, or
// waited for at boot: it is a configuration error, exit 78.
Deno.test('boot: a stale index or schema object of the same name is a configuration error, exit 78', async () => {
    for (const [store, files] of Object.entries(await appFiles('library'))) {
        const started = Date.now();
        const out = await runEmittedRaw(files, SCHEMA_CONFLICT_DRIVER, {}, [], { MONGO_DB: 'app' });
        assertEquals(out.code, 78, out.stdout + out.stderr);
        assert(Date.now() - started < 30000, 'the boot did not end in bounded time');
        assertStringIncludes(out.stderr, 'configuration error: readStore indexes: ');
        const kinds = JSON.parse(out.stderr.split('\n')[0]);
        assertEquals(kinds.mongoOptions, 'misconfigured');
        assertEquals(kinds.mongoKeys, 'misconfigured');
        assertEquals(kinds.mongoExists, 'misconfigured');
        // SQLSTATEs are read by the PostgreSQL store only.
        if (store === 'pg') {
            assertEquals([kinds.pgTableExists, kinds.pgObjectExists], ['misconfigured', 'misconfigured']);
        }
    }
});

const HEALTH_SHAPE_DRIVER = `import { healthReport } from './shared/health.ts';
import { ensure } from './shared/cursor.ts';
import { halt, haltProcess, register, statuses } from './shared/registry.ts';

await ensure([{ id: 'titles_1', start: 'beginning' }, { id: 'fines_1', start: 'beginning' }], () => Promise.resolve(null));
await register('titles_1');
await register('fines_1');
await halt('titles_1', { id: '137', type: 'library.title.title-cataloged' }, 'TypeError: row.status is undefined', 3);
await haltProcess('loan-watch', 'loan-1', {
    error: 'Exception: refused', command: { id: 'out-1', type: 'check-out-copy' }, event: null, attempts: 3,
}, {});
await haltProcess('loan-watch', 'loan-2', {
    error: 'TypeError: bad event', command: null, event: { id: '9', type: 'library.loan.loan-opened' }, attempts: 3,
}, {});
const report = await healthReport(['titles_1', 'fines_1'], ['loan-watch']);
console.log(JSON.stringify({ report, listed: await statuses(['titles_1', 'fines_1']) }));
`;

// Catches halt entries out of the 1002 section 3 shape: a halted entry without state, a command without its id.
Deno.test('health: halted subscription and process entries carry every 1002 section 3 field', async () => {
    const isoDate = (v: unknown) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
    for (const files of Object.values(await appFiles('library'))) {
        const { report, listed } = await runEmitted(files, HEALTH_SHAPE_DRIVER);
        assertEquals(report.status, { subscriptions: 'HALTED', processes: 'HALTED', worker: 'OK' });
        assertEquals(report.degraded, []);
        assertEquals(report.haltedSubscriptions.length, 1);
        const sub = report.haltedSubscriptions[0];
        assertEquals(Object.keys(sub).sort(), ['attempts', 'error', 'event', 'id', 'since', 'state']);
        assertEquals(sub.id, 'titles_1');
        assertEquals(sub.state, 'halted');
        assertEquals(sub.event, { id: '137', type: 'library.title.title-cataloged' });
        assertEquals(sub.error, 'TypeError: row.status is undefined');
        assertEquals(sub.attempts, 3);
        assert(isoDate(sub.since));
        const running = listed.find((e: { id: string }) => e.id === 'fines_1');
        assertEquals([running.state, running.event ?? null, running.error ?? null, running.attempts ?? 0], [
            'running',
            null,
            null,
            0,
        ]);
        const [byCommand, byEvent] = [...report.haltedProcesses].sort((a, b) => (a.instance < b.instance ? -1 : 1));
        assertEquals(Object.keys(byCommand).sort(), ['attempts', 'command', 'error', 'id', 'instance', 'since']);
        assertEquals(byCommand.id, 'pm_loan_watch_1');
        assertEquals(byCommand.command, { id: 'out-1', type: 'check-out-copy' });
        assertEquals([byCommand.error, byCommand.attempts], ['Exception: refused', 3]);
        assert(isoDate(byCommand.since));
        assertEquals(byEvent.command, null);
        assertEquals(byEvent.event, { id: '9', type: 'library.loan.loan-opened' });
        assertEquals(Object.keys(byEvent).sort(), ['attempts', 'command', 'error', 'event', 'id', 'instance', 'since']);
    }
});

// Catches a subscription that runs but is missing from /health/subscriptions (a process manager feed, say).
Deno.test('/health/subscriptions lists every subscription of the model, process manager feeds included', async () => {
    const snakeOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('-', '_').toLowerCase();
    for (const app of ['library', 'external-systems', 'trials', 'orders', 'manufacturing']) {
        const model = createModel(await loadDirectory(example(app)));
        model.wiring = await loadWiring(example(app), null);
        const expected = [
            ...new Set(model.boundedContexts.flatMap((c) => c.readModels.map((rm) => snakeOf(rm.name) + '_1'))),
            ...model.policies.map((p) => 'policy_' + snakeOf(p.name) + '_1'),
            ...model.processManagers.map((pm) => 'pm_' + snakeOf(pm.name) + '_1'),
            ...model.eventHandlers.map((h) => 'handler_' + snakeOf(h.name) + '_1'),
        ].sort();
        for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
            const files = adapter.generate(model, { appName: app }).files();
            const listed = [...files.get('src/names.ts')!.matchAll(/^ {4}'([a-z0-9_]+)',$/gm)].map((m) => m[1])
                .filter((id) => /_1$/.test(id)).sort();
            assertEquals(listed, expected, `${app}: SUBSCRIPTION_IDS is not the model's full list`);
            const run = [...files.get('src/wiring.ts')!.matchAll(/^ {8}id: '([a-z0-9_]+)',$/gm)].map((m) => m[1])
                .sort();
            assertEquals(run, expected, `${app}: the worker runs other subscriptions than /health lists`);
            assertStringIncludes(files.get('src/http.ts')!, 'statuses(SUBSCRIPTION_IDS)');
        }
    }
});

const INDEX_PROBLEMS_DRIVER = `import { schemaProblems } from './eventstore/db.ts';
const ours = [
    { indexname: 'eventstore_aggregate_aggregate_id_playhead_key', tablename: 'eventstore',
      indexdef: 'CREATE UNIQUE INDEX eventstore_aggregate_aggregate_id_playhead_key ON public.eventstore USING btree (aggregate, aggregate_id, playhead)' },
    { indexname: 'eventstore_payload', tablename: 'eventstore',
      indexdef: 'CREATE INDEX eventstore_payload ON public.eventstore USING gin (payload jsonb_path_ops)' },
];
const columns = ['id', 'aggregate', 'aggregate_id', 'playhead', 'event', 'source', 'correlation_id', 'payload', 'recorded_on'];
const at = (indexes: typeof ours) => schemaProblems({ present: true, columns, indexes });
const elsewhere = [ours[0], { ...ours[1], tablename: 'other', indexdef: 'CREATE INDEX eventstore_payload ON public.other USING gin (payload jsonb_path_ops)' }];
console.log(JSON.stringify({ ours: at(ours), elsewhere: at(elsewhere), missing: at([ours[1]]) }));
`;

// Catches a needed PostgreSQL index taken as present because an index of its name sits on another table.
Deno.test('PostgreSQL: an event store index of the right name on another table, or missing, is reported', async () => {
    const answer = await runEmitted((await appFiles('library')).pg, INDEX_PROBLEMS_DRIVER);
    assertEquals(answer.ours, []);
    assertEquals(answer.elsewhere.length, 1);
    assertStringIncludes(answer.elsewhere[0], 'eventstore_payload is not the event store');
    assertEquals(answer.missing, ['index eventstore_aggregate_aggregate_id_playhead_key is missing']);
});

const OPS_DRIVER = `const config = new URL('../deno.json', import.meta.url).pathname;
const ops = new URL('./ops.ts', import.meta.url).pathname;
const beat = await Deno.makeTempFile();
const call = async (args: string[]) => {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', '--no-lock', '--config', config, ops, ...args],
        env: { OPS_HEARTBEAT: beat, MONGO_URL: 'mongodb://stub' },
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const text = new TextDecoder().decode(out.stdout).trim();
    return { code: out.code, lines: text === '' ? 0 : text.split('\\n').length, body: text === '' ? null : JSON.parse(text.split('\\n').at(-1)!) };
};
const fresh = new Date().toISOString();
await Deno.writeTextFile(beat, fresh + '\\n');
const alive = await call(['status', '--alive']);
await Deno.writeTextFile(beat, new Date(Date.now() - 60_000).toISOString() + '\\n');
const stale = await call(['status', '--alive']);
await Deno.remove(beat);
const none = await call(['status', '--alive']);
const status = await call(['status']);
const unknown = await call(['retry', 'nope_1']);
const notHalted = await call(['retry', 'titles_1']);
const noPm = await call(['retry-instance', 'pm_nope_1', 'x']);
const noInstance = await call(['retry-instance', 'pm_loan_watch_1', 'x']);
const usage = await call(['skip', 'titles_1']);
console.log(JSON.stringify({ fresh, alive, stale, none, status, unknown, notHalted, noPm, noInstance, usage }));
`;

// Catches a repair CLI that prints logs into its JSON answer or answers every failure with one exit code.
Deno.test('ops: one JSON document per command, exit 0 ok, 1 refused, 2 unknown id, 64 usage; --alive reads the beat', async () => {
    const answer = await once('ops', async () => runEmitted((await appFiles('library')).esdb, OPS_DRIVER));
    assertEquals(answer.alive, { code: 0, lines: 1, body: { alive: true, beat: answer.fresh } });
    assertEquals(answer.stale.code, 1);
    assertEquals(answer.stale.body.alive, false);
    assertEquals(answer.none, { code: 1, lines: 1, body: { alive: false, beat: null } });
    assertEquals(answer.status.code, 0);
    assertEquals(answer.status.lines, 1);
    assertEquals(answer.status.body.status, { subscriptions: 'OK', processes: 'OK', worker: 'OK' });
    assertEquals(answer.status.body.subscriptions.length, 11);
    assertEquals(answer.status.body.haltedSubscriptions, []);
    assertEquals(answer.unknown.code, 2);
    assertEquals(answer.unknown.body.error, 'UNKNOWN_SUBSCRIPTION');
    assertEquals(answer.notHalted.code, 1);
    assertEquals(answer.notHalted.body.error, 'NOT_HALTED');
    assertEquals(answer.noPm.code, 2);
    assertEquals(answer.noPm.body.error, 'UNKNOWN_PROCESS');
    assertEquals(answer.noInstance.code, 2);
    assertEquals(answer.noInstance.body.error, 'UNKNOWN_INSTANCE');
    assertEquals(answer.usage.code, 64);
    assertEquals(answer.usage.lines, 0);
});

// ---- M11: a halted instance keeps its events in an inbox -------------------------------------

const INBOX_DRIVER = `import { db } from './stubs.ts';
import { handleFeedEvent, retryInstance, tick } from './process/engine.ts';
import { haltedProcesses } from './shared/registry.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';
${HELPERS}
let broken = true;
const seen: string[] = [];
const def = {
    ...loanWatchProcessManager,
    reactions: loanWatchProcessManager.reactions.map((reaction) => ({
        ...reaction,
        set: reaction.set === null ? null : (state: Record<string, unknown>, event: Record<string, unknown>) => {
            seen.push(String(event['dueAt']));
            if (broken) throw new TypeError('dueAt is not a date');
            return reaction.set!(state, event);
        },
    })),
};
const feed = handleFeedEvent(def, 'test');
const event = (id: string, type: string, dueAt: string) => ({
    id, position: Number(id), type: 'library.loan.' + type, time: new Date().toISOString(), data: { id: 'l1', dueAt },
});
// The instance fails on its first event: there is no document yet, the halt must create one.
await feed(event('1', 'loan-opened', 'd1'));
await feed(event('2', 'loan-renewed', 'd2'));
const instances = db.collection('pm_loan_watch');
const halted = await haltedProcesses(['loan-watch']);
const inbox = db.collection('pm_loan_watch_inbox').docs.map((d: { _id: string }) => d._id);
broken = false;
const repaired = await retryInstance('loan-watch', 'l1');
await tick(def, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await until(() => db.collection('pm_loan_watch_inbox').docs.length === 0);
await tick(def, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await sleep(100);
const doc = instances.docs[0];
console.log(JSON.stringify({
    halted, inbox, repaired, seen, after: { halted: doc.halted, deadline: doc.state.deadline, position: doc.position, parked: doc.parked ?? null },
}));
Deno.exit(0);
`;

// Catches an instance that failed on its first event and left no trace (no document to halt), and events of a
// halted instance applied around the one that halted it, or dropped.
Deno.test('a process instance that fails on its first event halts with a document; its events wait in order', async () => {
    const answer = await once('inbox', async () => runEmitted((await appFiles('library')).esdb, INBOX_DRIVER));
    assertEquals(answer.halted.length, 1);
    assertEquals(answer.halted[0].id, 'pm_loan_watch_1');
    assertEquals(answer.halted[0].instance, 'l1');
    assertEquals(answer.halted[0].command, null);
    assertEquals(answer.halted[0].event, { id: '1', type: 'library.loan.loan-opened' });
    assertEquals(answer.halted[0].attempts, 3);
    assertEquals(answer.inbox, ['l1:1', 'l1:2'], 'the halted event and the one behind it wait in the inbox');
    assertEquals(answer.repaired, {
        ok: true,
        command: null,
        event: { id: '1', type: 'library.loan.loan-opened' },
        inbox: 2,
    });
    assertEquals(
        answer.seen,
        ['d1', 'd1', 'd1', 'd1', 'd2'],
        'retried three times, then in feed order after the repair',
    );
    assertEquals(answer.after, { halted: null, deadline: 'd2', position: 2, parked: null });
});

const STEP_COUNT_DRIVER = `import { db } from './stubs.ts';
import { handleFeedEvent } from './process/engine.ts';
import { haltedProcesses } from './shared/registry.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';
let failing = 2;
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
// Two failures of a timer step are on record; the event is another step and starts its own count.
const instances = db.collection('pm_loan_watch');
await instances.insertOne({ _id: 'l1', state: {}, stepFailures: 2, failingStep: 'timer:remind:a1' });
await handleFeedEvent(def, 'test')({
    id: '7', position: 7, type: 'library.loan.loan-opened', time: new Date().toISOString(), data: { id: 'l1', dueAt: 'd1' },
});
const doc = instances.docs[0];
console.log(JSON.stringify({
    halted: await haltedProcesses(['loan-watch']), position: doc.position, count: doc.stepFailures ?? null,
    step: doc.failingStep ?? null,
}));
Deno.exit(0);
`;

// Catches a step count shared by different steps: two timer failures plus one event failure halted the instance.
Deno.test('a process step counts only its own failures; a different step starts again at one', async () => {
    const answer = await once('stepCount', async () => runEmitted((await appFiles('library')).esdb, STEP_COUNT_DRIVER));
    assertEquals(answer.halted, [], 'the event halted on the failures of another step');
    assertEquals(answer.position, 7);
    assertEquals(answer.count, null, 'a step that went through clears the count');
    assertEquals(answer.step, null);
});

// ---- the outbound handler fails under the rule, with a key the receiver can deduplicate -------

const HANDLER_DRIVER = `const calls: { key: string | null }[] = [];
let failNext = 100;
const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, (request) => {
    calls.push({ key: request.headers.get('idempotency-key') });
    if (failNext-- > 0) return new Response('bad request', { status: 400 });
    return new Response('{}', { status: 200 });
});
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + server.addr.port);
Deno.env.set('POSTBOX_API_KEY', 'key');
const { sendWelcomeMailHandler } = await import('./external/handlers/sendWelcomeMail.handler.ts');
const { classify } = await import('./shared/failure.ts');
const event = { id: '41', time: new Date().toISOString(), source: 's', type: 'storefront.company.listed', subject: '/company/c1', data: { payload: { id: 'c1', name: 'Acme', email: 'a@b.test' }, nimbusMeta: {} } };
let first = 'passed';
try {
    await sendWelcomeMailHandler(event as never);
} catch (error) {
    first = classify(error) + ' ' + (error as Error).name;
}
failNext = 0;
let second = 'passed';
try {
    await sendWelcomeMailHandler(event as never);
} catch (error) {
    second = String(error);
}
await server.shutdown();
console.log(JSON.stringify({ first, second, calls }));
`;

// Catches an outbound call whose failure was logged and dropped: the event counted as handled, nothing retried.
Deno.test('an outbound handler throws a failed call to its subscription and sends one Idempotency-Key per call', async () => {
    const { esdb } = await appFiles('external-systems');
    const handlers = [...esdb.keys()].filter((path) => path.endsWith('.handler.ts'));
    assertEquals(handlers, ['src/external/handlers/sendWelcomeMail.handler.ts']);
    const answer = await once('handler', () => runEmitted(esdb, HANDLER_DRIVER));
    assertEquals(answer.first, 'fatal CallFailed', 'a refused call was swallowed');
    assertEquals(answer.second, 'passed');
    assert(answer.calls.length >= 2);
    const keys = new Set(answer.calls.map((c: { key: string | null }) => c.key));
    assertEquals(keys.size, 1, 'every attempt of one call carries the same key');
    assertEquals([...keys][0], 'handler_send_welcome_mail_1:41:0');
});

// ---- the emitted stack: two roles, store-neutral health, one runner on both stores ------------

Deno.test('compose runs an api and a worker from one image; the worker is healthy while it beats', async () => {
    for (const app of ['library', 'external-systems']) {
        const { esdb, pg } = await appFiles(app);
        for (const files of [esdb, pg]) {
            const compose = files.get('compose.yaml')!;
            for (const service of ['eventstore:', 'readstore:', 'api:', 'worker:']) {
                assertStringIncludes(compose, '\n  ' + service + '\n', app);
            }
            assertStringIncludes(compose, 'APP_ROLE: api');
            assertStringIncludes(compose, 'APP_ROLE: worker');
            assertStringIncludes(compose, 'test: ["CMD", "ops", "status", "--alive"]');
            assertEquals(compose.match(/restart: unless-stopped/g)?.length, 4);
            // Two builds of one Dockerfile are two images; the roles must share one tag. PostgreSQL adds migrate.
            assertEquals(
                compose.match(/^ {4}image: \$\{COMPOSE_PROJECT_NAME:-[a-z-]+\}-app$/gm)?.length,
                files === pg ? 3 : 2,
                'api and worker name one image',
            );
            assertStringIncludes(files.get('Dockerfile')!, '/usr/local/bin/ops');
        }
        if (app === 'external-systems') {
            const worker = esdb.get('compose.yaml')!.split('\n  worker:\n')[1];
            assertStringIncludes(
                worker,
                'POSTBOX_BASE_URL',
                'the outbound calls run in the worker, which lacked their settings',
            );
        }
    }
});

Deno.test('both stores share every runtime module but the event store itself', async () => {
    const { esdb, pg } = await appFiles('library');
    for (const path of [...esdb.keys()].filter((p) => p.startsWith('src/shared/'))) {
        assertEquals(pg.get(path), esdb.get(path), path);
    }
    // The one difference of ops: PostgreSQL migrates its schema as the owner role (R15-35).
    assertEquals(pg.get('src/ops.ts'), opsWithMigrate(esdb.get('src/ops.ts')!));
    for (const path of ['src/main.ts', 'src/wiring.ts', 'src/process/engine.ts', 'src/readiness.ts']) {
        assertEquals(pg.get(path), esdb.get(path), path);
    }
    for (const files of [esdb, pg]) {
        for (
            const gone of [
                'src/read/projectionRunner.ts',
                'src/eventstore/engine.ts',
                'src/eventsourcing.ts',
                'src/shared/subscriptions.ts',
            ]
        ) {
            assertEquals(files.has(gone), false, gone);
        }
    }
    const names = esdb.get('src/names.ts')!;
    assertStringIncludes(names, "'policy_stock_first_copy_1'");
    assertStringIncludes(names, "{ id: 'policy_stock_first_copy_1', from: 'policy_stock_first_copy' }");
    assertStringIncludes(pg.get('src/names.ts')!, "{ id: 'policy_stock_first_copy_1', from: 'stock_first_copy_1' }");
});

// ---- M13: a row is never set back by an event handled again ------------------------------------

const ROWS_DRIVER = `import { db } from './stubs.ts';
import { projectFines } from './read/fines/fines/projections/fines.projection.ts';

// One event in the shape of either store: EventSourcingDB reads data, PostgreSQL reads payload.
const stored = (id: number, type: string, payload: Record<string, unknown>) => ({
    specversion: '1.0', id: String(id), time: '2026-01-01T00:00:00Z', source: 'https://it.example',
    subject: '/fine/f1', type, data: { payload, nimbusMeta: { correlationid: 'c' } },
    event: type, aggregate: 'fine', aggregateId: 'f1', playhead: 1, correlationId: 'c', causationId: null,
    payload, recordedOn: new Date('2026-01-01T00:00:00Z'),
});
const charged = stored(5, 'library.fine.fine-charged', { id: 'f1', readerId: 'r1', loanId: 'l1', amount: 2, status: 'open' });
const paid = stored(7, 'library.fine.fine-paid', { id: 'f1', readerId: 'r1', paidOn: '2026-01-02', status: 'paid' });
const waived = stored(6, 'library.fine.fine-waived', { id: 'f1', status: 'waived' });
const row = () => {
    const { _id, ...rest } = db.collection('rm_fines').docs[0] ?? {};
    return rest;
};
await projectFines(charged as never);
await projectFines(paid as never);
const afterPaid = row();
// A restart hands the worker events it already handled; an older one must not take the row back.
await projectFines(charged as never);
const midReplay = row();
await projectFines(waived as never);
await projectFines(paid as never);
console.log(JSON.stringify({ afterPaid, midReplay, afterReplay: row(), rows: db.collection('rm_fines').docs.length }));
Deno.exit(0);
`;

// Catches a projection that applied an event handled again over a newer row: a fine that was paid
// showed as open after a restart, until the next event of that fine.
Deno.test('a row keeps the newest event it saw: an older event handled again does not set it back', async () => {
    for (const files of Object.values(await appFiles('library'))) {
        const answer = await runEmitted(files, ROWS_DRIVER);
        assertEquals(answer.afterPaid.status, 'paid');
        assertEquals(answer.afterPaid._position, 7);
        assertEquals(answer.midReplay, answer.afterPaid, 'an older event set the row back while it was handled again');
        assertEquals(answer.afterReplay, answer.afterPaid);
        assertEquals(answer.rows, 1);
    }
});

Deno.test('rows: upsert, update and delete apply only over an absent or older _position', async () => {
    const { FakeCollection } = await import('./fakeMongo.ts');
    const rows = await import('../src/adapter/nimbus/runtime/rows.ts');
    const c = new FakeCollection('rm_rows');
    const gone = new FakeCollection('rm_rows_deleted');
    const w = c as unknown as Parameters<typeof rows.upsert>[0];
    await rows.upsert(w, { id: 'a' }, { id: 'a', v: 1 }, 3);
    await rows.upsert(w, { id: 'a' }, { id: 'a', v: 0 }, 2);
    await rows.update(w, { id: 'a' }, { v: -1 }, 3);
    assertEquals(c.docs.map(({ _id, ...d }) => d), [{ id: 'a', v: 1, _position: 3 }]);
    await rows.update(w, { id: 'a' }, { v: 2 }, 4);
    await rows.delete(w, { id: 'a' }, 4, gone);
    assertEquals(c.docs.map(({ _id, ...d }) => d), [{ id: 'a', v: 2, _position: 4 }]);
    await rows.delete(w, { id: 'a' }, 5, gone);
    assertEquals(c.docs, []);
    assertEquals(gone.docs.map((d) => [d._id, d.position, typeof d.at]), [['a', 5, 'string']]);
    // A row of an earlier release has no position yet: the next event writes it.
    c.docs.push({ _id: 'x', id: 'b', v: 9 });
    await rows.update(w, { id: 'b' }, { v: 10 }, 1);
    assertEquals(c.docs.map(({ _id, ...d }) => d), [{ id: 'b', v: 10, _position: 1 }]);
});

// ---- generated files are byte-stable between runs ------------------------------------------------

const tree = async (dir: string, rel = ''): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    for await (const entry of Deno.readDir(dir + '/' + rel)) {
        const path = rel === '' ? entry.name : rel + '/' + entry.name;
        if (entry.isDirectory) { for (const [p, t] of await tree(dir, path)) out.set(p, t); }
        else out.set(path, await Deno.readTextFile(dir + '/' + path));
    }
    return out;
};

// Catches output that follows a hash or listing order: two runs of the generator must agree byte for byte.
Deno.test('two generator runs in two processes write the same bytes, modules.json included', async () => {
    const runs: Map<string, string>[] = [];
    for (let i = 0; i < 2; i++) {
        const dir = await Deno.makeTempDir({ prefix: 'esdm-stable-' });
        try {
            for (const app of ['library', 'external-systems']) {
                for (const target of [[], ['--target', 'nimbus-postgres']]) {
                    const out = await new Deno.Command(Deno.execPath(), {
                        args: [
                            'run',
                            '-A',
                            new URL('../src/main.ts', import.meta.url).pathname,
                            'generate',
                            new URL(`../examples/${app}/`, import.meta.url).pathname,
                            '-o',
                            dir + '/' + app,
                            ...target,
                        ],
                        stdout: 'piped',
                        stderr: 'piped',
                    }).output();
                    assert(out.success, new TextDecoder().decode(out.stderr));
                }
            }
            runs.push(await tree(dir));
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    }
    assert([...runs[0].keys()].some((p) => p.endsWith('/modules.json')));
    assertEquals([...runs[1].keys()].sort(), [...runs[0].keys()].sort());
    for (const [path, text] of runs[0]) assertEquals(runs[1].get(path), text, path);
});

const HALT_OTHER_LANES_DRIVER = `import { write } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
await ensure([{ id: 'rows_5', start: 'beginning' }], () => Promise.resolve(null));
const handled: string[] = [];
// Lane A: events 1 and 5; lane B: 2, 3, 4. Event 5 fails for good and halts.
write('t.a', '/row/a');
write('t.a', '/row/b');
write('t.a', '/row/b');
write('t.a', '/row/b');
write('t.a', '/row/a');
void run({
    id: 'rows_5', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: (e: { id: string }) => {
        if (e.id === '5') throw new TypeError('lane A is broken');
        handled.push(e.id);
        return Promise.resolve();
    },
});
await until(async () => (await statuses(['rows_5']))[0].state === 'halted');
await sleep(300);
const afterHalt = [...handled];
const status = (await statuses(['rows_5']))[0];
console.log(JSON.stringify({ afterHalt, haltedAt: status.event, tries: status.attempts }));
Deno.exit(0);
`;

// Catches a halt that ends the whole subscription at once: the older events of the other lane
// (2, 3, 4) were dropped behind the halt of lane A's event 5 instead of finishing (1002 section 9).
Deno.test('a halt in one lane never cuts off the older events of other lanes', async () => {
    const answer = await once('haltlanes', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, HALT_OTHER_LANES_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.haltedAt, { id: '5', type: 't.a' });
    assertEquals(answer.tries, 3);
    // Lane B runs to its end even though lane A halted at a later position; lanes race, so order is not fixed.
    assertEquals(answer.afterHalt.slice().sort(), ['1', '2', '3', '4']);
});

const CRITICAL_LOGS_DRIVER = `import { write } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { skip, statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
import { criticalLog } from '@nimbus-cqrs/core';
${HELPERS}
await ensure([{ id: 'rows_6', start: 'beginning' }], () => Promise.resolve(null));
write('t.a', '/row/a');
void run({
    id: 'rows_6', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: () => {
        throw new TypeError('row.status is undefined');
    },
});
await until(async () => (await statuses(['rows_6']))[0].state === 'halted');
const haltLines = criticalLog.filter((l) => l.message.includes('rows_6')).map((l) => l.message);
await skip('rows_6', '1');
await sleep(200);
const skipLines = criticalLog.filter((l) => l.message.includes('skips event 1')).map((l) => l.message);
console.log(JSON.stringify({ haltLines, skipLines }));
Deno.exit(0);
`;

// 1002 section 2: the halt is logged at critical level naming the subscription and the event;
// section 13: ops skip logs at critical level too.
Deno.test('a halt and an ops skip are each logged at critical level, naming subscription and event', async () => {
    const answer = await once('critlogs', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, CRITICAL_LOGS_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.haltLines.length, 1);
    assertStringIncludes(answer.haltLines[0], 'rows_6');
    assertStringIncludes(answer.haltLines[0], 'event 1');
    assertEquals(answer.skipLines.length, 1);
    assertStringIncludes(answer.skipLines[0], 'rows_6');
    assertStringIncludes(answer.skipLines[0], 'event 1');
});

const RETRYING_WRITES_DRIVER = `import { write } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
import { db } from '@nimbus-cqrs/mongodb';
${HELPERS}
class MongoNetworkError extends Error {
    override name = 'MongoNetworkError';
}
let away = true;
let writes = 0;
await ensure([{ id: 'rows_7', start: 'beginning' }], () => Promise.resolve(null));
db.hooks.after = (turn) => {
    if (turn.collection === 'subscriptions' && turn.op === 'updateOne') writes++;
};
write('t.a', '/row/a');
let tries = 0;
void run({
    id: 'rows_7', start: 'beginning', subject: '/row', types: ['t.a'],
    key: (e: { subject: string }) => e.subject,
    handle: () => {
        if (away) {
            tries++;
            throw new MongoNetworkError('readstore away');
        }
        return Promise.resolve();
    },
});
// The store is away, the event retries with the doubling pause; several retries, then it passes.
await until(() => tries >= 3);
const writtenWhileRetrying = writes;
away = false;
await until(async () => (await statuses(['rows_7']))[0].state === 'running');
console.log(JSON.stringify({ writtenWhileRetrying, tries, total: writes }));
Deno.exit(0);
`;

// Catches a retrying status written on every retry: one outage must write the status once (M6).
Deno.test('a retried transient failure writes the retrying status once, not once per retry', async () => {
    const answer = await once('retrywrites', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, RETRYING_WRITES_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.tries >= 3, true);
    // One write to show retrying (plus the ensure seed), never one per retry.
    assertEquals(answer.writtenWhileRetrying, 1, 'the retrying status was written per retry');
});

const CARRY_OVER_DRIVER = `import { carryOver, ensure, load } from './shared/cursor.ts';
import { db } from '@nimbus-cqrs/mongodb';
${HELPERS}
// An earlier release kept its cursor under the old id; the rename must not replay history.
await db.collection('subscriptions').insertOne({ _id: 'rows_old_1', position: 5, state: 'running' });
await carryOver(
    [{ id: 'rows_8', from: 'rows_old_1' }],
    {
        read: async (oldId) => {
            const doc = await db.collection('subscriptions').findOne({ _id: oldId });
            return doc === undefined ? undefined : (doc.position ?? null);
        },
        drop: async (oldId) => {
            await db.collection('subscriptions').deleteOne({ _id: oldId });
        },
    },
);
const carried = await load('rows_8');
const oldGone = await db.collection('subscriptions').findOne({ _id: 'rows_old_1' });
console.log(JSON.stringify({ carried, oldGone: oldGone === undefined || oldGone === null }));
Deno.exit(0);
`;

// Catches a rename that replays the whole history: the cursor of the old id must move to the new one (M7).
Deno.test('a renamed subscription keeps the cursor of its old id', async () => {
    const answer = await once('carryover', async () => {
        const { esdb } = await appFiles('library');
        return runEmitted(esdb, CARRY_OVER_DRIVER, { 'eventstore/store.ts': FAKE_STORE });
    });
    assertEquals(answer.carried, 5);
    assertEquals(answer.oldGone, true);
});
