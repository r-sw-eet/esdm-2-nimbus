import { assertEquals } from '@std/assert';
import { live, type Options } from './live.ts';

// Policies, process manager commands and outbound handlers of a generated app under the failure rule, on real stores.

const ENGINE: Options = { events: false };

const FINE = `
const fineCharged = (id, readerId) => append('library.fine.fine-charged', '/fine/' + id, { id, readerId, loanId: 'l1', amount: 200 });
const policy = async (id, extra = {}) => {
    const { subscriptions } = await import('./src/wiring.ts');
    subscribe({ ...subscriptions.find((s) => s.id === id), ...extra });
};
const cataloged = (id) => append('library.title.title-cataloged', '/title/' + id, { id, title: 'T', authors: 'A', isbn: 'i', year: 2020, subjects: ['S'], genre: 'g',
    branch: 'b', lat: 1, lng: 2, inventoryNumber: 'n-' + id, shelfMark: 's' });
const reader = async (id) => {
    await append('library.reader.reader-registered', '/reader/' + id, { id, name: 'R', email: id + '@example.org' });
    await append('library.reader.card-issued', '/reader/' + id, { id });
};
`;

// blueprint-test: R3-1.reaction-to-a-malformed-id-is-final
live('a policy whose target id no store takes passes its event', {}, async (app) => {
    const got = await app.ask(`${FINE}
await boot();
await started();
const sent = onCommand(() => {});
await fineCharged('e1', 'a.1');
await policy('policy_block_on_fee_1');
const last = Number((await events()).at(-1).id);
await untilCursor(last, 'policy_block_on_fee_1');
const s = await status('policy_block_on_fee_1');
return { sent: sent.length, state: s.state, attempts: s.attempts, passed: await cursor('policy_block_on_fee_1') === last, stored: (await events()).length };`);
    assertEquals(got, { sent: 1, state: 'running', attempts: 0, passed: true, stored: 1 });
});

// blueprint-test: R4-6.reaction-command-carries-its-own-id
live('the command of a reaction carries the id of the reaction', {}, async (app) => {
    const got = await app.ask(`import { onStockFirstCopy } from './src/policies/stockFirstCopy.policy.ts';
${FINE}
await boot();
const pm = await loanWatch();
const sent = recordCommands();
await cataloged('t1');
const { load } = await import('./src/eventstore/store.ts');
for await (const e of load('/title/t1')) await onStockFirstCopy({ ...e, id: pg ? 41 : '41' });
await pm.put(base({ outbox: [CHARGE] }));
await pm.dispatch();
return sent.map((c) => c.correlationid);`);
    assertEquals(got, ['policy_stock_first_copy_1:41:0', 'loan-watch:l1:1:0']);
});

// blueprint-test: R3-8.reaction-create-keeps-uuidv5
live('a create of a reaction handled twice mints one id', {}, async (app) => {
    const got = await app.ask(`import { onStockFirstCopy } from './src/policies/stockFirstCopy.policy.ts';
${FINE}
await boot();
await cataloged('t1');
const { load } = await import('./src/eventstore/store.ts');
for (let i = 0; i < 2; i++) for await (const e of load('/title/t1')) await onStockFirstCopy({ ...e, id: pg ? 41 : '41' });
return (await events('library.copy.copy-added')).map((e) => [e.subject, e.causation]);`);
    const vectors = JSON.parse(
        await Deno.readTextFile(new URL('./family/vectors/minted-id-v5.json', import.meta.url)),
    );
    const { expect } = vectors.cases.find((c: { id: string }) => c.id === 'policy');
    assertEquals(got, [['/copy/' + expect.value, 'policy_stock_first_copy_1:41:0']]);
});

// blueprint-test: R5-1.sent-command-is-pulled-alone
live('a sent command leaves the outbox alone while another writer works on the record', ENGINE, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const next = { ...CHARGE, id: 'loan-watch:l1:25:0' };
let first = true;
const sent = recordCommands(async () => {
    if (!first) return {};
    first = false;
    await pm.rows.updateOne({ _id: 'l1' }, { $set: { position: 25, 'timers.overdue': { armingId: 'a9', due: '2099-02-01T00:00:00.000Z' } }, $push: { outbox: next } });
    return {};
});
await pm.put(base({ position: 10, outbox: [CHARGE] }));
await pm.dispatch();
const after = await pm.doc();
const ids = sent.map((c) => c.correlationid);
return { gone: !after.outbox.some((o) => o.id === CHARGE.id), once: ids.filter((i) => i === CHARGE.id).length,
    next: after.outbox.filter((o) => o.id === next.id).length + ids.filter((i) => i === next.id).length, position: after.position, arming: after.timers.overdue?.armingId };`);
    assertEquals(got, { gone: true, once: 1, next: 1, position: 25, arming: 'a9' });
});

// blueprint-test: R5-1.sent-command-clears-only-its-count
live('one update removes a sent command and its count', ENGINE, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
let first = true;
recordCommands(() => { if (first) { first = false; return {}; } throw Object.assign(new Error('later'), { transient: true }); });
await pm.put(base({ outbox: [CHARGE, { ...CHARGE, id: 'loan-watch:l1:1:1' }], failures: 2 }));
const writes = [];
onMongo(({ op, collection, args }) => { if (op !== 'findOne' && collection === 'pm_loan_watch') writes.push(args[1]); });
await pm.dispatch();
const after = await pm.doc();
return { writes, outbox: after.outbox.map((o) => o.id), failures: 'failures' in after };`);
    assertEquals(got, {
        writes: [{ $pull: { outbox: { id: 'loan-watch:l1:1:0' } }, $unset: { failures: '' } }],
        outbox: ['loan-watch:l1:1:1'],
        failures: false,
    });
});

// blueprint-test: R5-3.step-count-survives-a-store-outage
live('a step count the read store loses once is written again', ENGINE, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
let runs = 0;
pm.reaction('loan-renewed').set = () => { runs++; throw new Error('broken'); };
let lost = 0;
onMongo(({ op, args }) => { if (op === 'updateOne' && args[1].$set?.stepFailures !== undefined && lost++ === 0) throw lostReadStore(); });
await pm.put(base());
await pm.handle(RENEWED(2));
const after = await pm.doc();
return { lost: lost > 1, runs, stepFailures: after.stepFailures, attempts: after.halted?.attempts };`);
    assertEquals(got, { lost: true, runs: 3, stepFailures: 3, attempts: 3 });
});

// blueprint-test: R5-3.send-count-survives-a-store-outage
live('a send count the read store loses once is written again', ENGINE, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
recordPauses();
const sent = recordCommands(() => { throw new Error('broken'); });
let lost = 0;
onMongo(({ op, args }) => { if (op === 'updateOne' && args[1].$set?.failures !== undefined && lost++ === 0) throw lostReadStore(); });
await pm.put(base({ outbox: [CHARGE] }));
for (let i = 0; i < 6; i++) { await pm.dispatch().catch(() => {}); advance(60_000); }
const after = await pm.doc();
return { lost: lost > 1, sent: sent.length, failures: after.failures, attempts: after.halted?.attempts };`);
    assertEquals(got, { lost: true, sent: 3, failures: 3, attempts: 3 });
});

// blueprint-test: P1002-2.third-failed-send-halts-the-instance
live('the third counted send halts its instance and no other', ENGINE, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const X = { ...CHARGE, id: 'loan-watch:l1:1:1' };
const other = { ...CHARGE, id: 'loan-watch:l2:1:0' };
const plan = ['real', 'outage', 'real', 'real'];
const sent = recordCommands((c) => {
    if (c.correlationid !== CHARGE.id) return {};
    throw plan.shift() === 'outage' ? lostEventStore() : new Error('broken');
});
await pm.put(base({ outbox: [CHARGE, X] }));
await pm.put(base({ _id: 'l2', state: { id: 'l2' }, outbox: [other] }));
for (let i = 0; i < 8; i++) { await pm.tick(); await pm.idle(); advance(60_000); }
const after = await pm.doc();
const count = (id) => sent.filter((c) => c.correlationid === id).length;
return { charge: count(CHARGE.id), x: count(X.id), other: count(other.id), failures: after.failures, command: after.halted?.command?.id,
    attempts: after.halted?.attempts, outbox: after.outbox.map((o) => o.id), critical: logs.filter((l) => l.level === 'critical').length };`);
    assertEquals(got, {
        charge: 4,
        x: 0,
        other: 1,
        failures: 3,
        command: 'loan-watch:l1:1:0',
        attempts: 3,
        outbox: ['loan-watch:l1:1:0', 'loan-watch:l1:1:1'],
        critical: 1,
    });
});

// blueprint-test: R10-4.taken-subject-is-final-for-a-process-manager
live('a create of a process manager on a subject of somebody else is refused once', ENGINE, async (app) => {
    const got = await app.ask(`import { subjectNotPristine } from './src/shared/errors.ts';
const pm = await loanWatch();
const sent = recordCommands(() => { throw subjectNotPristine('/fine/f1'); });
await pm.put(base({ outbox: [CHARGE] }));
for (let i = 0; i < 3; i++) { await pm.dispatch(); advance(60_000); }
const { halted, outbox, failures } = await pm.doc();
return { sent: sent.length, halted, outbox, failures: failures ?? null, warned: logged('warn', CHARGE.id, 'rejected').length };`);
    assertEquals(got, { sent: 1, halted: null, outbox: [], failures: null, warned: 1 });
});

// blueprint-test: P1002-6.wrong-command-counts
live('a refusal of the command itself counts and halts', ENGINE, async (app) => {
    const got = await app.ask(`import { invalidId, invalidInput } from './src/shared/errors.ts';
const pm = await loanWatch();
const errors = [invalidId(), invalidInput('bad', { errorCode: 'INVALID_INPUT' })];
let error;
const sent = recordCommands(() => { throw error; });
const seen = [];
for (error of errors) {
    sent.length = 0;
    await pm.put(base({ outbox: [CHARGE] }));
    for (let i = 0; i < 6; i++) { await pm.dispatch(); advance(60_000); }
    const { halted } = await pm.doc();
    seen.push([error.details.errorCode, sent.length, halted?.command?.id, halted?.attempts]);
}
return seen;`);
    assertEquals(
        got,
        ['INVALID_ID', 'INVALID_INPUT'].map((code) => [code, 3, 'loan-watch:l1:1:0', 3]),
    );
});

// blueprint-test: P1002-6.lost-race-of-a-reaction-is-retried
live('a reaction that loses its race is sent until it goes through', {}, async (app) => {
    const got = await app.ask(`import { concurrencyConflict, concurrentWrite } from './src/shared/errors.ts';
${FINE}
await boot();
await started();
const pm = await loanWatch();
recordPauses();
const sends = {};
const effects = {};
recordCommands((c) => {
    const n = sends[c.correlationid] = (sends[c.correlationid] ?? 0) + 1;
    if (n <= 5) throw concurrencyConflict('c', 3);
    if (n === 6) throw concurrentWrite('c', 'b', 3);
    effects[c.correlationid] = (effects[c.correlationid] ?? 0) + 1;
    return {};
});
await pm.put(base({ outbox: [CHARGE] }));
for (let i = 0; i < 9; i++) { await pm.dispatch(); advance(60_000); }
await fineCharged('e1', 'r1');
const last = Number((await events()).at(-1).id);
await policy('policy_block_on_fee_1');
await untilCursor(last, 'policy_block_on_fee_1');
const doc = await pm.doc();
const s = await subscriptionRecord('policy_block_on_fee_1');
return { sends: Object.values(sends), effects: Object.values(effects), failures: 'failures' in doc, halted: doc.halted, counts: s.failures ?? {}, attempts: s.attempts };`);
    assertEquals(got, { sends: [7, 7], effects: [1, 1], failures: false, halted: null, counts: {}, attempts: 0 });
});

// blueprint-test: P1002-6.infrastructure-failure-reaches-the-rule
live('a policy whose command finds no store retries and is sent once more', {}, async (app) => {
    const got = await app.ask(`${FINE}
await boot();
await started();
const id = 'policy_block_on_fee_1';
let shown = null;
let done = 0;
const sent = recordCommands(async () => {
    if (sent.length === 1) throw lostEventStore();
    const s = await status(id);
    shown = [s.state, s.attempts];
    done++;
    return {};
});
await fineCharged('e1', 'r1');
const last = Number((await events()).at(-1).id);
await policy(id);
await untilCursor(last, id);
await untilState('running', id);
return { shown, done, sent: sent.length, state: (await status(id)).state };`);
    assertEquals(got, { shown: ['retrying', 0], done: 1, sent: 2, state: 'running' });
});

// blueprint-test: P1002-6.waiting-command-holds-back-the-next
live('a command that waits holds back the next one of its instance', ENGINE, async (app) => {
    const got = await app.ask(`
const pm = await loanWatch();
const sent = recordCommands(() => { if (sent.length <= 2) throw lostEventStore(); return {}; });
await pm.put(base({ outbox: [CHARGE, { ...CHARGE, id: 'loan-watch:l1:1:1' }] }));
for (let i = 0; i < 6; i++) { await pm.dispatch(); advance(60_000); }
return { sent: sent.map((c) => c.correlationid.at(-1)), left: (await pm.doc()).outbox.length };`);
    assertEquals(got, { sent: ['0', '0', '0', '1'], left: 0 });
});

// blueprint-test: P1002-9.policy-lane-is-the-target
live('the commands of a policy for one target go out in order', {}, async (app) => {
    const got = await app.ask(`${FINE}
await boot();
await started();
let go;
const held = new Promise((r) => go = r);
const done = [];
const begun = [];
recordCommands(async (c) => {
    const fine = begun.push(c.data.id);
    if (fine === 1) await held;
    done.push(c.data.id);
    return {};
});
for (const [f, r] of [['f1', 'r1'], ['f2', 'r1'], ['f3', 'r2']]) await fineCharged(f, r);
await policy('policy_block_on_fee_1');
await until(() => done.includes('r2'));
await wait(200);
const before = { begun: begun.toSorted(), done: [...done] };
go();
await until(() => done.length === 3);
return { before, done };`);
    assertEquals(got, { before: { begun: ['r1', 'r2'], done: ['r2'] }, done: ['r2', 'r1', 'r1'] });
});

// blueprint-test: P1002-9.minting-policy-lane-is-the-source
live('a policy whose command creates keeps the order of its source', {}, async (app) => {
    const got = await app.ask(`${FINE}
await boot();
await started();
let go;
const held = new Promise((r) => go = r);
const done = [];
let begun = 0;
recordCommands(async (c) => { const n = ++begun; if (c.data.titleId === 't1' && !done.includes('t1')) await held; done.push(c.data.titleId); return { n }; });
for (const t of ['t1', 't1', 't2']) await cataloged(t);
await policy('policy_stock_first_copy_1');
await until(() => done.includes('t2'));
await wait(200);
const before = { begun, done: [...done] };
go();
await until(() => done.length === 3);
return { before, done };`);
    assertEquals(got, { before: { begun: 2, done: ['t2'] }, done: ['t2', 't1', 't1'] });
});

// blueprint-test: P1002-12.send-count-survives-a-restart
live('a command with two stored failures gets one send, also after a restart', { events: true }, async (app) => {
    const round = `import { startProcessManager } from './src/process/engine.ts';
await boot();
const pm = await loanWatch();
if (input) await pm.put(base({ outbox: [CHARGE], failures: 2 }));
const sent = recordCommands(() => { throw new Error('broken'); });
startProcessManager(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
await until(async () => (await pm.doc()).halted !== null);
await wait(1000);
const { halted } = await pm.doc();
return { sent: sent.length, command: halted?.command?.id, attempts: halted?.attempts };`;
    const halted = { command: 'loan-watch:l1:1:0', attempts: 3 };
    assertEquals(await app.ask(round, true), { sent: 1, ...halted });
    assertEquals(await app.ask(round, false), { sent: 0, ...halted });
});

// blueprint-test: S3-reaction.events-store-their-causation
live('the events of a policy and a process manager store their causation', {}, async (app) => {
    const got = await app.ask(`${FINE}
await boot();
await started();
const pm = await loanWatch();
await cataloged('t1');
const source = (await events()).at(-1).id;
await policy('policy_stock_first_copy_1');
await untilCursor(Number(source), 'policy_stock_first_copy_1');
await pm.put(base({ outbox: [CHARGE] }));
await pm.dispatch();
const of = async (type) => (await events(type)).map((e) => e.causation);
return { source, copy: await of('library.copy.copy-added'), fine: await of('library.fine.fine-charged') };`);
    assertEquals([got.copy, got.fine], [[`policy_stock_first_copy_1:${got.source}:0`], ['loan-watch:l1:1:0']]);
});

// blueprint-test: S3-reaction.repeated-reaction-has-one-effect
live('a reaction handled again has one effect', {}, async (app) => {
    const got = await app.ask(`import { onBlockOnFee } from './src/policies/blockOnFee.policy.ts';
import { onStockFirstCopy } from './src/policies/stockFirstCopy.policy.ts';
import { mintedId } from './src/shared/reaction.ts';
import { load } from './src/eventstore/store.ts';
${FINE}
await boot();
await started();
const of = async (subject) => { const all = []; for await (const e of load(subject)) all.push(e); return all; };
await cataloged('t1');
const [title] = await of('/title/t1');
await Promise.all([onStockFirstCopy(title), onStockFirstCopy(title)]);
await onStockFirstCopy(title);
const copies = (await events('library.copy.copy-added')).map((e) => e.subject);
await reader('r1');
await fineCharged('f1', 'r1');
const [fine] = await of('/fine/f1');
await onBlockOnFee(fine);
const unblocked = await post('/members/unblock-reader', { id: 'r1' });
await onBlockOnFee(fine);
const blocked = await events('library.reader.reader-blocked');
const last = (await events()).filter((e) => e.subject === '/reader/r1').at(-1).type;
return { copies, want: '/copy/' + mintedId('policy_stock_first_copy_1:' + title.id + ':0'), unblocked: unblocked.status,
    blocked: blocked.map((e) => e.causation), cause: 'policy_block_on_fee_1:' + fine.id + ':0', last };`);
    assertEquals(got.copies, [got.want]);
    assertEquals([got.unblocked, got.blocked, got.last], [200, [got.cause], 'library.reader.reader-unblocked']);
});
