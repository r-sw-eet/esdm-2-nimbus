import { assertEquals } from '@std/assert';
import { live, type Options } from './live.ts';
import { CATALOG, SHOP } from './v04ReadsKit.ts';

// The read side of 0.4 on real stores: row rules, personal values joined from their chains, the custom field index
// fed from the chains, its rebuild, and the select order.

const SHOP_APP: Options = { model: CATALOG, targets: ['nimbus-postgres'] };

// blueprint-test: R15-15.row-rule-counts
live('a row rule counts only the caller rows in totals, pages and facets', SHOP_APP, async (app) => {
    const answer = await app.ask(`${SHOP}
await listed('a1', 'a', 'Anvil', 'red', 'gold');
await listed('a2', 'a', 'Axe', 'blue', 'silver');
await listed('b1', 'b', 'Bolt', 'red', 'gold');
await listed('b2', 'b', 'Brush', 'red', 'bronze');
await listed('b3', 'b', 'Bucket', 'green', 'gold');
const list = await findItems('a');
const searched = await findItems('a', [['q', 'bucket']]);
const page = await findItems('b', [['pageSize', '1'], ['page', '2'], ['sort', 'name']]);
const rows = await listRows('a');
return {
    list: [list.total, ids(list).sort(), list.facets.color],
    searched: [searched.total, ids(searched)],
    page: [page.total, ids(page)],
    rows: [rows.total, ids(rows).sort()],
    nobody: [(await findItems(null)).total, (await listRows(null)).total],
};`);
    assertEquals(answer, {
        list: [2, ['a1', 'a2'], [{ value: 'blue', count: 1 }, { value: 'red', count: 1 }]],
        searched: [0, []],
        page: [3, ['b2']],
        rows: [2, ['a1', 'a2']],
        nobody: [0, 0],
    });
});

// blueprint-test: R15-32.join-newest
live(
    'a read joins the newest personal value of the chain, and nothing of an erased or forgotten one',
    SHOP_APP,
    async (app) => {
        const answer = await app.ask(`${SHOP}
await listed('a1', 'a', 'Anvil', 'red', 'gold');
await listed('a2', 'a', 'Axe', 'blue', 'silver');
await chain('a1', { contact: 'old@example.org' }, { contact: 'new@example.org' });
await chain('a2', { contact: 'axe@example.org' });
await chain('a1/level', { value: 'low' }, { value: 'high' });
const contacts = async () => Object.fromEntries((await listRows('a')).items.map((r) => [r.id, [r.contact, r.customFields]]));
const first = await contacts();
const searched = (await findItems('a', [['q', 'anvil']])).items.map((r) => r.contact);
await erase('a1');
await erase('a1/level');
const erased = await contacts();
await forget('a2');
const forgotten = await contacts();
return { first, searched, erased, forgotten };`);
        assertEquals(answer, {
            first: { a1: ['new@example.org', { level: 'high' }], a2: ['axe@example.org', {}] },
            searched: ['new@example.org'],
            erased: { a1: [null, {}], a2: ['axe@example.org', {}] },
            forgotten: { a1: [null, {}], a2: [null, {}] },
        });
    },
);

const DEFINITIONS = `define([
    { name: 'level', type: 'select', options: [{ value: 'low' }, { value: 'mid' }, { value: 'high' }], facet: true },
    { name: 'score', type: 'integer' },
    { name: 'since', type: 'date' },
    { name: 'note', type: 'text', search: 2 },
    { name: 'tags', type: 'multi-select', options: [{ value: 'x' }, { value: 'y' }] },
    { name: 'hidden', type: 'text', filter: false, sort: false },
]);`;

// blueprint-test: R15-40.index-fed-from-chains
live('the custom field index holds the newest chain values, and the cf parameters read it', SHOP_APP, async (app) => {
    const answer = await app.ask(`${SHOP}
${DEFINITIONS}
await chain('a1/level', { value: 'low' }, { value: 'high' });
await chain('a1/score', { value: 3 }, { value: 7 });
await chain('a1/since', { value: '2026-03-01' });
await chain('a1/tags', { value: ['x'] });
await chain('a1/note', { value: 'Forged in Lüdenbracht' });
await chain('a2/level', { value: 'mid' });
await chain('a2/score', { value: 4 });
await chain('b1/level', { value: 'high' });
// The event's own copy is never read: only the chains feed the index.
await listed('a1', 'a', 'Anvil', 'red', 'gold', { customFields: { level: 'from-the-event' } });
await listed('a2', 'a', 'Axe', 'blue', 'silver');
await listed('a3', 'a', 'Awl', 'blue', 'bronze');
await listed('b1', 'b', 'Bolt', 'red', 'gold');
const index = (await sql\`SELECT record, field, text_value, number_value, date_value, bool_value, list_value
    FROM cf_rows ORDER BY record, field\`).map((r) => [r.record, r.field, r.text_value, r.number_value,
    r.date_value?.toISOString() ?? null, r.list_value]);
const rowsOf = async (params) => ids(await listRows('a', params)).sort();
return {
    index,
    same: JSON.stringify(index) === JSON.stringify((await sql\`SELECT record, field, text_value, number_value,
        date_value, bool_value, list_value FROM cf_items ORDER BY record, field\`).map((r) => [r.record, r.field,
        r.text_value, r.number_value, r.date_value?.toISOString() ?? null, r.list_value])),
    equals: await rowsOf([['cf.level', 'high']]),
    oneOf: await rowsOf([['cf.level', 'high'], ['cf.level', 'mid']]),
    range: await rowsOf([['cf.score.from', '4'], ['cf.score.to', '7']]),
    after: await rowsOf([['cf.since.from', '2026-02-01']]),
    contains: await rowsOf([['cf.note.contains', 'forged']]),
    anyOf: await rowsOf([['cf.tags', 'x']]),
    searched: ids(await findItems('a', [['q', 'luedenbracht']])),
    facets: (await findItems('a')).facets,
    unknown: await refusal(() => listRows('a', [['cf.nope', '1']])),
    closed: await refusal(() => listRows('a', [['cf.hidden', 'z']])),
    closedSort: await refusal(() => listRows('a', [['sort', 'cf.hidden']])),
    otherTenant: await refusal(() => listRows('b', [['cf.level', 'high']])),
    badValue: await refusal(() => listRows('a', [['cf.score', 'many']])),
};`);
    assertEquals(answer, {
        index: [
            ['a1', 'level', 'high', null, null, null],
            ['a1', 'note', 'Forged in Lüdenbracht', null, null, null],
            ['a1', 'score', null, 7, null, null],
            ['a1', 'since', '2026-03-01', null, '2026-03-01T00:00:00.000Z', null],
            ['a1', 'tags', null, null, null, ['x']],
            ['a2', 'level', 'mid', null, null, null],
            ['a2', 'score', null, 4, null, null],
            ['b1', 'level', 'high', null, null, null],
        ],
        same: true,
        equals: ['a1'],
        oneOf: ['a1', 'a2'],
        range: ['a1', 'a2'],
        after: ['a1'],
        contains: ['a1'],
        anyOf: ['a1'],
        searched: ['a1'],
        facets: {
            color: [{ value: 'blue', count: 2 }, { value: 'red', count: 1 }],
            'cf.level': [
                { value: 'high', count: 1 },
                { value: 'mid', count: 1 },
            ],
        },
        unknown: 'INVALID_PARAMETER',
        closed: 'INVALID_PARAMETER',
        closedSort: 'INVALID_PARAMETER',
        otherTenant: 'INVALID_PARAMETER',
        badValue: 'INVALID_PARAMETER',
    });
});

// blueprint-test: R15-42.rebuild-keeps-erasure
live('a rebuild of the index after an erasure does not bring the value back', SHOP_APP, async (app) => {
    const answer = await app.ask(`${SHOP}
${DEFINITIONS}
const { rebuildRowsIndex } = await import('./src/read/catalog/rows/projections/rows.customIndex.ts');
await chain('a1/level', { value: 'high' });
await chain('a2/level', { value: 'high' });
await listed('a1', 'a', 'Anvil', 'red', 'gold', { customFields: { level: 'high' } });
await listed('a2', 'a', 'Axe', 'blue', 'silver', { customFields: { level: 'high' } });
const before = ids(await listRows('a', [['cf.level', 'high']])).sort();
await erase('a1/level');
await sql\`DELETE FROM cf_rows WHERE record = 'a1'\`;
await sql\`INSERT INTO cf_rows (record, field, text_value) VALUES ('ghost', 'level', 'high')\`;
const rebuilt = await rebuildRowsIndex();
const afterRebuild = ids(await listRows('a', [['cf.level', 'high']])).sort();
// Replaying the event that carried the value feeds from the chain, which is gone.
await listed('a1', 'a', 'Anvil', 'red', 'gold', { customFields: { level: 'high' } });
const afterReplay = ids(await listRows('a', [['cf.level', 'high']])).sort();
const index = (await sql\`SELECT record, field FROM cf_rows ORDER BY record\`).map((r) => r.record + '/' + r.field);
return { before, rebuilt, afterRebuild, afterReplay, index };`);
    assertEquals(answer, {
        before: ['a1', 'a2'],
        rebuilt: 2,
        afterRebuild: ['a2'],
        afterReplay: ['a2'],
        index: ['a2/level'],
    });
});

// blueprint-test: R15-44.select-order
live('a select sorts by its option order, a row without a value last both ways', SHOP_APP, async (app) => {
    const answer = await app.ask(`${SHOP}
${DEFINITIONS}
await listed('a1', 'a', 'Anvil', 'red', 'bronze');
await listed('a2', 'a', 'Axe', 'blue', 'gold');
await listed('a3', 'a', 'Awl', 'blue', 'tin');
await listed('a4', 'a', 'Adze', 'blue', 'silver');
await chain('a1/level', { value: 'mid' });
await chain('a2/level', { value: 'high' });
await chain('a4/level', { value: 'low' });
await listed('a1', 'a', 'Anvil', 'red', 'bronze', { customFields: {} });
await listed('a2', 'a', 'Axe', 'blue', 'gold', { customFields: {} });
await listed('a4', 'a', 'Adze', 'blue', 'silver', { customFields: {} });
const order = async (find, sort, more = []) => ids(await find('a', [['sort', sort], ...more]));
return {
    rows: [await order(listRows, 'tier'), await order(listRows, '-tier')],
    items: [await order(findItems, 'tier'), await order(findItems, '-tier')],
    custom: [await order(listRows, 'cf.level'), await order(listRows, '-cf.level')],
    customSearch: [await order(findItems, 'cf.level'), await order(findItems, '-cf.level')],
    paged: await order(listRows, 'cf.level', [['pageSize', '2'], ['page', '2']]),
};`);
    assertEquals(answer, {
        rows: [['a2', 'a4', 'a1', 'a3'], ['a1', 'a4', 'a2', 'a3']],
        items: [['a2', 'a4', 'a1', 'a3'], ['a1', 'a4', 'a2', 'a3']],
        custom: [['a4', 'a1', 'a2', 'a3'], ['a2', 'a1', 'a4', 'a3']],
        customSearch: [['a4', 'a1', 'a2', 'a3'], ['a2', 'a1', 'a4', 'a3']],
        paged: ['a2', 'a3'],
    });
});
