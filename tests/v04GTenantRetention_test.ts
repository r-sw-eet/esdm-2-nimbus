// R15-67: the custom field store hooks know the tenant of a record, so each record keeps the retention and the end
// events of its own tenant's definitions: no union over tenants, no shortest retention across them.

import { assertEquals } from '@std/assert';
import { BOTH, live } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { FIELD_EDITS, systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');
const admin = (tenant: string) =>
    key.sign(claims({ sub: 'u-' + tenant, tenant, roles: ['site-admin'], aud: 'sites-test' })).then(bearer);
const register = async (url: string, data: Record<string, unknown>, headers: Record<string, string>) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(data)) form.append(name, JSON.stringify(value));
    const response = await fetch(url + '/registry/register-site', { method: 'POST', body: form, headers });
    return { status: response.status, text: await response.text() };
};

for (const target of BOTH) {
    // blueprint-test: R15-67.retention-per-tenant
    live("a tenant with 7 days and one with 365 days: the sweep erases only the first tenant's value", {
        targets: [target],
        files: await systemApp('v04-field-types', target, FIELD_EDITS),
        env: { AUTH_PUBLIC_KEY: key.publicPem, ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}) },
    }, async (app) => {
        const api = await serve(app);
        try {
            const [a, b] = [await admin('t-a'), await admin('t-b')];
            for (const [who, days] of [[a, 7], [b, 365]] as const) {
                const defined = await postJson(api.url + '/custom-fields/define-field', {
                    record: 'site',
                    name: 'floor',
                    type: 'integer',
                    retention: { days },
                }, who);
                assertEquals(defined.status, 200, defined.text);
            }
            const [sa, sb] = [crypto.randomUUID(), crypto.randomUUID()];
            for (const [id, who] of [[sa, a], [sb, b]] as const) {
                const stored = await register(api.url, { id, title: 'S', customFields: { floor: 3 } }, who);
                assertEquals(stored.status, 200, stored.text);
            }
            const got = await app.ask(
                `await boot('api');
const { useDefinitions } = await import('./src/system/customFieldDefs.ts');
useDefinitions();
const store = await import('./src/eventstore/store.ts');
const values = async (id) => {
    const out = [];
    for await (const e of store.load('/site/' + id)) out.push(store.storeEventToNimbusEvent(e).data.customFields ?? null);
    return out;
};
const erased = await store.sweepRetention(Date.now() + 8 * 86_400_000);
return { erased, a: await values(input.sa), b: await values(input.sb) };`,
                { sa, sb },
            );
            assertEquals(got, { erased: 1, a: [{}], b: [{ floor: 3 }] });
        } finally {
            await api.stop();
        }
    });
}
