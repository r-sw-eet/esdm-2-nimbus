import { assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { zod } from '../src/adapter/nimbus/types.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { Field } from '../src/model/types.ts';
import { checkDrivers, runDriver } from './liveStores.ts';

// The write side stores only what its own readers decode: the command input and every written event are
// checked against the same event schema the subscriptions check stored events with (1002 section 15).

const postgres = Deno.env.get('ESDM_IT_POSTGRES_URL');
const mongo = Deno.env.get('ESDM_IT_MONGO_URL');
const esdbUrl = Deno.env.get('ESDM_IT_ESDB_URL');
const esdbToken = Deno.env.get('ESDM_IT_ESDB_TOKEN');

const PG_STORE = `import { ensureEventStoreSchema, setupEventStore } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
setupEventStore(Deno.env.get('POSTGRES_URL')!);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
`;
const ESDB_STORE = `import { connect } from './src/eventstore/store.ts';
connect();
`;

const SCENARIO = `import { create } from './src/write/decide.ts';
import { load } from './src/eventstore/store.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';
import { app } from './src/http.ts';
initCommandRouter();
(await import('./src/mongodb.ts')).initMongoDB();
await (await import('./src/mongodb.ts')).upgradeReadModels();
await (await import('./src/wiring.ts')).prepareSubscriptions();
const tag = crypto.randomUUID().slice(0, 8);
const row = (slug: string, branchCodes: unknown) => ({
    slug, name: 'Firma ' + slug, city: 'Altrup', district: 'ML', branchCodes, branchTitles: ['Mechanik'],
    description: 'Drehteile', lat: 51.3, lng: -12.33, listedOn: '2026-01-01',
});
const post = async (body: unknown) => {
    const response = await app.fetch(new Request('http://it/listing/list-company', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text); } catch (_e) { json = { raw: text }; }
    return { status: response.status, json };
};
const count = async (subject: string) => {
    let n = 0;
    for await (const _event of load(subject)) n++;
    return n;
};
const plain = await post(row('ok-' + tag, ['CT-1']));
const mixed = await post(row('odd-' + tag, ['CT-1', 7, true, null, 3.5, { x: 'y' }]));
// An event built past the command input: the write side itself must refuse to store it.
const subject = '/company/direct-' + tag;
let direct: Record<string, unknown> = {};
try {
    await create([{
        specversion: '1.0', id: crypto.randomUUID(), time: new Date().toISOString(), source: 'https://it.example',
        correlationid: crypto.randomUUID(), subject, type: 'directory.company.listed',
        data: { ...row('direct-' + tag, ['CT-1', 7]), id: 'direct-' + tag },
    } as never]);
    direct = { stored: true };
} catch (error) {
    const e = error as { name?: string; statusCode?: number; details?: Record<string, unknown> };
    direct = { name: e.name, status: e.statusCode, errorCode: e.details?.errorCode };
}
console.log(JSON.stringify({
    plain: plain.status,
    mixed: {
        status: mixed.status, error: mixed.json.error,
        paths: ((mixed.json.details as { issues?: { path: unknown[] }[] } | undefined)?.issues ?? []).map((i) => i.path.join('.')),
    },
    direct,
    directStored: await count(subject),
}));
Deno.exit(0);
`;

type Target = {
    name: string;
    env: Record<string, string> | null;
    files: () => Promise<Map<string, string>>;
    store: string;
};

const model = async () =>
    createModel(await loadDirectory(new URL('../examples/search/model', import.meta.url).pathname));

const TARGETS: Target[] = [
    {
        name: 'nimbus-postgres',
        env: postgres === undefined ? null : { POSTGRES_URL: postgres },
        files: async () => new NimbusPostgresAdapter().generate(await model(), { appName: 'it' }).files(),
        store: PG_STORE,
    },
    {
        name: 'nimbus-esdb',
        env: esdbUrl === undefined || esdbToken === undefined ? null : { ESDB_URL: esdbUrl, ESDB_API_TOKEN: esdbToken },
        files: async () => new NimbusEventSourcingDbAdapter().generate(await model(), { appName: 'it' }).files(),
        store: ESDB_STORE,
    },
];

const driverOf = (target: Target) =>
    SCENARIO.match(/^import .*\n/gm)!.join('') + target.store + SCENARIO.replace(/^import .*\n/gm, '');

Deno.test('the write-schema live-store drivers type-check against the generated apps', async () => {
    for (const target of TARGETS) await checkDrivers(await target.files(), { [target.name]: driverOf(target) });
});

for (const target of TARGETS) {
    Deno.test({
        name:
            `${target.name}: a command or event whose data breaks the event schema is refused with 400 and never stored`,
        ignore: target.env === null || mongo === undefined,
        fn: async () => {
            const { result } = await runDriver(await target.files(), driverOf(target), {
                ...target.env!,
                MONGO_URL: mongo!,
                MONGO_DB: 'esdm_it_write_schema',
            });
            assertEquals(result, {
                plain: 200,
                mixed: {
                    status: 400,
                    error: 'INVALID_INPUT',
                    paths: [1, 2, 3, 4, 5].map((i) => 'data.branchCodes.' + i),
                },
                direct: { name: 'INVALID_INPUT', status: 400, errorCode: 'SCHEMA_MISMATCH' },
                directStored: 0,
            });
        },
    });
}

Deno.test('array items and object properties carry their own schema; untyped ones stay open', () => {
    const field = (definition: Record<string, unknown>): Field =>
        new Field(
            'f',
            String(definition['type']),
            true,
            null,
            false,
            false,
            nestedOf(definition),
            elementOf(definition),
        );
    const nestedOf = (definition: Record<string, unknown>): Field[] =>
        Object.entries((definition['properties'] ?? {}) as Record<string, Record<string, unknown>>).map(([name, d]) =>
            new Field(name, String(d['type']), ((definition['required'] ?? []) as string[]).includes(name), null, false)
        );
    const elementOf = (definition: Record<string, unknown>): Field | null => {
        const items = definition['items'] as Record<string, unknown> | undefined;
        return items === undefined ? null : field(items);
    };
    assertEquals(zod(field({ type: 'array', items: { type: 'string' } })), 'z.array(z.string())');
    assertEquals(zod(field({ type: 'array' })), 'z.array(z.unknown())');
    assertEquals(
        zod(field({
            type: 'array',
            items: {
                type: 'object',
                properties: { at: { type: 'integer' }, note: { type: 'string' } },
                required: ['at'],
            },
        })),
        'z.array(z.looseObject({ at: z.number().int(), note: z.string().optional() }))',
    );
    assertEquals(zod(field({ type: 'object' })), 'z.record(z.string(), z.unknown())');
});
