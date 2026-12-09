import { assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { runEmitted } from './emittedApp.ts';

// Every lane writes only the fields it owns, and a subscription lane closes every event it takes.

let library: Promise<Map<string, string>> | null = null;
const libraryFiles = () =>
    library ??= (async () => {
        const dir = new URL('../examples/library/model', import.meta.url).pathname;
        const model = createModel(await loadDirectory(dir));
        model.wiring = await loadWiring(dir, null);
        return new NimbusEventSourcingDbAdapter().generate(model, { appName: 'library' }).files();
    })();

const HELPERS = `const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean | Promise<boolean>, ms = 60_000) => {
    const end = Date.now() + ms;
    while (!(await test()) && Date.now() < end) await sleep(10);
};
const renewed = (position: number) => ({
    id: String(position), position, type: 'library.loan.loan-renewed', time: new Date().toISOString(),
    data: { id: 'l1', remindAt: '2030-01-01T00:00:00.000Z', dueAt: '2030-02-01T00:00:00.000Z' },
});
`;

const PM = `import { db } from './stubs.ts';
import { handleFeedEvent, startProcessManager } from './process/engine.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';
import { skipInstance } from './shared/registry.ts';
import { classify } from './shared/failure.ts';
${HELPERS}
const instances = db.collection('pm_loan_watch');
const inbox = db.collection('pm_loan_watch_inbox');
const live = (id: string, extra: Record<string, unknown> = {}) => ({
    _id: id, state: { id }, position: 1, retired: false, retiredAt: null, timers: {}, nextDue: null, outbox: [],
    halted: null, ...extra,
});
const doc = (id: string) => instances.docs.find((d: { _id: string }) => d._id === id);
const handle = handleFeedEvent(loanWatchProcessManager, 'test');
`;

const runPm = async (body: string) => runEmitted(await libraryFiles(), PM + body);

// Catches an event guard miss that rereads without end: the feed lane spun on one event for good.
Deno.test('an event step that keeps losing its commit race fails transient after the race cap', async () => {
    const answer = await runPm(`
instances.docs.push(live('l1'));
let commits = 0;
db.hooks.before = async (turn: { collection: string; op: string }) => {
    if (turn.collection !== 'pm_loan_watch' || turn.op !== 'updateOne') return;
    commits++;
    await sleep(1);
    throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
};
const outcome = await Promise.race([
    handle(renewed(2)).then(() => 'returned', (e: Error) => classify(e)),
    sleep(60_000).then(() => 'still rereading'),
]);
console.log(JSON.stringify({ outcome, commits, position: doc('l1').position }));
Deno.exit(0);
`);
    assertEquals(answer.outcome, 'transient');
    assertEquals(answer.commits, 16, 'the first commit and 15 after a reread');
    assertEquals(answer.position, 1);
});

// Catches a step guard without the live check: a halt that landed after the lane looked was stepped over.
Deno.test('an event for an instance halted after the lane looked is parked, not applied', async () => {
    const answer = await runPm(`
instances.docs.push(live('l1'));
let halted = false;
db.hooks.before = (turn: { collection: string; op: string }) => {
    if (turn.collection !== 'pm_loan_watch' || turn.op !== 'updateOne' || halted) return;
    halted = true;
    doc('l1').halted = { error: 'x', command: null, event: { id: '1', type: 't' }, attempts: 3, since: 'now' };
};
await handle(renewed(2));
console.log(JSON.stringify({ position: doc('l1').position, parked: doc('l1').parked, inbox: inbox.docs.map((d: { _id: string }) => d._id) }));
Deno.exit(0);
`);
    assertEquals(answer, { position: 1, parked: true, inbox: ['l1:2'] });
});

// Catches a forgive that cleared whatever count the instance held: a failing timer got fresh attempts.
Deno.test('a step that went through forgives only its own count', async () => {
    const answer = await runPm(`
instances.docs.push(live('other', { stepFailures: 2, failingStep: 'timer:remind:a1' }));
instances.docs.push(live('own', { stepFailures: 1, failingStep: 'event:2' }));
await handle({ ...renewed(2), data: { ...renewed(2).data, id: 'other' } });
await handle({ ...renewed(2), data: { ...renewed(2).data, id: 'own' } });
const counts = (id: string) => ({ stepFailures: doc(id).stepFailures ?? null, failingStep: doc(id).failingStep ?? null, position: doc(id).position });
console.log(JSON.stringify({ other: counts('other'), own: counts('own') }));
Deno.exit(0);
`);
    assertEquals(answer.other, { stepFailures: 2, failingStep: 'timer:remind:a1', position: 2 });
    assertEquals(answer.own, { stepFailures: null, failingStep: null, position: 2 });
});

// Catches an unpark that raced a park on another worker: the parked event stayed in the inbox for good.
Deno.test('an event parked while the inbox drains empty is still drained', async () => {
    const answer = await runPm(`
instances.docs.push(live('l1', { parked: true }));
let raced = false;
db.hooks.after = (turn: { collection: string; op: string }) => {
    if (turn.collection !== 'pm_loan_watch_inbox' || turn.op !== 'find' || raced) return;
    raced = true;
    inbox.docs.push({ _id: 'l1:2', instance: 'l1', position: 2, event: renewed(2) });
    doc('l1').parked = true;
};
startProcessManager(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await until(() => doc('l1').position === 2, 60_000);
console.log(JSON.stringify({ raced, position: doc('l1').position, inbox: inbox.docs.length }));
Deno.exit(0);
`);
    assertEquals(answer, { raced: true, position: 2, inbox: 0 });
});

// Catches a skip that wrote back the whole timer map it read: a timer armed meanwhile was lost.
Deno.test('ops skip of a halted timer drops only that arming, and only while the instance is still halted', async () => {
    const answer = await runPm(`
const due = '2030-01-01T00:00:00.000Z';
instances.docs.push(live('l1', {
    timers: { remind: { armingId: 'a1', due }, overdue: { armingId: 'b1', due } },
    nextDue: due,
    halted: { error: 'x', command: null, event: { id: 'a1', type: 'timer:remind' }, attempts: 3, since: 'now' },
}));
instances.docs.push(live('l2', {
    timers: { remind: { armingId: 'a2', due }, overdue: { armingId: 'b2', due: '2030-03-01T00:00:00.000Z' } },
    nextDue: due,
    halted: { error: 'x', command: null, event: { id: 'a2', type: 'timer:remind' }, attempts: 3, since: 'now' },
}));
let raced = false;
db.hooks.after = (turn: { collection: string; op: string }) => {
    if (turn.collection !== 'pm_loan_watch' || turn.op !== 'findOne' || raced) return;
    raced = true;
    // Another operator repaired the instance and a step armed overdue again.
    doc('l1').halted = null;
    doc('l1').timers.overdue = { armingId: 'b9', due };
};
const stale = await skipInstance('loan-watch', 'l1', 'a1');
const plain = await skipInstance('loan-watch', 'l2', 'a2');
console.log(JSON.stringify({
    stale: { ok: stale.ok, timers: doc('l1').timers },
    plain: { ok: plain.ok, halted: doc('l2').halted, timers: doc('l2').timers, nextDue: doc('l2').nextDue },
}));
Deno.exit(0);
`);
    assertEquals(answer.stale.ok, false, 'the skip wrote over a repaired instance');
    assertEquals(Object.keys(answer.stale.timers).sort(), ['overdue', 'remind']);
    assertEquals(answer.stale.timers.overdue.armingId, 'b9');
    assertEquals(answer.plain, {
        ok: true,
        halted: null,
        timers: { overdue: { armingId: 'b2', due: '2030-03-01T00:00:00.000Z' } },
        nextDue: '2030-03-01T00:00:00.000Z',
    });
});

// An event store in memory with the face the runner reads.
const FAKE_STORE = `export const classify = (_e: unknown) => null;
export type FeedItem<E> = { connected: true } | { position: number; hash: string | null; event: E | null; bytes: number };
export const log: { id: string; type: string; subject: string; data: Record<string, unknown> }[] = [];
export const write = (type: string, subject: string) => {
    log.push({ id: String(log.length + 1), type, subject, data: {} });
};
export async function* observe(after: number | null, filter: { subject: string }, signal: AbortSignal) {
    yield { connected: true } as const;
    let position = after ?? 0;
    while (!signal.aborted) {
        const next = log.find((e) => Number(e.id) > position && e.subject.startsWith(filter.subject));
        if (next === undefined) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            continue;
        }
        position = Number(next.id);
        yield { position, hash: 'h' + next.id, event: next, bytes: 0 };
    }
}
export const storeEventToNimbusEvent = (e: { data: Record<string, unknown> }) => ({ ...e, data: e.data });
export const head = () => Promise.resolve(log.length === 0 ? null : log.length);
export const newest = head;
export const hashAt = (position: number) => Promise.resolve(log[position - 1] === undefined ? null : 'h' + position);
export const probe = () => Promise.resolve();
`;

const runFeed = async (handler: string) =>
    runEmitted(
        await libraryFiles(),
        `import { db } from './stubs.ts';
import { write } from './eventstore/store.ts';
import { ensure, load } from './shared/cursor.ts';
import { statuses } from './shared/registry.ts';
import { run } from './shared/subscription.ts';
${HELPERS}
await ensure([{ id: 'rows_1', start: 'beginning' }], () => Promise.resolve(null));
for (const id of ['a', 'b', 'c']) write('t.a', '/row/' + id);
const applied: string[] = [];
let tries = 0;
${handler}
void run({ id: 'rows_1', start: 'beginning', subject: '/row', types: ['t.a'], key: (e: { subject: string }) => e.subject, handle });
await until(async () => (await statuses(['rows_1']))[0].state === 'halted' || (await load('rows_1')) === 3, 60_000);
await sleep(300);
const status = (await statuses(['rows_1']))[0];
console.log(JSON.stringify({ applied: applied.sort(), tries, cursor: await load('rows_1'), state: status.state, attempts: status.attempts }));
Deno.exit(0);
`,
        { 'eventstore/store.ts': FAKE_STORE },
    );

// Catches a stray abort counted as a failure of the event: it halted the subscription after three.
Deno.test('a handler aborted by something other than shutdown is retried as transient, never counted', async () => {
    const answer = await runFeed(`
const handle = (e: { id: string }) => {
    if (e.id === '2' && ++tries <= 3) return Promise.reject(new DOMException('the call was aborted', 'AbortError'));
    applied.push(e.id);
    return Promise.resolve();
};`);
    assertEquals(answer, { applied: ['1', '2', '3'], tries: 4, cursor: 3, state: 'running', attempts: 0 });
});

// Catches a failure count whose write threw: the lane ended with its event open and the cursor froze behind it.
Deno.test('a failure count the store refuses once is written again, and the event still closes', async () => {
    const answer = await runFeed(`
let refuse = 0;
db.hooks.before = (turn: { collection: string; op: string }) => {
    if (turn.collection === 'subscriptions' && turn.op === 'updateOne' && refuse > 0) {
        refuse--;
        throw new Error('the store refused the write');
    }
};
const handle = (e: { id: string }) => {
    if (e.id === '2' && ++tries === 1) {
        refuse = 1;
        return Promise.reject(new Error('the handler failed once'));
    }
    applied.push(e.id);
    return Promise.resolve();
};`);
    assertEquals(answer, { applied: ['1', '2', '3'], tries: 2, cursor: 3, state: 'running', attempts: 0 });
});

// Catches a thrown value the failure rule could not read: the lane died, the subscription still showed running.
Deno.test('a handler that rejects with an unreadable value counts and halts the subscription after three', async () => {
    const answer = await runFeed(`
const handle = (e: { id: string }) => {
    if (e.id !== '2') {
        applied.push(e.id);
        return Promise.resolve();
    }
    tries++;
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return Promise.reject(proxy);
};`);
    assertEquals(answer.state, 'halted');
    assertEquals(answer.attempts, 3);
    assertEquals(answer.tries, 3);
    assertEquals(answer.cursor, 1);
});

// A value no failure rule can read: reading it (String, instanceof, its cause) throws.
const UNREADABLE = `const unreadable = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
};
`;

// Catches a step whose thrown value escaped to the feed lane: the subscription, not the instance, took the count.
for (
    const [name, value, text] of [['a string', `'boom'`, 'boom'], [
        'an unreadable value',
        'unreadable()',
        'unreadable error',
    ]]
) {
    Deno.test(`R6-6.step-throw-counts-on-instance: a step that throws ${name} halts the instance at 3`, async () => {
        const answer = await runPm(
            UNREADABLE + `
instances.docs.push(live('l1'));
const def = {
    ...loanWatchProcessManager,
    reactions: loanWatchProcessManager.reactions.map((r) => ({ ...r, condition: () => { throw ${value}; } })),
};
const lane = await handleFeedEvent(def, 'test')(renewed(2)).then(() => 'returned', () => 'rejected');
const halted = doc('l1').halted;
console.log(JSON.stringify({
    lane, stepFailures: doc('l1').stepFailures, failingStep: doc('l1').failingStep,
    halted: halted?.attempts ?? null, error: halted?.error ?? null, position: doc('l1').position, inbox: inbox.docs.length,
}));
Deno.exit(0);
`,
        );
        assertEquals(answer, {
            lane: 'returned',
            stepFailures: 3,
            failingStep: 'event:2',
            halted: 3,
            error: text,
            position: 1,
            inbox: 1,
        });
    });
}

// Catches a send whose thrown value escaped the dispatch: nothing was counted and the command looped for good.
for (
    const [name, value, text] of [['a string', `'boom'`, 'boom'], [
        'an unreadable value',
        'unreadable()',
        'unreadable error',
    ]]
) {
    Deno.test(`R6-6.send-throw-counts-on-instance: a send that throws ${name} halts the instance at 3`, async () => {
        const answer = await runPm(
            UNREADABLE + `
import { wiring } from './stubs.ts';
import { dispatch } from './process/engine.ts';
const outgoing = { id: 'o1', command: 'send-reminder', type: 'library.loan.send-reminder', data: { id: 'l1' } };
instances.docs.push(live('l1', { outbox: [outgoing] }));
let sends = 0;
wiring.route = () => {
    sends++;
    return Promise.reject(${value});
};
const lanes: string[] = [];
for (let i = 0; i < 3; i++) {
    if (i > 0) await sleep(1100 * i);
    lanes.push(await dispatch(loanWatchProcessManager, 'test', 'l1').then(() => 'returned', () => 'rejected'));
}
const halted = doc('l1').halted;
console.log(JSON.stringify({
    lanes, sends, failures: doc('l1').failures, halted: halted?.attempts ?? null, error: halted?.error ?? null,
    command: halted?.command?.id ?? null, outbox: doc('l1').outbox.length,
}));
Deno.exit(0);
`,
        );
        assertEquals(answer, {
            lanes: ['returned', 'returned', 'returned'],
            sends: 3,
            failures: 3,
            halted: 3,
            error: text,
            command: 'o1',
            outbox: 1,
        });
    });
}

// Catches a stop counted on the instance: an abort inside a step is the lane's to retry, never a failure of the step.
Deno.test('R6-6.step-throw-counts-on-instance: an abort raised inside a step passes to the lane, uncounted', async () => {
    const answer = await runPm(`
instances.docs.push(live('l1'));
const def = {
    ...loanWatchProcessManager,
    reactions: loanWatchProcessManager.reactions.map((r) => ({
        ...r,
        condition: () => { throw new DOMException('the call was aborted', 'AbortError'); },
    })),
};
const lane = await handleFeedEvent(def, 'test')(renewed(2)).then(() => 'returned', (e: Error) => classify(e));
console.log(JSON.stringify({ lane, stepFailures: doc('l1').stepFailures ?? null, halted: doc('l1').halted }));
Deno.exit(0);
`);
    assertEquals(answer, { lane: 'transient', stepFailures: null, halted: null });
});
