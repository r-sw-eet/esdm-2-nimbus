// The link check of 0017 section 4 (R15-87) and custom values in an app that defines no custom field (R15-88).

import { assertEquals } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');
// Without a token config and role admins the app has no custom-fields context.
const NO_CALLERS = [
    { file: 'wiring/auth.yaml', drop: true as const },
    { file: 'model/sites.esdm.yaml', from: '    esdm-extensions.io/role-admins: site-admin\n', to: '' },
];
const withFields: Record<string, Options> = {};
const plain: Record<string, Options> = {};
for (const target of BOTH) {
    withFields[target] = {
        targets: [target],
        files: await systemApp('v04-field-types', target),
        env: { AUTH_PUBLIC_KEY: key.publicPem, ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}) },
    };
    plain[target] = {
        targets: [target],
        files: await systemApp('v04-field-types', target, NO_CALLERS),
        env: target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {},
    };
}

/** register-site takes a file, so its body is multipart: one JSON value per field. */
const register = (
    url: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
): Promise<Answer> => {
    const form = new FormData();
    for (const [name, value] of Object.entries(body)) form.append(name, JSON.stringify(value));
    return call(url + '/registry/register-site', { method: 'POST', body: form, headers });
};

const said = (answer: Answer) => answer.status === 200 ? 200 : [answer.status, answer.body?.details?.issues];

for (const target of BOTH) {
    // blueprint-test: R15-87.link-names-a-record
    live(
        'a link to an id with no record of its aggregate is 400 rule to, for a model and a custom field',
        withFields[target],
        async (app) => {
            const api = await serve(app);
            try {
                const admin = bearer(
                    await key.sign(claims({ sub: 'u-adm', tenant: 't-1', roles: ['site-admin'], aud: 'sites-test' })),
                );
                const defined = await postJson(api.url + '/custom-fields/define-field', {
                    record: 'site',
                    name: 'partner',
                    type: 'link',
                    to: 'site',
                }, admin);
                assertEquals(defined.status, 200, defined.text);
                const answers = {
                    base: said(await register(api.url, { id: 's-0', title: 'Base' })),
                    model: said(await register(api.url, { id: 's-1', title: 'One', partner: 's-0' })),
                    modelMissing: said(await register(api.url, { id: 's-2', title: 'Two', partner: 's-404' })),
                    modelWithOther: said(
                        await register(api.url, { id: 's-3', title: 'T', stars: 6, partner: 's-404' }),
                    ),
                    custom: said(
                        await register(api.url, { id: 's-4', title: 'Four', customFields: { partner: 's-1' } }, admin),
                    ),
                    customMissing: said(
                        await register(
                            api.url,
                            { id: 's-5', title: 'Five', customFields: { partner: 's-404' } },
                            admin,
                        ),
                    ),
                };
                assertEquals(answers, {
                    base: 200,
                    model: 200,
                    modelMissing: [400, [{ path: ['data', 'partner'], rule: 'to', limit: 'site' }]],
                    modelWithOther: [400, [
                        { path: ['data', 'stars'], rule: 'max', limit: 5 },
                        { path: ['data', 'partner'], rule: 'to', limit: 'site' },
                    ]],
                    custom: 200,
                    customMissing: [400, [{ path: ['data', 'customFields', 'partner'], rule: 'to', limit: 'site' }]],
                });
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-88.no-definitions-no-values
    live(
        'an app without definitions refuses every custom value as unknown and takes an empty object',
        plain[target],
        async (app) => {
            const api = await serve(app);
            try {
                const answers = {
                    value: said(await register(api.url, { id: 's-1', title: 'One', customFields: { color: 'red' } })),
                    empty: said(await register(api.url, { id: 's-2', title: 'Two', customFields: {} })),
                    notObject: said(await register(api.url, { id: 's-3', title: 'Three', customFields: 'red' })),
                };
                assertEquals(answers, {
                    value: [400, [{ path: ['data', 'customFields', 'color'], rule: 'unknown' }]],
                    empty: 200,
                    notObject: [400, [{ path: ['data', 'customFields'], rule: 'type', limit: 'object' }]],
                });
            } finally {
                await api.stop();
            }
        },
    );
}
