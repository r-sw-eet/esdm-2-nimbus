// A model whose domain `delivers` names a notification and no event (fixture tests/v06/notify-webhook), live on both
// targets: the webhook gets the notification, and the mail goes to the sign-in name, which is an e-mail address.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, deliveryServer, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { generateApp } from './v06Kit.ts';
import { until } from './v06NotifyKit.ts';
import { receiver } from './v06WebhooksKit.ts';

const FIXTURE = new URL('./v06/notify-webhook', import.meta.url).pathname;
const own = await signer('EdDSA');
const TARGETS: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'];

const generatorTarget = (target: TargetName) => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres';

const ok = (answer: Answer, what: string): Answer => {
    assertEquals(answer.status, 200, `${what}: ${answer.text}`);
    return answer;
};

const notesLive = (name: string, test: (url: string, rec: ReturnType<typeof receiver>) => Promise<void>): void => {
    for (const target of TARGETS) {
        Deno.test(`${target}: ${name}`, async () => {
            const generated = await generateApp(FIXTURE, generatorTarget(target), { skipLint: false });
            assertEquals(generated.code, 0, generated.log.join('\n'));
            const pg: Record<string, string> = target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {};
            await withApp(target, {
                files: replaceWith(generated.files),
                env: {
                    AUTH_PRIVATE_KEY: own.privatePem,
                    AUTH_PUBLIC_KEY: own.publicPem,
                    DEV_CONSOLE: 'true',
                    APP_BASE_URL: 'https://notes.example',
                    SECRETS_KEY: '05'.repeat(32),
                    WEBHOOK_PRIVATE_HOSTS: '127.0.0.1',
                    POSTBOX_API_KEY: 'not-a-real-key',
                    ...pg,
                },
            }, async (app: App) => {
                const rec = receiver();
                const delivery = deliveryServer();
                const api = await serve(app, { POSTBOX_BASE_URL: rec.url('mail'), SIGN_IN_DELIVERY_URL: delivery.url });
                try {
                    await test(api.url, rec);
                } catch (error) {
                    throw new Error(`${(error as Error).message}\n--- app output ---\n${api.output().slice(-4000)}`);
                } finally {
                    await api.stop();
                    await delivery.close();
                    await rec.close();
                }
            });
        });
    }
};

/** Registers ada with an e-mail sign-in name and answers her access token. */
const ada = async (url: string): Promise<string> => {
    ok(
        await postJson(`${url}/notebook/register`, { id: 'ada', email: 'ada@notes.test', password: 'long enough 1' }),
        'register',
    );
    return String(
        ok(
            await postJson(`${url}/auth/sign-in`, { name: 'ada@notes.test', password: 'long enough 1' }),
            'sign-in',
        ).body.accessToken,
    );
};

const writeNote = async (url: string, token: string): Promise<void> => {
    ok(await postJson(`${url}/notebook/write-note`, { id: 'n1', owner: 'ada', text: 'Milk' }, bearer(token)), 'write');
};

// blueprint-test: R17-44.webhook-handoff
notesLive('a domain that delivers only a notification hands it to a webhook subscription', async (url, rec) => {
    const token = await ada(url);
    ok(
        await postJson(
            `${url}/webhooks`,
            { url: rec.url('hook'), types: ['notification.note-written'] },
            bearer(token),
        ),
        'subscribe',
    );
    await writeNote(url, token);
    const [hook] = await until(() => rec.of('hook').length > 0 ? rec.of('hook') : undefined);
    const event = hook.body as { type: string; subject: string; data: Record<string, unknown> };
    assertEquals(hook.headers['content-type'], 'application/cloudevents+json');
    assertEquals(event.type, 'notification.note-written');
    assertEquals(event.subject, 'n1');
    assertEquals(event.data, {
        notification: 'note-written',
        title: 'Note n1 written',
        text: 'Milk',
        link: 'https://notes.example/notes/n1',
        locale: 'en',
        recipients: ['ada'],
    });
    assert(/^[0-9a-f]{64}$/.test(hook.headers['x-signature'] ?? ''), JSON.stringify(hook.headers));
});

// blueprint-test: R17-39.mail-channel
notesLive(
    'a mail channel without an address query sends to the sign-in name when it is an e-mail',
    async (url, rec) => {
        await writeNote(url, await ada(url));
        const mails = () => rec.got.filter((item) => item.path === '/receivers/mail/smtp/email');
        const [mail] = await until(() => mails().length > 0 ? mails() : undefined);
        assertEquals(mail.body.to, 'ada@notes.test');
        assertEquals(mail.body.subject, 'Note n1 written');
        assertEquals(mail.body.text, 'Milk\n\nhttps://notes.example/notes/n1');
    },
);
