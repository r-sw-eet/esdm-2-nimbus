// The `access` context of 0004 in a running app: custom roles (R15-16 to R15-18) and acting as another user
// (R15-19, R15-20), through the HTTP doors with real tokens.

import { assert, assertEquals } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { type Answer, bearer, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');

// list-company becomes a grantable door only support passes; delist-company is kept out of every role.
const EDITS = [
    { file: 'model/directory.esdm.yaml', from: '    esdm-extensions.io/grantable: "false"\n', to: '' },
    {
        file: 'model/directory.esdm.yaml',
        from: '    esdm-extensions.io/acting-as: refuse\n',
        to: '    esdm-extensions.io/acting-as: refuse\n    esdm-extensions.io/grantable: "false"\n',
    },
];

const options: Record<string, Options> = {};
for (const target of BOTH) {
    options[target] = {
        targets: [target],
        files: await systemApp('v04-actors', target, EDITS),
        env: { AUTH_PUBLIC_KEY: key.publicPem },
    };
}

const token = (over: Record<string, unknown>) => key.sign(claims(over));
const SUPPORT = { sub: 'u-sup', tenant: undefined, roles: ['support-agent'] };
const ADMIN_A = { sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] };
const ADMIN_B = { sub: 'u-bob', tenant: 'c-b', roles: ['company-admin'] };

const said = (answer: Answer) => answer.status === 200 ? 200 : `${answer.status} ${answer.body?.details?.errorCode}`;

/** Two companies, listed by support. */
const listed = async (url: string): Promise<void> => {
    const support = await token(SUPPORT);
    for (const id of ['c-a', 'c-b']) {
        const answer = await postJson(url + '/companies/list-company', { id, name: id }, bearer(support));
        assertEquals(answer.status, 200, answer.text);
    }
};

for (const target of BOTH) {
    // blueprint-test: R15-16.role-needs-tenant
    live(
        'a grant of tenant A opens the door for tenant A only, never for B or for no tenant',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                await listed(api.url);
                const admin = bearer(await token(ADMIN_A));
                const change = (who: Record<string, unknown>, id: string) =>
                    token(who).then((t) =>
                        postJson(api.url + '/companies/change-company-profile', { id, name: 'x' }, bearer(t))
                    );
                const editor = (tenant: string | undefined) => ({ sub: 'u-ed', tenant, roles: [] });
                const before = await change(editor('c-a'), 'c-a');
                const role = await postJson(api.url + '/access/define-role', {
                    id: 'r-ed',
                    name: 'editor',
                    doors: ['companies/change-company-profile'],
                }, admin);
                assertEquals(role.status, 200, role.text);
                const granted = await postJson(
                    api.url + '/access/grant-role',
                    { roleId: role.body.id, subject: 'u-ed' },
                    admin,
                );
                assertEquals(granted.status, 200, granted.text);
                // The same person under another tenant, and without one; and a grant of tenant B's admin names no role of A.
                const answers = {
                    before: said(before),
                    ownTenant: said(await change(editor('c-a'), 'c-a')),
                    otherTenant: said(await change(editor('c-b'), 'c-b')),
                    noTenant: said(await change(editor(undefined), 'c-a')),
                    grantInB: said(
                        await postJson(
                            api.url + '/access/grant-role',
                            { roleId: role.body.id, subject: 'u-ed' },
                            bearer(await token(ADMIN_B)),
                        ),
                    ),
                };
                assertEquals(answers, {
                    before: '403 FORBIDDEN',
                    ownTenant: 200,
                    otherTenant: '403 FORBIDDEN',
                    noTenant: '403 FORBIDDEN',
                    grantInB: '404 NOT_FOUND',
                });
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-17.role-above-grantor
    live(
        'a role with a door the grantor cannot pass, or a door kept out of roles, is 403',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const admin = bearer(await token(ADMIN_A));
                let defined = 0;
                const define = (doors: string[]) =>
                    postJson(api.url + '/access/define-role', {
                        id: 'r-' + doors.length + '-' + (defined++),
                        name: doors.join('+'),
                        doors,
                    }, admin);
                const above = await define(['companies/list-company', 'companies/change-company-profile']);
                const platform = await define(['companies/delist-company']);
                const own = await define(['companies/change-company-profile', 'inquiries/list-my-inquiries']);
                assertEquals([above.status, above.body.details], [403, {
                    errorCode: 'ROLE_ABOVE_GRANTOR',
                    doors: ['companies/list-company'],
                }]);
                assertEquals([platform.status, platform.body.details], [403, {
                    errorCode: 'ROLE_ABOVE_GRANTOR',
                    doors: ['companies/delist-company'],
                }]);
                assertEquals(own.status, 200, own.text);
                // change-role meets the same rule; a door of no model is bad input.
                const changed = await postJson(api.url + '/access/change-role', {
                    id: own.body.id,
                    doors: ['companies/list-company'],
                }, admin);
                assertEquals([changed.status, changed.body.details.errorCode], [403, 'ROLE_ABOVE_GRANTOR']);
                const unknown = await define(['no-such-door']);
                assertEquals([unknown.status, unknown.body.details.issues], [400, [{
                    path: ['data', 'doors', 0],
                    rule: 'door',
                }]]);
                // A person granted a role passes its doors only; granting it on is not above the grantor.
                const support = bearer(await token(SUPPORT));
                const noTenant = await postJson(
                    api.url + '/access/define-role',
                    { id: 'r', name: 'r', doors: [] },
                    support,
                );
                assertEquals([noTenant.status, noTenant.body.details.errorCode], [403, 'FORBIDDEN']);
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-18.role-change-visible
    live(
        'after revoke-role, change-role or remove-role answers, the very next request sees it',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                await listed(api.url);
                const admin = bearer(await token(ADMIN_A));
                const editor = bearer(await token({ sub: 'u-ed', tenant: 'c-a', roles: [] }));
                const change = () =>
                    postJson(api.url + '/companies/change-company-profile', { id: 'c-a', name: 'x' }, editor);
                const inquiries = () =>
                    fetch(api.url + '/inquiries/list-my-inquiries', { headers: editor }).then(async (r) => {
                        await r.body?.cancel();
                        return r.status;
                    });
                const role = await postJson(api.url + '/access/define-role', {
                    id: 'r-ed',
                    name: 'editor',
                    doors: ['companies/change-company-profile'],
                }, admin);
                const seen: unknown[] = [];
                await postJson(api.url + '/access/grant-role', { roleId: role.body.id, subject: 'u-ed' }, admin);
                seen.push(said(await change()));
                await postJson(api.url + '/access/revoke-role', { roleId: role.body.id, subject: 'u-ed' }, admin);
                seen.push(said(await change()));
                await postJson(api.url + '/access/grant-role', { roleId: role.body.id, subject: 'u-ed' }, admin);
                seen.push(said(await change()), await inquiries());
                await postJson(api.url + '/access/change-role', {
                    id: role.body.id,
                    doors: ['inquiries/list-my-inquiries'],
                }, admin);
                seen.push(said(await change()), await inquiries());
                const removed = await postJson(api.url + '/access/remove-role', { id: role.body.id }, admin);
                seen.push(said(removed), await inquiries());
                assertEquals(seen, [200, '403 FORBIDDEN', 200, 403, '403 FORBIDDEN', 200, 200, 403]);
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-18.role-change-visible
    live(
        'a role command whose row is not written answers 503, the event stays, the feed writes it',
        options[target],
        async (app) => {
            const got = await app.ask(
                `
import { toHttp } from './src/shared/errors.ts';
import { load } from './src/eventstore/store.ts';
import { ROLE_DOORS, ROLES } from './src/system/roles.ts';
import { readRow, segment, startSystemFeeds } from './src/system/systemCore.ts';
await boot('worker');
await started();
const off = onMongo((call) => {
    if (call.collection === 'role_grants' && call.op === 'updateOne') throw new Error('the read store is gone');
});
const define = ROLE_DOORS.find((door) => door.name === 'define-role');
let answer = 200;
try {
    await define.run({ id: 'r-late', name: 'late', doors: [] }, input, 'it-1');
} catch (error) {
    const { status, body } = toHttp(error);
    answer = status + ' ' + body.details.errorCode;
}
off();
const stored = [];
for await (const event of load('/access/' + segment('c-a'))) stored.push(event.type ?? event.event);
const before = await readRow(ROLES, 'c-a');
await startSystemFeeds([ROLES]);
const after = await until(() => readRow(ROLES, 'c-a'));
return { answer, stored, before, after: after?.roles.map((r) => r.name) };`,
                {
                    subject: 'u-ann',
                    tenant: 'c-a',
                    actors: ['company-admin'],
                    roles: [],
                    confirmed: false,
                    realSubject: null,
                    system: null,
                },
            );
            assertEquals(got, {
                answer: '503 STORE_UNAVAILABLE',
                stored: ['directory.access.role-defined'],
                before: null,
                after: ['late'],
            });
        },
    );

    // blueprint-test: R15-19.acting-session
    live(
        'an acting token: without a session 401, with one 200, after end-acting 401, after 8 h 401',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                await listed(api.url);
                const support = bearer(await token({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] }));
                const acting = bearer(await token({ ...ADMIN_A, act: { sub: 'u-sup' } }));
                const change = () =>
                    postJson(api.url + '/companies/change-company-profile', { id: 'c-a', name: 'y' }, acting);
                const seen: unknown[] = [said(await change())];
                const started = await postJson(api.url + '/access/start-acting', {
                    subject: 'u-ann',
                    tenant: 'c-a',
                    reason: 'ticket of the customer',
                }, support);
                assertEquals(started.status, 200, started.text);
                seen.push(said(await change()));
                // The admin may not open a session: only an acting-as actor may.
                const byAdmin = await postJson(
                    api.url + '/access/start-acting',
                    { subject: 'u-x', reason: 'r' },
                    bearer(await token(ADMIN_A)),
                );
                seen.push(said(byAdmin));
                const ended = await postJson(api.url + '/access/end-acting', { subject: 'u-ann' }, support);
                seen.push(said(ended), said(await change()));
                assertEquals(seen, [
                    '401 ACTING_SESSION_CLOSED',
                    200,
                    '403 FORBIDDEN',
                    200,
                    '401 ACTING_SESSION_CLOSED',
                ]);
                // The event of the acting request names both people (R15-12).
                const callers = await app.ask(
                    `
import { load } from './src/eventstore/store.ts';
await boot('api');
const out = [];
for await (const e of load('/company/c-a')) out.push((e.caller ?? e.data?.nimbusMeta?.caller ?? null));
return out;`,
                );
                assert(
                    JSON.stringify(callers).includes('"realSubject":"u-sup"'),
                    'the acting event names the real person: ' + JSON.stringify(callers),
                );
                // A session is over after ACTING_MAX_MS without an end.
                await postJson(
                    api.url + '/access/start-acting',
                    { subject: 'u-ann', tenant: 'c-a', reason: 'again' },
                    support,
                );
                const clock = await app.ask(
                    `
import { ACTING_MAX_MS, actingOpen } from './src/system/acting.ts';
await boot('api');
const now = Date.now();
return [await actingOpen('u-sup', 'u-ann', now), await actingOpen('u-sup', 'u-ann', now + ACTING_MAX_MS + 1000)];`,
                );
                assertEquals(clock, [true, false]);
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-20.acting-refused
    live(
        'an acting token with an open session: a door marked refuse and the access commands answer 403',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                await listed(api.url);
                const support = bearer(await token(SUPPORT));
                await postJson(
                    api.url + '/access/start-acting',
                    { subject: 'u-ann', tenant: 'c-a', reason: 'help' },
                    support,
                );
                const acting = bearer(await token({ ...ADMIN_A, act: { sub: 'u-sup' } }));
                const answers = [
                    await postJson(api.url + '/companies/delist-company', { id: 'c-a' }, acting),
                    await postJson(api.url + '/access/define-role', { id: 'x', name: 'x', doors: [] }, acting),
                    await postJson(api.url + '/access/grant-role', { roleId: 'r', subject: 'u-x' }, acting),
                    await postJson(api.url + '/companies/change-company-profile', { id: 'c-a', name: 'z' }, acting),
                ];
                assertEquals(answers.map(said), [
                    '403 ACTING_AS_REFUSED',
                    '403 ACTING_AS_REFUSED',
                    '403 ACTING_AS_REFUSED',
                    200,
                ]);
                assertEquals(answers[0].body.details.door, 'delist-company');
            } finally {
                await api.stop();
            }
        },
    );
}
