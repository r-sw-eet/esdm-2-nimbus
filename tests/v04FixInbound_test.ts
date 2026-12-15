// The caller of an inbound route (0004 section 9, R15-57): the route passes its command's actor list as the system
// actor the wiring names, with no user token, and the event records the route's name.

import { assertEquals } from '@std/assert';
import { createHmac } from 'node:crypto';
import { BOTH, live, type Options } from './live.ts';
import { call, serve, signer } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');
const SECRET = 'it-secret';

const EDITS = [
    {
        file: 'model/storefront.esdm.yaml',
        from: 'starts its stream.\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: create\n',
        to: 'starts its stream.\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: create\n' +
            '    esdm-extensions.io/actors: psp-system\n',
    },
    {
        file: 'model/zz-actor.esdm.yaml',
        from: null,
        to: 'apiVersion: schema.esdm.io/core/v1\nkind: actor\nname: psp-system\n' +
            'scope: { domain: storefront, boundedContext: billing }\ntype: system\n',
    },
    {
        file: 'external-systems/inbound/psp.yaml',
        from: '    answer:\n',
        to: '    actor: psp-system\n    answer:\n',
    },
    {
        file: 'auth.yaml',
        from: null,
        to: 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  audience: storefront-test\n  claims: { subject: sub, tenant: tenant, actors: roles }\n',
    },
];

const options: Record<string, Options> = {};
for (const target of BOTH) {
    options[target] = {
        targets: [target],
        files: await systemApp('external-systems', target, EDITS),
        env: { AUTH_PUBLIC_KEY: key.publicPem, PSP_WEBHOOK_SECRET: SECRET, DEV_CONSOLE: 'true' },
    };
}

for (const target of BOTH) {
    // blueprint-test: R15-57.inbound-route-caller
    live(
        'an inbound route passes its command as the wiring actor, and the event names the route',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const body = JSON.stringify({ paymentId: 'p1', amount: 5 });
                const signature = createHmac('sha256', SECRET).update(body).digest('hex');
                const routed = await call(api.url + '/hooks/psp/payment-settled', {
                    method: 'POST',
                    body,
                    headers: { 'content-type': 'application/json', 'x-signature': signature },
                });
                const door = await call(api.url + '/billing/settle-payment', {
                    method: 'POST',
                    body: JSON.stringify({ id: 'p2', amount: 5 }),
                    headers: { 'content-type': 'application/json' },
                });
                const events = await call(api.url + '/_dev/events');
                // deno-lint-ignore no-explicit-any
                const settled = events.body.filter((row: any) => row.event.endsWith('settled'));
                assertEquals({
                    routed: routed.status,
                    door: door.status,
                    // deno-lint-ignore no-explicit-any
                    callers: settled.map((row: any) => row.metadata?.caller),
                }, {
                    routed: 200,
                    door: 401,
                    callers: [{ subject: null, tenant: null, system: 'receive-payment-settled' }],
                });
            } finally {
                await api.stop();
            }
        },
    );
}
