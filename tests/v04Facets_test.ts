// Facet counts of custom fields (0003 section 8, R15-81): `facets=cf.<name>` on a list over a read model with custom
// fields counts the named facet fields under the row rule, with the counting rules of 0009 section 5.

import { assertEquals } from '@std/assert';
import { modelApp } from './family.ts';
import { BOTH, live, type Options } from './live.ts';
import { freshDatabase } from './stores.ts';
import { CATALOG, SHOP } from './v04ReadsKit.ts';

const options: Record<string, Options> = {};
for (const target of BOTH) {
    options[target] = {
        model: CATALOG,
        targets: [target],
        events: false,
        // On the EventSourcingDB target the custom values live in PostgreSQL.
        env: target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {},
    };
}

// Both tenants define the same fields, so only the row rule keeps one tenant's records out of the other's counts.
const RECORDS = `${SHOP}
useCustomFieldDefinitions(async () => [
    { name: 'level', type: 'select', options: [{ value: 'low' }, { value: 'mid' }, { value: 'high' }], facet: true },
    { name: 'vip', type: 'boolean', facet: true },
    { name: 'tags', type: 'multi-select', options: [{ value: 'x' }, { value: 'y' }], facet: true },
    { name: 'note', type: 'text', facet: false },
    { name: 'plate', type: 'text' },
]);
await chain('a1/level', { value: 'low' }, { value: 'high' });
await chain('a1/vip', { value: true });
await chain('a1/tags', { value: ['x', 'y'] });
await chain('a2/level', { value: 'high' });
await chain('a2/vip', { value: false });
await chain('a2/tags', { value: ['x'] });
await chain('a3/level', { value: 'mid' });
await chain('a3/vip', { value: true });
await chain('b1/level', { value: 'high' });
await chain('b1/vip', { value: true });
await listed('a1', 'a', 'Anvil', 'red', 'gold');
await listed('a2', 'a', 'Axe', 'blue', 'silver');
await listed('a3', 'a', 'Awl', 'blue', 'bronze');
await listed('a4', 'a', 'Adze', 'green', 'gold');
await listed('b1', 'b', 'Bolt', 'red', 'gold');
const said = async (run) => {
    try {
        await run();
        return 'answered';
    } catch (error) {
        return [error.details?.errorCode ?? String(error), error.details?.parameter, error.message];
    }
};
`;

for (const target of BOTH) {
    // blueprint-test: R15-81.list-counts
    live(
        'facets=cf.<name> on a plain list counts the named fields over all pages, under the row rule',
        options[target],
        async (app) => {
            const answer = await app.ask(`${RECORDS}
const asked = await listRows('a', [['facets', 'cf.level,cf.vip'], ['facets', 'cf.tags'], ['pageSize', '1']]);
const filtered = await listRows('a', [['facets', 'cf.level'], ['facets', 'cf.vip'], ['cf.level', 'high']]);
return {
    asked: [asked.total, asked.items.length, asked.facets],
    filtered: [ids(filtered).sort(), filtered.facets],
    otherTenant: (await listRows('b', [['facets', 'cf.level']])).facets,
    none: 'facets' in (await listRows('a')),
    nothingNamed: (await listRows('a', [['facets', '']])).facets,
};`);
            assertEquals(answer, {
                asked: [4, 1, {
                    'cf.level': [{ value: 'high', count: 2 }, { value: 'mid', count: 1 }],
                    'cf.vip': [{ value: 'true', count: 2 }, { value: 'false', count: 1 }],
                    'cf.tags': [{ value: 'x', count: 2 }, { value: 'y', count: 1 }],
                }],
                // A facet ignores its own filter; the other facets count under it.
                filtered: [['a1', 'a2'], {
                    'cf.level': [{ value: 'high', count: 2 }, { value: 'mid', count: 1 }],
                    'cf.vip': [{ value: 'false', count: 1 }, { value: 'true', count: 1 }],
                }],
                otherTenant: { 'cf.level': [{ value: 'high', count: 1 }] },
                none: false,
                nothingNamed: {},
            });
        },
    );

    // blueprint-test: R15-81.search-counts
    live(
        'facets=cf.<name> on a search index counts beside the model facets, under q and the row rule',
        options[target],
        async (app) => {
            const answer = await app.ask(`${RECORDS}
const found = await findItems('a', [['facets', 'cf.vip'], ['q', 'anvil axe awl']]);
const words = await findItems('a', [['facets', 'cf.vip'], ['q', 'awl']]);
return { found: [found.total, found.facets], words: [ids(words), words.facets['cf.vip']] };`);
            assertEquals(answer, {
                found: [0, {
                    color: [],
                    'cf.level': [],
                    'cf.vip': [],
                    'cf.tags': [],
                }],
                words: [['a3'], [{ value: 'true', count: 1 }]],
            });
        },
    );

    // blueprint-test: R15-81.refused
    live('a facet request on an unknown or closed custom field is refused', options[target], async (app) => {
        const answer = await app.ask(`${RECORDS}
useCustomFieldDefinitions(async (tenant) => tenant === 'a'
    ? [{ name: 'level', type: 'select', options: [{ value: 'high' }], facet: true }, { name: 'note', type: 'text', facet: false },
        { name: 'plate', type: 'text' }]
    : []);
return {
    unknown: await said(() => listRows('a', [['facets', 'cf.nope']])),
    closed: await said(() => listRows('a', [['facets', 'cf.level,cf.note']])),
    unset: await said(() => findItems('a', [['facets', 'cf.plate']])),
    model: await said(() => findItems('a', [['facets', 'color']])),
    otherTenant: await said(() => listRows('b', [['facets', 'cf.level']])),
};`);
        assertEquals(answer, {
            unknown: ['INVALID_PARAMETER', 'facets', 'facets: cf.nope is not a custom field of list-rows'],
            closed: ['INVALID_PARAMETER', 'facets', 'facets: the custom field note is not a facet'],
            unset: ['INVALID_PARAMETER', 'facets', 'facets: the custom field plate is not a facet'],
            model: ['INVALID_PARAMETER', 'facets', 'facets: color is not a custom field of find-items'],
            otherTenant: ['INVALID_PARAMETER', 'facets', 'facets: cf.level is not a custom field of list-rows'],
        });
    });
}

// blueprint-test: R15-81.openapi-facets
Deno.test('the client contract lists facets on a plain list over custom fields', async () => {
    const doc = JSON.parse((await modelApp(CATALOG, 'nimbus-postgres')).get('openapi.json')!);
    const [path] = Object.keys(doc.paths).filter((p) => p.endsWith('/list-rows'));
    const ref: string = doc.paths[path].get.responses['200'].content['application/json'].schema.$ref;
    assertEquals(doc.components.schemas[ref.split('/').pop()!].properties.facets, { type: 'object' });
});
