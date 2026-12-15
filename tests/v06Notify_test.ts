// Notifications (0020) without stores: the lints, the tenant and the recipients, the generated model, the catalog
// and the client contract.

import { assert, assertEquals } from '@std/assert';
import { V06_CODES } from '../src/lint/v06Codes.ts';
import { askApp } from './family.ts';
import { findingsOf, generateApp, privateApp, privateTest } from './v06Kit.ts';
import { notifyApp, withoutHost } from './v06NotifyKit.ts';

const FIXTURES = new URL('./v06/lint/', import.meta.url).pathname;
const ESDB = 'nimbus-eventsourcingdb';

const catalogOf = (files: Map<string, string>): Record<string, unknown> => {
    const text = files.get('src/dev/catalog.ts')!;
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
};

/** A fixture app copied to a temporary folder, its notification and notice changed, generated with the lint on. */
const fixtureWith = async (code: string, edits: Record<string, (text: string) => string>) => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-notify-' });
    try {
        await new Deno.Command('cp', { args: ['-r', `${FIXTURES}${code}/.`, dir] }).output();
        for (const [path, edit] of Object.entries(edits)) {
            await Deno.writeTextFile(`${dir}/${path}`, edit(await Deno.readTextFile(`${dir}/${path}`)));
        }
        return await generateApp(dir, ESDB, { skipLint: false });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const notifyFindings = (log: string[]): string[] => findingsOf(log).filter((line) => / 0020-[EW]\d+:/.test(line));

// blueprint-test: R17-23.notify-lint
Deno.test('each 0020 code has a fixture that raises it, and only codes of its own kind', async () => {
    const codes = V06_CODES.filter((c) => c.code.startsWith('0020-'));
    assertEquals(codes.map((c) => c.code), [
        '0020-E1',
        '0020-E2',
        '0020-E3',
        '0020-E4',
        '0020-E5',
        '0020-E6',
        '0020-E7',
        '0020-E8',
        '0020-W1',
        '0020-W2',
        '0020-W3',
    ]);
    for (const c of codes) {
        const out = await generateApp(FIXTURES + c.code, ESDB, { skipLint: false });
        const found = notifyFindings(out.log);
        assertEquals(found.map((line) => line.split(':')[0]), [`${c.severity} ${c.code}`], out.log.join('\n'));
        assertEquals(out.code, c.severity === 'error' ? 1 : 0, c.code);
    }
});

// blueprint-test: R17-23.notify-lint
privateTest('the example passes with the warnings its outside channels earn', async () => {
    const dir = await privateApp('0020-notifications');
    let fresh;
    try {
        fresh = await generateApp(dir, ESDB, { skipLint: false });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
    assertEquals(fresh.code, 0, fresh.log.join('\n'));
    assertEquals(notifyFindings(fresh.log).map((line) => line.split(' sends')[0]), [
        'warning 0020-W2: notification "inquiry-received": channel chat',
        'warning 0020-W2: notification "inquiry-received": channel host-feed',
        'warning 0020-W2: notification "inquiry-received": channel mail',
        'warning 0020-W2: notification "inquiry-received": channel push',
    ]);
});

// blueprint-test: R17-48.lint-personal-outside
Deno.test('a personal hole on chat is 0020-W2; on the own mail of its data subject it is not', async () => {
    const own = await fixtureWith('0020-W1', {
        'model/order-placed.notify.yaml': (text) =>
            text.replace('    - actors: [shop-admin]', '    - subject: event.buyerId').replace(
                'tenant: event.shopId\n',
                '',
            ),
        'model/order-placed.notice.yaml': (text) => text.replace('{{ event.id }}', 'of {{ event.buyerName }}'),
    });
    assertEquals(notifyFindings(own.log).filter((line) => line.includes('0020-W2')), [], own.log.join('\n'));
    const chat = await fixtureWith('0020-W1', {
        'model/order-placed.notify.yaml': (text) =>
            text.replace('    - actors: [shop-admin]', '    - subject: event.buyerId').replace(
                '    inbox: { default: on, locked: true }\n',
                '    inbox: { default: on, locked: true }\n    chat: {}\n',
            ),
        'model/order-placed.notice.yaml': (text) => text.replace('{{ event.id }}', 'of {{ event.buyerName }}'),
    });
    assertEquals(notifyFindings(chat.log).filter((line) => line.includes('0020-W2')).map((l) => l.split(' sends')[0]), [
        'warning 0020-W2: notification "order-placed": channel chat',
    ]);
    // The mail to someone else than the data subject leaves the subject's reach too.
    const other = await fixtureWith('0020-W1', {
        'model/order-placed.notify.yaml': (text) =>
            text.replace('    - actors: [shop-admin]', '    - subject: event.shopId'),
        'model/order-placed.notice.yaml': (text) => text.replace('{{ event.id }}', 'of {{ event.buyerName }}'),
    });
    assertEquals(
        notifyFindings(other.log).filter((line) => line.includes('0020-W2')).map((l) => l.split(' sends')[0]),
        [
            'warning 0020-W2: notification "order-placed": channel mail',
        ],
    );
});

/** A spec of the runtime with every function given as source text, for a body that runs in the app. */
const SPEC = `{
    name: 'n', type: 't', when: null, notifyCaller: false,
    channels: [{ name: 'inbox', on: true, locked: true }],
    notice: { defaultLocale: 'en', locales: { en: { title: ['x'], text: ['y'], html: null } }, erased: {}, link: null },
}`;

// blueprint-test: R17-24.tenant
privateTest('tenant wins over the record tenant; without both, actors reaches nobody', async () => {
    const app = await notifyApp(ESDB);
    assertEquals(app.code, 0, app.log.join('\n'));
    const answer = await askApp(
        app.files,
        `const feed = await import('./src/eventstore/notifyFeed.ts');
const asked: string[] = [];
feed.configureNotifications({
    specs: [],
    loadEvent: () => Promise.resolve(null),
    recordCallers: () => Promise.resolve([]),
    recordTenant: (subject: string) => { asked.push(subject); return Promise.resolve(subject === '/inquiry/q1' ? 't-rec' : null); },
});
const fed = { id: 'e1', type: 't', subject: '/inquiry/q1', data: { companyId: 't-7' }, caller: { subject: 'm1' } };
const own = { ...${SPEC}, tenant: (event: any) => event.companyId, rules: [] };
const plain = { ...${SPEC}, tenant: null, rules: [] };
const actors = { ...${SPEC}, tenant: null, rules: [{ kind: 'actors', actors: ['company-admin'] }] };
const orphan = { ...fed, subject: '/inquiry/q9' };
return {
    tenant: await feed.tenantOf(own, fed, fed.data),
    record: await feed.tenantOf(plain, fed, fed.data),
    none: await feed.tenantOf(plain, orphan, orphan.data),
    nobody: await feed.resolveRecipients(actors, orphan, orphan.data, null),
    subjectRule: await feed.resolveRecipients(
        { ...plain, rules: [{ kind: 'subject', of: () => ['a1', null, 'a1', 'm1', 'b2'] }] }, fed, fed.data, null),
    asked,
};`,
    );
    assertEquals(answer, {
        tenant: 't-7',
        record: 't-rec',
        none: null,
        nobody: [],
        // R17-25: nulls and duplicates go, and the caller m1 too.
        subjectRule: [{ subject: 'a1', byActors: false }, { subject: 'b2', byActors: false }],
        asked: ['/inquiry/q1', '/inquiry/q9'],
    });
});

// blueprint-test: R17-47.openapi-doors
privateTest(
    'the client contract lists the doors, their answers and the schemas; the catalog the notification',
    async () => {
        for (const target of [ESDB, 'nimbus-postgres'] as const) {
            const app = await notifyApp(target, withoutHost);
            assertEquals(app.code, 0, app.log.join('\n'));
            const doc = JSON.parse(app.files.get('openapi.json')!);
            assertEquals(Object.keys(doc.paths['/notifications']), ['get']);
            assertEquals(Object.keys(doc.paths['/notifications/read']), ['post']);
            assertEquals(Object.keys(doc.paths['/notifications/preferences']), ['get', 'put']);
            assertEquals(Object.keys(doc.paths['/notifications'].get.responses), ['200', '400', '401', '429', '503']);
            assertEquals(Object.keys(doc.paths['/notifications/read'].post.responses), [
                '200',
                '400',
                '401',
                '403',
                '429',
                '503',
            ]);
            assertEquals(Object.keys(doc.paths['/notifications/preferences'].put.responses), [
                '200',
                '400',
                '401',
                '403',
                '409',
                '429',
                '503',
            ]);
            for (const name of ['NotificationItem', 'NotificationPage', 'NotificationPreferences']) {
                assert(doc.components.schemas[name] !== undefined, name);
            }
            assertEquals(doc.components.schemas.NotificationItem.properties.notification.enum, ['inquiry-received']);
            assertEquals(
                doc.paths['/notifications'].get.responses['200'].content['application/json'].schema,
                { $ref: '#/components/schemas/NotificationPage' },
            );
            const catalog = catalogOf(app.files) as { notifications: Record<string, unknown>[] };
            assertEquals(catalog.notifications, [{
                name: 'inquiry-received',
                on: { boundedContext: 'inquiries', aggregate: 'inquiry', event: 'sent' },
                when: 'event.spam = false',
                tenant: 'event.companyId',
                recipients: [{ actors: ['company-admin'] }],
                channels: {
                    inbox: { default: 'on', locked: true },
                    mail: {
                        default: 'on',
                        call: 'postbox.send-mail',
                        address: { query: 'my-contact', field: 'email' },
                    },
                    push: { default: 'off' },
                    chat: {},
                },
            }]);
            // R17-28: one subscription per document, from the newest event, in the worker.
            const subscription = JSON.parse(app.files.get('modules.json')!).names.subscriptions
                .find((s: { id: string }) => s.id === 'notification:inquiry-received');
            assertEquals(subscription, {
                id: 'notification:inquiry-received',
                kind: 'part',
                item: 'inquiry-received',
                start: 'end',
            });
        }
    },
);
