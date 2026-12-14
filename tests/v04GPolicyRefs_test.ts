import { assertEquals } from '@std/assert';
import { DATA_CLASSES, REGISTERED, storesLive } from './v04StoresKit.ts';

// R15-61: a policy reads its events from the feed, which holds what the event store holds, so it sees the references
// of personal and secret fields; it reads a value by its reference.

const WITH_POLICY = DATA_CLASSES + `---
apiVersion: schema.esdm.io/core/v1
kind: policy
name: copy-email
metadata:
  annotations:
    esdm-extensions.io/mapping: '{ id: id, email: email }'
scope:
  domain: crm
deliveryGuarantee: at-most-once
handles:
  - boundedContext: customers
    aggregate: customer
    event: registered
emits:
  - boundedContext: customers
    aggregate: customer
    command: change-email
`;

// blueprint-test: R15-61.policy-gets-references
storesLive('a policy sees the references the store holds and reads the values by them', {
    model: WITH_POLICY,
}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
await started();
const sent = recordCommands();
const id = unique('cu');
await store.append([event('${REGISTERED}', id, {
    id, name: 'Ann Example', email: 'ann@example.test', password: 'correct horse',
})], [store.isSubjectPristine('/customer/' + id)]);
const { subscriptions } = await import('./src/wiring.ts');
subscribe(subscriptions.find((s) => s.id === 'policy_copy_email_1'));
await until(() => sent.length > 0);
const email = sent[0].data.email;
const chain = await store.chainOf(email.$personal);
return {
    sent: { ...sent[0].data, id: 'ID', email: { $personal: email.$personal === id ? 'ID' : email.$personal } },
    valuesInCommand: ['Ann Example', 'ann@example.test'].filter((v) => JSON.stringify(sent).includes(v)),
    byReference: chain.at(-1).data.email,
    secret: [await store.verifySecret('customer/' + id + '/password', 'correct horse'),
        await store.verifySecret('customer/' + id + '/password', 'wrong')],
};`);
    assertEquals(got, {
        sent: { id: 'ID', email: { $personal: 'ID' } },
        valuesInCommand: [],
        byReference: 'ann@example.test',
        secret: [true, false],
    });
});
