// The agent MCP server (1007) in a running app on real stores, both targets: tool calls share the door's rate bucket
// and client address, a door's 500 is the JSON-RPC error -32603, one idempotency key run twice at once writes one
// event, and the catalog resource exists only in dev mode.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { type Answer, bearer, call, nowS, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

// deno-lint-ignore no-explicit-any -- the JSON-RPC answers are read field by field
type Json = any;

const key = await signer('EdDSA');

const token = (sub: string, roles: string[], more: Record<string, unknown> = {}) =>
    key.sign({ sub, roles, aud: 'shop', iat: nowS(), exp: nowS() + 600, ...more });

const generatorTarget = (target: TargetName) => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres';

const AUTH = `auth:
  key: \${AUTH_PUBLIC_KEY}
  audience: shop
  claims:
    subject: sub
    tenant: tenant
    actors: roles
    factor: { amr: [mfa] }
`;

/** The 1007 example with a key instead of an issuer and a rate of 3 per minute and address on `my-tickets`. */
const mcpLive = (name: string, test: (app: App) => Promise<void>): void => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as TargetName[]) {
        privateTest(`${target}: ${name}`, async () => {
            const dir = await privateApp('1007-agent-mcp-server');
            let generated;
            try {
                await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, AUTH);
                const path = `${dir}/model/shop.esdm.yaml`;
                const model = await Deno.readTextFile(path);
                const rated = model.replace(
                    "name: my-tickets\ndescription: A customer's own support tickets.\nscope:\n  domain: shop\n  boundedContext: support\nreadModel: tickets\nmetadata:\n  annotations:\n",
                    "name: my-tickets\ndescription: A customer's own support tickets.\nscope:\n  domain: shop\n  boundedContext: support\nreadModel: tickets\nmetadata:\n  annotations:\n    esdm-extensions.io/rate-limit: 3/1m\n    esdm-extensions.io/rate-key: address\n",
                );
                assert(rated !== model, 'the rate marks of my-tickets');
                await Deno.writeTextFile(path, rated);
                generated = await generateApp(dir, generatorTarget(target));
            } finally {
                await Deno.remove(dir, { recursive: true });
            }
            assertEquals(generated.code, 0, generated.log.join('\n'));
            await withApp(target, {
                files: (files) => {
                    replaceWith(generated.files)(files);
                    // A door that crashes: cancel-order throws before it decides.
                    const crash = 'src/write/ordering/order/shell/commands/cancelOrder.command.ts';
                    const text = files.get(crash)!;
                    const crashed = text.replace(
                        /(export const runCancelOrder = async \([^\n]*\n)/,
                        "$1    throw new Error('a crash for the test');\n",
                    );
                    assert(crashed !== text, 'the crash line');
                    files.set(crash, crashed);
                },
                env: {
                    AUTH_PUBLIC_KEY: key.publicPem,
                    DEV_CONSOLE: 'true',
                    HTTP_WORKERS: '1',
                    RATE_LIMITS_FILE: '',
                    TRUSTED_PROXIES: '127.0.0.1/32',
                },
            }, test);
        });
    }
};

/** A JSON-RPC client of `/mcp`. */
const client = (url: string) => {
    let id = 1;
    return async (method: string, params: Json, as: string, headers: Record<string, string> = {}): Promise<Answer> =>
        await postJson(`${url}/mcp`, { jsonrpc: '2.0', id: id++, method, params }, { ...bearer(as), ...headers });
};

// blueprint-test: R17-181.rate-buckets
// blueprint-test: R17-182.crash-is-rpc-error
// blueprint-test: R17-183.concurrent-same-key
// blueprint-test: R17-184.catalog-hidden
mcpLive(
    'tool calls share buckets and addresses, a crash is -32603, one key at once writes once, the catalog in dev only',
    async (app) => {
        const api = await serve(app);
        try {
            const rpc = client(api.url);
            const ann = await token('c-1', ['customer']);
            const annMfa = await token('c-1', ['customer'], { amr: ['pwd', 'mfa'] });
            const from = (address: string) => ({ 'x-forwarded-for': address });
            const tickets = (address: string) =>
                rpc('tools/call', { name: 'my-tickets', arguments: {} }, ann, from(address));
            const http = (address: string) =>
                call(`${api.url}/support/my-tickets`, { headers: { ...bearer(ann), ...from(address) } });

            // R17-181: one bucket per door and client address, whichever way the call comes; the proxy rules hold.
            assertEquals((await http('203.0.113.7')).status, 200);
            assertEquals((await http('203.0.113.7')).status, 200);
            const third = await tickets('203.0.113.7');
            assertEquals(third.body.result?.isError, false, third.text);
            const fourth = await tickets('203.0.113.7');
            assertEquals(fourth.body.result?.isError, true, fourth.text);
            assertEquals(fourth.body.result.structuredContent.status, 429);
            assertEquals(fourth.body.result.structuredContent.details.errorCode, 'RATE_LIMITED');
            assertEquals((await http('203.0.113.7')).status, 429);
            const other = await tickets('203.0.113.8');
            assertEquals(other.body.result?.isError, false, 'another client address has its own bucket');
            assertEquals((await http('203.0.113.8')).status, 200);

            // R17-182: a door's 500 is the JSON-RPC error -32603 with no detail; the HTTP door answers 500.
            const crash = await rpc('tools/call', { name: 'cancel-order', arguments: { id: 'o-1' } }, annMfa);
            assertEquals(crash.status, 200);
            assertEquals(crash.body.error, { code: -32603, message: 'Internal error' });
            assertEquals(crash.body.result, undefined);
            assertEquals(
                (await postJson(`${api.url}/ordering/cancel-order`, { id: 'o-1' }, bearer(annMfa))).status,
                500,
            );

            // R17-183: two calls with one key at once land one event and answer alike; a later call answers it again.
            const open = () =>
                rpc('tools/call', {
                    name: 'open-ticket',
                    arguments: { id: 't-1', customer: 'c-1', text: 'Help', _idempotencyKey: 'k-same' },
                }, ann);
            const [first, second] = await Promise.all([open(), open()]);
            assertEquals(first.body.result?.isError, false, first.text);
            assertEquals(second.body.result?.isError, false, second.text);
            assertEquals(first.body.result.structuredContent, { id: 't-1' });
            assertEquals(second.body.result.structuredContent, first.body.result.structuredContent);
            assertEquals((await open()).body.result.structuredContent, { id: 't-1' });
            const events = (await call(`${api.url}/_dev/events`)).body as Json[];
            assertEquals(events.filter((e) => String(e.event).endsWith('.opened')).length, 1, JSON.stringify(events));

            // R17-184: the catalog is a resource in dev mode.
            const listed = await rpc('resources/list', {}, ann);
            assertEquals(listed.body.result.resources.map((r: Json) => r.uri).sort(), [
                'esdm://catalog',
                'esdm://openapi',
            ]);
            const catalog = await rpc('resources/read', { uri: 'esdm://catalog' }, ann);
            assert(typeof JSON.parse(catalog.body.result.contents[0].text) === 'object', catalog.text);
        } finally {
            await api.stop();
        }

        // R17-184: outside dev mode the catalog is neither listed nor readable.
        const prod = await serve(app, { DEV_CONSOLE: 'false' });
        try {
            const rpc = client(prod.url);
            const ann = await token('c-1', ['customer']);
            const listed = await rpc('resources/list', {}, ann);
            assertEquals(listed.body.result.resources.map((r: Json) => r.uri), ['esdm://openapi']);
            const catalog = await rpc('resources/read', { uri: 'esdm://catalog' }, ann);
            assertEquals(catalog.body.error?.code, -32602);
            const openapi = await rpc('resources/read', { uri: 'esdm://openapi' }, ann);
            assertEquals(openapi.body.result.contents[0].text, (await call(`${prod.url}/openapi.json`)).text);
        } finally {
            await prod.stop();
        }
    },
);
