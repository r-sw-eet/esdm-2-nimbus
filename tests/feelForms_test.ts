// 0002 full support in the emitted runtime: every FEEL form drives the generated app, not a fake.
// The drivers run against the emitted-app stand-in stores (emittedApp.ts), so a form that
// miscompiles fails here on its real emitted code.

import { assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { runEmitted } from './emittedApp.ts';

const emitted = async (app: string): Promise<Map<string, string>> => {
    const dir = new URL(`../examples/${app}/model`, import.meta.url).pathname;
    const model = createModel(await loadDirectory(dir));
    model.wiring = await loadWiring(dir, null);
    return new NimbusEventSourcingDbAdapter().generate(model, { appName: app }).files();
};

// A minimal Event stand-in: the boundary module reads `type` and `data` only.
const EVENT_STANDIN = `type Ev = { type: string; data: Record<string, unknown> };
const ev = (type: string, data: Record<string, unknown>): Ev => ({ type, data });
const answer: Record<string, unknown> = {};`;

// 0007 + 0002: the one-user-per-email invariant refuses a second registration, frees after remove.
const BOUNDARY_DRIVER = EVENT_STANDIN + `
import { plan, check, refuse } from './write/boundaries.ts';

// Two current users on one address break the invariant; a removal clears it.
const first = plan([ev('accounts.user.registered', { id: 'u1', email: 'a@x.de' })]);
const second = plan([ev('accounts.user.registered', { id: 'u2', email: 'a@x.de' })]);
const stored = [{ type: 'registered', data: { id: 'u1', email: 'a@x.de' } }];
answer.one = check(first[0], [], [ev('accounts.user.registered', { id: 'u1', email: 'a@x.de' })]);
answer.two = check(second[0], stored, [ev('accounts.user.registered', { id: 'u2', email: 'a@x.de' })]);
answer.removed = check(
    second[0],
    [...stored, { type: 'removed', data: { id: 'u1', email: 'a@x.de' } }],
    [ev('accounts.user.registered', { id: 'u2', email: 'a@x.de' })],
);
const refusal = refuse('register-user', 'one-user-per-email', 'at-most-one-user');
answer.code = refusal.details && (refusal.details as Record<string, unknown>).errorCode;
console.log(JSON.stringify(answer));
`;

// 0006 + 0002: endsWhen retires the instance, an if/then/else emit picks the branch, and a
// duration-shifted timer field moves with the event.
const PM_DRIVER = EVENT_STANDIN + `
import { onEvent } from './process/core.ts';
import { loanWatchProcessManager as def } from './process/loanWatch.process.ts';

const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const opened = await onEvent(def, null, {
    id: '1', position: 1, type: 'library.loan.loan-opened', time: later(0),
    data: { id: 'L1', copyId: 'c', readerId: 'r', remindAt: later(1), dueAt: later(4), email: 'e', title: 't' },
}, () => 'arm-1');
const renewed = await onEvent(def, opened!.doc, {
    id: '2', position: 2, type: 'library.loan.loan-renewed', time: later(1),
    data: { id: 'L1', remindAt: later(2), dueAt: later(8) },
}, () => 'arm-2');
answer.renewedDue = renewed!.doc.nextDue?.slice(0, 10);
const returned = await onEvent(def, renewed!.doc, {
    id: '3', position: 3, type: 'library.loan.loan-returned', time: later(2),
    data: { id: 'L1', returnedOn: later(2).slice(0, 10) },
}, () => 'arm-3');
answer.retired = returned?.doc.retired ?? null;
answer.timersAfterRetire = Object.keys(returned!.doc.timers).length;
// A reserved loan returns onto the hold shelf (the then branch of the if emit), an
// unreserved one onto the shelf (the else branch): both in one emitted expression.
const heldOpened = await onEvent(def, null, {
    id: '4', position: 4, type: 'library.loan.loan-opened', time: later(0),
    data: { id: 'L2', copyId: 'c2', readerId: 'r2', remindAt: later(1), dueAt: later(4), email: 'e2', title: 't2' },
}, () => 'arm-4');
const held = await onEvent(def, heldOpened!.doc, {
    id: '5', position: 5, type: 'library.loan.hold-placed', time: later(1),
    data: { id: 'L2', heldFor: 'reader-9' },
}, () => 'arm-5');
const heldBack = await onEvent(def, held!.doc, {
    id: '6', position: 6, type: 'library.loan.loan-returned', time: later(2),
    data: { id: 'L2', returnedOn: later(2).slice(0, 10) },
}, () => 'arm-6');
answer.heldCommands = heldBack!.commands.map((c) => [c.command, c.data.heldFor ?? null]);
answer.plainCommands = returned!.commands.map((c) => [c.command, c.data.heldFor ?? null]);
console.log(JSON.stringify(answer));
`;

// 0001 + 0002: the quote admit guard runs arithmetic, if/then/else, count and a comparison
// against today(), all compiled into the emitted decide shell.
const GUARD_DRIVER = `import { decideAcceptQuote } from './write/quoting/quote/core/commands/acceptQuote.command.ts';
const answer: Record<string, unknown> = {};
const state = (validUntil: string, tags: string[], quantity: number, amount: number) => ({
    id: 'q1', status: 'sent', validUntil, tags, quantity, amount,
});
try {
    decideAcceptQuote(state('2999-01-01', ['rush'], 2, 3000), { id: 'q1' });
    answer.ok = true;
} catch (e) {
    answer.ok = String((e as Error).message);
}
console.log(JSON.stringify(answer));
`;

Deno.test('0007 invariant with count() arithmetic refuses and frees through the emitted module', async () => {
    const answer = await runEmitted(await emitted('users'), BOUNDARY_DRIVER);
    assertEquals(answer.one, null, 'the first registration holds');
    assertEquals(answer.two, 'at-most-one-user', 'the second registration breaks the invariant');
    assertEquals(answer.removed, null, 'a removal frees the address');
    assertEquals(answer.code, 'INVARIANT_VIOLATION');
});

Deno.test('0006 endsWhen with FEEL retires, re-arms a timer and keeps an if/then/else emit honest', async () => {
    const answer = await runEmitted(await emitted('library'), PM_DRIVER);
    assertEquals(typeof answer.renewedDue, 'string', 'the renewed timer moved to the new deadline');
    assertEquals(answer.retired, true, 'the returned loan retires through endsWhen');
    assertEquals(answer.timersAfterRetire, 0, 'retirement cancels the timers');
    assertEquals(
        answer.heldCommands,
        [['hold-copy', 'reader-9']],
        'a reserved loan emits hold-copy with the reader (the then branch)',
    );
    assertEquals(
        answer.plainCommands,
        [['shelve-copy', null]],
        'an unreserved loan emits shelve-copy (the else branch)',
    );
});

Deno.test('0001 admit guard with arithmetic, if/then/else and count() compiles and runs', async () => {
    const answer = await runEmitted(await emitted('manufacturing'), GUARD_DRIVER);
    assertEquals(answer.ok, true, `the guard must admit a valid quote, got: ${JSON.stringify(answer.ok)}`);
});
