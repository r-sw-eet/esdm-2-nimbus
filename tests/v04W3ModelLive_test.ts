// `caller` in a running app (0004): a guard that reads it (R15-13) and a row-ruled query over HTTP with a token
// (R15-15), and the row rule counts on the EventSourcingDB target too.

import { assertEquals } from '@std/assert';
import { live, type Options } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, call, claims, postJson, replaceWith, serve, signer, v04App } from './v04DoorsKit.ts';
import { CATALOG, SHOP } from './v04ReadsKit.ts';
import { dropDatabase, GUARDED, INVARIANT, v04Findings } from './v04W3ModelKit.ts';

const key = await signer('EdDSA');

// blueprint-test: R15-13.caller-in-feel
live(
    'a guard and an invariant that read the caller refuse with 409',
    {
        targets: ['nimbus-postgres'],
        files: replaceWith(await v04App('v04-actors', 'nimbus-postgres', [...GUARDED, INVARIANT])),
        env: { AUTH_PUBLIC_KEY: key.publicPem },
    },
    async (app) => {
        // The lint gate of generate passes the guard; the app below is generated without it.
        assertEquals((await v04Findings('v04-actors', [...GUARDED, INVARIANT])).errors, []);
        const api = await serve(app);
        try {
            const send = async (path: string, body: unknown, over: Record<string, unknown>) => {
                const answer = await postJson(
                    api.url + '/companies/' + path,
                    body,
                    bearer(await key.sign(claims(over))),
                );
                return answer.status === 200 ? 200 : `${answer.status} ${answer.body.details?.errorCode}`;
            };
            const support = { roles: ['support-agent'] };
            assertEquals(
                await send('list-company', { id: 'c-a', name: 'Alpha' }, { ...support, tenant: 'staff' }),
                200,
            );
            assertEquals({
                own: await send('change-company-profile', { id: 'c-a', name: 'A2' }, { tenant: 'c-a' }),
                staff: await send('change-company-profile', { id: 'c-a', name: 'A3' }, { ...support, tenant: 'staff' }),
                other: await send('change-company-profile', { id: 'c-a', name: 'A4' }, { ...support, tenant: 'c-z' }),
                blocked: await send('list-company', { id: 'c-b', name: 'Beta' }, { ...support, tenant: 'blocked' }),
            }, { own: 200, staff: 200, other: '409 GUARD_VIOLATION', blocked: '409 INVARIANT_VIOLATION' });
        } finally {
            await api.stop();
        }
    },
);

// blueprint-test: R15-15.row-rule-counts
live(
    'a row-ruled query over HTTP answers the rows of the token tenant only',
    {
        targets: ['nimbus-postgres'],
        files: replaceWith(await v04App('v04-actors', 'nimbus-postgres')),
        env: { AUTH_PUBLIC_KEY: key.publicPem },
    },
    async (app) => {
        const api = await serve(app);
        try {
            for (const [id, companyId] of [['i-1', 'c-a'], ['i-2', 'c-b'], ['i-3', 'c-a']]) {
                const sent = await postJson(api.url + '/inquiries/send-inquiry', { id, companyId, message: 'Hi' });
                assertEquals(sent.status, 200, sent.text);
            }
            const mine = async (tenant: string) => {
                const answer = await call(api.url + '/inquiries/list-my-inquiries', {
                    headers: bearer(await key.sign(claims({ tenant }))),
                });
                return [answer.status, answer.body.total, answer.body.items?.map((r: { id: string }) => r.id).sort()];
            };
            const deadline = Date.now() + 30_000;
            while ((await mine('c-a'))[1] !== 2 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 200));
            }
            assertEquals({ a: await mine('c-a'), b: await mine('c-b'), z: await mine('c-z') }, {
                a: [200, 2, ['i-1', 'i-3']],
                b: [200, 1, ['i-2']],
                z: [200, 0, []],
            });
        } finally {
            await api.stop();
        }
    },
);

const ESDB_SHOP: Options = { model: CATALOG, targets: ['nimbus-esdb'] };

// blueprint-test: R15-15.row-rule-counts
live('a row rule counts only the caller rows on the EventSourcingDB target too', ESDB_SHOP, async (app) => {
    const personal = await freshDatabase();
    try {
        const answer = await app.ask(
            `${SHOP}
await listed('a1', 'a', 'Anvil', 'red', 'gold');
await listed('a2', 'a', 'Axe', 'blue', 'silver');
await listed('b1', 'b', 'Bolt', 'red', 'gold');
await listed('b2', 'b', 'Brush', 'red', 'bronze');
await listed('b3', 'b', 'Bucket', 'green', 'gold');
const list = await findItems('a');
const page = await findItems('b', [['pageSize', '1'], ['page', '2'], ['sort', 'name']]);
const rows = await listRows('a');
return {
    list: [list.total, ids(list).sort(), list.facets.color],
    page: [page.total, ids(page)],
    rows: [rows.total, ids(rows).sort()],
    nobody: [(await findItems(null)).total, (await listRows(null)).total],
};`,
            null,
            { PG_URL: personal },
        );
        assertEquals(answer, {
            list: [2, ['a1', 'a2'], [{ value: 'blue', count: 1 }, { value: 'red', count: 1 }]],
            page: [3, ['b2']],
            rows: [2, ['a1', 'a2']],
            nobody: [0, 0],
        });
    } finally {
        await dropDatabase(personal);
    }
});

// blueprint-test: R15-40.index-fed-from-chains
live(
    'a closed custom field or a bad value is refused for what it is, not as an unknown parameter',
    { model: CATALOG, targets: ['nimbus-postgres'] },
    async (app) => {
        const answer = await app.ask(`${SHOP}
define([
    { name: 'score', type: 'integer' },
    { name: 'since', type: 'date' },
    { name: 'hidden', type: 'text', filter: false, sort: false },
]);
const refused = async (params) => {
    try {
        await listRows('a', params);
        return 'answered';
    } catch (error) {
        return [error.details?.errorCode, error.details?.parameter, error.message];
    }
};
return [
    await refused([['cf.nope', '1']]),
    await refused([['cf.hidden', 'z']]),
    await refused([['sort', 'cf.hidden']]),
    await refused([['cf.score', 'many']]),
    await refused([['cf.since', 'soon']]),
    await refused([['cf.hidden.from', '1']]),
];`);
        assertEquals(answer, [
            ['INVALID_PARAMETER', 'cf.nope', 'cf.nope is not a custom field of list-rows'],
            ['INVALID_PARAMETER', 'cf.hidden', 'cf.hidden: the custom field hidden does not filter'],
            ['INVALID_PARAMETER', 'sort', 'sort: the custom field hidden does not sort'],
            ['INVALID_PARAMETER', 'cf.score', 'cf.score must be a number'],
            ['INVALID_PARAMETER', 'cf.since', 'cf.since must be a date'],
            ['INVALID_PARAMETER', 'cf.hidden.from', 'cf.hidden.from: the custom field hidden does not filter'],
        ]);
    },
);
