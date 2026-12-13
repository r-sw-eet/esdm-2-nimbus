import { assertEquals } from '@std/assert';
import type { Edit } from './family.ts';
import { BOTH, live } from './live.ts';
import { signer } from './v04DoorsKit.ts';
import { REGISTERED, storesLive } from './v04StoresKit.ts';
import { systemApp } from './v04SystemKit.ts';

// The parts wired together in one app: an inbound route of 0010 calls its command as the system actor of the wiring
// (0004 section 9). It needs no token, its actor is on the command's list, and as a system it skips the access rule.

export const ROUTED: Edit[] = [
    {
        file: 'model/zz-actor.esdm.yaml',
        from: null,
        to: [
            'apiVersion: schema.esdm.io/core/v1',
            'kind: actor',
            'name: psp-webhook',
            'scope: { domain: storefront, boundedContext: billing }',
            'type: system',
            '',
        ].join('\n'),
    },
    {
        file: 'model/storefront.esdm.yaml',
        from:
            '# The webhook is the first word about a payment, so settling starts its stream.\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: create\n',
        to: [
            'metadata:',
            '  annotations:',
            '    esdm-extensions.io/lifecycle: create',
            '    esdm-extensions.io/actors: psp-webhook',
            // False for every caller without a subject: a person could never pass it.
            '    esdm-extensions.io/access: caller.subject != null',
            '',
        ].join('\n'),
    },
    {
        file: 'external-systems/inbound/psp.yaml',
        from: '    capability: receive-payment-settled\n',
        to: '    capability: receive-payment-settled\n    actor: psp-webhook\n',
    },
    {
        file: 'auth.yaml',
        from: null,
        to: 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  audience: shop-test\n  claims: { subject: sub, tenant: tenant, actors: roles }\n',
    },
];
const key = await signer('EdDSA');

for (const target of BOTH) {
    const options = {
        targets: [target],
        files: await systemApp('external-systems', target, ROUTED),
        env: { PSP_WEBHOOK_SECRET: 'it-secret', AUTH_PUBLIC_KEY: key.publicPem },
    };
    // blueprint-test: R15-12.caller-metadata
    live('an inbound route calls its gated command as the system of the wiring', options, async (app) => {
        const got = await app.ask(`import { createHmac } from 'node:crypto';
    await boot();
    await started();
    const body = JSON.stringify({ paymentId: 'p1', amount: 5 });
    const signature = createHmac('sha256', 'it-secret').update(body).digest('hex');
    const hook = await post('/hooks/psp/payment-settled', body, { 'x-signature': signature });
    // The same command at its HTTP door asks for a token.
    const door = await post('/billing/settle-payment', { id: 'p2', amount: 5 });
    const { load } = await import('./src/eventstore/store.ts');
    const callers = [];
    for await (const e of load('/payment/p1')) callers.push((await import('./src/eventstore/store.ts')).calledBy(e));
    return { hook: hook.status, door: door.status, callers };`);
        assertEquals(got, {
            hook: 200,
            door: 401,
            callers: [{ subject: null, tenant: null, system: 'receive-payment-settled' }],
        });
    });
}

// Not a rule of its own: the generated app lints clean.
Deno.test('an app without subscriptions imports no event check it does not use', async () => {
    const { familyApp } = await import('./family.ts');
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        const wiring = (await familyApp('v04-uploads', target, [])).get('src/wiring.ts')!;
        assertEquals(wiring.includes('checkEvent'), false, target);
    }
});

// blueprint-test: R15-12.caller-metadata
storesLive(
    'an event without a correlation id stores none, as on PostgreSQL',
    { targets: ['nimbus-esdb'] },
    async (app) => {
        const got = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
const id = unique('cu');
await store.append([{ source: 'https://it', subject: '/customer/' + id, type: '${REGISTERED}', correlationid: null,
    data: { id, name: 'Ann', email: 'a@example.test', password: 'p' } }]);
const meta = [];
for await (const e of store.load('/customer/' + id)) meta.push('correlationid' in (e.data.nimbusMeta ?? {}));
return meta;`);
        assertEquals(got, [false]);
    },
);
