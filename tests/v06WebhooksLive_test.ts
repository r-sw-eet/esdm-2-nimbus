// Outbound webhooks (0015) in a running app on real stores, both targets: the doors, the fan-out, the signed delivery
// with order, retry, halt and disable, the repair by `ops`, and a send again after a crash.

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, nowS, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { privateTest } from './v06Kit.ts';
import { opensslHmac, receiver, until, webhookApp } from './v06WebhooksKit.ts';

const key = await signer('EdDSA');
const SECRETS_KEY = '01'.repeat(32);
const SHOP_SECRET = 'the secret of the env variable, 40 chars';
const B_SECRET = 'shop b chose this secret, 40 chars long';
const DAY_S = 86_400;

/** A token on the app clock `aheadS` seconds past the system clock. */
const token = (sub: string, tenant: string, roles: string[], aheadS = 0) =>
    key.sign(claims({ sub, tenant, roles, aud: 'orders-test', iat: nowS() + aheadS, exp: nowS() + aheadS + 600 }));

const generatorTarget = (target: TargetName) => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres';

const dropPg = async (url: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(Deno.env.get('ESDM_IT_POSTGRES_URL')!, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

/** The example app on each target with stores of its own; on EventSourcingDB a PostgreSQL of its own too. */
const webhookLive = (
    name: string,
    test: (app: App, pgUrl: string) => Promise<void>,
    targets: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'],
    env: Record<string, string> = {},
    edit?: (text: string) => string,
): void => {
    for (const target of targets) {
        privateTest(`${target}: ${name}`, async () => {
            const generated = await webhookApp(generatorTarget(target), { edit });
            assertEquals(generated.code, 0, generated.log.join('\n'));
            const pg = target === 'nimbus-esdb' ? await freshDatabase() : null;
            try {
                await withApp(target, {
                    files: replaceWith(generated.files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        SECRETS_KEY,
                        SECRETS_KEYS_OLD: '',
                        WEBHOOK_PRIVATE_HOSTS: '127.0.0.1',
                        WEBHOOK_SECRET_SHOP: SHOP_SECRET,
                        ...(pg === null ? {} : { PG_URL: pg }),
                        ...env,
                    },
                }, (app) => test(app, pg ?? app.env.POSTGRES_URL));
            } finally {
                if (pg !== null) await dropPg(pg);
            }
        });
    }
};

/** Rows of PostgreSQL of the app, read by the test itself. */
const pgRows = async (url: string, text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
        return [...await sql.unsafe(text, params as never)];
    } finally {
        await sql.end();
    }
};

const get = (url: string, path: string, as: string | null = null): Promise<Answer> =>
    call(url + path, { headers: as === null ? {} : bearer(as) });

const del = (url: string, path: string, as: string): Promise<Answer> =>
    call(url + path, { method: 'DELETE', headers: bearer(as) });

const ok = (answer: Answer, what: string): Answer => {
    assertEquals(answer.status, 200, `${what}: ${answer.text}`);
    return answer;
};

const issue = (answer: Answer): [string, string][] =>
    (answer.body?.details?.issues ?? []).map((i: { path: string[]; rule: string }) => [i.path.join('.'), i.rule]);

/** How far the app clock of the running test is ahead, in seconds. */
let ahead = 0;

const advance = async (url: string, seconds: number): Promise<void> => {
    ok(await postJson(`${url}/_dev/advance-clock`, { minutes: seconds / 60 }), 'advance-clock');
    ahead += seconds;
};

const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// blueprint-test: R17-52.registration-checks
// blueprint-test: R17-52.limit-per-tenant
// blueprint-test: R17-53.blocked-literal
// blueprint-test: R17-54.secret-once
// blueprint-test: R17-55.list-own-tenant
// blueprint-test: R17-56.delete-and-foreign
// blueprint-test: R17-57.tenant-scope
// blueprint-test: R17-58.no-backfill
// blueprint-test: R17-58.replay-once
// blueprint-test: R17-60.signature
// blueprint-test: R17-61.order-and-retry
// blueprint-test: R17-61.halt
// blueprint-test: R17-63.ops-retry-skip
// blueprint-test: R17-64.health
// blueprint-test: R17-186.disable-after-halt
webhookLive(
    'the doors, the fan-out and the signed delivery with order, retry, halt, repair and disable',
    async (app, pg) => {
        const rec = receiver();
        const api = await serve(app);
        try {
            const url = api.url;
            ahead = 0;
            // Tokens on the app clock, which the test moves ahead.
            const adminA = () => token('u-ann', 's-a', ['shop-admin'], ahead);
            const clerkA = () => token('u-cy', 's-a', ['clerk'], ahead);
            const adminB = () => token('u-bob', 's-b', ['shop-admin'], ahead);
            const adminD = () => token('u-dan', 's-d', ['shop-admin'], ahead);
            const register = async (body: unknown, as: (() => Promise<string>) | null = adminA) =>
                postJson(`${url}/webhooks`, body, as === null ? {} : bearer(await as()));
            const placed = ['orders.order.placed'];

            // R17-50: only the webhook actors pass.
            assertEquals((await register({ url: rec.url('shop-a'), types: placed }, null)).status, 401);
            const clerk = await register({ url: rec.url('shop-a'), types: placed }, clerkA);
            assertEquals([clerk.status, clerk.body.details.errorCode], [403, 'FORBIDDEN']);

            // R17-52, R17-53: each bad field is a 400 issue with its rule.
            const bad: [unknown, [string, string]][] = [
                [{ url: 'http://example.test/hooks', types: placed }, ['url', 'url']],
                [{ url: 'https://10.1.2.3/hooks', types: placed }, ['url', 'url']],
                [{ url: 'https://[::1]/hooks', types: placed }, ['url', 'url']],
                [{ url: 'https://localhost/hooks', types: placed }, ['url', 'url']],
                [{ url: rec.url('shop-a'), types: ['orders.order.cancelled'] }, ['types', 'types']],
                [{ url: rec.url('shop-a'), types: ['orders.order.lost'] }, ['types', 'types']],
                [{ url: rec.url('shop-a'), types: [] }, ['types', 'types']],
                [{ url: rec.url('shop-a'), types: [...placed, ...placed] }, ['types', 'types']],
                [{ url: rec.url('shop-a'), types: placed, secret: 'too short' }, ['secret', 'secret']],
                [{ url: rec.url('shop-a'), types: placed, secret: SHOP_SECRET, secretEnv: 'WEBHOOK_SECRET_SHOP' }, [
                    'secret',
                    'secret',
                ]],
                [{ url: rec.url('shop-a'), types: placed, secretEnv: 'SECRETS_KEY' }, ['secret', 'secret']],
                [{ url: rec.url('shop-a'), types: placed, secretEnv: 'WEBHOOK_SECRET_UNSET' }, ['secret', 'secret']],
                [{ url: rec.url('shop-a'), types: placed, attempts: 11 }, ['attempts', 'attempts']],
                [{ url: rec.url('shop-a'), types: placed, signatureHeader: 'Idempotency-Key' }, [
                    'signatureHeader',
                    'signatureHeader',
                ]],
                [{ url: rec.url('shop-a'), types: placed, color: 'red' }, ['color', 'unknown']],
            ];
            for (const [body, want] of bad) {
                const answer = await register(body);
                assertEquals(answer.status, 400, JSON.stringify(body));
                assertEquals(issue(answer), [want], JSON.stringify(body));
            }

            // Shop b first; its event proves the feed passed shop a's earlier order (one lane, in order).
            const b = ok(await register({ url: rec.url('shop-b'), types: placed, secret: B_SECRET }, adminB), 'b');
            assertEquals(b.body.secret, undefined);
            const WB = b.body.id as string;
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-0',
                    shop: 's-a',
                    item: 'Old',
                    contact: 'x@y.test',
                }, bearer(await clerkA())),
                'o-0',
            );
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-0b',
                    shop: 's-b',
                    item: 'Old',
                    contact: 'z@y.test',
                }, bearer(await adminB())),
                'o-0b',
            );
            await until(() => rec.of('shop-b').length === 1 ? true : undefined);

            // R17-54: without a secret the app mints one and answers it once.
            const a = ok(
                await register({ url: rec.url('shop-a'), types: [...placed, 'orders.order.shipped'], attempts: 2 }),
                'a',
            );
            assertEquals(a.headers.get('cache-control'), 'private, no-store');
            const WA = a.body.id as string;
            const SA = a.body.secret as string;
            assert(/^[A-Za-z0-9_-]{43}$/.test(SA), SA);
            assertEquals(
                [a.body.types, a.body.attempts, a.body.signatureHeader],
                [[...placed, 'orders.order.shipped'], 2, 'X-Signature'],
            );
            const a2 = ok(
                await register({
                    url: rec.url('shop-a2'),
                    types: placed,
                    secretEnv: 'WEBHOOK_SECRET_SHOP',
                    signatureHeader: 'X-Shop-Sig',
                }),
                'a2',
            );
            assertEquals(a2.body.secret, undefined);

            // R17-55: each tenant sees its own, without a secret or a variable name.
            const listA = ok(await get(url, '/webhooks', await adminA()), 'list a');
            assertEquals(listA.headers.get('cache-control'), 'private, no-store');
            assertEquals(
                listA.body.items.map((
                    i: { id: string; state: string; position: unknown; lastError: unknown },
                ) => [i.id, i.state, i.position, i.lastError]),
                [
                    [WA, 'running', null, null],
                    [a2.body.id, 'running', null, null],
                ],
            );
            for (const text of [SA, WB, 'WEBHOOK_SECRET_SHOP', 'secretEnv']) assert(!listA.text.includes(text), text);
            const listB = ok(await get(url, '/webhooks', await adminB()), 'list b');
            assertEquals(listB.body.items.map((i: { id: string }) => i.id), [WB]);
            assert(!listB.text.includes(B_SECRET));

            // R17-52: the 21st subscription of a tenant is refused.
            for (let i = 0; i < 20; i++) {
                ok(
                    await register({ url: `https://hooks.example.test/${i}`, types: placed }, adminD),
                    `d${i}`,
                );
            }
            const over = await register({ url: 'https://hooks.example.test/20', types: placed }, adminD);
            assertEquals([over.status, over.body.details.errorCode, over.body.details.limit], [
                409,
                'LIMIT_REACHED',
                20,
            ]);

            // R17-57, R17-59, R17-60: each shop gets its own tenant's event, signed with its own secret.
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-1',
                    shop: 's-a',
                    item: 'Chair',
                    contact: 'ann@buyer.test',
                }, bearer(await clerkA())),
                'o-1',
            );
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-2',
                    shop: 's-b',
                    item: 'Lamp',
                    contact: 'bob@buyer.test',
                }, bearer(await adminB())),
                'o-2',
            );
            await until(() =>
                rec.of('shop-a').length >= 1 && rec.of('shop-a2').length >= 1 && rec.of('shop-b').length >= 2
                    ? true
                    : undefined
            );
            const [first] = rec.of('shop-a');
            assertEquals(first.body.subject, 'o-1', 'R17-58: o-0 was handled before shop a registered');
            assertEquals(Object.keys(first.body), [
                'specversion',
                'id',
                'source',
                'type',
                'subject',
                'time',
                'datacontenttype',
                'data',
            ]);
            assertEquals(first.body.data, { id: 'o-1', shop: 's-a', item: 'Chair' });
            assertEquals(first.body.type, 'orders.order.placed');
            assertEquals(first.headers['content-type'], 'application/cloudevents+json');
            assertEquals(first.headers['webhook-attempt'], '1');
            assertEquals(first.headers['idempotency-key'], first.body.id);
            assertEquals(first.headers['x-signature'], await opensslHmac(SA, first.raw));
            const shopA2 = rec.of('shop-a2')[0];
            assertEquals(shopA2.headers['x-shop-sig'], await opensslHmac(SHOP_SECRET, shopA2.raw));
            const shopB = rec.of('shop-b')[1];
            assertEquals([shopB.body.subject, shopB.headers['x-signature']], [
                'o-2',
                await opensslHmac(B_SECRET, shopB.raw),
            ]);
            for (const item of rec.got) {
                assert(
                    !new TextDecoder().decode(item.raw).includes('buyer.test'),
                    'personal data left',
                );
            }
            assertEquals(rec.of('shop-a').length, 1, 'an event of tenant b reached tenant a');

            // R17-58: the feed of a delivered event again writes nothing.
            const again = await app.ask(
                "const { feedWebhookEvent } = await import('./src/eventstore/webhookQueue.ts');\n" +
                    "return await feedWebhookEvent({ ...input, subject: '/order/o-1' }, ['contact'], 's-a');",
                first.body,
                { PG_URL: pg },
            );
            assertEquals(again, 0);

            // R17-61: a 500 holds the subscription; the next event waits; the retry comes 10 s later on the app clock.
            rec.answer('shop-a', [500]);
            ok(
                await postJson(`${url}/ordering/ship-order`, { id: 'o-1', carrier: 'Post' }, bearer(await adminA())),
                'ship',
            );
            await until(() => rec.of('shop-a').length === 2 && rec.of('shop-a')[1].answered === 500 ? true : undefined);
            const retrying = ok(await get(url, '/webhooks', await adminA()), 'retrying').body.items[0];
            assertEquals([retrying.state, retrying.lastError], ['retrying', `webhook ${WA}: HTTP 500`]);
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-3',
                    shop: 's-a',
                    item: 'Desk',
                    contact: 'cy@buyer.test',
                }, bearer(await clerkA())),
                'o-3',
            );
            ok(await postJson(`${url}/ordering/cancel-order`, { id: 'o-3' }, bearer(await clerkA())), 'cancel');
            await quiet(2500);
            assertEquals(rec.of('shop-a').length, 2, 'the next event did not wait');
            await advance(url, 11);
            await until(() => rec.of('shop-a').length === 4 ? true : undefined);
            assertEquals(
                rec.of('shop-a').map((r) => [r.body.subject, r.body.type, r.headers['webhook-attempt'], r.answered]),
                [
                    ['o-1', 'orders.order.placed', '1', 200],
                    ['o-1', 'orders.order.shipped', '1', 500],
                    ['o-1', 'orders.order.shipped', '2', 200],
                    ['o-3', 'orders.order.placed', '1', 200],
                ],
            );
            assertEquals(rec.of('shop-a')[1].raw, rec.of('shop-a')[2].raw, 'an attempt sends the same bytes');
            const delivered = ok(await get(url, '/webhooks', await adminA()), 'delivered').body.items[0];
            assertEquals([delivered.state, delivered.lastError, delivered.position], [
                'running',
                null,
                Number(rec.of('shop-a')[3].body.id),
            ]);

            // R17-61: after `attempts` failures it halts and sends nothing more; R17-64: /health stays 200.
            rec.answer('shop-a', [500, 500]);
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-4',
                    shop: 's-a',
                    item: 'Shelf',
                    contact: 'dan@buyer.test',
                }, bearer(await adminA())),
                'o-4',
            );
            await until(() => rec.of('shop-a').length === 5 ? true : undefined);
            await advance(url, 11);
            await until(() => rec.of('shop-a').length === 6 ? true : undefined);
            const halted = await until(async () => {
                const item = (await get(url, '/webhooks', await adminA())).body.items[0];
                return item.state === 'halted' ? item : undefined;
            });
            assertEquals(halted.lastError, `webhook ${WA}: HTTP 500`);
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-5',
                    shop: 's-a',
                    item: 'Stool',
                    contact: 'eve@buyer.test',
                }, bearer(await adminA())),
                'o-5',
            );
            await advance(url, 11);
            await quiet(2500);
            assertEquals(rec.of('shop-a').length, 6, 'a halted subscription sent');
            const health = await get(url, '/health');
            assertEquals(health.status, 200);
            assertEquals(health.body.status.subscriptions, 'OK');
            const o4 = rec.of('shop-a')[5].body.id;
            assertEquals(
                health.body.status.webhooks.halted.map((
                    h: { id: string; delivery: string; error: string },
                ) => [h.id, h.delivery, h.error]),
                [
                    [WA, o4, `webhook ${WA}: HTTP 500`],
                ],
            );
            assert(api.output().includes(`webhook ${WA} halted at delivery ${o4}`), 'no critical line names the halt');

            // R17-56: a foreign id answers like an unknown one.
            for (const path of [`/webhooks/${WA}/resume`, '/webhooks/wh-unknown/resume']) {
                const refused = await postJson(url + path, {}, bearer(await adminB()));
                assertEquals([refused.status, refused.body.details], [403, {
                    errorCode: 'ACCESS_DENIED',
                    door: 'webhooks',
                }]);
            }
            const foreignDelete = await del(url, `/webhooks/${WA}`, await adminB());
            assertEquals([foreignDelete.status, foreignDelete.body.details.errorCode], [403, 'ACCESS_DENIED']);

            // R17-63: skip of a row that is not the head exits 1; retry resumes the head at attempt 1.
            const pending = await pgRows(
                pg,
                'SELECT delivery_id FROM webhook_deliveries WHERE subscription_id = $1 ORDER BY seq',
                [WA],
            );
            assertEquals(pending.length, 2);
            const notHead = await app.ops('skip', `webhook:${WA}`, String(pending[1].delivery_id));
            assertEquals([notHead.code, notHead.answer.error], [1, 'WRONG_EVENT']);
            assertEquals((await app.ops('retry', 'webhook:wh-nothing')).code, 2);
            const status = await app.ops('status');
            assert(
                status.answer.webhook.some((w: { id: string; state: string }) => w.id === WA && w.state === 'halted'),
            );
            const retried = await app.ops('retry', `webhook:${WA}`);
            assertEquals([retried.code, retried.answer.state], [0, 'running']);
            await until(() => rec.of('shop-a').length === 8 ? true : undefined);
            assertEquals(rec.of('shop-a').slice(6).map((r) => [r.body.subject, r.headers['webhook-attempt']]), [[
                'o-4',
                '1',
            ], ['o-5', '1']]);

            // R17-56: delete removes the subscription and its pending rows; it gets nothing more.
            rec.answer('shop-b', [500]);
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-6',
                    shop: 's-b',
                    item: 'Rug',
                    contact: 'fay@buyer.test',
                }, bearer(await adminB())),
                'o-6',
            );
            await until(() => rec.of('shop-b').length === 3 ? true : undefined);
            assertEquals(
                (await pgRows(pg, 'SELECT 1 FROM webhook_deliveries WHERE subscription_id = $1', [WB])).length,
                1,
            );
            assertEquals(ok(await del(url, `/webhooks/${WB}`, await adminB()), 'delete b').body, { id: WB });
            assertEquals(
                (await pgRows(pg, 'SELECT 1 FROM webhook_deliveries WHERE subscription_id = $1', [WB])).length,
                0,
            );
            assertEquals((await pgRows(pg, 'SELECT 1 FROM secrets WHERE key = $1', [`webhooks/${WB}`])).length, 0);
            await advance(url, 11);
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-7',
                    shop: 's-b',
                    item: 'Box',
                    contact: 'gus@buyer.test',
                }, bearer(await adminB())),
                'o-7',
            );
            await quiet(2500);
            assertEquals(rec.of('shop-b').length, 3);

            // R17-54: the minted secret is nowhere else.
            const dev = ok(await get(url, '/_dev/webhooks'), 'dev');
            assert(dev.body.items.some((i: { id: string; tenant: string }) => i.id === WA && i.tenant === 's-a'));
            const events = ok(await get(url, '/_dev/events'), 'events');
            for (const text of [SA, B_SECRET, SHOP_SECRET]) {
                assert(!dev.text.includes(text) && !events.text.includes(text), 'a secret left in /_dev');
                assert(!api.output().includes(text), 'a secret in a log line');
            }
            assert(!api.output().includes('/receivers/'), 'a URL path in a log line');

            // R17-186: halted for WEBHOOK_HALT_RETAIN_MS is disabled, its rows go; resume starts at the newest event.
            rec.answer('shop-a', [500, 500]);
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-8',
                    shop: 's-a',
                    item: 'Mat',
                    contact: 'hal@buyer.test',
                }, bearer(await adminA())),
                'o-8',
            );
            await until(() => rec.of('shop-a').length === 9 ? true : undefined);
            await advance(url, 11);
            await until(() => rec.of('shop-a').length === 10 ? true : undefined);
            await until(async () =>
                (await get(url, '/webhooks', await adminA())).body.items[0].state === 'halted' ? true : undefined
            );
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-9',
                    shop: 's-a',
                    item: 'Cup',
                    contact: 'ivy@buyer.test',
                }, bearer(await adminA())),
                'o-9',
            );
            await until(async () =>
                (await pgRows(pg, 'SELECT 1 FROM webhook_deliveries WHERE subscription_id = $1', [WA])).length === 2
                    ? true
                    : undefined
            );
            await advance(url, 31 * DAY_S);
            const disabled = await until(async () => {
                const item = (await get(url, '/webhooks', await adminA())).body.items[0];
                return item.state === 'disabled' ? item : undefined;
            });
            assertEquals(disabled.id, WA);
            assertEquals(
                (await pgRows(pg, 'SELECT 1 FROM webhook_deliveries WHERE subscription_id = $1', [WA])).length,
                0,
            );
            assertEquals((await get(url, '/health')).body.status.webhooks.disabled.map((d: { id: string }) => d.id), [
                WA,
            ]);
            assert(api.output().includes(`webhook ${WA} is disabled`));
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-10',
                    shop: 's-a',
                    item: 'Pen',
                    contact: 'jo@buyer.test',
                }, bearer(await adminA())),
                'o-10',
            );
            await quiet(2000);
            assertEquals(
                (await pgRows(pg, 'SELECT 1 FROM webhook_deliveries WHERE subscription_id = $1', [WA])).length,
                0,
                'a disabled one got a row',
            );
            assertEquals(
                ok(await postJson(`${url}/webhooks/${WA}/resume`, {}, bearer(await adminA())), 'resume').body,
                { id: WA, state: 'running' },
            );
            ok(
                await postJson(`${url}/ordering/place-order`, {
                    id: 'o-11',
                    shop: 's-a',
                    item: 'Ink',
                    contact: 'kai@buyer.test',
                }, bearer(await adminA())),
                'o-11',
            );
            await until(() => rec.of('shop-a').length === 11 ? true : undefined);
            assertEquals(rec.of('shop-a')[10].body.subject, 'o-11');
            await quiet(1500);
            assertEquals(rec.of('shop-a').length, 11, 'an old row went after the resume');
        } finally {
            await api.stop();
            await rec.close();
        }
    },
);

// blueprint-test: R17-51.pg-needed
webhookLive('an EventSourcingDB app with webhook doors and no PG_URL exits 78; the queue names itself', async (app) => {
    const started = app.start('all', { PG_URL: '' });
    const code = await Promise.race([started.exit, quiet(60_000).then(() => null)]);
    if (code === null) await started.stop();
    assertEquals(code, 78, started.output());
    // Other stores of this app need PG_URL too: the queue's own boot step must refuse as a misconfiguration.
    const refused = await app.ask(
        "const { prepareWebhooks } = await import('./src/eventstore/webhookQueue.ts');\n" +
            "const { isMisconfigured } = await import('./src/shared/failure.ts');\n" +
            'try { await prepareWebhooks(); return null; } catch (error) { return [isMisconfigured(error), String(error)]; }',
        null,
        { PG_URL: '' },
    );
    assertEquals(refused, [true, 'Misconfigured: PG_URL must be set: the webhooks live in it']);
}, ['nimbus-esdb']);

// blueprint-test: R17-62.at-least-once
webhookLive('a worker that dies before the removal sends the same body, signature and key again', async (app) => {
    const rec = receiver();
    let api = await serve(app);
    try {
        const admin = await token('u-ann', 's-a', ['shop-admin']);
        const made = ok(
            await postJson(
                `${api.url}/webhooks`,
                { url: rec.url('shop-a'), types: ['orders.order.placed'] },
                bearer(admin),
            ),
            'register',
        );
        const release = rec.holdAnswers();
        ok(
            await postJson(`${api.url}/ordering/place-order`, {
                id: 'o-1',
                shop: 's-a',
                item: 'Chair',
                contact: 'a@b.test',
            }, bearer(admin)),
            'o-1',
        );
        await until(() => rec.of('shop-a').length === 1 ? true : undefined);
        await api.stop();
        release();
        await quiet(500);
        api = await serve(app);
        // The attempt of the dead process holds its subscription until its lease ends.
        await advance(api.url, 31);
        await until(() => rec.of('shop-a').length === 2 ? true : undefined);
        const [one, two] = rec.of('shop-a');
        assertEquals(two.raw, one.raw);
        assertEquals(
            [two.headers['x-signature'], two.headers['idempotency-key'], two.headers['webhook-attempt']],
            [one.headers['x-signature'], one.headers['idempotency-key'], '1'],
        );
        assertEquals(two.headers['x-signature'], await opensslHmac(made.body.secret, two.raw));
        await quiet(2000);
        assertEquals(rec.of('shop-a').length, 2);
        const item = ok(await get(api.url, '/webhooks', admin), 'list').body.items[0];
        assertNotEquals(item.position, null);
    } finally {
        await api.stop();
        await rec.close();
    }
});
