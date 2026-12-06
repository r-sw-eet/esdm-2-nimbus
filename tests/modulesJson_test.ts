import { assertEquals } from '@std/assert';
import denoJson from '../deno.json' with { type: 'json' };
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import type { RawDocument } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';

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

        assertEquals(denoJson.version, '0.3.0');
        assertEquals(json.generatorVersion, denoJson.version);
        assertEquals(json.blueprint, '0.3.0');
        assertEquals(Object.keys(json).slice(1, 4), ['generator', 'generatorVersion', 'blueprint']);
    });
}
