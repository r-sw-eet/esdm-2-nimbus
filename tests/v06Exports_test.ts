// The cells of the export (R17-116, R17-131) against a vector computed with Python, and what the generator writes
// for an exportable query (R17-114, R17-119, R17-120).

import { assert, assertEquals, assertStringIncludes, assertThrows } from '@std/assert';
import {
    cellOf,
    CellRefusal,
    type CellType,
    csvLine,
    type Delimiter,
    parseCsv,
    readCell,
} from '../src/adapter/nimbus/runtime/cells.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

interface Vector {
    cells: { value: unknown; type: CellType; cell: string; back: unknown }[];
    reads: { cell: string; type: CellType; value: unknown }[];
    refusals: { cell: string; type: CellType }[];
    lines: { cells: string[]; delimiter: Delimiter; line: string }[];
    parses: { text: string; delimiter: Delimiter; records: string[][] }[];
}

const VECTOR: Vector = JSON.parse(await Deno.readTextFile(new URL('./v06/cells.json', import.meta.url)));

// blueprint-test: R17-116.cells-vector
Deno.test('each value of the vector becomes its cell and reads back, both ways', () => {
    for (const { value, type, cell, back } of VECTOR.cells) {
        assertEquals(cellOf(value), cell, `cell of ${JSON.stringify(value)}`);
        assertEquals(readCell(cell, type), back, `${type} of ${JSON.stringify(cell)}`);
    }
    for (const { cell, type, value } of VECTOR.reads) assertEquals(readCell(cell, type), value, JSON.stringify(cell));
    for (const { cell, type } of VECTOR.refusals) {
        assertThrows(() => readCell(cell, type), CellRefusal, undefined, `${type} of ${JSON.stringify(cell)}`);
    }
    for (const { cells, delimiter, line } of VECTOR.lines) assertEquals(csvLine(cells, delimiter), line);
    for (const { text, delimiter, records } of VECTOR.parses) assertEquals(parseCsv(text, delimiter), records);
});

const EXAMPLE = '0008-export-import';

/** The example generated for a target; the folder is removed again. */
const generated = async (target: string): Promise<Map<string, string>> => {
    const app = await privateApp(EXAMPLE);
    try {
        const out = await generateApp(app, target);
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(app, { recursive: true });
    }
};

privateTest(
    'an exportable query gets its door, the job routes, the runner and the file store on both targets',
    async () => {
        for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
            const files = await generated(target);
            const exports = files.get('src/exports.ts') ?? '';
            assertStringIncludes(exports, "door: { name: 'find-companies/export', path: 'companies/find-companies'");
            assertStringIncludes(exports, '"name":"Telefon","field":"contactPhone"');
            // The example has no key ring, so its files are not sealed (R17-113).
            assert(!exports.includes('useJobKeys('));
            assertStringIncludes(files.get('src/http.ts')!, 'exportRoutes(app, EXPORTS);\njobRoutes(app);');
            assertStringIncludes(files.get('src/main.ts')!, "await atBoot('export jobs', prepareJobs);");
            assertStringIncludes(files.get('src/main.ts')!, '[startClockFollow(), startJobs()]');
            assert(files.has('src/eventstore/jobs.ts') && files.has('src/shared/cells.ts'), target);
            assertStringIncludes(files.get('src/eventstore/classes.ts')!, 'await forgetJobs(subject);');
            assertStringIncludes(files.get('compose.yaml')!, '- files-data:/app/files');
            assertStringIncludes(files.get('Dockerfile')!, '--allow-write=/app/files,');
            const query = [...files.entries()].find(([path]) => path.endsWith('findCompanies.query.ts'))![1];
            assertStringIncludes(
                query,
                'export const findCompaniesExport = async (raw: [string, string][], caller: RowCaller)',
            );
        }
    },
);

privateTest('the openapi document and the catalog name the export door and the job paths', async () => {
    const files = await generated('nimbus-eventsourcingdb');
    const doc = JSON.parse(files.get('openapi.json')!);
    const door = doc.paths['/companies/find-companies/export'].get;
    assertEquals(door.operationId, 'find-companies-export');
    assertEquals(door.parameters[0].schema.enum, ['csv', 'json', 'pdf']);
    assert(!door.parameters.some((p: { name: string }) => p.name === 'page' || p.name === 'pageSize'));
    assertEquals(Object.keys(door.responses).slice(0, 2), ['200', '202']);
    assert(doc.paths['/exports/{job}'] !== undefined && doc.paths['/exports/{job}/file'] !== undefined);
    assert(doc.components.schemas.ExportJob !== undefined);
    const catalog = [...files.entries()].find(([path]) => path.endsWith('catalog.ts'))?.[1] ?? '';
    assertStringIncludes(catalog, '"exports"');
});
