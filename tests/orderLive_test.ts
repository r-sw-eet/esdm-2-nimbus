import { assertEquals } from '@std/assert';
import { live } from './live.ts';

// Timers against stored events, halts against other lanes, and instances that never started, on real stores.

const LOANS = `
const PM = 'pm_loan_watch_1';
const PAST = { remindAt: '2020-01-01T00:00:00.000Z', dueAt: '2099-02-01T00:00:00.000Z' };
const opened = (id, over = {}) => append('library.loan.loan-opened', '/loan/' + id,
    { id, copyId: 'c-' + id, readerId: 'r1', email: 'r1@example.org', title: 'T', status: 'on-loan', ...PAST, ...over });
const renewed = (id, over = {}) => append('library.loan.loan-renewed', '/loan/' + id, { id, status: 'on-loan', ...PAST, ...over });
const returned = (id) => append('library.loan.loan-returned', '/loan/' + id,
    { id, copyId: 'c-' + id, returnedOn: '2026-01-01', status: 'returned' });
const manager = async (pm) => {
    const { newest } = await import('./src/eventstore/store.ts');
    const { reached } = await import('./src/shared/subscription.ts');
    pm.engine.startProcessManager(pm.def, 'https://it', { newest: () => newest({ subject: '/' }), reached: () => reached(PM), running: () => true });
};
const named = (sent, command) => sent.filter((c) => c.type.endsWith(command)).map((c) => c.data.id);
`;

// blueprint-test: R11-1.stored-event-comes-before-a-due-timer
live('a timer that came due during downtime waits for the events that were stored by then', {}, async (app) => {
    const got = await app.ask(`${LOANS}
await boot();
await started();
const pm = await loanWatch();
const sent = recordCommands();
await opened('l1');
await returned('l1');
await opened('l2');
const { loanWatchFeed } = await import('./src/process/loanWatch.feed.ts');
// The event that takes the timer back is handled slowly.
await feed(PM, { handle: async (e) => { if (e.type.endsWith('loan-returned')) await wait(2500); await loanWatchFeed(e); } });
await manager(pm);
await until(() => named(sent, 'remind-borrower').length > 0);
await until(async () => (await pm.doc('l1'))?.retired);
await wait(600);
return { reminded: named(sent, 'remind-borrower'), shelved: named(sent, 'shelve-copy') };`);
    assertEquals(got, { reminded: ['l2'], shelved: ['c-l1'] });
});

// blueprint-test: R11-1.repaired-instance-applies-its-inbox-first
live('a repaired instance applies its inbox before a due timer fires', { events: false }, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
await pm.put(base({ state: { id: 'l1', copyId: 'c1' }, timers: { remind: DUE }, nextDue: DUE.due, parked: true }));
await pm.inbox.insertOne({ _id: 'l1:2', instance: 'l1', position: 2,
    event: { id: '2', position: 2, type: 'library.loan.loan-returned', time: '2026-01-01T00:00:00.000Z', data: { id: 'l1', copyId: 'c1', returnedOn: '2026-01-01' } } });
for (let i = 0; i < 4; i++) { await pm.tick(); await pm.idle(); }
const doc = await pm.doc();
return { sent: sent.map((c) => c.type), retired: doc.retired, timers: doc.timers };`);
    assertEquals(got, { sent: ['library.copy.shelve-copy'], retired: true, timers: {} });
});

// blueprint-test: R11-1.replay-fires-nothing-early
live('a worker that reads a long log fires no timer that a later event takes back', {}, async (app) => {
    const got = await app.ask(`${LOANS}
import { append as write } from './src/eventstore/store.ts';
await boot();
await started();
const event = (type, id, data) => ({ source: 'https://it', subject: '/loan/' + id, type: 'library.loan.' + type, correlationid: 'c', data: { id, status: 'x', ...data } });
const ids = Array.from({ length: 300 }, (_, i) => 'm' + i);
for (const batch of [ids.slice(0, 150), ids.slice(150)]) {
    await write(batch.map((id) => event('loan-opened', id, { copyId: 'c-' + id, readerId: 'r1', email: 'r1@example.org', title: 'T', ...PAST })), []);
}
for (const batch of [ids.slice(0, 150), ids.slice(150)]) {
    await write(batch.map((id) => event('loan-returned', id, { copyId: 'c-' + id, returnedOn: '2026-01-01' })), []);
}
const pm = await loanWatch();
const sent = recordCommands();
await feed(PM);
await manager(pm);
await until(() => named(sent, 'shelve-copy').length === ids.length, 60_000);
await wait(600);
return { reminded: named(sent, 'remind-borrower').length, shelved: new Set(named(sent, 'shelve-copy')).size };`);
    assertEquals(got, { reminded: 0, shelved: 300 });
});

// blueprint-test: R11-1.timer-fires-under-steady-traffic
live('a feed that never reaches the newest event still lets a due timer fire', { events: false }, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
// Ten events come between two ticks, and the feed is always fifteen behind.
let head = 100;
let asked = 0;
const feed = { newest: () => { asked++; return Promise.resolve(head); }, reached: () => head - 15, running: () => true };
const firedAt = [];
for (let tick = 1; tick <= 6; tick++) { await pm.tick(feed); await pm.idle(); firedAt.push(sent.length); head += 10; }
return { firedAt, asked };`);
    assertEquals(got, { firedAt: [0, 0, 1, 1, 1, 1], asked: 1 });
});

// blueprint-test: R11-1.restored-event-store-fires-no-timer
live('after a restore of the event store no timer fires', { events: false }, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
// Every pause of the engine is over at its next tick.
const now = Date.now;
let ahead = 0;
Date.now = () => now() + (ahead += 60_000);
const ticks = async (newest, running) => {
    for (let i = 0; i < 4; i++) { await pm.tick({ newest: () => Promise.resolve(newest), reached: () => 7, running: () => running }); await pm.idle(); }
    return sent.map((c) => c.type);
};
return [await ticks(1, true), await ticks(null, true), await ticks(7, false), await ticks(7, true)];`);
    assertEquals(got, [[], [], [], ['library.loan.remind-borrower']]);
});

// blueprint-test: R11-1.event-between-the-two-reads-is-no-restore
live('an event that is handled while the newest position is read is no restore', { events: false }, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
let reached = 7;
const feed = { newest: () => { reached = 8; return Promise.resolve(7); }, reached: () => reached, running: () => true };
for (let i = 0; i < 2; i++) { await pm.tick(feed); await pm.idle(); }
return sent.map((c) => c.type);`);
    assertEquals(got, ['library.loan.remind-borrower']);
});

// blueprint-test: R11-1.halted-feed-fires-no-timer
live('behind a feed that stands still no timer fires, and owed commands go out', { events: false }, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
await pm.put(base({ _id: 'l2', state: { id: 'l2' }, outbox: [CHARGE] }));
const behind = { newest: () => Promise.resolve(9), reached: () => 8, running: () => true };
for (let i = 0; i < 4; i++) { await pm.tick(behind); await pm.idle(); }
const before = sent.map((c) => c.type);
const lost = { newest: () => Promise.reject(lostEventStore()), reached: () => 9, running: () => true };
await pm.tick({ ...behind, reached: () => 9 });
await pm.idle();
const after = sent.map((c) => c.type);
await pm.put(base({ timers: { remind: DUE }, nextDue: DUE.due }));
await pm.tick(lost);
await pm.idle();
return { before, after, lost: sent.length };`);
    assertEquals(got, {
        before: ['library.fine.charge-fine'],
        after: ['library.fine.charge-fine', 'library.loan.remind-borrower'],
        lost: 2,
    });
});

// blueprint-test: R11-3.older-read-store-repeats-no-firing
live('a read store of an older moment sends the command of a timer with the same id', {}, async (app) => {
    const got = await app.ask(`${LOANS}
await boot();
await started();
const pm = await loanWatch();
await opened('l1');
const { onEvent } = pm.core;
await feed(PM);
await manager(pm);
const reminded = () => events('library.loan.borrower-reminded');
await until(async () => (await reminded()).length > 0);
await until(async () => (await pm.doc('l1')).outbox.length === 0 && (await pm.doc('l1')).position >= Number((await reminded())[0].id));
const first = (await reminded())[0].causation;
// The instance and what follows from it as they were before the loan was opened; the loan is renewed meanwhile.
await pm.rows.deleteMany({});
await renewed('l1', { remindAt: '2099-01-01T00:00:00.000Z' });
const [start, , ] = await events();
await pm.handle({ id: start.id, position: Number(start.id), type: start.type, time: '2026-01-01T00:00:00.000Z', data: start.data });
await pm.tick();
await until(async () => (await pm.doc('l1')).outbox.length === 0 && Object.keys((await pm.doc('l1')).timers).length === 0);
await wait(300);
return { times: (await reminded()).length, same: first.startsWith('loan-watch:l1:') };`);
    assertEquals(got, { times: 1, same: true });
});

// blueprint-test: R11-3.random-arming-id-stays-valid
live('a timer that an older release armed with a random id fires once', { events: false }, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands();
const armingId = '6f9619ff-8b86-4d01-b42d-00cf4fc964ff';
await pm.put(base({ timers: { remind: { armingId, due: DUE.due } }, nextDue: DUE.due }));
for (let i = 0; i < 3; i++) { await pm.tick(); await pm.idle(); }
return { sent: sent.map((c) => c.type), timers: (await pm.doc()).timers };`);
    assertEquals(got, { sent: ['library.loan.remind-borrower'], timers: {} });
});

// blueprint-test: R11-9.event-without-the-correlation-field-is-passed-over
live('an event without its correlation field belongs to no instance', {}, async (app) => {
    const got = await app.ask(`${LOANS}
await boot();
await started();
const pm = await loanWatch();
recordCommands();
await pm.put(base({ _id: '', state: { id: '' } }));
for (const id of [undefined, null, '']) await renewed('bad', { id });
await opened('l1', { remindAt: '2099-01-01T00:00:00.000Z' });
await feed(PM);
await until(() => pm.doc('l1'));
await settled(PM);
const { state, attempts } = await status(PM);
return { state, attempts, ids: (await pm.rows.distinct('_id')).sort(), kept: (await pm.doc('')).position,
    warnings: logged('warn', 'belongs to no instance').length };`);
    assertEquals(got, { state: 'running', attempts: 0, ids: ['', 'l1'], kept: 1, warnings: 3 });
});

// blueprint-test: R11-13.null-position-is-an-older-record
live('an instance of an older release without a position is live', {}, async (app) => {
    const got = await app.ask(`${LOANS}
await boot();
await started();
const pm = await loanWatch();
await pm.rows.insertMany([{ _id: 'l1', state: { id: 'l1' } }, { _id: 'l2', state: { id: 'l2' }, position: null }, { _id: 'l3', state: { id: 'l3' }, position: -1 }]);
const LATER = { remindAt: '2099-01-01T00:00:00.000Z' };
for (const id of ['l1', 'l2', 'l3']) await renewed(id, LATER);
await feed(PM);
await settled(PM);
const at = (await events()).map((e) => Number(e.id));
const docs = await Promise.all(['l1', 'l2', 'l3'].map(pm.doc));
return docs.map((doc, i) => [doc.timers?.remind?.due === LATER.remindAt, doc.position === at[i], doc.position === -1]);`);
    assertEquals(got, [[true, true, false], [true, true, false], [false, false, true]]);
});

// blueprint-test: R11-13.timer-keeps-a-missing-position
live('a timer that fires on an instance of an older release leaves it live', {}, async (app) => {
    const got = await app.ask(`${LOANS}
await boot();
await started();
const pm = await loanWatch();
const sent = recordCommands();
const { position: _none, ...old } = base({ timers: { remind: DUE }, nextDue: DUE.due });
await pm.rows.insertMany([{ ...old, _id: 'l1', state: { id: 'l1' } }, { ...old, _id: 'l2', state: { id: 'l2' }, position: null }]);
await pm.tick();
await pm.idle();
const fired = await until(() => named(sent, 'remind-borrower').length === 2);
const between = await Promise.all(['l1', 'l2'].map(pm.doc));
const LATER = { remindAt: '2099-01-01T00:00:00.000Z' };
for (const id of ['l1', 'l2']) await renewed(id, LATER);
await feed(PM);
await settled(PM);
const at = (await events()).map((e) => Number(e.id));
const docs = await Promise.all(['l1', 'l2'].map(pm.doc));
return { fired, between: between.map((d) => d.position ?? null), after: docs.map((d, i) => [d.timers?.remind?.due === LATER.remindAt, d.position === at[i]]) };`);
    assertEquals(got, { fired: true, between: [null, null], after: [[true, true], [true, true]] });
});

// blueprint-test: R11-13.skipped-start-is-no-start
live('an instance whose start was skipped waits for the next start', {}, async (app) => {
    const got = await app.ask(`${LOANS}
await boot();
await started();
const pm = await loanWatch();
const sent = recordCommands();
const start = pm.reaction('loan-opened');
const real = start.rule ?? start.react;
const step = Object.keys(start).find((k) => typeof start[k] === 'function');
const good = start[step];
start[step] = () => { throw new Error('broken'); };
recordPauses();
await opened('l1');
await feed(PM);
await until(async () => (await pm.doc('l1'))?.halted);
const halted = (await pm.doc('l1')).halted.event;
start[step] = good;
const { code } = await ops('skip-instance', PM, 'l1', halted.id);
await manager(pm);
await renewed('l1');
await settled(PM);
await wait(600);
const between = await pm.doc('l1');
await opened('l1', { remindAt: '2099-01-01T00:00:00.000Z' });
await settled(PM);
await until(async () => (await pm.doc('l1')).position > 0);
const after = await pm.doc('l1');
return { code, between: [between.timers, between.halted, sent.length], after: Object.keys(after.timers) };`);
    assertEquals(got, { code: 0, between: [{}, null, 0], after: ['remind'] });
});
