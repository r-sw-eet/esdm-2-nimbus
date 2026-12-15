// The agent MCP server (1007) on real stores, both targets: a token for the MCP resource alone passes the door a tool
// call runs and no HTTP door, and the command of a call with an idempotency key stores the causation of the call.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { parseMetrics } from '../scripts/conformanceOtel.ts';
import { type Answer, bearer, call, nowS, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

// deno-lint-ignore no-explicit-any -- the JSON-RPC answers are read field by field
type Json = any;

const key = await signer('EdDSA');
const BASE = 'http://app.test';

const token = (sub: string, roles: string[], aud: string | string[]) =>
    key.sign({ sub, roles, aud, iat: nowS(), exp: nowS() + 600 });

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

const mcpLive = (name: string, test: (app: App) => Promise<void>, options = 'options: { mcp: true }\n'): void => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as TargetName[]) {
        privateTest(`${target}: ${name}`, async () => {
            const dir = await privateApp('1007-agent-mcp-server');
            let generated;
            try {
                await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, AUTH);
                await Deno.writeTextFile(`${dir}/esdmgen.yaml`, options);
                generated = await generateApp(dir, generatorTarget(target));
            } finally {
                await Deno.remove(dir, { recursive: true });
            }
            assertEquals(generated.code, 0, generated.log.join('\n'));
            await withApp(target, {
                files: replaceWith(generated.files),
                env: { AUTH_PUBLIC_KEY: key.publicPem, APP_BASE_URL: BASE, HTTP_WORKERS: '1', RATE_LIMITS_FILE: '' },
            }, test);
        });
    }
};

const client = (url: string) => {
    let id = 1;
    return async (method: string, params: Json, as: string): Promise<Answer> =>
        await postJson(`${url}/mcp`, { jsonrpc: '2.0', id: id++, method, params }, bearer(as));
};

/** The causations of the `opened` events of one ticket, read from the store. */
const openedCausations = async (app: App, id: string): Promise<unknown[]> =>
    await app.ask(
        `
import { causedBy, load } from './src/eventstore/store.ts';
await boot('api');
const out = [];
for await (const raw of load('/ticket/' + input)) {
    if (String(raw.type).endsWith('.opened')) out.push(causedBy(raw) ?? null);
}
return out;`,
        id,
    );

// Computed with: printf 'c-1\nk-cause' | openssl dgst -sha256
const CAUSE = 'mcp:c05ec21a84255db2a1632d6c716d9f9cd92b2649ff026a19aea64a7738cbaeab';

// blueprint-test: R17-177.audience
mcpLive('a token for the MCP resource alone passes the door of a tool call and no HTTP door', async (app) => {
    const api = await serve(app);
    try {
        const rpc = client(api.url);
        const mcpOnly = await token('c-1', ['customer'], `${BASE}/mcp`);
        // R17-177, R17-181: the tool call runs the door with the token /mcp accepted.
        const listed = await rpc('tools/call', { name: 'my-tickets', arguments: {} }, mcpOnly);
        assertEquals(listed.status, 200, listed.text);
        assertEquals(listed.body.result?.isError, false, listed.text);
        const opened = await rpc('tools/call', {
            name: 'open-ticket',
            arguments: { id: 't-aud', customer: 'c-1', text: 'Help' },
        }, mcpOnly);
        assertEquals(opened.body.result?.isError, false, opened.text);
        // The same token sent straight to an HTTP door is for another resource.
        const direct = await call(`${api.url}/support/my-tickets`, { headers: bearer(mcpOnly) });
        assertEquals(direct.status, 401, direct.text);
        assertEquals(direct.body.details?.errorCode, 'TOKEN_INVALID', direct.text);
        const write = await postJson(
            `${api.url}/support/open-ticket`,
            { id: 't-aud-2', customer: 'c-1', text: 'Hi' },
            bearer(mcpOnly),
        );
        assertEquals(write.status, 401, write.text);
        const listAud = await token('c-1', ['customer'], ['other', `${BASE}/mcp`]);
        assertEquals((await call(`${api.url}/support/my-tickets`, { headers: bearer(listAud) })).status, 401);
        const shop = await token('c-1', ['customer'], 'shop');
        assertEquals((await call(`${api.url}/support/my-tickets`, { headers: bearer(shop) })).status, 200);
    } finally {
        await api.stop();
    }
});

// blueprint-test: R17-183.same-call-once
mcpLive('the command of a keyed tool call stores the causation of the call', async (app) => {
    const api = await serve(app);
    try {
        const rpc = client(api.url);
        const shop = await token('c-1', ['customer'], 'shop');
        // R17-183: the command of a keyed call carries `mcp:<hash>`, a call without a key none.
        const keyed = await rpc('tools/call', {
            name: 'open-ticket',
            arguments: { id: 't-keyed', customer: 'c-1', text: 'Help', _idempotencyKey: 'k-cause' },
        }, shop);
        assertEquals(keyed.body.result?.isError, false, keyed.text);
        assertEquals(await openedCausations(app, 't-keyed'), [CAUSE]);
        const plain = await rpc('tools/call', {
            name: 'open-ticket',
            arguments: { id: 't-plain', customer: 'c-1', text: 'Help' },
        }, shop);
        assertEquals(plain.body.result?.isError, false, plain.text);
        assertEquals(await openedCausations(app, 't-plain'), [null]);
        const http = await postJson(
            `${api.url}/support/open-ticket`,
            { id: 't-http', customer: 'c-1', text: 'Hi' },
            bearer(shop),
        );
        assert(http.status < 300, http.text);
        assertEquals(await openedCausations(app, 't-http'), [null]);
    } finally {
        await api.stop();
    }
});

// blueprint-test: R17-84.security-counters
mcpLive('the origin refusal of /mcp is counted by the code its answer carries', async (app) => {
    const metrics: string[] = [];
    const otlp = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
        const body = await request.text();
        if (new URL(request.url).pathname === '/v1/metrics') metrics.push(body);
        return Response.json({});
    });
    const api = await serve(app, {
        OTEL_SDK_DISABLED: 'false',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(otlp.addr as Deno.NetAddr).port}`,
        OTEL_METRIC_EXPORT_INTERVAL: '300',
    });
    try {
        const shop = await token('c-1', ['customer'], 'shop');
        const refused = await postJson(
            `${api.url}/mcp`,
            { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
            { ...bearer(shop), origin: 'https://evil.example' },
        );
        assertEquals([refused.status, refused.body.details?.errorCode], [403, 'ORIGIN_REFUSED'], refused.text);
        const series = () => parseMetrics(metrics.join('\n')).series;
        const wanted = 'esdm_access_refused_total{code="ORIGIN_REFUSED",door="mcp"}';
        const end = Date.now() + 20_000;
        while (series()[wanted] !== 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
        assertEquals(series()[wanted], 1, JSON.stringify(series()));
    } finally {
        await api.stop();
        await otlp.shutdown();
    }
}, 'options: { mcp: true, telemetry: signals }\n');
