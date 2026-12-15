// The import annotations of the 1004 bulk import amendment (R17-130, R17-138): the lints, the door beside the
// command's own, its client contract and catalog, and the store view of the write module.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { findingsOf, generateApp } from './v06Kit.ts';

const FIXTURES = new URL('./v06/lint/', import.meta.url).pathname;
const BASE = await Deno.readTextFile(FIXTURES + '1004-W1/model/stock.esdm.yaml');
const AUTH = await Deno.readTextFile(FIXTURES + '1004-W1/wiring/auth.yaml');
const HTTP = 'src/write/store/item/shell/http.ts';

/** Generates the fixture model with edits on both targets' shared emission (EventSourcingDB). */
const generated = async (model: string, target = 'nimbus-eventsourcingdb') => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-import-' });
    try {
        await Deno.mkdir(`${dir}/model`);
        await Deno.mkdir(`${dir}/wiring`);
        await Deno.writeTextFile(`${dir}/model/stock.esdm.yaml`, model);
        await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, AUTH);
        return await generateApp(dir, target);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const codesOf = (log: string[]): string[] =>
    findingsOf(log).map((line) => /^(?:error|warning) (\d{4}-[EW]\d+):/.exec(line)?.[1] ?? '').filter((c) =>
        c.startsWith('1004-')
    );

// blueprint-test: R17-130.import-annotations
Deno.test('the import lints raise E3 to E7, W1, W2 and E6 for a "," in a column name', async () => {
    for (const code of ['1004-E3', '1004-E4', '1004-E5', '1004-E6', '1004-E7', '1004-W1', '1004-W2']) {
        const out = await generateApp(FIXTURES + code, 'nimbus-eventsourcingdb');
        assert(codesOf(out.log).includes(code), `${code}: ${out.log.join('\n')}`);
        assertEquals(out.code, code.includes('-E') ? 1 : 0, code);
    }
    const comma = await generated(BASE.replace('column: Name', 'column: "Na,me"'));
    assertEquals(codesOf(comma.log), ['1004-E6', '1004-W1']);
    const prefix = await generated(BASE.replace('column: Name', 'column: cf.name'));
    assertEquals(codesOf(prefix.log), ['1004-E6', '1004-W1']);
    const keyed = await generated(
        BASE.replace(
            'esdm-extensions.io/import: each, all',
            'esdm-extensions.io/import: each, all, each\n' +
                '    esdm-extensions.io/import-key: code',
        ),
    );
    assertEquals(codesOf(keyed.log), ['1004-E3']);
    const keyOfClass = await generated(
        BASE.replace(
            'esdm-extensions.io/import: each, all',
            'esdm-extensions.io/import: each\n' +
                '    esdm-extensions.io/import-key: name',
        ).replace('required: [code, name]', 'required: [code]'),
    );
    assertEquals(codesOf(keyOfClass.log), ['1004-E5']);
});

// blueprint-test: R17-130.import-annotations
Deno.test('a command without import has no import door, and a model without one no import module', async () => {
    const plain = await generated(BASE.replace('    esdm-extensions.io/import: each, all\n', ''));
    assertEquals(plain.code, 0, plain.log.join('\n'));
    assertEquals(codesOf(plain.log), []);
    assert(!plain.files.get(HTTP)!.includes('/import'));
    assert(!plain.files.has('src/shared/importDoor.ts'));
    assert(!plain.files.get('src/write/decide.ts')!.includes('importStore'));
    assert(!plain.files.get('openapi.json')!.includes('add-item-import'));
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
        const out = await generated(BASE, target);
        assertEquals(out.code, 0, out.log.join('\n'));
        const http = out.files.get(HTTP)!;
        assertStringIncludes(http, "httpCommandRouter.post('/add-item/import'");
        assertStringIncludes(http, "name: 'add-item/import', path: 'store/add-item'");
        assertStringIncludes(http, 'modes: ["each","all"], key: null, columns: [{ name: \'Nr\', field: \'code\'');
        assertStringIncludes(out.files.get('src/write/decide.ts')!, "} from '../eventstore/importStore.ts';");
        for (
            const file of ['src/shared/importDoor.ts', 'src/eventstore/importRows.ts', 'src/eventstore/importStore.ts']
        ) {
            assert(out.files.has(file), file);
        }
        assertStringIncludes(out.files.get('src/main.ts')!, "await atBoot('import rows', prepareImportRows);");
    }
});

Deno.test('the client contract names the import operation, its body, parameters and answers; the catalog its columns', async () => {
    const out = await generated(BASE);
    const doc = JSON.parse(out.files.get('openapi.json')!);
    const op = doc.paths['/store/add-item/import'].post;
    assertEquals(op.operationId, 'add-item-import');
    assertEquals(Object.keys(op.requestBody.content), ['text/csv', 'application/json']);
    assertEquals(op.parameters.map((p: { name: string }) => p.name), ['mode', 'delimiter', 'Idempotency-Key']);
    assertEquals(op.parameters[2].required, true);
    assertEquals(Object.keys(op.responses), ['200', '400', '401', '403', '409', '413', '415', '429', '503']);
    assert(doc.components.schemas.ImportReport !== undefined);
    const catalog = out.files.get('src/dev/catalog.ts')!;
    assertStringIncludes(catalog, '"imports"');
    assertStringIncludes(catalog, '"Nr"');
});
