import { assert, assertEquals } from '@std/assert';
import { DATA_CLASSES, storesLive } from './v04StoresKit.ts';

// A 0007 boundary over a personal field (one customer per e-mail): the value is not in the event store, so the
// boundary finds it by a keyed hash in `personal_lookup`, which forget erases with the chain (R15-59, R15-60).

const SECRETS_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

const ONE_PER_EMAIL = DATA_CLASSES + `---
apiVersion: schema.esdm.io/core/v1
kind: dynamic-consistency-boundary
name: one-customer-per-email
metadata:
  annotations:
    esdm-extensions.io/lang: feel
scope:
  domain: crm
  boundedContext: customers
identifiedBy:
  - name: email
    source: command-payload
    field: email
consults:
  - boundedContext: customers
    aggregate: customer
    event: registered
    criteria: event.email = email
invariants:
  - name: one-customer
    rule: count(events) <= 1
`;

const OPTIONS = { model: ONE_PER_EMAIL, env: { SECRETS_KEY } };

const REGISTER = `await boot();
await started();
const register = async (email) => {
    const id = unique('cu');
    const { status, body } = await post('/customers/register-customer', { id, name: 'Ann', email, password: 'pw' });
    return [status, body.details?.errorCode ?? null];
};
const lookups = async () => {
    const [{ present }] = await personalDb\`SELECT to_regclass('personal_lookup') IS NOT NULL AS present\`;
    return present ? await personalDb\`SELECT scope, hash FROM personal_lookup\` : [];
};
const customers = async () => (await personalDb\`SELECT count(DISTINCT subject)::int AS n FROM personal_events
    WHERE type = 'crm.customer.registered'\`)[0].n;
`;

// blueprint-test: R15-59.boundary-over-personal-field
storesLive('a boundary over a personal field refuses a second customer with the same e-mail', OPTIONS, async (app) => {
    const got = await app.ask(`${REGISTER}
const email = unique('ann') + '@example.test';
const first = await register(email);
const second = await register(email);
const other = await register(unique('bob') + '@example.test');
const lookup = await lookups();
return {
    first, second, other,
    lookup: lookup.map((r) => [r.scope, /^[0-9a-f]{64}$/.test(r.hash)]),
    valueInLookup: JSON.stringify(lookup).includes(email),
};`);
    assertEquals(got, {
        first: [200, null],
        second: [409, 'INVARIANT_VIOLATION'],
        other: [200, null],
        lookup: [['crm.customer.registered/email', true], ['crm.customer.registered/email', true]],
        valueInLookup: false,
    });
});

// blueprint-test: R15-59.boundary-over-personal-field-race
storesLive('two registers with the same e-mail at once store one customer', OPTIONS, async (app) => {
    const got = await app.ask(`${REGISTER}
const email = unique('ann') + '@example.test';
const answers = await Promise.all(Array.from({ length: 6 }, () => register(email)));
return { ok: answers.filter(([status]) => status === 200).length, stored: await customers(), lookups: (await lookups()).length };`);
    assertEquals(got, { ok: 1, stored: 1, lookups: 1 });
});

// blueprint-test: R15-60.forget-frees-the-value
storesLive('forget erases the lookup row, so the e-mail can be registered again', OPTIONS, async (app) => {
    const got = await app.ask(`${REGISTER}
const email = unique('ann') + '@example.test';
const id = unique('cu');
const first = (await post('/customers/register-customer', { id, name: 'Ann', email, password: 'pw' })).status;
const taken = await register(email);
const forgot = (await post('/customers/forget-customer', { id })).status;
const rows = (await lookups()).length;
const again = await register(email);
return { first, taken, forgot, rows, again };`);
    assertEquals(got, { first: 200, taken: [409, 'INVARIANT_VIOLATION'], forgot: 200, again: [200, null], rows: 0 });
});

// blueprint-test: R15-59.lookup-needs-key
storesLive('a model with a boundary over a personal field does not start without SECRETS_KEY', {
    ...OPTIONS,
    targets: ['nimbus-postgres'],
}, async (app) => {
    const { code, output } = await app.run('api', { SECRETS_KEY: '' });
    assertEquals(code, 78, output);
    assert(output.includes('SECRETS_KEY'), output);
});
