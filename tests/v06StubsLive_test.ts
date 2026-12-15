// Custom code stubs (1005) in a running app: the command seat passes, refuses and fails without a write, a fresh body
// answers 501, and the policy seat's answers and failures (R17-166 to R17-169).

import { assertEquals } from '@std/assert';
import { freshBody, stubsOf } from '../src/adapter/nimbus/v06/customStubs.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { live } from './live.ts';

const FIXTURE = new URL('./v06/stubs/model/', import.meta.url).pathname;
const MODEL = await Deno.readTextFile(`${FIXTURE}library.esdm.yaml`);
const STUBS = stubsOf(createModel(await loadDirectory(FIXTURE)));
const fresh = (name: string): string => freshBody(STUBS.find((stub) => stub.name === name)!);

/** A loan check that answers by the book's name: every way a stub can pass, refuse or fail. */
const LOAN_CHECK = `// esdm-stub: loan-check 0000000000000000
import type { LoanCheck } from '../src/custom/loanCheck.interface.ts';

export const loanCheck: LoanCheck = async ({ data, state, caller, now }) => {
    switch (data.book) {
        case 'throw':
            throw new Error('broken');
        case 'undeclared':
            return { code: 'NOPE', message: 'x' } as never;
        case 'shape':
            return 42 as never;
        case 'mutate':
            (data as { days: number }).days = 99;
            return 'ok';
        case 'reserved':
            return { code: 'BOOK_RESERVED', message: 'r'.repeat(600) };
        case 'slow':
            return await new Promise<never>(() => {});
        default:
            return state === null && caller === null && !Number.isNaN(Date.parse(now))
                ? 'ok'
                : { code: 'TOO_LONG', message: 'the inputs are not the ones of a create' };
    }
};
`;

const COMMAND_SEAT = `await boot();
await started();
const out = {};
for (const book of ['ok', 'throw', 'undeclared', 'shape', 'mutate', 'reserved', 'slow']) {
    const r = await post('/desk/lend-book', { id: 'l-' + book, book, days: 3 });
    out[book] = [r.status, r.body.error ?? null, r.body.details?.errorCode ?? null, r.body.details?.stub ?? null, r.body.message?.length ?? null];
}
out.written = (await events()).map((e) => e.subject);
const empty = await post('/desk/extend-loan', { id: 'l-ok', days: 2 });
out.fresh = [empty.status, empty.body.error, empty.body.details.errorCode, empty.body.details.stub];
out.after = (await events()).length;
return out;`;

const POLICY_SEAT = `const { callPolicyStub } = await import('./src/shared/customStub.ts');
const { classify } = await import('./src/shared/failure.ts');
const { loanFee } = await import('./custom/loanFee.ts');
const check = { safeParse: (v) => ({ success: typeof v.id === 'string' && Number.isInteger(v.cents) }) };
const run = (body) =>
    callPolicyStub('loan-fee', body, check, { event: { id: 'l-1', book: 'b', days: 3 }, caller: null })
        .then((answer) => answer, (error) => ['failed', classify(error), error.message]);
return {
    skip: await run(async () => 'skip'),
    data: await run(async ({ event }) => ({ id: 'f-' + event.id, cents: event.days * 10 })),
    refused: await run(async () => ({ id: 1 })),
    thrown: await run(async () => { throw new Error('broken'); }),
    fresh: await run(loanFee),
    frozen: await run(async ({ event }) => { event.days = 1; return 'skip'; }),
};`;

const files = (own: Map<string, string>): void => {
    own.set('custom/loanCheck.ts', LOAN_CHECK);
    own.set('custom/extendCheck.ts', fresh('extend-check'));
    own.set('custom/loanFee.ts', fresh('loan-fee'));
};

// blueprint-test: R17-166.stub-faults
// blueprint-test: R17-166.command-seat
// blueprint-test: R17-167.fresh-body-501
live('the command seat passes, refuses with 409 and its code, fails with 500 and writes nothing; a fresh body is 501', {
    model: MODEL,
    files,
}, async (app) => {
    const failed = [500, 'INTERNAL_SERVER_ERROR', 'INTERNAL_SERVER_ERROR', null, 21];
    assertEquals(await app.ask(COMMAND_SEAT), {
        ok: [200, null, null, null, null],
        throw: failed,
        undeclared: failed,
        shape: failed,
        mutate: failed,
        reserved: [409, 'CUSTOM_REFUSAL', 'BOOK_RESERVED', 'loan-check', 500],
        slow: failed,
        written: ['/loan/l-ok'],
        fresh: [501, 'NOT_IMPLEMENTED', 'STUB_EMPTY', 'extend-check'],
        after: 1,
    });
});

// blueprint-test: R17-168.policy-seat
live('the policy seat answers data or skip; a fresh body, a throw and data its command refuses fail the reaction', {
    model: MODEL,
    files,
    targets: ['nimbus-postgres'],
}, async (app) => {
    const got = await app.ask(POLICY_SEAT) as Record<string, unknown>;
    assertEquals(got, {
        skip: 'skip',
        data: { id: 'f-l-1', cents: 30 },
        refused: ['failed', 'fatal', 'the custom stub loan-fee answered data its command does not take'],
        thrown: ['failed', 'fatal', 'the custom stub loan-fee threw'],
        fresh: ['failed', 'fatal', 'the custom stub loan-fee is not written yet'],
        frozen: ['failed', 'fatal', 'the custom stub loan-fee threw'],
    });
});
