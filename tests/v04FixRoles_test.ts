// The body of the custom role doors (R15-82): a role names its doors by route, the client names the role's id.

import { assertEquals } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { type Answer, bearer, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');

const options: Record<string, Options> = {};
for (const target of BOTH) {
    options[target] = {
        targets: [target],
        files: await systemApp('v04-actors', target, []),
        env: { AUTH_PUBLIC_KEY: key.publicPem },
    };
}

const token = (over: Record<string, unknown>) => key.sign(claims(over));
const said = (answer: Answer) => answer.status === 200 ? 200 : `${answer.status} ${answer.body?.details?.errorCode}`;

for (const target of BOTH) {
    // blueprint-test: R15-82.role-door-paths
    live(
        'define-role takes the id and route doors, grant-role and revoke-role take roleId',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const support = bearer(await token({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] }));
                const listed = await postJson(api.url + '/companies/list-company', { id: 'c-a', name: 'A' }, support);
                assertEquals(listed.status, 200, listed.text);
                const admin = bearer(await token({ sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] }));
                const editor = bearer(await token({ sub: 'u-ed', tenant: 'c-a', roles: [] }));
                const define = (body: Record<string, unknown>) =>
                    postJson(api.url + '/access/define-role', body, admin);
                const change = () =>
                    postJson(api.url + '/companies/change-company-profile', { id: 'c-a', name: 'x' }, editor);
                const role = await define({ id: 'r-ed', name: 'editor', doors: ['companies/change-company-profile'] });
                const bare = await define({ id: 'r-2', name: 'bare', doors: ['change-company-profile'] });
                const twice = await define({ id: 'r-ed', name: 'other', doors: [] });
                const badId = await define({ id: 'r ed', name: 'spaced', doors: [] });
                const granted = await postJson(
                    api.url + '/access/grant-role',
                    { roleId: 'r-ed', subject: 'u-ed' },
                    admin,
                );
                const passes = said(await change());
                const revoked = await postJson(
                    api.url + '/access/revoke-role',
                    { roleId: 'r-ed', subject: 'u-ed' },
                    admin,
                );
                assertEquals({
                    role: [role.status, role.body],
                    bare: [bare.status, bare.body.details?.issues],
                    twice: said(twice),
                    badId: [badId.status, badId.body.details?.issues],
                    granted: said(granted),
                    passes,
                    revoked: said(revoked),
                    after: said(await change()),
                }, {
                    role: [200, { id: 'r-ed' }],
                    bare: [400, [{ path: ['data', 'doors', 0], rule: 'door' }]],
                    twice: '409 SUBJECT_NOT_PRISTINE',
                    badId: [400, [{ path: ['data', 'id'], rule: 'pattern' }]],
                    granted: 200,
                    passes: 200,
                    revoked: 200,
                    after: '403 FORBIDDEN',
                });
            } finally {
                await api.stop();
            }
        },
    );
}
