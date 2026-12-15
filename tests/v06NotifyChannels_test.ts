// Notification channels (0020) without stores: the Web Push encryption against its vector, the VAPID token, the
// push text, the generated parts and the client contract, and 0015-E1 for a notification type.

import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { createPublicKey, verify } from 'node:crypto';
import {
    encryptPush,
    keysOf,
    pushHeaders,
    pushPayload,
    readVapid,
    VAPID_TOKEN_S,
} from '../src/adapter/nimbus/runtime/webPush.ts';
import { findingsOf, generateApp, privateApp, privateTest } from './v06Kit.ts';
import { type Edits, MODEL_FILE, NOTIFY_FILE, notifyApp, withoutHost } from './v06NotifyKit.ts';

const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64url'));
const VECTOR = JSON.parse(await Deno.readTextFile(new URL('./v06/web-push.json', import.meta.url))) as {
    record_size: number;
    cases: {
        name: string;
        plaintext: string;
        as_private: string;
        ua_public: string;
        auth_secret: string;
        salt: string;
        as_public: string;
        body: string;
    }[];
};

// blueprint-test: R17-40.aes128gcm
Deno.test('the RFC 8291 example and one more message encrypt to the bytes of web-push.json', () => {
    assertEquals(VECTOR.record_size, 4096);
    assertEquals(VECTOR.cases.length, 2);
    for (const c of VECTOR.cases) {
        assertEquals(Buffer.from(keysOf(bytes(c.as_private)).publicKey).toString('base64url'), c.as_public, c.name);
        const body = encryptPush(
            new TextEncoder().encode(c.plaintext),
            { p256dh: bytes(c.ua_public), auth: bytes(c.auth_secret) },
            { privateKey: bytes(c.as_private), salt: bytes(c.salt) },
        );
        assertEquals(Buffer.from(body).toString('base64url'), c.body, c.name);
    }
});

Deno.test('the VAPID token is an ES256 JWT for the origin of the endpoint, checked with its public key', () => {
    const keys = readVapid(VECTOR.cases[0].as_private, 'mailto:push@example.test');
    assert(typeof keys !== 'string', String(keys));
    const headers = pushHeaders('https://push.example.test/send/abc?x=1', 'k-1', 1_000_000, keys);
    assertEquals(headers['Content-Encoding'], 'aes128gcm');
    assertEquals(headers['TTL'], '86400');
    assertEquals(headers['Urgency'], 'normal');
    assertEquals(headers['Idempotency-Key'], 'k-1');
    const [, jwt, k] = /^vapid t=([^,]+), k=(\S+)$/.exec(headers['Authorization'])!;
    assertEquals(k, VECTOR.cases[0].as_public);
    const [head, claims, signature] = jwt.split('.');
    assertEquals(JSON.parse(Buffer.from(head, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' });
    assertEquals(JSON.parse(Buffer.from(claims, 'base64url').toString()), {
        aud: 'https://push.example.test',
        exp: 1_000_000 + VAPID_TOKEN_S,
        sub: 'mailto:push@example.test',
    });
    const point = bytes(k);
    const publicKey = createPublicKey({
        key: {
            kty: 'EC',
            crv: 'P-256',
            x: Buffer.from(point.slice(1, 33)).toString('base64url'),
            y: Buffer.from(point.slice(33)).toString('base64url'),
        },
        format: 'jwk',
    });
    assert(
        verify(
            'sha256',
            Buffer.from(`${head}.${claims}`),
            { key: publicKey, dsaEncoding: 'ieee-p1363' },
            bytes(signature),
        ),
    );
    assertEquals(
        readVapid('', 'mailto:x@example.test'),
        'PUSH_VAPID_PRIVATE_KEY must be set: the model has a push channel',
    );
    assert(typeof readVapid('short', 'mailto:x@example.test') === 'string');
});

Deno.test('the push message cuts its text at 200 code points', () => {
    const text = 'ä'.repeat(150) + '😀'.repeat(100);
    const message = JSON.parse(pushPayload({ id: 'n-1', title: 'T', text, link: null }));
    assertEquals([...message.body].length, 200);
    assertEquals(message.body, 'ä'.repeat(150) + '😀'.repeat(50));
    assertEquals([message.id, message.title, message.url], ['n-1', 'T', null]);
});

const ESDB = 'nimbus-eventsourcingdb';
const OPENAPI = 'openapi.json';

privateTest(
    'the example gets the worker, the push and chat doors, their contract and the VAPID variables',
    async () => {
        const generated = await notifyApp(ESDB);
        assertEquals(generated.code, 0, generated.log.join('\n'));
        const files = generated.files;
        for (const path of ['src/notifyChannels.ts', 'src/eventstore/notifyDelivery.ts', 'src/shared/webPush.ts']) {
            assert(files.has(path), path);
        }
        assert(files.get('src/shared/pushSubscriptions.ts') !== undefined);
        assert(files.get('src/shared/chatTargets.ts') !== undefined);
        const openapi = JSON.parse(files.get(OPENAPI)!);
        for (
            const path of [
                '/notifications/push-key',
                '/notifications/push-subscriptions',
                '/notifications/push-subscriptions/{id}',
                '/notifications/chat-targets',
                '/notifications/chat-targets/{id}',
            ]
        ) {
            assert(openapi.paths[path] !== undefined, path);
        }
        assertEquals(Object.keys(openapi.components.schemas.ChatTarget.properties), [
            'id',
            'platform',
            'notifications',
            'createdAt',
        ]);
        assert(!JSON.stringify(openapi.components.schemas.ChatTarget).includes('"url"'));
        const compose = files.get('compose.yaml')!;
        for (const name of ['PUSH_VAPID_PRIVATE_KEY', 'PUSH_VAPID_SUBJECT', 'SECRETS_KEY', 'WEBHOOK_PRIVATE_HOSTS']) {
            assert(compose.includes(name), name);
        }
        assert(files.get('src/notifyChannels.ts')!.includes("'inquiry-received': mailChannel(sendMail,"));
    },
);

/** Without push and chat the doors and the VAPID variables stay out. */
const inboxAndMail: Edits = {
    ...withoutHost,
    [NOTIFY_FILE]: (text) =>
        withoutHost[NOTIFY_FILE]!(text).replace(/\n {2}push:[^\n]*/, '').replace(/\n {2}chat:[^\n]*/, ''),
};

privateTest('a model without push and chat has neither their doors nor the VAPID variables', async () => {
    const generated = await notifyApp(ESDB, inboxAndMail);
    assertEquals(generated.code, 0, generated.log.join('\n'));
    const files = generated.files;
    assert(files.has('src/eventstore/notifyDelivery.ts'));
    assert(!files.has('src/shared/pushSubscriptions.ts'));
    assert(!files.has('src/shared/chatTargets.ts'));
    const openapi = JSON.parse(files.get(OPENAPI)!);
    assert(!Object.keys(openapi.paths).some((path) => path.startsWith('/notifications/push')));
    assert(!Object.keys(openapi.paths).some((path) => path.startsWith('/notifications/chat')));
    assert(!files.get('compose.yaml')!.includes('PUSH_VAPID'));
});

privateTest('0015-E1 takes notification.<name> of a notification with a webhook channel, and no other', async () => {
    const delivers = (names: string): Edits => ({
        ...withoutHost,
        [MODEL_FILE]: (text) =>
            withoutHost[MODEL_FILE]!(text).replace(
                'esdm-extensions.io/role-admins: company-admin',
                'esdm-extensions.io/role-admins: company-admin\n' +
                    `    esdm-extensions.io/delivers: "${names}"\n` +
                    '    esdm-extensions.io/webhook-actors: company-admin',
            ),
        [NOTIFY_FILE]: (text) => withoutHost[NOTIFY_FILE]!(text).replace('  chat: {}', '  chat: {}\n  webhook: {}'),
    });
    const good = await notifyAppLinted(delivers('inquiry.sent, notification.inquiry-received'));
    assertEquals(findingsOf(good.log).filter((line) => line.includes('0015-E1')), [], good.log.join('\n'));
    const bad = await notifyAppLinted(delivers('inquiry.sent, notification.inquiry-lost'));
    assertEquals(findingsOf(bad.log).filter((line) => line.includes('0015-E1')).length, 1, bad.log.join('\n'));
});

/** The example generated with the lint on. */
const notifyAppLinted = async (edits: Edits) => {
    const dir = await privateApp('0020-notifications');
    try {
        for (const [path, edit] of Object.entries(edits)) {
            if (edit === undefined) continue;
            if (edit === null) await Deno.remove(`${dir}/${path}`);
            else await Deno.writeTextFile(`${dir}/${path}`, edit(await Deno.readTextFile(`${dir}/${path}`)));
        }
        return await generateApp(dir, ESDB, { skipLint: false });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};
