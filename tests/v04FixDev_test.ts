// The dev actions of an app with personal data (R15-84) and the metadata of a `_dev/events` row (R15-83), both on
// the console's switch of 1003.

import { assert, assertEquals } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, call, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');
const crm: Record<string, Options> = {};
for (const target of BOTH) {
    crm[target] = {
        targets: [target],
        files: await systemApp('v04-data-classes', target, []),
        env: { AUTH_PUBLIC_KEY: key.publicPem, ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}) },
    };
}

const directory: Record<string, Options> = {};
for (const target of BOTH) {
    directory[target] = {
        targets: [target],
        files: await systemApp('v04-actors', target, []),
        env: { AUTH_PUBLIC_KEY: key.publicPem },
    };
}

const DAY_MS = 86_400_000;

for (const target of BOTH) {
    // blueprint-test: R15-84.dev-actions
    live('the dev actions answer on the console switch and 404 without it', crm[target], async (app) => {
        const off = await serve(app);
        let closed: number[] = [];
        try {
            closed = [
                (await call(off.url + '/_dev/personal/cu-1')).status,
                (await postJson(off.url + '/_dev/verify-secret', { key: 'k', candidate: 'c' })).status,
            ];
        } finally {
            await off.stop();
        }
        const api = await serve(app, { DEV_CONSOLE: 'true' });
        try {
            const send = (door: string, body: unknown) => postJson(api.url + '/customers/' + door, body);
            const registered = await send('register-customer', {
                id: 'cu-1',
                name: 'Ann Example',
                email: 'ann@example.test',
                password: 'correct horse',
            });
            assertEquals(registered.status, 200, registered.text);
            const changed = await send('change-email', { id: 'cu-1', email: 'ann@new.example.test' });
            assertEquals(changed.status, 200, changed.text);
            const dev = (action: string, body: unknown = {}) => postJson(api.url + '/_dev/' + action, body);
            const before = Date.now();
            const clock = await dev('advance-clock', { days: 2 });
            const chain = await call(api.url + '/_dev/personal/cu-1');
            const answers = {
                closed,
                chain: [chain.status, chain.body.length],
                right: (await dev('verify-secret', { key: 'customer/cu-1/password', candidate: 'correct horse' })).body,
                wrong: (await dev('verify-secret', { key: 'customer/cu-1/password', candidate: 'wrong' })).body,
                badSecret: (await dev('verify-secret', { key: 'customer/cu-1/password' })).status,
                hashes: (await dev('verify-hashes', { tables: ['eventstore', 'personal_events'] })).body.ok,
                replay: (await dev('replay')).body,
                rebuild: (await dev('rebuild-read-models')).body.ok,
                clock: [clock.status, clock.body.ok],
                badClock: (await dev('advance-clock', { days: -1 })).status,
            };
            assertEquals(answers, {
                closed: [404, 404],
                chain: [200, 2],
                right: { value: true },
                wrong: { value: false },
                badSecret: 400,
                hashes: true,
                replay: { ok: true, events: 2, stored: 2 },
                rebuild: true,
                clock: [200, true],
                badClock: 400,
            });
            const ahead = Date.parse(clock.body.now) - before;
            assert(ahead >= 2 * DAY_MS && ahead < 2 * DAY_MS + 60_000, clock.text);
        } finally {
            await api.stop();
        }
    });

    // blueprint-test: R15-83.dev-event-metadata
    live("a _dev/events row carries the event's metadata with the caller", directory[target], async (app) => {
        const api = await serve(app, { DEV_CONSOLE: 'true' });
        try {
            const support = bearer(
                await key.sign(claims({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] })),
            );
            const listed = await postJson(api.url + '/companies/list-company', { id: 'c-a', name: 'A' }, support);
            assertEquals(listed.status, 200, listed.text);
            const events = await call(api.url + '/_dev/events');
            // deno-lint-ignore no-explicit-any
            const row = events.body.find((r: any) => r.event.endsWith('listed'));
            assertEquals(row.metadata.caller.subject, 'u-sup');
            assertEquals(row.metadata.caller.tenant, null);
            assertEquals(typeof row.metadata.correlationid, 'string');
        } finally {
            await api.stop();
        }
    });
}
