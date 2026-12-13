// Custom field definitions (0003 section 8) and tenant named types (0017 section 3) in a running app: the doors,
// their limits and refusals, and the values of a defined field checked on the write path.

import { assertEquals } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { FIELD_EDITS, systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');
const options: Record<string, Options> = {};
for (const target of BOTH) {
    options[target] = {
        targets: [target],
        files: await systemApp('v04-field-types', target, FIELD_EDITS),
        // On the EventSourcingDB target the custom values live in PostgreSQL.
        env: { AUTH_PUBLIC_KEY: key.publicPem, ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}) },
    };
}

const admin = (tenant: string) =>
    key.sign(claims({ sub: 'u-' + tenant, tenant, roles: ['site-admin'], aud: 'sites-test' })).then(bearer);
/** register-site takes a file, so its body is multipart: each text part is the JSON text of its field. */
const register = async (url: string, data: Record<string, unknown>, headers: Record<string, string>) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(data)) form.append(name, JSON.stringify(value));
    const response = await fetch(url + '/registry/register-site', { method: 'POST', body: form, headers });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
};

const code = (answer: { status: number; body: { details?: { errorCode?: string } } }) =>
    answer.status === 200 ? 200 : `${answer.status} ${answer.body.details?.errorCode}`;

for (const target of BOTH) {
    // blueprint-test: R15-56.custom-field-definitions
    live(
        'custom fields: 50 per record and tenant, names unique, values checked like a model field',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const a = await admin('t-a');
                const define = (name: string, type: string, extra: Record<string, unknown> = {}, who = a) =>
                    postJson(api.url + '/custom-fields/define-field', { record: 'site', name, type, ...extra }, who);
                assertEquals(code(await define('floor', 'integer', { required: true, minimum: 0, maximum: 9 })), 200);
                assertEquals(code(await define('floor', 'text')), '409 NAME_TAKEN');
                for (let i = 1; i < 50; i++) assertEquals(code(await define('f' + i, 'text')), 200);
                assertEquals(code(await define('f50', 'text')), '409 LIMIT_REACHED');
                // The limit and the names are per tenant: another tenant starts at zero.
                assertEquals(code(await define('floor', 'text', {}, await admin('t-b'))), 200);
                // A type a custom field may not take, a setting of no type, a record of no model.
                const refused = [
                    await define('pic', 'image'),
                    await define('odd', 'integer', { pattern: '^a$' }),
                    await postJson(
                        api.url + '/custom-fields/define-field',
                        { record: 'nope', name: 'x', type: 'text' },
                        a,
                    ),
                ];
                assertEquals(refused.map((r) => r.status), [400, 400, 400]);
                // Values: a required one missing, one out of range, an unknown key; a good one is stored.
                const site = (customFields: unknown) =>
                    register(api.url, { id: crypto.randomUUID(), title: 'S', customFields }, a);
                const missing = await site({});
                const range = await site({ floor: 12 });
                const unknown = await site({ floor: 1, nope: 'x' });
                const good = await site({ floor: 3 });
                assertEquals(
                    [missing, range, unknown].map((
                        r,
                    ) => [r.status, r.body.details.issues.map((i: { rule: string }) => i.rule)]),
                    [[400, ['required']], [400, ['maximum']], [400, ['unknown']]],
                );
                assertEquals(good.status, 200, good.text);
                // remove-field frees the name and a place under the limit.
                assertEquals(
                    code(await postJson(api.url + '/custom-fields/remove-field', { record: 'site', name: 'f1' }, a)),
                    200,
                );
                assertEquals(code(await define('f50', 'text')), 200);
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-39.issue-order
    live(
        'model and custom field issues come in one 400, the custom ones after the model ones',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const a = await admin('t-a');
                const defined = await postJson(api.url + '/custom-fields/define-field', {
                    record: 'site',
                    name: 'floor',
                    type: 'integer',
                    required: true,
                    maximum: 9,
                }, a);
                assertEquals(defined.status, 200, defined.text);
                const both = await register(
                    api.url,
                    { id: 's-1', stars: 7, customFields: { floor: 12, nope: 'x' } },
                    a,
                );
                const modelOnly = await register(api.url, { id: 's-2', stars: 7, customFields: { floor: 3 } }, a);
                const customOnly = await register(api.url, { id: 's-3', title: 'S', customFields: {} }, a);
                const rules = (
                    r: { status: number; body: { details: { issues: { path: string[]; rule: string }[] } } },
                ) => [
                    r.status,
                    r.body.details.issues.map((i) => i.path.at(-1) + ' ' + i.rule),
                ];
                assertEquals(rules(both), [400, ['title required', 'stars max', 'floor maximum', 'nope unknown']]);
                assertEquals(rules(modelOnly), [400, ['title required', 'stars max']]);
                assertEquals(rules(customOnly), [400, ['floor required']]);
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-43.retention
    live(
        'erase-custom-field erases one value by hand, only in the tenant that wrote the record',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const [a, b] = [await admin('t-a'), await admin('t-b')];
                const define = (who: Record<string, string>) =>
                    postJson(api.url + '/custom-fields/define-field', {
                        record: 'site',
                        name: 'floor',
                        type: 'integer',
                    }, who);
                assertEquals([code(await define(a)), code(await define(b))], [200, 200]);
                const id = crypto.randomUUID();
                const stored = await register(api.url, { id, title: 'S', customFields: { floor: 3 } }, a);
                assertEquals(stored.status, 200, stored.text);
                const erase = (data: Record<string, unknown>, who: Record<string, string>) =>
                    postJson(api.url + '/custom-fields/erase-custom-field', data, who);
                const values = () =>
                    app.ask(
                        `await boot('api');
const { load, storeEventToNimbusEvent } = await import('./src/eventstore/store.ts');
const out = [];
for await (const e of load('/site/' + input)) out.push(storeEventToNimbusEvent(e).data.customFields ?? null);
return out;`,
                        id,
                    );
                assertEquals(code(await erase({ record: 'site', id, name: 'floor' }, b)), '404 NOT_FOUND');
                assertEquals(code(await erase({ record: 'site', id, name: 'nope' }, a)), '404 NOT_FOUND');
                assertEquals((await erase({ record: 'site', id }, a)).status, 400);
                assertEquals(await values(), [{ floor: 3 }]);
                assertEquals(code(await erase({ record: 'site', id, name: 'floor' }, a)), 200);
                assertEquals(await values(), [{}]);
            } finally {
                await api.stop();
            }
        },
    );

    // blueprint-test: R15-56.tenant-named-types
    live(
        'tenant types: no model name, 50 per tenant, in use cannot go, a field of one checks its rules',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const a = await admin('t-a');
                const type = (door: string, data: Record<string, unknown>) =>
                    postJson(api.url + '/custom-fields/' + door, data, a);
                assertEquals(
                    code(await type('define-type', { name: 'sku', base: 'text', pattern: '^[A-Z]{3}$' })),
                    200,
                );
                assertEquals(code(await type('define-type', { name: 'sku', base: 'text' })), '409 NAME_TAKEN');
                assertEquals(
                    code(await type('define-type', { name: 'postal-code-de', base: 'text' })),
                    '409 NAME_TAKEN',
                );
                const field = await postJson(api.url + '/custom-fields/define-field', {
                    record: 'site',
                    name: 'code',
                    type: 'sku',
                }, a);
                assertEquals(field.status, 200, field.text);
                const bad = await register(api.url, { id: 's-1', title: 'S', customFields: { code: 'abc' } }, a);
                assertEquals([bad.status, bad.body.details.issues[0].rule], [400, 'pattern']);
                const good = await register(api.url, { id: 's-2', title: 'S', customFields: { code: 'ABC' } }, a);
                assertEquals(good.status, 200, good.text);
                assertEquals(code(await type('remove-type', { name: 'sku' })), '409 TYPE_IN_USE');
                assertEquals(
                    code(await postJson(api.url + '/custom-fields/remove-field', { record: 'site', name: 'code' }, a)),
                    200,
                );
                assertEquals(code(await type('remove-type', { name: 'sku' })), 200);
                for (let i = 0; i < 50; i++) {
                    assertEquals(code(await type('define-type', { name: 't' + i, base: 'integer' })), 200);
                }
                assertEquals(code(await type('define-type', { name: 't50', base: 'integer' })), '409 LIMIT_REACHED');
            } finally {
                await api.stop();
            }
        },
    );
}
