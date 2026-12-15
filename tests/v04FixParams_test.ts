// The fixed message of each refused custom field parameter (R15-58), through the HTTP query of a running app.

import { assertEquals } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, call, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');
const options: Record<string, Options> = {};
for (const target of BOTH) {
    options[target] = {
        targets: [target],
        files: await systemApp('v04-field-types', target),
        env: { AUTH_PUBLIC_KEY: key.publicPem, ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}) },
    };
}

const DEFINITIONS = [
    { record: 'site', name: 'closed', type: 'text', filter: false },
    { record: 'site', name: 'unsorted', type: 'text', sort: false },
    { record: 'site', name: 'label', type: 'text' },
    { record: 'site', name: 'seats', type: 'integer' },
    { record: 'site', name: 'open', type: 'boolean' },
    { record: 'site', name: 'founded', type: 'date' },
];

const CASES: [string, string][] = [
    ['cf.nope=1', 'cf.nope is not a custom field of list-sites'],
    ['sort=cf.nope', 'sort: cf.nope is not a custom field of list-sites'],
    ['cf.closed=x', 'cf.closed: the custom field closed does not filter'],
    ['sort=cf.unsorted', 'sort: the custom field unsorted does not sort'],
    ['cf.label.from=a', 'cf.label.from does not fit a custom field of type text'],
    ['cf.seats.from=1&cf.seats.from=2', 'cf.seats.from is given more than once'],
    ['cf.seats=many', 'cf.seats must be a number'],
    ['cf.open=yes', 'cf.open must be true or false'],
    ['cf.founded=soon', 'cf.founded must be a date'],
];

for (const target of BOTH) {
    // blueprint-test: R15-58.custom-param-messages
    live(
        'each refused custom field parameter answers 400 INVALID_PARAMETER with its fixed message',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const admin = bearer(
                    await key.sign(claims({ sub: 'u-adm', tenant: 't-1', roles: ['site-admin'], aud: 'sites-test' })),
                );
                for (const definition of DEFINITIONS) {
                    const defined = await postJson(api.url + '/custom-fields/define-field', definition, admin);
                    assertEquals(defined.status, 200, defined.text);
                }
                const answers: [number, string, string][] = [];
                for (const [params] of CASES) {
                    const answer = await call(api.url + '/registry/list-sites?' + params, { headers: admin });
                    answers.push([answer.status, answer.body?.details?.errorCode, answer.body?.message]);
                }
                assertEquals(answers, CASES.map(([, message]) => [400, 'INVALID_PARAMETER', message]));
            } finally {
                await api.stop();
            }
        },
    );
}
