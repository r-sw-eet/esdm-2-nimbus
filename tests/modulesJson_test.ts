import { assert, assertEquals } from '@std/assert';
import denoJson from '../deno.json' with { type: 'json' };
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import type { RawDocument } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { v04App } from './v04DoorsKit.ts';
import { exampleApp, generateApp } from './v06Kit.ts';
import { FUNCTIONS_06, MODULES_06 } from '../src/adapter/nimbus/modulesJson.ts';
import { BLUEPRINT_VERSION } from '../src/version.ts';

const documents: RawDocument[] = [
    { kind: 'domain', name: 'todo' },
    { kind: 'bounded-context', name: 'tasks' },
    {
        kind: 'aggregate',
        name: 'task',
        scope: { boundedContext: 'tasks' },
        identifiedBy: { field: 'task-id' },
        state: {
            type: 'object',
            properties: { 'task-id': { type: 'string' }, title: { type: 'string' } },
            required: ['task-id', 'title'],
        },
    },
    {
        kind: 'command',
        name: 'add-task',
        scope: { boundedContext: 'tasks', aggregate: 'task' },
        data: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        publishes: ['task-added'],
    },
    {
        kind: 'event',
        name: 'task-added',
        scope: { boundedContext: 'tasks', aggregate: 'task' },
        data: {
            type: 'object',
            properties: { 'task-id': { type: 'string' }, title: { type: 'string' } },
            required: ['task-id', 'title'],
        },
    },
];

const TARGETS = [
    { name: 'nimbus-eventsourcingdb', adapter: () => new NimbusEventSourcingDbAdapter() },
    { name: 'nimbus-postgres', adapter: () => new NimbusPostgresAdapter() },
];

for (const target of TARGETS) {
    Deno.test(`R6-5.modules-json-names-versions: ${target.name} names its generator and blueprint version`, () => {
        const text = target.adapter().generate(createModel(documents), { appName: 'todo' }).files().get(
            'modules.json',
        )!;
        const json = JSON.parse(text);

        assertEquals(denoJson.version, '0.6.0');
        assertEquals(json.generatorVersion, denoJson.version);
        assertEquals(json.blueprint, '0.6.0');
        assertEquals(Object.keys(json).slice(1, 4), ['generator', 'generatorVersion', 'blueprint']);
    });
}

const NEW_MODULES = ['access', 'auth', 'customFields', 'files', 'openapi', 'personal', 'secrets'];

/** Every function a module lists is exported by one of its files. */
const exported = (files: Map<string, string>, module: { files: string[]; functions: Record<string, string> }) =>
    Object.values(module.functions).filter((symbol) =>
        !module.files.some((file) =>
            new RegExp(`export (const|async function|function) ${symbol}\\b`).test(files.get(file) ?? '')
        )
    );

// blueprint-test: R15-55.modules-json
Deno.test('R15-55.modules-json: modules.json names the blueprint and keeps the modules of 0.4', async () => {
    for (const target of TARGETS) {
        const json = JSON.parse(
            target.adapter().generate(createModel(documents), { appName: 'todo' }).files().get('modules.json')!,
        );
        assertEquals(json.blueprint, BLUEPRINT_VERSION);
        for (const id of NEW_MODULES) assert(id in json.modules, `${target.name} lists ${id}`);
        // A model without 0.4 has their files only where 0.4 has none to add: the contract.
        assertEquals(NEW_MODULES.filter((id) => json.modules[id].files.length > 0), ['openapi']);
        assertEquals(json.modules.openapi.files, ['openapi.json', 'src/openapi.ts']);
    }
    const apps: [string, string[]][] = [
        ['v04-actors', ['access', 'auth', 'openapi']],
        ['v04-sign-in', ['auth', 'openapi', 'personal']],
        ['v04-uploads', ['files', 'openapi']],
    ];
    for (const [example, held] of apps) {
        const files = await v04App(example, 'nimbus-postgres');
        const json = JSON.parse(files.get('modules.json')!);
        for (const id of held) {
            const module = json.modules[id];
            assert(module.files.length > 0, `${example} has files for ${id}`);
            assert(id === 'openapi' || Object.keys(module.functions).length > 0, `${example} lists functions of ${id}`);
            assertEquals(exported(files, module), [], `${example}: every function of ${id} is exported`);
        }
    }
});

/** The modules of 0.6 each example uses; every other id of M35 to M51 is listed empty. */
const USED_06: Record<string, string[]> = {
    '0008-export-import': ['jobs', 'cells', 'exports', 'imports'],
    '0011-host-platforms': ['hostAuth'],
    '0013-recurring-jobs': ['schedule'],
    '0014-mail-content': ['mailTemplate'],
    '0015-outbound-webhooks': ['webhooks'],
    '0016-live-app-events': ['stream'],
    '0018-model-versioning': ['versions'],
    '0019-personal-data-export': ['jobs', 'personalExport'],
    '0020-notifications': ['notifications', 'webPush', 'chatTargets', 'stream', 'hostAuth'],
    '1005-custom-code': ['customStubs'],
    '1006-runtime-telemetry': ['telemetry'],
    '1007-agent-mcp-server': ['mcp'],
};

// blueprint-test: R17-2.modules-json
Deno.test(
    'R17-2.modules-json: each 0.6 module an example uses lists its files and functions, empty where unused',
    async () => {
        const listed: Record<string, Set<string>> = {};
        for (const [example, used] of Object.entries(USED_06)) {
            const app = await exampleApp(example);
            try {
                for (const target of TARGETS) {
                    const out = await generateApp(app, target.name);
                    assertEquals(out.code, 0, `${example} ${target.name}: ${out.log.join('\n')}`);
                    const json = JSON.parse(out.files.get('modules.json')!);
                    assertEquals(json.blueprint, '0.6.0');
                    assertEquals(json.generatorVersion, '0.6.0');
                    for (const id of MODULES_06) {
                        const module = json.modules[id];
                        if (!used.includes(id)) {
                            assertEquals(module, { files: [], functions: {} }, `${example} ${target.name}: ${id}`);
                            continue;
                        }
                        assert(module.files.length > 0, `${example} ${target.name}: ${id} lists no file`);
                        for (const file of module.files) {
                            assert(out.files.has(file), `${example} ${target.name}: ${id} lists ${file}, not written`);
                        }
                        assert(Object.keys(module.functions).length > 0, `${example} ${target.name}: ${id} functions`);
                        for (const name of Object.keys(module.functions)) (listed[id] ??= new Set()).add(name);
                    }
                }
            } finally {
                await Deno.remove(app, { recursive: true });
            }
        }
        // Every function the module map names is emitted by some example.
        for (const [id, functions] of Object.entries(FUNCTIONS_06)) {
            assertEquals(functions.filter((name) => !listed[id]?.has(name)), [], id);
        }
    },
);
