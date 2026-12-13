import { assertEquals } from '@std/assert';
import { live } from './live.ts';
import { CATALOG, SHOP } from './v04ReadsKit.ts';
import { modelApp } from './family.ts';
import { PLAIN } from './v04StoresKit.ts';

// `ops rebuild-index <read model>`: the custom field index of a read model fed again from personal_events (R15-42).

// blueprint-test: R15-42.rebuild-keeps-erasure
live('ops rebuild-index after an erasure does not bring the value back', {
    model: CATALOG,
    targets: ['nimbus-postgres'],
}, async (app) => {
    const got = await app.ask(`${SHOP}
await chain('a1/level', { value: 'high' });
await chain('a2/level', { value: 'high' });
await listed('a1', 'a', 'Anvil', 'red', 'gold', { customFields: { level: 'high' } });
await listed('a2', 'a', 'Axe', 'blue', 'silver', { customFields: { level: 'high' } });
await erase('a1/level');
await sql\`DELETE FROM cf_rows WHERE record = 'a1'\`;
await sql\`INSERT INTO cf_rows (record, field, text_value) VALUES ('ghost', 'level', 'high'), ('a1', 'level', 'high')\`;
const rebuilt = await ops('rebuild-index', 'rows');
const unknown = await ops('rebuild-index', 'nothing');
const index = (await sql\`SELECT record, field FROM cf_rows ORDER BY record\`).map((r) => r.record + '/' + r.field);
return { rebuilt: [rebuilt.code, rebuilt.answer], unknown: [unknown.code, unknown.answer.error], index };`);
    assertEquals(got, {
        rebuilt: [0, { rebuilt: 'rows', records: 2 }],
        unknown: [2, 'UNKNOWN_READ_MODEL'],
        index: ['a2/level'],
    });
});

// blueprint-test: R15-42.rebuild-keeps-erasure
Deno.test('an app without custom fields keeps its names.ts and ops.ts without rebuild-index', async () => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        const files = await modelApp(PLAIN, target);
        assertEquals(files.get('src/names.ts')!.includes('CUSTOM_INDEXES'), false);
        assertEquals(files.get('src/ops.ts')!.includes('rebuild-index'), false);
        const custom = await modelApp(CATALOG, target);
        assertEquals(custom.get('src/ops.ts')!.includes("'rebuild-index': opsRebuildIndex"), true);
    }
});
