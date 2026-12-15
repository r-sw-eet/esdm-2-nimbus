// A domain whose `delivers` names a notification and no event (fixture tests/v06/notify-webhook): the webhook part
// is on with its doors, catalog and contract for `notification.<name>`, and without webhook-actors it is 0015-E4.

import { assert, assertEquals } from '@std/assert';
import { generateApp } from './v06Kit.ts';

const FIXTURE = new URL('./v06/notify-webhook', import.meta.url).pathname;
const TYPE = 'notification.note-written';

// blueprint-test: R17-44.webhook-handoff
Deno.test('a notification-only delivers list turns on the webhook doors, the queue, the catalog and openapi', async () => {
    const generated = await generateApp(FIXTURE, 'nimbus-postgres', { skipLint: false });
    assertEquals(generated.code, 0, generated.log.join('\n'));
    const file = (path: string): string => {
        const text = generated.files.get(path);
        assert(text !== undefined, `${path} is missing`);
        return text;
    };
    assert(file('src/http.ts').includes('webhookRoutes(app, WEBHOOK_ACTORS);'));
    assert(file('src/main.ts').includes('startWebhookSender()'));
    const channels = file('src/notifyChannels.ts');
    assert(channels.includes(`addDeliverableTypes(['${TYPE}']);`), channels);
    assert(channels.includes('enqueue: enqueue,'), channels);
    // No event is deliverable, so no subscription `webhooks` reads the store.
    assert(!file('src/workers.ts').includes('webhookFeed'), file('src/workers.ts'));
    assert(file('src/dev/catalog.ts').includes(`"type": "${TYPE}"`));

    const openapi = JSON.parse(file('openapi.json'));
    assertEquals(openapi.components.schemas.WebhookRegistration.properties.types.items.enum, [TYPE]);
    assertEquals(Object.keys(openapi.webhooks), [TYPE]);
    const envelope = openapi.components.schemas[`WebhookEnvelope.${TYPE}`];
    assertEquals(envelope.properties.type.const, TYPE);
    assertEquals(envelope.properties.data.required, ['notification', 'title', 'text', 'link', 'locale', 'recipients']);
});

// blueprint-test: R17-50.webhook-actors
Deno.test('a notification-only delivers list without webhook-actors is 0015-E4', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-notify-webhook-' });
    try {
        for (const path of ['wiring', 'model', 'external-systems/outbound']) {
            await Deno.mkdir(`${dir}/${path}`, { recursive: true });
        }
        for (
            const path of [
                'wiring/auth.yaml',
                'external-systems/outbound/postbox.yaml',
                'model/note-written.notify.yaml',
                'model/note-written.notice.yaml',
            ]
        ) await Deno.copyFile(`${FIXTURE}/${path}`, `${dir}/${path}`);
        const model = await Deno.readTextFile(`${FIXTURE}/model/notes.esdm.yaml`);
        await Deno.writeTextFile(
            `${dir}/model/notes.esdm.yaml`,
            model.replace('\n    esdm-extensions.io/webhook-actors: writer', ''),
        );
        const generated = await generateApp(dir, 'nimbus-postgres', { skipLint: false });
        assertEquals(generated.code, 1, generated.log.join('\n'));
        assert(
            generated.log.join('\n').includes(
                'error 0015-E4: domain "notes": notifications are deliverable, but no webhook-actors opens the webhook doors',
            ),
            generated.log.join('\n'),
        );
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});
