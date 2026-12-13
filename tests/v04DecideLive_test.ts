import { assertEquals } from '@std/assert';
import { live, type Options } from './live.ts';
import { caller, decideFiles, withActor } from './v04DecideKit.ts';

// The decide step of 0004 on the real stores: the access rule (R15-14) in the order of R15-1, the caller on every
// event a command writes (R15-12) and the caller of a reaction (R15-9). Commands go through the router with the
// caller a door sets, so the token check of the door is not part of these tests.

const ACTORS: Options = {
    example: 'v04-actors',
    files: decideFiles,
    edits: [
        // A rule over a null state on the create, and one that gives no answer for a caller without a tenant.
        {
            file: 'model/directory.esdm.yaml',
            from: 'esdm-extensions.io/grantable: "false"',
            to: 'esdm-extensions.io/grantable: "false"\n    esdm-extensions.io/access: state = null',
        },
        {
            file: 'model/directory.esdm.yaml',
            from: 'esdm-extensions.io/access: state.id = caller.tenant\n',
            to: 'esdm-extensions.io/access: state.id = caller.tenant or state.name >= caller.tenant\n',
        },
    ],
};

const COMMANDS = './src/write/companies/company/core/commands';
const SEND = `
import { createCommand, getRouter } from '@nimbus-cqrs/core';
import { toHttp } from './src/shared/errors.ts';
import { LIST_COMPANY_COMMAND_TYPE as LIST } from '${COMMANDS}/listCompany.command.ts';
import { CHANGE_COMPANY_PROFILE_COMMAND_TYPE as CHANGE } from '${COMMANDS}/changeCompanyProfile.command.ts';
import { DELIST_COMPANY_COMMAND_TYPE as DELIST } from '${COMMANDS}/delistCompany.command.ts';
import { SEND_INQUIRY_COMMAND_TYPE as ASK } from './src/write/inquiries/inquiry/core/commands/sendInquiry.command.ts';
await boot('api');
const appended = [];
onStore({ append: (events) => { appended.push(...events.map((e) => ({ type: e.type.split('.').at(-1), subject: e.subject, caller: e.caller }))); } });
const send = async (type, data, caller) => {
    try {
        await getRouter('commandRouter').route(createCommand({ type, source: 'https://it', correlationid: crypto.randomUUID(), data, ...(caller === undefined ? {} : { caller }) }));
        return 200;
    } catch (error) {
        const { status, body } = toHttp(error);
        return status + ' ' + body.details.errorCode;
    }
};
const SUPPORT = input.support;
const ADMIN_A = input.adminA;
`;

const WHO = {
    support: caller({ subject: 'u-sup', actors: ['support-agent'] }),
    adminA: caller({ subject: 'u-ann', tenant: 'c-a', actors: ['company-admin'] }),
    noTenant: caller({ subject: 'u-nob', actors: ['company-admin'] }),
    adminZ: caller({ subject: 'u-zed', tenant: 'c-z', actors: ['company-admin'] }),
    acting: caller({ subject: 'u-ann', tenant: 'c-a', actors: ['company-admin'], realSubject: 'u-sup' }),
    policy: caller({ subject: 'u-bob', tenant: 'c-b', system: 'some-policy' }),
};

// blueprint-test: R15-14.access-rule
live(
    'an access rule: own tenant 200, other tenant 403 ACCESS_DENIED, a rule without an answer 500',
    ACTORS,
    async (app) => {
        const got = await app.ask(
            `${SEND}
const listed = [await send(LIST, { id: 'c-a', name: 'Alpha' }, SUPPORT), await send(LIST, { id: 'c-b', name: 'Beta' }, SUPPORT)];
const before = appended.length;
const answers = {
    own: await send(CHANGE, { id: 'c-a', name: 'Alpha 2' }, ADMIN_A),
    other: await send(CHANGE, { id: 'c-b', name: 'Stolen' }, ADMIN_A),
    noAnswer: await send(DELIST, { id: 'c-b' }, input.noTenant),
    otherDelist: await send(DELIST, { id: 'c-b' }, ADMIN_A),
};
return { listed, answers, stored: appended.slice(before).map((e) => e.subject) };`,
            WHO,
        );
        assertEquals(got, {
            listed: [200, 200],
            answers: {
                own: 200,
                other: '403 ACCESS_DENIED',
                noAnswer: '500 INTERNAL_SERVER_ERROR',
                otherDelist: '403 ACCESS_DENIED',
            },
            stored: ['/company/c-a'],
        });
    },
);

// blueprint-test: R15-1.order-of-refusals
live('the access rule answers before the guard, and a refusal stores nothing', ACTORS, async (app) => {
    const got = await app.ask(
        `${SEND}
await send(LIST, { id: 'c-a', name: 'Alpha' }, SUPPORT);
const before = appended.length;
return {
    // An unknown company breaks the access rule and the guard of the lifecycle: only the first refusal answers.
    both: await send(CHANGE, { id: 'c-z', name: 'Z' }, ADMIN_A),
    guardOnly: await send(CHANGE, { id: 'c-z', name: 'Z' }, input.adminZ),
    stored: appended.length - before,
};`,
        WHO,
    );
    assertEquals(got, { both: '403 ACCESS_DENIED', guardOnly: '409 ILLEGAL_TRANSITION', stored: 0 });
});

// blueprint-test: R15-12.caller-metadata
live('every event a command writes carries its caller; acting adds realSubject', ACTORS, async (app) => {
    const got = await app.ask(
        `${SEND}
await send(LIST, { id: 'c-a', name: 'Alpha' }, SUPPORT);
await send(CHANGE, { id: 'c-a', name: 'Alpha 2' }, ADMIN_A);
await send(CHANGE, { id: 'c-a', name: 'Helped' }, input.acting);
await send(ASK, { id: 'i-1', companyId: 'c-a', message: 'Hello' });
return appended.map((e) => [e.type, e.caller]);`,
        WHO,
    );
    assertEquals(got, [
        ['listed', { subject: 'u-sup', tenant: null }],
        ['profile-changed', { subject: 'u-ann', tenant: 'c-a' }],
        ['profile-changed', { subject: 'u-ann', tenant: 'c-a', realSubject: 'u-sup' }],
        ['sent', { subject: null, tenant: null }],
    ]);
});

// blueprint-test: R15-9.reaction-carries-caller
live(
    'a command of a reaction skips the access rule and its event carries the system and the person',
    ACTORS,
    async (app) => {
        const got = await app.ask(
            `${SEND}
await send(LIST, { id: 'c-a', name: 'Alpha' }, SUPPORT);
const before = appended.length;
const answer = await send(CHANGE, { id: 'c-a', name: 'By rule' }, input.policy);
return { answer, callers: appended.slice(before).map((e) => e.caller) };`,
            WHO,
        );
        assertEquals(got, { answer: 200, callers: [{ subject: 'u-bob', tenant: 'c-b', system: 'some-policy' }] });
    },
);

const LIBRARY: Options = { example: 'library', edits: [withActor('library', 'cataloging')], files: decideFiles };

// blueprint-test: R15-9.reaction-carries-caller
live(
    'a policy and a process manager send their commands with their name and the caller of the trigger',
    LIBRARY,
    async (app) => {
        const got = await app.ask(
            `import { onStockFirstCopy } from './src/policies/stockFirstCopy.policy.ts';
import { loanWatchFeed } from './src/process/loanWatch.feed.ts';
await boot();
const ann = { subject: 'u-ann', tenant: 'c-a', realSubject: 'u-sup' };
const { load } = await import('./src/eventstore/store.ts');
const stored = async (subject) => {
    const out = [];
    for await (const e of load(subject)) out.push(e);
    return out;
};
await append('library.title.title-cataloged', '/title/t1', { id: 't1', title: 'T', authors: 'A', isbn: 'i', year: 2020,
    subjects: ['S'], genre: 'g', branch: 'b', lat: 1, lng: 2, inventoryNumber: 'n-t1', shelfMark: 's' }, { caller: ann });
await append('library.loan.loan-opened', '/loan/l1', OPENED(0).data, { caller: ann });
await append('library.loan.loan-overdue', '/loan/l1', OVERDUE(1).data, { caller: ann });
const pm = await loanWatch();
const sent = recordCommands();
// The caller comes back from the store: the policy and the feed of the process manager read it there.
for (const e of await stored('/title/t1')) await onStockFirstCopy(e);
for (const e of await stored('/loan/l1')) await loanWatchFeed(e);
// The step sends its outbox itself; a resend after a crash is allowed, so only the first sends count.
await until(() => sent.length >= 2);
await pm.idle();
return sent.slice(0, 2).map((c) => [c.type.split('.').at(-1), c.caller]);`,
        );
        const reacted = (system: string) => ({
            subject: 'u-ann',
            tenant: 'c-a',
            actors: [],
            roles: [],
            confirmed: false,
            realSubject: 'u-sup',
            system,
        });
        assertEquals(got, [['add-copy', reacted('stock-first-copy')], ['charge-fine', reacted('loan-watch')]]);
    },
);

const ACCESS = (rule: string) => `\nmetadata:\n  annotations:\n    esdm-extensions.io/access: ${rule}\n`;
const USERS: Options = {
    example: '0007-dynamic-consistency-boundary',
    files: decideFiles,
    edits: [
        withActor('accounts', 'identity'),
        {
            file: 'model/users.esdm.yaml',
            from: 'name: register-user\n',
            to: 'name: register-user' + ACCESS('state = null and data.name != "Blocked"'),
        },
        {
            file: 'model/users.esdm.yaml',
            from: 'name: remove-user\n',
            to: 'name: remove-user' + ACCESS('caller.subject = "u-ann"'),
        },
    ],
};

// blueprint-test: R15-14.access-rule
live('a command bound to a boundary judges its access rule before the boundary', USERS, async (app) => {
    const got = await app.ask(
        `import { createCommand, getRouter } from '@nimbus-cqrs/core';
import { toHttp } from './src/shared/errors.ts';
const COMMANDS = './src/write/identity/user/core/commands/';
const { REGISTER_USER_COMMAND_TYPE: REGISTER } = await import(COMMANDS + 'registerUser.command.ts');
const { REMOVE_USER_COMMAND_TYPE: REMOVE } = await import(COMMANDS + 'removeUser.command.ts');
await boot('api');
const appended = [];
onStore({ append: (events) => { appended.push(...events.map((e) => e.caller)); } });
const send = async (type, data, caller) => {
    try {
        return await getRouter('commandRouter').route(createCommand({ type, source: 'https://it', correlationid: crypto.randomUUID(), data, caller }));
    } catch (error) {
        const { status, body } = toHttp(error);
        return status + ' ' + body.details.errorCode;
    }
};
const { id } = await send(REGISTER, { email: 'a@x', name: 'A' }, input.ann);
return {
    // Breaks the rule and the boundary: the rule answers.
    blocked: await send(REGISTER, { email: 'a@x', name: 'Blocked' }, input.ann),
    taken: await send(REGISTER, { email: 'a@x', name: 'B' }, input.ann),
    other: await send(REMOVE, { id }, input.bob),
    own: typeof (await send(REMOVE, { id }, input.ann)).id,
    callers: appended,
};`,
        { ann: caller({ subject: 'u-ann', tenant: 't' }), bob: caller({ subject: 'u-bob', tenant: 't' }) },
    );
    assertEquals(got, {
        blocked: '403 ACCESS_DENIED',
        taken: '409 INVARIANT_VIOLATION',
        other: '403 ACCESS_DENIED',
        own: 'string',
        callers: [{ subject: 'u-ann', tenant: 't' }, { subject: 'u-ann', tenant: 't' }],
    });
});
