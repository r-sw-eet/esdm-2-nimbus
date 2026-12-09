import { assert, assertEquals } from '@std/assert';
import { live as both, type Options } from './live.ts';

// The process engine of a generated app on a real read store, with the process manager loan-watch of the library.

const live = (name: string, test: Parameters<typeof both>[2], options: Options = {}) =>
    both(name, { events: false, ...options }, test);

const REMIND = 'library.loan.remind-borrower';
const LATE = '2099-02-01T00:00:00.000Z';

// blueprint-test: R3-2.failed-first-event-zero-is-applied-on-retry
live('event 0 is applied when its step failed once before', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
const opened = pm.reaction('loan-opened');
const set = opened.set;
let runs = 0;
opened.set = (...a) => { if (runs++ === 0) throw new Error('once'); return set(...a); };
await pm.handle(OPENED(0));
const { position, state, ...rest } = await pm.doc();
return { runs, position, deadline: state.deadline, counts: 'stepFailures' in rest || 'failingStep' in rest };`);
    assertEquals(got, { runs: 2, position: 0, deadline: LATE, counts: false });
});

// blueprint-test: R3-2.halted-first-event-zero-keeps-no-position
live('event 0 that halts its instance is applied after ops retry-instance', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
const opened = pm.reaction('loan-opened');
const set = opened.set;
let broken = true;
opened.set = (...a) => { if (broken) throw new Error('broken'); return set(...a); };
await pm.handle(OPENED(0));
const halted = await pm.doc();
broken = false;
const { code } = await ops('retry-instance', 'pm_loan_watch_1', 'l1');
await pm.tick();
await until(async () => (await pm.doc()).position === 0);
// A tick passes over an instance whose drain still runs, so the next one clears the mark.
await until(async () => { await pm.tick(); return !('parked' in await pm.doc()); });
const doc = await pm.doc();
return { before: [halted.position, halted.halted.attempts], code, position: doc.position, deadline: doc.state.deadline,
    halted: doc.halted, parked: 'parked' in doc, inbox: await pm.inbox.countDocuments({}) };`);
    assertEquals(got, {
        before: [-1, 3],
        code: 0,
        position: 0,
        deadline: LATE,
        halted: null,
        parked: false,
        inbox: 0,
    });
});

// blueprint-test: R3-2.missing-position-reads-as-minus-one
live('a record without a position takes event 0', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const { position: _none, ...doc } = base();
await pm.put(doc);
await pm.handle(RENEWED(0));
const after = await pm.doc();
return { position: after.position, armed: typeof after.timers.remind?.armingId };`);
    assertEquals(got, { position: 0, armed: 'string' });
});

// blueprint-test: R3-10.halted-false-is-live
live('an instance stored with halted false is live', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
await pm.put(base({ _id: 'owes', halted: false, outbox: [CHARGE] }));
await pm.put(base({ _id: 'idle', halted: false }));
const listed = await pm.engine.haltedInstances(pm.def);
await pm.tick();
await pm.idle();
await pm.handle(RENEWED(9, { id: 'idle' }));
const idle = await pm.doc('idle');
return { listed, sent: sent.map((c) => c.type), position: idle.position, parked: 'parked' in idle };`);
    assertEquals(got, { listed: [], sent: ['library.fine.charge-fine'], position: 9, parked: false });
});

// blueprint-test: R3-10.older-halt-shapes-are-halts
live('a halt stored as true or as a text is a halt', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
const all = [];
for (const halted of [true, 'boom']) {
    await pm.put(base({ halted, outbox: [CHARGE] }));
    const [one, ...more] = await pm.engine.haltedInstances(pm.def);
    all.push({ command: one?.command, attempts: one?.attempts, error: one?.error, more: more.length });
    await pm.tick();
    await pm.idle();
}
return { all, sent: sent.length };`);
    const listed = {
        command: { id: 'loan-watch:l1:1:0', type: 'charge-fine' },
        attempts: 3,
        more: 0,
    };
    assertEquals(got, { all: [{ ...listed, error: 'unknown' }, { ...listed, error: 'boom' }], sent: 0 });
});

const TIMER_HALT = `base({
    timers: { remind: DUE, overdue: { armingId: 'a2', due: '${LATE}' } },
    nextDue: DUE.due,
    halted: { ...HALT, event: { id: 'a1', type: 'timer:remind' } },
    stepFailures: 3,
    failingStep: 'timer:remind:a1',
})`;

// blueprint-test: R3-11.skip-of-a-timer-halt-drops-the-arming
live('ops skip-instance on a halted timer drops its arming', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
await pm.put(${TIMER_HALT});
const { code } = await ops('skip-instance', 'pm_loan_watch_1', 'l1', 'a1');
await pm.tick();
await pm.idle();
const { timers, nextDue, halted, outbox, ...rest } = await pm.doc();
return { code, timers, nextDue, halted, outbox, sent: sent.length, counts: 'stepFailures' in rest || 'failingStep' in rest };`);
    assertEquals(got, {
        code: 0,
        timers: { overdue: { armingId: 'a2', due: LATE } },
        nextDue: LATE,
        halted: null,
        outbox: [],
        sent: 0,
        counts: false,
    });
});

// blueprint-test: R3-11.skip-keeps-a-newer-arming
live('ops skip-instance keeps an arming that is newer than the halted one', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const doc = ${TIMER_HALT};
doc.timers.remind = { ...DUE, armingId: 'a9' };
await pm.put(doc);
const { code } = await ops('skip-instance', 'pm_loan_watch_1', 'l1', 'a1');
const after = await pm.doc();
return { code, halted: after.halted, counts: 'stepFailures' in after || 'failingStep' in after, arming: after.timers.remind.armingId };`);
    assertEquals(got, { code: 0, halted: null, counts: false, arming: 'a9' });
});

// blueprint-test: R3-11.timer-step-halts-naming-its-arming
live('a timer step that always fails halts after three runs and names its arming', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
let runs = 0;
pm.reaction('remind').emit = () => { runs++; throw new Error('broken'); };
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
for (let i = 0; i < 6; i++) await pm.tick();
const { halted, failingStep, stepFailures } = await pm.doc();
return { runs, event: halted.event, command: halted.command, attempts: halted.attempts, failingStep, stepFailures };`);
    assertEquals(got, {
        runs: 3,
        event: { id: 'a1', type: 'timer:remind' },
        command: null,
        attempts: 3,
        failingStep: 'timer:remind:a1',
        stepFailures: 3,
    });
});

// blueprint-test: R3-12.another-step-starts-at-one
live('the failures of another step do not count on this one', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
const renewed = pm.reaction('loan-renewed');
const set = renewed.set;
let runs = 0;
renewed.set = (...a) => { if (runs++ < 2) throw new Error('twice'); return set(...a); };
const halts = [];
onMongo(({ op, args }) => { if (op === 'updateOne' && args[1].$set?.halted) halts.push(1); });
await pm.put(base({ stepFailures: 2, failingStep: 'timer:remind:a1' }));
await pm.handle(RENEWED(7));
const doc = await pm.doc();
return { runs, halts: halts.length, halted: doc.halted, position: doc.position, counts: 'stepFailures' in doc || 'failingStep' in doc };`);
    assertEquals(got, { runs: 3, halts: 0, halted: null, position: 7, counts: false });
});

const STEP = `
let n = 0;
const stepOf = (doc, event) => pm.core.onEvent(pm.def, doc, event);
const commitEvent = (step, position) => pm.engine.commit(pm.def, step, { kind: 'event', position });
const firing = (doc) => pm.core.onTimer(pm.def, doc, 'remind', doc.timers.remind.armingId);
const commitTimer = (step, doc) => pm.engine.commit(pm.def, step,
    { kind: 'timer', position: doc.position ?? -1, timer: 'remind', armingId: doc.timers.remind.armingId });
`;

// blueprint-test: R6-1.stale-step-keeps-queued-command
live('a step computed before another commit keeps the command that one queued', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
const doc = base({ position: 10 });
await pm.put(doc);
const a = stepOf(await pm.doc(), OVERDUE(11));
const b = stepOf(await pm.doc(), RENEWED(12));
const applied = [await commitEvent(a, 11), await commitEvent(b, 12)];
const after = await pm.doc();
return { applied, position: after.position, outbox: after.outbox.map((o) => o.id) };`);
    assertEquals(got, { applied: [true, true], position: 12, outbox: ['loan-watch:l1:11:0'] });
});

// blueprint-test: R6-1.stale-step-resends-nothing
live('a step computed before a command was sent does not queue it again', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
const sent = recordCommands();
await pm.put(base({ outbox: [CHARGE] }));
const step = stepOf(await pm.doc(), RENEWED(13));
await pm.dispatch();
const applied = await commitEvent(step, 13);
const after = await pm.doc();
return { sent: sent.length, applied, position: after.position, outbox: after.outbox };`);
    assertEquals(got, { sent: 1, applied: true, position: 13, outbox: [] });
});

// blueprint-test: R6-1.applied-step-is-refused
live('a step for an event behind the record misses and changes nothing', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
const step = stepOf(base({ position: 10 }), OVERDUE(12));
await pm.put(base({ position: 13 }));
const before = await pm.doc();
const applied = await commitEvent(step, 12);
return { applied, same: JSON.stringify(await pm.doc()) === JSON.stringify(before) };`);
    assertEquals(got, { applied: false, same: true });
});

// blueprint-test: R6-1.stale-timer-step-fires-nothing
live('a timer step computed before an event commit misses', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
await pm.put(base({ position: 10, timers: { remind: DUE } }));
const doc = await pm.doc();
const timer = firing(doc);
const event = await commitEvent(stepOf(doc, HELD(11)), 11);
const fired = await commitTimer(timer, doc);
const after = await pm.doc();
return { event, fired, position: after.position, heldFor: after.state.heldFor, arming: after.timers.remind.armingId, outbox: after.outbox };`);
    assertEquals(got, { event: true, fired: false, position: 11, heldFor: 'r2', arming: 'a1', outbox: [] });
});

// blueprint-test: R6-2a.event-on-a-halted-instance-is-parked
live('an event whose instance halts between read and commit is parked', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
await pm.put(base());
let commits = 0;
onMongo(async ({ op, args }) => {
    if (op === 'updateOne' && args[1].$set?.position === 2 && commits++ === 0) await pm.put(base({ halted: HALT }));
});
await pm.handle(RENEWED(2));
const after = await pm.doc();
return { commits, position: after.position, halted: after.halted, parked: after.parked, inbox: await pm.inbox.find().toArray(), event: RENEWED(2), HALT };`);
    assertEquals(got, {
        commits: 1,
        position: 1,
        halted: got.HALT,
        parked: true,
        inbox: [{ _id: 'l1:2', instance: 'l1', position: 2, event: got.event }],
        event: got.event,
        HALT: got.HALT,
    });
});

// blueprint-test: R6-2a.timer-on-a-halted-instance-fires-nothing
live('a due timer whose instance halts between read and commit fires nothing', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const doc = base({ timers: { remind: DUE }, nextDue: DUE.due });
await pm.put(doc);
let commits = 0;
onMongo(async ({ op, args }) => {
    if (op === 'updateOne' && args[0]['timers.remind.armingId'] !== undefined && commits++ === 0) await pm.put({ ...doc, halted: HALT });
});
await pm.tick();
const after = await pm.doc();
return { commits, outbox: after.outbox, arming: after.timers.remind.armingId, halt: JSON.stringify(after.halted) === JSON.stringify(HALT) };`);
    assertEquals(got, { commits: 1, outbox: [], arming: 'a1', halt: true });
});

// blueprint-test: R6-2b.two-workers-fire-one-arming-once
live('two workers that fire one arming queue its command once', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
await pm.put(base({ timers: { remind: DUE } }));
const [a, b] = [await pm.doc(), await pm.doc()];
const steps = [firing(a), firing(b)];
const applied = [await commitTimer(steps[0], a), await commitTimer(steps[1], b)];
return { applied, outbox: (await pm.doc()).outbox.map((o) => o.id) };`);
    assertEquals(got, { applied: [true, false], outbox: ['loan-watch:l1:a1:0'] });
});

// blueprint-test: R6-2c.lost-races-end-transient
live('sixteen lost commits end as a transient failure that counts nowhere', async (app) => {
    const got = await app.ask(`import { classify } from './src/shared/failure.ts';
const pm = await loanWatch();
await pm.put(base());
let commits = 0;
const { Collection } = await import('mongodb');
const real = Collection.prototype.updateOne;
Collection.prototype.updateOne = function (filter, update, options) {
    if (update.$set?.position === 2) { commits++; return Promise.resolve({ matchedCount: 0, upsertedCount: 0 }); }
    return real.call(this, filter, update, options);
};
const error = await pm.handle(RENEWED(2)).then(() => null, (e) => e);
const after = await pm.doc();
return { commits, kind: error === null ? null : classify(error), counted: 'stepFailures' in after, halted: after.halted, position: after.position };`);
    assertEquals(got, { commits: 16, kind: 'transient', counted: false, halted: null, position: 1 });
});

// blueprint-test: R6-2d.new-record-has-halted-and-outbox
live('a new record has halted and outbox as fields', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
await pm.handle(OPENED(1));
const after = await pm.doc();
return { fields: ['halted' in after, 'outbox' in after], halted: after.halted, outbox: after.outbox, position: after.position };`);
    assertEquals(got, { fields: [true, true], halted: null, outbox: [], position: 1 });
});

// blueprint-test: R6-2e.legacy-halted-false-stays-as-stored
live('a step leaves halted false as it is stored', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
await pm.put(base({ halted: false }));
await pm.handle(RENEWED(2));
const { position, halted } = await pm.doc();
return { position, halted };`);
    assertEquals(got, { position: 2, halted: false });
});

// blueprint-test: R6-2e.revived-instance-keeps-unsent-commands
live('an instance that starts again keeps the command it still owes', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
await pm.put(base({ retired: true, retiredAt: 1, outbox: [CHARGE], failures: 2 }));
const applied = await commitEvent(stepOf(await pm.doc(), OPENED(2)), 2);
const { position, retired, outbox, failures } = await pm.doc();
return { applied, position, retired, outbox: JSON.stringify(outbox) === JSON.stringify([CHARGE]), failures };`);
    assertEquals(got, { applied: true, position: 2, retired: false, outbox: true, failures: 2 });
});

// blueprint-test: R6-2f.timer-fires-on-record-without-position
live('a due timer of a record without a position fires once', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordCommands(() => { throw Object.assign(new Error('later'), { transient: true }); });
const { position: _none, ...doc } = base({ timers: { remind: DUE }, nextDue: DUE.due });
await pm.put(doc);
const seen = [];
for (let i = 0; i < 2; i++) { await pm.tick(); seen.push((await pm.doc()).outbox.map((o) => o.id)); }
return seen;`);
    assertEquals(got, [['loan-watch:l1:a1:0'], ['loan-watch:l1:a1:0']]);
});

// blueprint-test: R6-3.failed-send-keeps-a-queued-command
live('a counted send keeps the command that was queued meanwhile', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
recordCommands(async () => { await commitEvent(stepOf(await pm.doc(), OVERDUE(13)), 13); throw new Error('broken'); });
await pm.put(base({ outbox: [CHARGE] }));
await pm.dispatch();
const { outbox, failures, position } = await pm.doc();
return { outbox: outbox.map((o) => o.id), failures, position };`);
    assertEquals(got, { outbox: ['loan-watch:l1:1:0', 'loan-watch:l1:13:0'], failures: 1, position: 13 });
});

// blueprint-test: R6-3.park-and-repair-keep-each-other
live('a park and an ops retry-instance at once keep each other', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const seen = [];
const look = async () => {
    const { halted, parked } = await pm.doc();
    seen.push({ halted, parked, inbox: (await pm.inbox.find().toArray()).map((e) => e._id) });
    await pm.inbox.deleteMany({});
};
let once = true;
await pm.put(base({ halted: HALT }));
let stop = onMongo(async ({ op, collection }) => {
    if (op === 'updateOne' && collection === 'pm_loan_watch_inbox' && once) { once = false; await pm.engine.retryInstance('loan-watch', 'l1'); }
});
await pm.handle(RENEWED(12));
stop();
await look();
once = true;
await pm.put(base({ halted: HALT }));
stop = onMongo(async ({ op, args }) => {
    if (op === 'updateOne' && args[1].$set?.halted === null && once) { once = false; await pm.handle(RENEWED(12)); }
});
await pm.engine.retryInstance('loan-watch', 'l1');
stop();
await look();
return seen;`);
    assertEquals(got, Array(2).fill({ halted: null, parked: true, inbox: ['l1:12'] }));
});

// blueprint-test: R6-3.drain-keeps-a-late-park
live('an event parked while the inbox drains empty is still drained', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
await pm.put(base({ parked: true }));
let once = true;
onMongo(async ({ op, args }) => {
    if (op === 'updateOne' && args[1].$unset?.parked !== undefined && once) { once = false; await pm.engine.park(pm.def, 'l1', RENEWED(2)); }
});
for (let i = 0; i < 4; i++) { await pm.tick(); await pm.idle(); }
const after = await pm.doc();
return { late: !once, position: after.position, inbox: await pm.inbox.countDocuments({}), parked: 'parked' in after };`);
    assertEquals(got, { late: true, position: 2, inbox: 0, parked: false });
});

// blueprint-test: R6-3.step-forgives-only-its-own-count
live('a step that goes through clears its own count only', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const seen = [];
for (const counts of [{ stepFailures: 2, failingStep: 'timer:remind:a1' }, { stepFailures: 1, failingStep: 'event:2' }]) {
    await pm.put(base(counts));
    await pm.handle(RENEWED(2));
    const { position, stepFailures, failingStep } = await pm.doc();
    seen.push({ position, stepFailures, failingStep });
}
return seen;`);
    assertEquals(got, [{ position: 2, stepFailures: 2, failingStep: 'timer:remind:a1' }, { position: 2 }]);
});

// blueprint-test: R6-3.failed-step-keeps-a-queued-command
live('a counted step keeps the command another writer queued', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
// The command is pushed while the step runs, which is synchronous: between its throw and its count.
let runs = 0;
const renewed = pm.reaction('loan-renewed');
const set = renewed.set;
renewed.set = (...a) => { if (runs++ === 0) throw new Error('once'); return set(...a); };
let pushed = false;
let between = null;
onMongo(async ({ op, args }) => {
    if (op !== 'updateOne') return;
    if (args[1].$set?.stepFailures === 1 && !pushed) { pushed = true; await pm.rows.updateOne({ _id: 'l1' }, { $push: { outbox: CHARGE } }); }
    if (args[1].$set?.position === 2) { const d = await pm.doc(); between = { stepFailures: d.stepFailures, outbox: d.outbox.map((o) => o.id) }; }
});
await pm.put(base());
recordCommands(() => { throw Object.assign(new Error('later'), { transient: true }); });
await pm.handle(RENEWED(2));
const after = await pm.doc();
return { between, position: after.position, counts: 'stepFailures' in after || 'failingStep' in after, outbox: JSON.stringify(after.outbox) === JSON.stringify([CHARGE]) };`);
    assertEquals(got, {
        between: { stepFailures: 1, outbox: ['loan-watch:l1:1:0'] },
        position: 2,
        counts: false,
        outbox: true,
    });
});

// blueprint-test: R6-3.no-lane-writes-the-whole-record
live('no lane drops a field it does not know', async (app) => {
    const got = await app.ask(`import { haltProcess } from './src/shared/registry.ts';
const pm = await loanWatch();
recordPauses();
const seen = {};
let answer = () => { throw Object.assign(new Error('later'), { transient: true }); };
const sent = recordCommands(() => answer());
const look = async (name) => { seen[name] = (await pm.doc()).probe; };
await pm.put(base({ outbox: [CHARGE], probe: 1, timers: { remind: DUE }, nextDue: DUE.due }));
await pm.handle(HELD(2));
await look('event');
await until(() => sent.length === 1);
await pm.idle();
answer = () => { throw new Error('broken'); };
advance(60_000);
await pm.dispatch();
await look('counted send');
const failures = (await pm.doc()).failures;
advance(60_000);
answer = () => ({});
await pm.dispatch();
await look('sent');
const left = (await pm.doc()).outbox.length;
await pm.tick();
await until(async () => (await pm.doc()).outbox.length === 0);
await look('timer');
const held = pm.reaction('hold-placed');
const set = held.set;
let runs = 0;
held.set = (...a) => { if (runs++ === 0) throw new Error('once'); return set(...a); };
await pm.handle(HELD(3));
await look('counted step');
const halt = (error) => haltProcess('loan-watch', 'l1', { error, command: null, event: { id: '9', type: 't' }, attempts: 3 }, {});
await halt('first');
await look('halt');
const first = JSON.stringify(await pm.doc());
await halt('second');
await look('second halt');
const same = JSON.stringify(await pm.doc()) === first;
await pm.engine.retryInstance('loan-watch', 'l1');
await look('retry');
return { seen, failures, left, same, charged: sent.filter((c) => c.correlationid === CHARGE.id).length };`);
    assertEquals(got.seen, {
        'event': 1,
        'counted send': 1,
        'sent': 1,
        'timer': 1,
        'counted step': 1,
        'halt': 1,
        'second halt': 1,
        'retry': 1,
    });
    assertEquals([got.failures, got.left, got.same, got.charged], [1, 0, true, 3]);
});

// blueprint-test: R6-3.skip-removes-only-the-named-command
live('ops skip-instance removes the named command and no other', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const X = { ...CHARGE, id: 'loan-watch:l1:1:1' };
const Y = { ...CHARGE, id: 'loan-watch:l1:2:0' };
await pm.put(base({ outbox: [CHARGE, X], failures: 3, halted: { ...HALT, command: { id: CHARGE.id, type: 'charge-fine' }, event: null } }));
// The command of the app, with another writer between its read and its write.
Deno.writeTextFileSync('./hooked.ts', [
    "import { Collection } from 'mongodb';",
    "const real = Collection.prototype.updateOne;",
    "let once = true;",
    "Collection.prototype.updateOne = async function (filter: any, update: any, options: any) {",
    "    if (update.$set?.halted === null && once) {",
    "        once = false;",
    "        await real.call(this, { _id: 'l1' }, { $push: { outbox: " + JSON.stringify(Y) + " } });",
    "    }",
    "    return await real.call(this, filter, update, options);",
    "} as any;",
    "await import('./src/ops.ts');",
].join('\\n'));
const { code } = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', '--no-check', 'hooked.ts', 'skip-instance', 'pm_loan_watch_1', 'l1', CHARGE.id],
}).output();
const after = await pm.doc();
return { code, outbox: after.outbox.map((o) => o.id), halted: after.halted, failures: 'failures' in after };`);
    assertEquals(got, {
        code: 0,
        outbox: ['loan-watch:l1:1:1', 'loan-watch:l1:2:0'],
        halted: null,
        failures: false,
    });
});

// blueprint-test: P1002-13.skip-instance-refuses-another-id
live('ops skip-instance with another id is refused and changes nothing', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const seen = [];
for (const halt of [{ command: { id: CHARGE.id, type: 'charge-fine' }, event: null }, { command: null, event: { id: '7', type: 'x' } }]) {
    await (await coll('pm_loan_watch')).deleteMany({});
    await pm.put(base({ outbox: [CHARGE], failures: 3, halted: { ...HALT, ...halt } }));
    const before = JSON.stringify(await pm.doc());
    const { code, answer } = await ops('skip-instance', 'pm_loan_watch_1', 'l1', 'wrong');
    seen.push([code, answer.error ?? answer.code, JSON.stringify(await pm.doc()) === before]);
}
return seen;`);
    assertEquals(got, Array(2).fill([1, 'WRONG_EVENT', true]));
});

const THROWN = ["'boom'", '{ message: "boom", code: 7 }', 'Object.assign(Object.create(null), { message: "boom" })'];

// blueprint-test: R6-6.step-throw-counts-on-instance
live('a step that throws no Error halts its instance alone', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
const seen = [];
for (const thrown of [${THROWN.join(', ')}]) {
    await pm.put(base());
    await pm.inbox.deleteMany({});
    pm.reaction('loan-renewed').set = () => { throw thrown; };
    const ended = await pm.handle(RENEWED(2)).then(() => 'normally', () => 'thrown');
    const d = await pm.doc();
    seen.push({ ended, stepFailures: d.stepFailures, failingStep: d.failingStep, attempts: d.halted?.attempts, boom: String(d.halted?.error).includes('boom'),
        event: d.halted?.event?.id, position: d.position, inbox: (await pm.inbox.find().toArray()).map((e) => e._id) });
}
return seen;`);
    const halted = {
        ended: 'normally',
        stepFailures: 3,
        failingStep: 'event:2',
        attempts: 3,
        boom: true,
        event: '2',
        position: 1,
        inbox: ['l1:2'],
    };
    assertEquals(got, THROWN.map(() => halted));
});

// blueprint-test: R6-6.send-throw-counts-on-instance
live('a send that throws no Error halts its instance after three', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const seen = [];
let thrown;
const sent = recordCommands(() => { throw thrown; });
for (thrown of [${THROWN.join(', ')}]) {
    sent.length = 0;
    await pm.put(base({ outbox: [CHARGE] }));
    let escaped = 0;
    for (let i = 0; i < 6; i++) { await pm.dispatch().catch(() => escaped++); advance(60_000); }
    const d = await pm.doc();
    seen.push({ sent: sent.length, failures: d.failures, attempts: d.halted?.attempts, command: d.halted?.command?.id,
        boom: String(d.halted?.error).includes('boom'), outbox: d.outbox.map((o) => o.id), escaped });
}
return seen;`);
    const halted = {
        sent: 3,
        failures: 3,
        attempts: 3,
        command: 'loan-watch:l1:1:0',
        boom: true,
        outbox: ['loan-watch:l1:1:0'],
        escaped: 0,
    };
    assertEquals(got, THROWN.map(() => halted));
});

// blueprint-test: R6-6.refused-commit-counts-on-instance
live('a commit that the read store refuses halts its instance alone', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
recordPauses();
const only = async (validator) => await (await db()).command({ collMod: 'pm_loan_watch', validator });
await pm.put(base());
await only({ position: { $ne: 2 } });
const ended = await pm.handle(RENEWED(2)).then(() => 'normally', () => 'thrown');
const { position, stepFailures, failingStep, halted } = await pm.doc();
const step = { ended, position, stepFailures, failingStep, attempts: halted?.attempts, event: halted?.event?.id, inbox: (await pm.inbox.find().toArray()).map((e) => e._id) };
await only({});
for (const _id of ['t1', 't2']) await pm.put(base({ _id, state: { id: _id }, timers: { remind: DUE }, nextDue: DUE.due }));
await only({ $or: [{ _id: { $ne: 't1' } }, { 'timers.remind': { $exists: true } }] });
for (let i = 0; i < 4; i++) await pm.tick();
await until(() => sent.length > 0);
const t1 = await pm.doc('t1');
return { step, timer: { attempts: t1.halted?.attempts, event: t1.halted?.event, armed: 'remind' in t1.timers }, sent: sent.map((c) => c.data.id) };`);
    assertEquals(got, {
        step: {
            ended: 'normally',
            position: 1,
            stepFailures: 3,
            failingStep: 'event:2',
            attempts: 3,
            event: '2',
            inbox: ['l1:2'],
        },
        timer: { attempts: 3, event: { id: 'a1', type: 'timer:remind' }, armed: true },
        sent: ['t2'],
    });
});

// blueprint-test: R6-6.refused-count-goes-to-the-subscription
live('a failure whose count the read store refuses too goes to the subscription', async (app) => {
    const got = await app.ask(`import { classify } from './src/shared/failure.ts';
const pm = await loanWatch();
recordPauses();
await pm.put(base({ _id: 'other' }));
await (await db()).command({ collMod: 'pm_loan_watch', validator: { _id: { $ne: 'l1' } } });
return { kind: await pm.handle(OPENED(2)).then(() => 'no throw', classify), stored: await pm.doc() };`);
    assertEquals(got, { kind: 'fatal', stored: null });
});

// blueprint-test: R6-6.unreadable-record-holds-up-nobody
live('a record no step can read halts alone, and the others are served', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
const { nextDue: _none, ...bad } = base({ _id: 'bad', timers: { remind: null } });
await pm.put(bad);
await pm.put(base({ _id: 'owes', outbox: [CHARGE] }));
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
pm.engine.startProcessManager(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await until(async () => sent.length === 2 && (await pm.doc('bad')).halted !== null);
const [listed] = await pm.engine.haltedInstances(pm.def);
return { sent: sent.map((c) => c.type).sort(), listed: [listed?.instance, listed?.attempts] };`);
    assertEquals(got, { sent: ['library.fine.charge-fine', REMIND], listed: ['bad', 3] });
});

// blueprint-test: R8-4.far-timer-does-not-spin
live('a timer due in thirty days does not keep the engine busy', async (app) => {
    const round = (planted: string) =>
        app.ask(`
const pm = await loanWatch();
const due = new Date(Date.now() + 30 * 86_400_000).toISOString();
${planted}
const reads = onReads();
pm.engine.startProcessManager(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await wait(3000);
return reads.length;`);
    const without = await round('');
    const far = await round('await pm.put(base({ timers: { remind: { armingId: "a", due } }, nextDue: due }));');
    assert(without > 10, String(without));
    // A timer that spins reads thousands of times.
    assert(far < 5 * without, `${far} reads with the timer, ${without} without`);
});

// blueprint-test: R8-5.failed-background-read-is-survived
live('a failed read of the next due time ends nothing and is made up for', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
pm.engine.startProcessManager(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await wait(400);
let failures = 0;
const heal = onMongo(({ op, collection, args }) => {
    if (op !== 'findOne' || collection !== 'pm_loan_watch' || args[1]?.sort === undefined) return;
    failures++;
    throw failures % 2 === 0 ? lostReadStore() : new Error('refused');
});
const opened = OPENED(2);
opened.data.remindAt = new Date(Date.now() + 1200).toISOString();
await pm.handle(opened);
await until(() => failures >= 2);
heal();
await until(() => sent.length > 0);
return { failures: failures >= 2, told: logs.some((l) => ['warn', 'error'].includes(l.level) && l.category === 'loan-watch'), sent: sent.map((c) => c.type) };`);
    assertEquals(got, { failures: true, told: true, sent: [REMIND] });
});

// blueprint-test: R6-6.stop-in-a-step-is-not-counted
live("an abort in a step or a send is the lane's to retry", async (app) => {
    const got = await app.ask(`import { classify } from './src/shared/failure.ts';
const pm = await loanWatch();
const stop = () => { throw new DOMException('stopped', 'AbortError'); };
const counted = async () => { const d = await pm.doc(); return { counts: ['stepFailures', 'failingStep', 'failures'].filter((f) => f in d), halted: d.halted }; };
await pm.put(base());
pm.reaction('loan-renewed').set = stop;
const kind = await pm.handle(RENEWED(2)).then(() => 'no throw', classify);
const step = await counted();
await pm.put(base({ outbox: [CHARGE] }));
const sent = recordCommands(stop);
for (let i = 0; i < 5; i++) { await pm.dispatch(); advance(60_000); }
return { kind, step, sends: sent.length, send: await counted() };`);
    const none = { counts: [], halted: null };
    assertEquals(got, { kind: 'transient', step: none, sends: 5, send: none });
});

// blueprint-test: R6-6.unreadable-error-has-the-fixed-text
live('a thrown value nobody can read halts with the fixed text', async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
const pm = await loanWatch();
recordPauses();
const bad = () => { throw new Error('no reading'); };
const values = [
    new Proxy({}, { get: bad, getPrototypeOf: bad, has: bad, ownKeys: bad }),
    Object.defineProperty(new Error('x'), 'message', { get: bad }),
    Object.defineProperty(new Error('x'), 'cause', { get: bad }),
    { toString: bad },
];
const seen = [];
let n = 0;
const all = recordCommands(() => { throw value; });
let value;
for (value of values) {
    const id = 'rows_' + ++n;
    await ensure(id);
    subscribe({ id, key: () => 'one', handle: () => Promise.reject(value) });
    await untilState('halted', id);
    const s = await status(id);
    await pm.put(base());
    pm.reaction('loan-renewed').set = () => { throw value; };
    await pm.handle(RENEWED(2));
    const step = (await pm.doc()).halted;
    await pm.put(base({ outbox: [CHARGE] }));
    for (let i = 0; i < 4; i++) { await pm.dispatch(); advance(60_000); }
    const send = (await pm.doc()).halted;
    seen.push([s, step, send].map((h) => [h?.attempts, h?.error]));
}
return seen;`);
    assertEquals(got, Array(4).fill(Array(3).fill([3, 'unreadable error'])));
}, { events: true });

// blueprint-test: R6-6.cause-chain-is-read-32-links-deep
live('a cause chain is read 32 links deep', async (app) => {
    const got = await app.ask(`import { classify } from './src/shared/failure.ts';
const chain = (at) => {
    let error;
    for (let link = 40; link >= 1; link--) {
        const inner = error;
        error = link === at ? lostEventStore() : new Error('link ' + link);
        if (inner !== undefined) error.cause = inner;
    }
    return error;
};
return [classify(chain(32)), classify(chain(33))];`);
    assertEquals(got, ['transient', 'fatal']);
});

// blueprint-test: R6-1.step-keeps-the-send-count
live('a step in between keeps the count of the command in the outbox', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands(() => { throw new Error('broken'); });
await pm.put(base({ outbox: [CHARGE] }));
await pm.dispatch();
await pm.handle(RENEWED(2));
for (let i = 0; i < 6; i++) { advance(60_000); await pm.tick(); await pm.idle(); }
const { failures, halted, position } = await pm.doc();
return { sent: sent.length, failures, command: halted?.command, position };`);
    assertEquals(got, {
        sent: 3,
        failures: 3,
        command: { id: 'loan-watch:l1:1:0', type: 'charge-fine' },
        position: 2,
    });
});

// blueprint-test: R6-1.steps-are-guarded-on-the-real-store
live('a commit is guarded by position, halt and arming', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
const seen = [];
const run = async (stored, commit, push = false) => {
    await pm.put(stored);
    if (push) await pm.rows.updateOne({ _id: 'l1' }, { $push: { outbox: CHARGE } });
    const before = JSON.stringify(await pm.doc());
    const applied = await commit();
    const after = await pm.doc();
    seen.push({ applied, same: JSON.stringify(after) === before, outbox: after.outbox.map((o) => o.id) });
};
const event = () => commitEvent(stepOf(base(), RENEWED(2)), 2);
const armed = (armingId) => base({ timers: { remind: { ...DUE, armingId } } });
await run(base(), event, true);
await run(base({ position: 5 }), event);
await run(base({ halted: HALT }), event);
await run(armed('a9'), () => commitTimer(firing(armed('a1')), armed('a1')));
return seen;`);
    const missed = { applied: false, same: true, outbox: [] };
    assertEquals(got, [{ applied: true, same: false, outbox: ['loan-watch:l1:1:0'] }, missed, missed, missed]);
});

// blueprint-test: R6-1.rival-first-step-is-kept
live('of two first steps of one event the first is kept', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${STEP}
const [a, b] = [stepOf(null, OPENED(1)), stepOf(null, { ...OPENED(1), data: { ...OPENED(1).data, copyId: 'c2' } })];
const applied = [await commitEvent(a, 1), await commitEvent(b, 1)];
const all = await pm.rows.find().toArray();
return { applied, count: all.length, position: all[0].position, copy: all[0].state.copyId };`);
    assertEquals(got, { applied: [true, false], count: 1, position: 1, copy: 'c1' });
});

// blueprint-test: S7.tick-loads-only-due-instances
live('a tick loads the one instance that is due', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
const late = '2099-01-01T00:00:00.000Z';
await pm.rows.insertMany(Array.from({ length: 500 }, (_, i) =>
    base({ _id: 'w' + i, timers: { remind: { armingId: 'w', due: late } }, nextDue: late })));
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
const reads = onReads();
pm.engine.startProcessManager(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const looks = () => reads.filter((r) => r.collection === 'pm_loan_watch');
await until(() => sent.length > 0 && looks().length > 12);
const loaded = looks().map((r) => r.docs.map((d) => d._id));
return { due: loaded.some((ids) => ids.includes('l1')), others: new Set(loaded.flat().filter((id) => id !== 'l1')).size, most: Math.max(...loaded.map((ids) => ids.length)),
    sent: sent.map((c) => c.type) };`);
    // The wake reads the next due time, and that of one waiting instance is it.
    assert(got.others <= 1, `${got.others} waiting instances were loaded`);
    assertEquals([got.due, got.most, got.sent], [true, 1, [REMIND]]);
});

// blueprint-test: P0006-6.sent-command-is-not-repeated-after-a-crash
live('a command whose event is stored already is not run again', async (app) => {
    const got = await app.ask(`import { mintedId } from './src/shared/reaction.ts';
await boot();
const pm = await loanWatch();
const run = async (command, type, subject, data) => {
    await pm.put(base({ outbox: [command] }));
    await append(type, subject, data, { correlationid: command.id, causationid: command.id });
    const before = (await events(type)).map((e) => e.causation);
    await pm.dispatch();
    const after = await pm.doc();
    return { before, outbox: after.outbox, stored: (await events(type)).length, failures: 'failures' in after };
};
const fine = '/fine/' + mintedId(CHARGE.id);
const create = await run(CHARGE, 'library.fine.fine-charged', fine, { ...CHARGE.data, id: mintedId(CHARGE.id) });
// A second renewal is allowed, so only the causation id tells that this one was sent.
const dates = { dueAt: '2099-02-01T00:00:00.000Z', remindAt: '2099-01-29T00:00:00.000Z' };
await append('library.loan.loan-opened', '/loan/l1', { id: 'l1', copyId: 'c1', readerId: 'r1', email: 'a@example.org', title: 't', ...dates, status: 'on-loan' });
const renew = { id: 'loan-watch:l1:2:0', command: 'renew-loan', type: 'library.loan.renew-loan', data: { id: 'l1', ...dates } };
const change = await run(renew, 'library.loan.loan-renewed', '/loan/l1', { id: 'l1', ...dates, status: 'on-loan' });
// The same command under another id is stored, so nothing but the causation id held the first one back.
await pm.put(base({ outbox: [{ ...renew, id: 'loan-watch:l1:3:0' }] }));
await pm.dispatch();
return { create, change, other: (await events('library.loan.loan-renewed')).length };`);
    const once = (id: string) => ({ before: [id], outbox: [], stored: 1, failures: false });
    assertEquals(got, { create: once('loan-watch:l1:1:0'), change: once('loan-watch:l1:2:0'), other: 2 });
}, { events: true });

// blueprint-test: P0006-4.replayed-feed-changes-nothing
live('the feed replayed over a retired instance changes nothing', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
const returned = { ...HELD(3), type: 'library.loan.loan-returned', data: { id: 'l1' } };
for (const e of [OPENED(1), OVERDUE(2), returned]) await pm.handle(e);
await until(async () => (await pm.doc()).outbox.length === 0);
const before = await pm.doc();
const commands = sent.length;
for (const e of [OPENED(1), OVERDUE(2), returned]) await pm.handle(e);
await pm.tick();
await pm.idle();
return { retired: before.retired, commands, same: JSON.stringify(await pm.doc()) === JSON.stringify(before), more: sent.length - commands };`);
    assertEquals(got, { retired: true, commands: 2, same: true, more: 0 });
});

// blueprint-test: S3-process.ticks-do-not-overlap
live('a tick that takes three intervals never runs beside another', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
let open = 0;
let most = 0;
let ticks = 0;
const { Collection } = await import('mongodb');
const find = Collection.prototype.find;
Collection.prototype.find = function (filter, options) {
    const cursor = find.call(this, filter, options);
    if (filter?.parked !== true) return cursor;
    ticks++;
    const real = cursor[Symbol.asyncIterator].bind(cursor);
    cursor[Symbol.asyncIterator] = async function* () { most = Math.max(most, ++open); yield* real(); await wait(750); open--; };
    return cursor;
};
for (const id of ['l1', 'l2', 'l3']) await pm.put(base({ _id: id, state: { id }, timers: { remind: DUE }, nextDue: DUE.due }));
pm.engine.startProcessManager(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await until(() => ticks >= 4 && sent.length >= 3);
await pm.idle();
return { most, sent: sent.map((c) => c.data.id).toSorted() };`);
    assertEquals(got, { most: 1, sent: ['l1', 'l2', 'l3'] });
});

// blueprint-test: S3-process.instances-step-side-by-side
live('an instance whose send hangs holds back no other', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
let release;
const held = new Promise((r) => release = r);
const done = [];
recordCommands(async (c) => { if (c.correlationid === CHARGE.id) await held; done.push(c.data.id); return {}; });
await pm.put(base({ outbox: [CHARGE] }));
await pm.put(base({ _id: 'l2', state: { id: 'l2' }, timers: { remind: DUE }, nextDue: DUE.due }));
await pm.tick();
await until(() => done.length > 0);
await pm.handle({ ...HELD(5), data: { id: 'l2', heldFor: 'r9' } });
const second = await pm.doc('l2');
const before = { done: [...done], position: second.position, first: (await pm.doc()).outbox.length };
release();
await until(() => done.length === 2);
return { before, done };`);
    assertEquals(got, { before: { done: ['l2'], position: 5, first: 1 }, done: ['l2', 'f1'] });
});

// blueprint-test: S3-process.resend-waits-its-delay
live('a command that loses its race waits longer each time', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const times = [];
recordCommands(() => { times.push(Date.now()); throw Object.assign(new Error('race'), { transient: true }); });
await pm.put(base({ outbox: [CHARGE] }));
pm.engine.startProcessManager(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await until(() => times.length === 5);
return { sends: times.length, pauses: times.slice(1).map((t, i) => t - times[i]), failures: 'failures' in await pm.doc() };`);
    assertEquals([got.sends, got.failures], [5, false]);
    [500, 1000, 2000, 4000].forEach((least, i) =>
        assert(got.pauses[i] >= least, `pause ${i + 1}: ${got.pauses[i]} ms`)
    );
});

// blueprint-test: S3-process.send-and-step-counts-are-apart
live('a failing step does not use up the attempts of a command', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
recordCommands(() => { throw new Error('broken'); });
const renewed = pm.reaction('loan-renewed');
const set = renewed.set;
let runs = 0;
renewed.set = (...a) => { if (runs++ < 2) throw new Error('twice'); return set(...a); };
await pm.put(base({ outbox: [CHARGE], failures: 2 }));
await pm.handle(RENEWED(2));
const between = await pm.doc();
await pm.dispatch();
const after = await until(async () => { const d = await pm.doc(); return d.halted === null ? null : d; });
return { halted: between.halted, failures: between.failures, position: between.position, command: after.halted?.command?.id, attempts: after.halted?.attempts };`);
    assertEquals(got, { halted: null, failures: 2, position: 2, command: 'loan-watch:l1:1:0', attempts: 3 });
});

// blueprint-test: R7-9.waiting-instances-starve-nobody
live('a page of instances that wait for their resend starves nobody', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
let broken = true;
const sent = recordCommands(() => { if (broken) throw Object.assign(new Error('later'), { transient: true }); return {}; });
await pm.rows.insertMany(Array.from({ length: 300 }, (_, i) => base({ _id: 'a' + i, outbox: [{ ...CHARGE, id: 'loan-watch:a' + i + ':1:0' }] })));
await pm.tick();
await until(() => sent.length === 300);
await pm.idle();
sent.length = 0;
broken = false;
advance(-60_000);
await pm.put(base({ _id: 'z1', outbox: [{ ...CHARGE, id: 'loan-watch:z1:1:0' }] }));
await pm.put(base({ _id: 'z2', state: { id: 'z2' }, timers: { remind: DUE }, nextDue: DUE.due }));
await pm.tick();
await until(() => sent.length >= 2);
await pm.idle();
return sent.map((c) => c.correlationid).toSorted();`);
    assertEquals(got, ['loan-watch:z1:1:0', 'loan-watch:z2:a1:0']);
});

// blueprint-test: R7-16.null-date-cancels-the-arming
live('a timer whose date became null is no longer armed', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
await pm.handle(RENEWED(2, { remindAt: null }));
const warned = logged('warn', 'remind').length;
await pm.tick();
await pm.idle();
const { position, timers, nextDue, outbox } = await pm.doc();
return { position, timers, nextDue, outbox, warned };`);
    assertEquals(got, { position: 2, timers: {}, nextDue: null, outbox: [], warned: 1 });
});

const EVENT_HALT = (type: string) =>
    `base({
    halted: { ...HALT, event: { id: '2', type: 'library.loan.${type}' } },
    stepFailures: 3,
    failingStep: 'event:2',
    parked: true,
})`;
const IN_INBOX = `
const inInbox = async (event) => void await pm.inbox.insertOne({ _id: 'l1:' + event.id, instance: 'l1', position: event.position, event });
const waiting = async () => (await pm.inbox.find().toArray()).map((e) => e._id);
`;

// blueprint-test: R6-3.skip-keeps-a-late-park
live('an event parked while ops skip-instance runs is still drained', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${IN_INBOX}
await pm.put(${EVENT_HALT('loan-renewed')});
await inInbox(RENEWED(2));
// The command of the app, with the worker parking an event after the delete and before the halt is lifted.
Deno.writeTextFileSync('./hooked.ts', [
    "import { Collection } from 'mongodb';",
    "const real = Collection.prototype.updateOne;",
    "let once = true;",
    "Collection.prototype.updateOne = async function (filter: any, update: any, options: any) {",
    "    if (update.$set?.halted === null && once) {",
    "        once = false;",
    "        const { park } = await import('./src/process/engine.ts');",
    "        const { loanWatchProcessManager } = await import('./src/process/loanWatch.process.ts');",
    "        await park(loanWatchProcessManager, 'l1', " + JSON.stringify(HELD(3)) + " as any);",
    "    }",
    "    return await real.call(this, filter, update, options);",
    "} as any;",
    "await import('./src/ops.ts');",
].join('\\n'));
const { code } = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', '--no-check', 'hooked.ts', 'skip-instance', 'pm_loan_watch_1', 'l1', '2'],
}).output();
const skipped = await pm.doc();
const before = { code, halted: skipped.halted, parked: skipped.parked, inbox: await waiting() };
for (let i = 0; i < 4; i++) { await pm.tick(); await pm.idle(); }
const after = await pm.doc();
return { before, position: after.position, inbox: await waiting(), parked: 'parked' in after, timers: after.timers };`);
    assertEquals(got, {
        before: { code: 0, halted: null, parked: true, inbox: ['l1:3'] },
        position: 3,
        inbox: [],
        parked: false,
        timers: {},
    });
});

// blueprint-test: R3-11.skip-of-an-event-halt-drops-the-parked-event
live('ops skip-instance on a halted event drops it and applies the next', async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();${IN_INBOX}
const sent = recordCommands();
await pm.put(${EVENT_HALT('loan-overdue')});
await inInbox(OVERDUE(2));
await inInbox(HELD(3));
const { code } = await ops('skip-instance', 'pm_loan_watch_1', 'l1', '2');
const skipped = await pm.doc();
const before = { code, halted: skipped.halted, counts: 'stepFailures' in skipped || 'failingStep' in skipped, parked: skipped.parked, inbox: await waiting() };
for (let i = 0; i < 4; i++) { await pm.tick(); await pm.idle(); }
const after = await pm.doc();
return { before, position: after.position, inbox: await waiting(), parked: 'parked' in after, outbox: after.outbox, sent: sent.length };`);
    assertEquals(got, {
        before: { code: 0, halted: null, counts: false, parked: true, inbox: ['l1:3'] },
        position: 3,
        inbox: [],
        parked: false,
        outbox: [],
        sent: 0,
    });
});
