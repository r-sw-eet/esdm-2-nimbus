import { assert, assertEquals } from '@std/assert';
import denoJson from '../deno.json' with { type: 'json' };
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import type { RawDocument } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { v04App } from './v04DoorsKit.ts';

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

        assertEquals(denoJson.version, '0.5.0');
        assertEquals(json.generatorVersion, denoJson.version);
        assertEquals(json.blueprint, '0.5.0');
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
Deno.test('R15-55.modules-json: modules.json names blueprint 0.5.0 and keeps the modules of 0.4', async () => {
    for (const target of TARGETS) {
        const json = JSON.parse(
            target.adapter().generate(createModel(documents), { appName: 'todo' }).files().get('modules.json')!,
        );
        assertEquals(json.blueprint, '0.5.0');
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
