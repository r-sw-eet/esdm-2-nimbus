// The agent MCP server (1007) at generation: the option switch, the tools against the client contract, a door of
// another part, and the lint codes 1007-E1, E2, W1, W2.

import { assert, assertEquals } from '@std/assert';
import { parseAll } from '@std/yaml';
import { type Part05, PARTS, setPartsOverride } from '../src/adapter/nimbus/parts.ts';
import { toolsOf } from '../src/adapter/nimbus/runtime/mcpTools.ts';
import { mcpLint } from '../src/lint/v06/mcp.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { RawDocument } from '../src/model/documentLoader.ts';
import { findingsOf, generateApp, privateApp, privateTest } from './v06Kit.ts';

const EXAMPLE = '1007-agent-mcp-server';
const LINT = new URL('./v06/lint/', import.meta.url).pathname;

/** The 1007 example generated with or without `mcp: true`. */
const example = async (mcp: boolean, target = 'nimbus-eventsourcingdb') => {
    const dir = await privateApp(EXAMPLE);
    try {
        if (!mcp) await Deno.writeTextFile(`${dir}/esdmgen.yaml`, '');
        const generated = await generateApp(dir, target);
        assertEquals(generated.code, 0, generated.log.join('\n'));
        return generated;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** The contexts the generated `src/mcpModel.ts` names. */
const contextsOf = (files: Map<string, string>): string[] =>
    [.../contexts: \[([^\]]*)\]/.exec(files.get('src/mcpModel.ts')!)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

const toolNames = (files: Map<string, string>): string[] =>
    toolsOf(JSON.parse(files.get('openapi.json')!), { contexts: contextsOf(files), descriptions: {} }).map((t) =>
        t.name
    );

// blueprint-test: R17-172.switch
privateTest('without mcp: true the app has no MCP module; with it /mcp and both metadata paths exist', async () => {
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
        const off = await example(false, target);
        assert(![...off.files.keys()].some((path) => /mcp/i.test(path)), target);
        assert(!off.files.get('src/http.ts')!.includes('mcpRoutes'), target);
        assert(!off.files.get('.env.example')!.includes('MCP_ALLOWED_ORIGINS'), target);
        const on = await example(true, target);
        assert(on.files.get('src/http.ts')!.includes('mcpRoutes(app, MCP_MODEL);'), target);
        const mcp = on.files.get('src/shared/mcp.ts')!;
        for (
            const path of [
                "'/mcp'",
                "'/.well-known/oauth-protected-resource/mcp'",
                "'/.well-known/oauth-protected-resource'",
            ]
        ) {
            assert(mcp.includes(path), `${target}: ${path}`);
        }
        assert(on.files.get('.env.example')!.includes('MCP_ALLOWED_ORIGINS'), target);
        assert(on.files.get('README.md')!.includes('## MCP server (1007)'), target);
        assert(JSON.parse(on.files.get('modules.json')!).modules.mcp.files.includes('src/shared/mcp.ts'), target);
    }
});

// blueprint-test: R17-179.names-equal-openapi
privateTest('the tool names are the operation ids of the command and query routes of openapi.json', async () => {
    const { files } = await example(true);
    const openapi = JSON.parse(files.get('openapi.json')!);
    const operations = Object.entries(openapi.paths as Record<string, Record<string, { operationId: string }>>)
        .filter(([path]) => /^\/(ordering|support)\/[^/{}]+$/.test(path))
        .flatMap(([, ops]) => Object.values(ops).map((op) => op.operationId))
        .filter((id) => id !== 'attach-receipt');
    assertEquals(toolNames(files), operations.sort());
    assertEquals(toolNames(files), ['cancel-order', 'my-orders', 'my-tickets', 'open-ticket', 'place-order']);
    const tools = toolsOf(openapi, { contexts: contextsOf(files), descriptions: {} });
    const place = tools.find((t) => t.name === 'place-order')!;
    assertEquals(place.description, 'ordering/place-order');
    assertEquals(Object.keys(place.inputSchema.properties as object), ['id', 'customer', 'items', '_idempotencyKey']);
    assertEquals(place.inputSchema.required, ['id', 'customer', 'items']);
    const orders = tools.find((t) => t.name === 'my-orders')!;
    assertEquals(Object.keys(orders.inputSchema.properties as object), ['status', 'page', 'pageSize']);
    assertEquals(orders.inputSchema.required, undefined);
    // The descriptions the model writes reach the generated model of the tools.
    assert(
        files.get('src/mcpModel.ts')!.includes("'ordering/place-order': 'A customer places an order for themselves.'"),
    );
});

// blueprint-test: R17-179.tool-set
privateTest(
    'a command door another part adds to a bounded context is a tool without a change of the MCP part',
    async () => {
        const extra: Part05 = {
            release: '0.6',
            moduleNames: [],
            used: () => true,
            openapi: (_model, doc) => {
                doc.paths['/support/escalate-ticket'] = {
                    post: {
                        operationId: 'escalate-ticket',
                        tags: ['support'],
                        requestBody: {
                            required: true,
                            content: {
                                'application/json': {
                                    schema: { type: 'object', properties: { id: { type: 'string' } } },
                                },
                            },
                        },
                        responses: {},
                    },
                };
                doc.paths['/notifications/later-door'] = {
                    post: { operationId: 'later-door', tags: ['notifications'] },
                };
            },
        };
        setPartsOverride([...PARTS, extra]);
        try {
            const { files } = await example(true);
            const names = toolNames(files);
            assert(names.includes('escalate-ticket'), names.join(' '));
            assert(!names.includes('later-door'), 'a door outside the contexts of R17-179 is no tool');
        } finally {
            setPartsOverride(null);
        }
    },
);

// blueprint-test: R17-185.lint-codes-mcp
privateTest('1007-E1, W1 and W2 are raised with mcp: true, none without it', async () => {
    for (const code of ['1007-E1', '1007-W1', '1007-W2']) {
        const on = await generateApp(LINT + code, 'nimbus-eventsourcingdb');
        assert(findingsOf(on.log).some((line) => line.includes(`${code}: `)), `${code}\n${on.log.join('\n')}`);
        assertEquals(on.code, code.includes('-E') ? 1 : 0, code);
        const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-mcp-' });
        try {
            await Deno.mkdir(`${dir}/model`);
            await Deno.mkdir(`${dir}/wiring`);
            await Deno.copyFile(`${LINT}${code}/model/shop.esdm.yaml`, `${dir}/model/shop.esdm.yaml`);
            await Deno.copyFile(`${LINT}${code}/wiring/auth.yaml`, `${dir}/wiring/auth.yaml`);
            const off = await generateApp(dir, 'nimbus-eventsourcingdb');
            assert(!findingsOf(off.log).some((line) => line.includes('1007-')), `${code} without mcp: true`);
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    }
    // The challenge door of the W1 fixture is no tool at run time either.
    const w1 = await generateApp(LINT + '1007-W1', 'nimbus-eventsourcingdb');
    assertEquals(toolNames(w1.files), ['list-orders-1']);
    // The 1007 example raises only W1, for its upload door.
    assertEquals(findingsOf((await example(true)).log).filter((l) => l.includes('1007-')), [
        'warning 1007-W1: ordering/attach-receipt: an upload command is HTTP only and no MCP tool',
    ]);
});

// blueprint-test: R17-185.lint-codes-mcp
Deno.test('1007-E2: a command property named _idempotencyKey, for a model that passes no name gate', async () => {
    // The generator's own name gate (R15-68) refuses the name before any lint; the lint still holds the rule.
    const text = (await Deno.readTextFile(`${LINT}1007-W1/model/shop.esdm.yaml`))
        .replace(
            'item: { type: string }\n    required: [id, item]\npublishes',
            'item: { type: string }\n        _idempotencyKey: { type: string }\n    required: [id, item]\npublishes',
        );
    const documents = (parseAll(text) as RawDocument[]).filter((d) => d !== null);
    const on = mcpLint.findings(createModel(documents, { mcp: true }));
    assertEquals(on.errors.filter((e) => e.startsWith('1007-E2: ')).length, 1, on.errors.join('\n'));
    assertEquals(mcpLint.findings(createModel(documents, {})), { errors: [], warnings: [] });
});
