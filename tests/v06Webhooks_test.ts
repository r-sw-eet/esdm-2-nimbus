// Outbound webhooks (0015) without stores: the deliverable set, the doors' presence, the lints, the catalog, the
// client contract, the delays, the URL check and the pinned send.

import { assert, assertEquals, assertRejects } from '@std/assert';
import { PARTS, setPartsOverride } from '../src/adapter/nimbus/parts.ts';
import { blockedAddress, pinnedPost, setResolver, urlProblem } from '../src/adapter/nimbus/runtime/urlCheck.ts';
import { webhooksPart } from '../src/adapter/nimbus/v06/webhooks.ts';
import { askApp } from './family.ts';
import { findingsOf, generateApp, privateTest } from './v06Kit.ts';
import { webhookApp, withoutDelivers } from './v06WebhooksKit.ts';

const FIXTURES = new URL('./v06/lint/', import.meta.url).pathname;
const ESDB = 'nimbus-eventsourcingdb';

const fixture = async (code: string): Promise<string[]> => {
    const out = await generateApp(FIXTURES + code, ESDB);
    assertEquals(out.code, 1, `${code} is not refused:\n${out.log.join('\n')}`);
    return findingsOf(out.log).filter((line) => line.startsWith('error 0015-'));
};

const catalogOf = (files: Map<string, string>): Record<string, unknown> => {
    const text = files.get('src/dev/catalog.ts')!;
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
};

// blueprint-test: R17-49.deliverable-set
privateTest(
    'delivers on an event and in the domain list mark exactly those types; misplaced or unknown refuse',
    async () => {
        const app = await webhookApp(ESDB);
        assertEquals(app.code, 0, app.log.join('\n'));
        const model = app.files.get('src/webhookModel.ts')!;
        const deliverable = /DELIVERABLE[^=]*= \{([^}]*)\}/.exec(model)![1];
        assertEquals(
            [...deliverable.matchAll(/'([^']+)': \[([^\]]*)\]/g)].map((m) => [m[1], m[2]]),
            [['orders.order.placed', "'contact'"], ['orders.order.shipped', '']],
        );
        assert(!model.includes('orders.order.cancelled'));
        const subscription = JSON.parse(app.files.get('modules.json')!).names.subscriptions
            .find((s: { id: string }) => s.id === 'webhooks');
        assertEquals(subscription, { id: 'webhooks', kind: 'part', item: 'webhooks', start: 'end' });
        assertEquals(await fixture('0015-E3'), [
            'error 0015-E3: command "place-order": delivers sits on an event or the domain only',
        ]);
        assertEquals(await fixture('0015-E1'), [
            'error 0015-E1: domain "orders": delivers names "order.lost", which is no <aggregate>.<event>',
        ]);
    },
);

// blueprint-test: R17-49.no-delivers-same-app
privateTest('a model without delivers generates the app it would without the webhooks part', async () => {
    const plain = await webhookApp(ESDB, { edit: withoutDelivers });
    assertEquals(plain.code, 0, plain.log.join('\n'));
    setPartsOverride(PARTS.filter((part) => part !== webhooksPart));
    let without: Map<string, string>;
    try {
        without = (await webhookApp(ESDB, { edit: withoutDelivers })).files;
    } finally {
        setPartsOverride(null);
    }
    assertEquals([...plain.files.keys()].sort(), [...without.keys()].sort());
    for (const [path, text] of plain.files) assertEquals(text, without.get(path), path);
    assert(!plain.files.has('src/webhookModel.ts'));
    assert(![...plain.files.values()].some((text) => text.includes('webhook_deliveries')));
});

// blueprint-test: R17-50.webhook-actors
privateTest('webhook-actors makes and gates the doors; no door, anonymous or no auth.yaml refuse', async () => {
    const app = await webhookApp(ESDB);
    assert(app.files.get('src/http.ts')!.includes('webhookRoutes(app, WEBHOOK_ACTORS);'));
    assert(
        app.files.get('src/webhookModel.ts')!.includes(
            "export const WEBHOOK_ACTORS: readonly string[] = ['shop-admin'];",
        ),
    );
    const system = app.files.get('src/system/systemModel.ts')!;
    assert(/"path": "webhooks",\s*"actors": \[\s*"shop-admin"\s*\],\s*"grantable": true/.test(system), system);
    // Only the stream (0016) delivers: no webhook door.
    const streamOnly = await webhookApp(ESDB, {
        edit: (text) =>
            text.replace(
                'esdm-extensions.io/webhook-actors: shop-admin',
                'esdm-extensions.io/stream-actors: shop-admin',
            ),
    });
    assert(!streamOnly.files.has('src/webhookModel.ts'));
    assert(!(streamOnly.files.get('src/http.ts') ?? '').includes('webhookRoutes'));
    assertEquals(await fixture('0015-E4'), [
        'error 0015-E4: domain "orders": events are deliverable, but neither webhook-actors nor stream-actors opens a door',
    ]);
    assertEquals(await fixture('0015-E5'), [
        'error 0015-E5: domain "orders": webhook-actors holds anonymous; a webhook has an owner',
    ]);
    const noAuth = await webhookApp(ESDB, { auth: false });
    assertEquals(noAuth.code, 1);
    assert(
        findingsOf(noAuth.log).includes(
            'error 0015-E4: domain "orders": webhook-actors needs the token config of 0004 (auth.yaml)',
        ),
        noAuth.log.join('\n'),
    );
});

// blueprint-test: R17-65.catalog
privateTest('the catalog lists the deliverable types with the data schema their envelope carries', async () => {
    const app = await webhookApp(ESDB);
    assertEquals(catalogOf(app.files).deliverable, [
        {
            type: 'orders.order.placed',
            data: {
                type: 'object',
                properties: { id: { type: 'string' }, shop: { type: 'string' }, item: { type: 'string' } },
                required: ['id', 'shop', 'item'],
            },
        },
        {
            type: 'orders.order.shipped',
            data: {
                type: 'object',
                properties: { id: { type: 'string' }, carrier: { type: 'string' } },
                required: ['id', 'carrier'],
            },
        },
    ]);
    assert(app.files.get('src/dev/http.ts')!.includes("httpDevRouter.get('/_dev/webhooks', devWebhooks);"));
});

// blueprint-test: R17-66.openapi-webhooks
privateTest(
    'the OpenAPI webhooks object has one POST per deliverable type with the envelope and three headers',
    async () => {
        for (const target of [ESDB, 'nimbus-postgres'] as const) {
            const app = await webhookApp(target);
            const text = app.files.get('openapi.json')!;
            const doc = JSON.parse(text);
            assertEquals(Object.keys(doc.webhooks), ['orders.order.placed', 'orders.order.shipped']);
            for (const [type, item] of Object.entries(doc.webhooks) as [string, { post: Record<string, unknown> }][]) {
                const post = item.post as {
                    parameters: { name: string; in: string }[];
                    requestBody: { content: Record<string, { schema: { $ref: string } }> };
                };
                assertEquals(post.parameters.map((p) => [p.name, p.in]), [
                    ['X-Signature', 'header'],
                    ['Idempotency-Key', 'header'],
                    ['Webhook-Attempt', 'header'],
                ]);
                const ref = post.requestBody.content['application/cloudevents+json'].schema.$ref;
                const schema = doc.components.schemas[ref.split('/').pop()!];
                assertEquals(Object.keys(schema.properties), [
                    'specversion',
                    'id',
                    'source',
                    'type',
                    'subject',
                    'time',
                    'datacontenttype',
                    'dataversion',
                    'data',
                ]);
                assertEquals(schema.properties.type.const, type);
                assert(!('contact' in schema.properties.data.properties));
            }
            for (const path of ['/webhooks', '/webhooks/{id}', '/webhooks/{id}/resume']) {
                assert(
                    path in doc.paths,
                    path,
                );
            }
            assertEquals(doc.paths['/webhooks'].post.responses['409'].content['application/json'].schema, {
                $ref: '#/components/schemas/Error',
            });
            // The module the image serves holds the same bytes.
            assert(app.files.get('src/openapi.ts')!.includes(JSON.stringify(text)));
        }
    },
);

// blueprint-test: R17-61.delays
privateTest('the wait before attempt n is the vector of webhook-delays.json', async () => {
    const vector = JSON.parse(await Deno.readTextFile(new URL('./v06/webhook-delays.json', import.meta.url)));
    const app = await webhookApp(ESDB);
    const waits = await askApp(
        app.files,
        "const { webhookDelay } = await import('./src/eventstore/webhookQueue.ts');\n" +
            'return input.map((attempt: number) => webhookDelay(attempt - 1));',
        vector.rows.map((row: { attempt: number }) => row.attempt),
    );
    assertEquals(waits, vector.rows.map((row: { waitMs: number }) => row.waitMs));
});

// blueprint-test: R17-53.blocked-literal
Deno.test('the door refuses a private literal, localhost and plain http; a private host passes', () => {
    const before = Deno.env.get('WEBHOOK_PRIVATE_HOSTS');
    Deno.env.delete('WEBHOOK_PRIVATE_HOSTS');
    try {
        for (
            const url of ['https://127.0.0.1/', 'https://[::1]/', 'https://localhost/', 'https://[::ffff:10.1.2.3]/']
        ) {
            assert(urlProblem(url) !== null, url);
        }
        assert(urlProblem('http://hooks.example.test/in') !== null);
        assert(urlProblem('https://u:p@hooks.example.test/') !== null);
        assert(urlProblem('https://hooks.example.test/in#x') !== null);
        assert(urlProblem('https://hooks.example.test/' + 'a'.repeat(2048)) !== null);
        assertEquals(urlProblem('https://hooks.example.test/in?token=1'), null);
        Deno.env.set('WEBHOOK_PRIVATE_HOSTS', 'receiver, localhost');
        assertEquals(urlProblem('http://receiver:8080/in'), null);
        assertEquals(urlProblem('https://localhost/in'), null);
        assert(urlProblem('http://other:8080/in') !== null);
    } finally {
        if (before === undefined) Deno.env.delete('WEBHOOK_PRIVATE_HOSTS');
        else Deno.env.set('WEBHOOK_PRIVATE_HOSTS', before);
    }
    for (
        const [address, blocked] of [
            ['10.0.0.1', true],
            ['100.64.0.1', true],
            ['172.16.5.5', true],
            ['192.168.1.1', true],
            ['169.254.169.254', true],
            ['224.0.0.1', true],
            ['fe80::1', true],
            ['fd12::1', true],
            ['::ffff:192.168.0.1', true],
            ['8.8.8.8', false],
            ['2001:4860:4860::8888', false],
            ['::ffff:8.8.8.8', false],
        ] as const
    ) assertEquals(blockedAddress(address), blocked, address);
});

/** A listener on 127.0.0.1 that counts connections and answers each request with `status`. */
const counting = (status: number, location: string | null = null) => {
    let connections = 0;
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const done = (async () => {
        for await (const conn of listener) {
            connections++;
            await conn.read(new Uint8Array(4096)).catch(() => null);
            const moved = location === null ? '' : `Location: ${location}\r\n`;
            await conn.write(new TextEncoder().encode(`HTTP/1.1 ${status} X\r\n${moved}Content-Length: 0\r\n\r\n`))
                .catch(() => 0);
            conn.close();
        }
    })().catch(() => {});
    return {
        port: (listener.addr as Deno.NetAddr).port,
        connections: () => connections,
        close: async () => {
            listener.close();
            await done;
        },
    };
};

// blueprint-test: R17-60.blocked-address
Deno.test('a name that resolves into a blocked range fails the send with blocked, and nothing connects', async () => {
    const target = counting(200);
    setResolver((host) => Promise.resolve(host === 'evil.example.test' ? ['8.8.8.8', '127.0.0.1'] : []));
    try {
        const error = await assertRejects(() =>
            pinnedPost({
                url: `https://evil.example.test:${target.port}/hook`,
                headers: {},
                body: new Uint8Array([1]),
            })
        );
        assertEquals((error as Error).message, 'blocked');
        const none = await assertRejects(() =>
            pinnedPost({ url: `https://nothing.example.test:${target.port}/`, headers: {}, body: new Uint8Array() })
        );
        assertEquals((none as Error).message, 'dns');
        assertEquals(target.connections(), 0);
    } finally {
        setResolver(null);
        await target.close();
    }
});

// blueprint-test: R17-60.no-redirect
Deno.test('a redirect answer is the status of the attempt; its target gets nothing', async () => {
    const second = counting(200);
    const first = counting(302, `http://localhost:${second.port}/next`);
    Deno.env.set('WEBHOOK_PRIVATE_HOSTS', 'localhost');
    try {
        const status = await pinnedPost({
            url: `http://localhost:${first.port}/hook`,
            headers: { 'Content-Type': 'application/json' },
            body: new TextEncoder().encode('{}'),
        });
        assertEquals(status, 302);
        assertEquals(first.connections(), 1);
        assertEquals(second.connections(), 0);
    } finally {
        Deno.env.delete('WEBHOOK_PRIVATE_HOSTS');
        await first.close();
        await second.close();
    }
});
