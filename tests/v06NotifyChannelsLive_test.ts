// Notification channels (0020) in a running app on real stores, both targets: a failing chat target that halts
// nothing, the repair by `ops`, a recipient without an address, the hand-off to the webhooks and the VAPID key.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, nowS, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { privateTest } from './v06Kit.ts';
import { type Edits, MODEL_FILE, NOTIFY_FILE, notifyApp, until, withoutHost } from './v06NotifyKit.ts';
import { receiver } from './v06WebhooksKit.ts';

const key = await signer('EdDSA');
const PUSH_ENV = {
    PUSH_VAPID_PRIVATE_KEY: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    PUSH_VAPID_SUBJECT: 'mailto:push@localhost.test',
};
const NOTIFY_ATTEMPTS = 5;

const generatorTarget = (target: TargetName) => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres';

/** The example with a `webhook` channel the company admins subscribe to (0015). */
const withWebhook: Edits = {
    ...withoutHost,
    [MODEL_FILE]: (text) =>
        withoutHost[MODEL_FILE]!(text).replace(
            'esdm-extensions.io/role-admins: company-admin',
            'esdm-extensions.io/role-admins: company-admin\n' +
                '    esdm-extensions.io/delivers: "inquiry.sent, notification.inquiry-received"\n' +
                '    esdm-extensions.io/webhook-actors: company-admin',
        ),
    [NOTIFY_FILE]: (text) => withoutHost[NOTIFY_FILE]!(text).replace('  chat: {}', '  chat: {}\n  webhook: {}'),
};

const dropPg = async (url: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(Deno.env.get('ESDM_IT_POSTGRES_URL')!, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

const pgRows = async (url: string, text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
        return [...await sql.unsafe(text, params as never)];
    } finally {
        await sql.end();
    }
};

const channelsLive = (
    name: string,
    edits: Edits,
    env: Record<string, string>,
    test: (app: App, pgUrl: string) => Promise<void>,
): void => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        privateTest(`${target}: ${name}`, async () => {
            const generated = await notifyApp(generatorTarget(target), edits);
            assertEquals(generated.code, 0, generated.log.join('\n'));
            const pg = target === 'nimbus-esdb' ? await freshDatabase() : null;
            try {
                await withApp(target, {
                    files: replaceWith(generated.files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        APP_BASE_URL: 'https://app.example',
                        SECRETS_KEY: '01'.repeat(32),
                        WEBHOOK_PRIVATE_HOSTS: '127.0.0.1',
                        POSTBOX_API_KEY: 'not-a-real-key',
                        ...PUSH_ENV,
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

const ok = (answer: Answer, what: string): Answer => {
    assertEquals(answer.status, 200, `${what}: ${answer.text}`);
    return answer;
};

/** Tokens on the app clock, which a test moves ahead. */
const tokens = () => {
    let ahead = 0;
    return {
        sign: (sub: string, tenant: string | null, roles: string[]) =>
            key.sign(claims({
                sub,
                ...(tenant === null ? {} : { tenant }),
                roles,
                aud: 'directory-test',
                iat: nowS() + ahead - 5,
                exp: nowS() + ahead + 600,
            })),
        advance: async (url: string, seconds: number) => {
            ok(await postJson(`${url}/_dev/advance-clock`, { seconds }), 'advance-clock');
            ahead += seconds;
        },
    };
};

/** a1 and a2 admins of t-7 are known to the directory; m1 sends the inquiry q1. */
const inquiry = async (url: string, pg: string, sign: ReturnType<typeof tokens>['sign']) => {
    for (const admin of ['a1', 'a2']) {
        ok(await call(`${url}/notifications`, { headers: bearer(await sign(admin, 't-7', ['company-admin'])) }), admin);
    }
    await until(async () =>
        (await pgRows(pg, 'SELECT subject FROM notification_directory')).length === 2 ? true : undefined
    );
    ok(
        await postJson(`${url}/inquiries/send-inquiry`, {
            id: 'q1',
            companyId: 't-7',
            senderId: 'm1',
            senderName: 'Mara Muster',
            subject: 'Preisanfrage',
        }, bearer(await sign('m1', null, ['member']))),
        'send-inquiry',
    );
};

const rows = (pg: string, channel: string) =>
    pgRows(
        pg,
        'SELECT key, recipient, target, state, attempts FROM notification_deliveries WHERE channel = $1 ORDER BY recipient',
        [channel],
    );

// blueprint-test: R17-30.failed-halts-nothing
// blueprint-test: R17-31.retry-failed
// blueprint-test: R17-39.no-address
channelsLive(
    'a failing chat target halts nothing, ops sends it again, a recipient without an address is skipped',
    withoutHost,
    {},
    async (app, pg) => {
        const rec = receiver();
        const mailBase = rec.url('mail');
        const api = await serve(app, { POSTBOX_BASE_URL: mailBase });
        try {
            const url = api.url;
            const { sign, advance } = tokens();
            const a1 = () => sign('a1', 't-7', ['company-admin']);
            ok(
                await postJson(`${url}/inquiries/set-contact`, { id: 'a1', email: 'a1@t7.test' }, bearer(await a1())),
                'contact',
            );
            rec.answer('chat-bad', Array(NOTIFY_ATTEMPTS + 2).fill(500));
            for (const target of ['chat-bad', 'chat-ok']) {
                ok(
                    await postJson(`${url}/notifications/chat-targets`, {
                        platform: 'slack',
                        url: rec.url(target),
                        notifications: ['inquiry-received'],
                    }, bearer(await a1())),
                    target,
                );
            }
            await inquiry(url, pg, sign);

            // The mail of a1 and the good chat are sent while the bad chat fails.
            const mails = () => rec.got.filter((item) => item.path === '/receivers/mail/smtp/email');
            await until(() => mails().length === 1 && rec.of('chat-ok').length === 1 ? true : undefined);
            assertEquals(mails()[0].body.to, 'a1@t7.test');

            // R17-39: a2 has no contact row; its mail is skipped with an info line and sends nothing.
            const mailRows = await until(async () => {
                const found = await rows(pg, 'mail');
                return found.length === 2 && found[1].state === 'skipped' ? found : undefined;
            });
            assertEquals(mailRows.map((row) => [row.recipient, row.state]), [['a1', 'sent'], ['a2', 'skipped']]);
            assert(
                api.output().includes('mail of inquiry-received to a2 skipped: the recipient has no address'),
                api.output().slice(-4000),
            );

            // R17-30: the bad target fails NOTIFY_ATTEMPTS times, then the row is failed; /health counts it.
            for (let attempt = 1; attempt <= NOTIFY_ATTEMPTS; attempt++) {
                await until(() => rec.of('chat-bad').length >= attempt ? true : undefined);
                await advance(url, 600);
            }
            const failed = await until(async () => {
                const found = (await rows(pg, 'chat')).filter((row) => row.state === 'failed');
                return found.length === 1 ? found[0] : undefined;
            });
            assertEquals(failed.attempts, NOTIFY_ATTEMPTS);
            assertEquals(rec.of('chat-bad').length, NOTIFY_ATTEMPTS);
            assertEquals(rec.of('chat-ok').length, 1);
            const health = await call(`${url}/health`);
            assertEquals(health.body.status.notifications, { pending: 0, failed: 1 });
            const keys = new Set(rec.of('chat-bad').map((item) => item.headers['idempotency-key']));
            assertEquals(keys, new Set([String(failed.key)]));

            // R17-31: once the target answers again, `ops notifications retry --failed` sends the row with its key.
            rec.answer('chat-bad', []);
            const retried = await app.ops('notifications', 'retry', '--failed');
            assertEquals(retried.code, 0, JSON.stringify(retried.answer));
            await until(() => rec.of('chat-bad').length === NOTIFY_ATTEMPTS + 1 ? true : undefined);
            assertEquals(rec.of('chat-bad').at(-1)!.headers['idempotency-key'], String(failed.key));
            await until(async () => (await rows(pg, 'chat')).every((row) => row.state === 'sent') ? true : undefined);
            assertEquals((await call(`${url}/health`)).body.status.notifications, { pending: 0, failed: 0 });
            // Nothing failed is left: retry --failed has nothing to do, an unknown key is code 2.
            assertEquals((await app.ops('notifications', 'retry', 'no-such-key')).code, 2);
            assert(!api.output().includes(rec.url('chat-bad')), 'a chat URL is in the log');
        } finally {
            await api.stop();
            await rec.close();
        }
    },
);

// blueprint-test: R17-44.webhook-handoff
channelsLive(
    'a webhook channel hands one notification CloudEvent with the finished text to the webhooks',
    withWebhook,
    {},
    async (app, pg) => {
        const rec = receiver();
        const api = await serve(app, { POSTBOX_BASE_URL: rec.url('mail') });
        try {
            const url = api.url;
            const { sign } = tokens();
            const subscribed = await postJson(`${url}/webhooks`, {
                url: rec.url('hook'),
                types: ['notification.inquiry-received'],
            }, bearer(await sign('a1', 't-7', ['company-admin'])));
            ok(subscribed, 'subscribe');
            await inquiry(url, pg, sign);
            await until(() => rec.of('hook').length === 1 ? true : undefined);
            await new Promise((resolve) => setTimeout(resolve, 1_500));
            assertEquals(rec.of('hook').length, 1);
            const [row] = await rows(pg, 'webhook');
            assertEquals([row.state, row.target, row.recipient], ['sent', '-', null]);
            const event = rec.of('hook')[0].body as { type: string; id: string; data: Record<string, unknown> };
            assertEquals(event.type, 'notification.inquiry-received');
            assertEquals(event.id, row.key);
            assertEquals(event.data.notification, 'inquiry-received');
            assertEquals(event.data.title, 'Neue Anfrage von Mara Muster');
            assertEquals(event.data.link, 'https://app.example/inquiries/q1');
            assertEquals([...(event.data.recipients as string[])].sort(), ['a1', 'a2']);
        } finally {
            await api.stop();
            await rec.close();
        }
    },
);

// blueprint-test: R17-40.vapid-env
privateTest('nimbus-postgres: a push model without PUSH_VAPID_PRIVATE_KEY exits 78', async () => {
    const generated = await notifyApp('nimbus-postgres', withoutHost);
    assertEquals(generated.code, 0, generated.log.join('\n'));
    await withApp('nimbus-postgres', {
        files: replaceWith(generated.files),
        env: {
            AUTH_PUBLIC_KEY: key.publicPem,
            SECRETS_KEY: '01'.repeat(32),
            PUSH_VAPID_SUBJECT: PUSH_ENV.PUSH_VAPID_SUBJECT,
        },
    }, async (app) => {
        const started = app.start('worker', { PUSH_VAPID_PRIVATE_KEY: '' });
        const code = await Promise.race([
            started.exit,
            new Promise<number>((resolve) => setTimeout(() => resolve(-1), 60_000)),
        ]);
        if (code === -1) await started.stop();
        assertEquals(code, 78, started.output());
        assert(started.output().includes('PUSH_VAPID_PRIVATE_KEY'), started.output());
    });
});
