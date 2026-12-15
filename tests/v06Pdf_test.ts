// The pdf format of the export (R17-118): the values in the locale's form against a vector computed with Python, the
// pages of the layout, what the generator writes, and the text a pdf of the example app holds.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import {
    type Measure,
    pageSize,
    type PdfHoles,
    type PdfTemplate,
    type PlannedPage,
    planPdf,
    valueText,
    wrap,
} from '../src/adapter/nimbus/runtime/pdfTemplate.ts';
import { pdfText } from '../scripts/conformanceBodies.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

interface Vector {
    values: { value: unknown; locale: string; text: string }[];
}

const VECTOR: Vector = JSON.parse(await Deno.readTextFile(new URL('./v06/pdf-values.json', import.meta.url)));

// blueprint-test: R17-118.pdf
Deno.test('each value prints in the form of its locale: short date, decimal mark, yes or no, null empty', () => {
    for (const { value, locale, text } of VECTOR.values) {
        assertEquals(valueText(value, locale), text, `${JSON.stringify(value)} in ${locale}`);
    }
});

/** Half the font size per character: enough for the layout, no font needed. */
const measure: Measure = (text, size) => [...text].length * size * 0.5;

const TEMPLATE: PdfTemplate = {
    page: { size: 'A4' },
    'default-locale': 'de',
    locales: {
        de: {
            title: 'Firmen',
            header: 'Stand {{ now }}, {{ total }} Firmen',
            footer: 'Seite {{ page }} von {{ pages }}',
        },
        en: {
            title: 'Companies',
            header: 'As of {{ now }}, {{ total }} companies',
            footer: 'Page {{ page }} of {{ pages }}',
            empty: 'No company matches the filter.',
        },
    },
    table: [
        { title: { de: 'Firma', en: 'Company' }, from: 'row.name', width: 3 },
        { title: { de: 'Seit', en: 'Since' }, from: 'row.listedOn', width: 1, align: 'right' },
    ],
};

const HOLES: PdfHoles = {
    now: (v) => v.exportTime,
    total: (v) => v.total,
    page: (v) => v.page,
    pages: (v) => v.pages,
    'row.name': (v) => v.row?.name ?? null,
    'row.listedOn': (v) => v.row?.listedOn ?? null,
    'row.broken': () => {
        throw new Error('a hole that throws is empty');
    },
};

async function* chunks(rows: Record<string, unknown>[], size = 1000) {
    for (let at = 0; at < rows.length; at += size) yield rows.slice(at, at + size);
}

const plan = (template: PdfTemplate, rows: Record<string, unknown>[], locale: string): Promise<PlannedPage[]> =>
    planPdf(
        template,
        chunks(rows, 7),
        {
            locale,
            params: {},
            caller: { subject: 'u-1', tenant: 't-1' },
            now: '2026-12-15T07:50:00.000Z',
            total: rows.length,
        },
        HOLES,
        measure,
    );

const textsOf = (page: PlannedPage): string[] => page.texts.map((t) => t.text);

// blueprint-test: R17-118.pdf
Deno.test('a long table repeats its column titles on each page, never splits a row, and numbers the pages', async () => {
    const long = 'a long name that wraps over several lines of its narrow column '.repeat(3).trim();
    const rows = Array.from({ length: 140 }, (_, i) => ({
        name: i % 9 === 0 ? `Firma ${i} ${long}` : `Firma ${i}`,
        listedOn: '2026-11-02',
    }));
    const pages = await plan(TEMPLATE, rows, 'de');
    assert(pages.length >= 3, `${pages.length} pages`);
    assertEquals(pageSize(TEMPLATE), [595.28, 841.89]);
    pages.forEach((page, i) => {
        const texts = textsOf(page);
        assertEquals(texts.filter((t) => t === 'Firma').length, 1, `column titles on page ${i + 1}`);
        assertEquals(texts.includes('Firmen'), i === 0, `the title only on the first page (${i + 1})`);
        assert(texts.includes('Stand 15.12.2026 07:50 UTC, 140 Firmen'), `header on page ${i + 1}`);
        assertEquals(texts.at(-1), `Seite ${i + 1} von ${pages.length}`);
        for (const text of page.texts) assert(text.y >= 36 && text.x >= 36 && text.x < page.width - 36, text.text);
    });
    // Every line of a row follows its first line on the same page.
    for (const [i, row] of rows.entries()) {
        const lines = wrap(row.name, ((595.28 - 72) * 3) / 4 - 6, 9, measure);
        const page = pages.find((p) => textsOf(p).includes(lines[0]));
        assert(page !== undefined, `row ${i}`);
        const at = textsOf(page).indexOf(lines[0]);
        assertEquals(textsOf(page).slice(at, at + lines.length), lines, `row ${i} is split`);
        if (i % 9 === 0) assert(lines.length > 2, `row ${i} wraps`);
    }
    const dates = pages.flatMap((page) => page.texts.filter((t) => t.text === '02.11.2026'));
    assertEquals(dates.length, 140);
    // Right aligned: every date ends at the same edge.
    const ends = new Set(dates.map((t) => Math.round((t.x + measure(t.text, t.size)) * 100)));
    assertEquals(ends.size, 1);
});

// blueprint-test: R17-118.pdf
Deno.test('the asked locale picks texts and titles; no rows prints `empty`; an unknown hole is empty', async () => {
    const one = await plan(TEMPLATE, [{ name: 'North Mill', listedOn: '2026-10-01' }], 'en');
    assertEquals(one.length, 1);
    assertEquals(textsOf(one[0]), [
        'Companies',
        'As of 12/15/2026 07:50 UTC, 1 companies',
        'Company',
        'Since',
        'North Mill',
        '10/1/2026',
        'Page 1 of 1',
    ]);
    const empty = await plan(TEMPLATE, [], 'en');
    assertEquals(textsOf(empty[0]), [
        'Companies',
        'As of 12/15/2026 07:50 UTC, 0 companies',
        'No company matches the filter.',
        'Page 1 of 1',
    ]);
    const broken = await plan(
        { ...TEMPLATE, table: [{ title: 'X', from: 'row.broken' }, { title: 'Y', from: 'row.unknown' }] },
        [{ name: 'n' }],
        'de',
    );
    assertEquals(textsOf(broken[0]).slice(2, 6), ['X', 'Y', '', '']);
});

// blueprint-test: R17-118.pdf
Deno.test('fields put each record on a page of its own, label beside value; landscape turns the page', async () => {
    const template: PdfTemplate = {
        page: { size: 'letter', orientation: 'landscape' },
        'default-locale': 'de',
        locales: { de: { title: 'Firma', footer: '{{ page }}/{{ pages }}' } },
        fields: [{ label: { de: 'Name' }, from: 'row.name' }, { label: 'Seit', from: 'row.listedOn' }],
    };
    assertEquals(pageSize(template), [792, 612]);
    const pages = await plan(template, [{ name: 'A', listedOn: '2026-01-05' }, { name: 'B', listedOn: null }], 'de');
    assertEquals(pages.map(textsOf), [
        ['Firma', 'Name', 'A', 'Seit', '05.01.2026', '1/2'],
        ['Name', 'B', 'Seit', '', '2/2'],
    ]);
});

const EXAMPLE = '0008-export-import';
const TARGETS = ['nimbus-eventsourcingdb', 'nimbus-postgres'];

/** The example generated for a target, with `export` changed by `edit`; the folder is removed again. */
const generated = async (target: string, edit = (text: string) => text): Promise<Map<string, string>> => {
    const app = await privateApp(EXAMPLE);
    try {
        const model = `${app}/model/directory.esdm.yaml`;
        await Deno.writeTextFile(model, edit(await Deno.readTextFile(model)));
        const out = await generateApp(app, target);
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(app, { recursive: true });
    }
};

privateTest(
    'a pdf export brings the renderer, the pinned library, the font with its licence and the holes',
    async () => {
        for (const target of TARGETS) {
            const files = await generated(target);
            const deno = files.get('deno.json')!;
            assertStringIncludes(deno, '"pdf-lib": "npm:pdf-lib@1.17.1"');
            assertStringIncludes(deno, '"@pdf-lib/fontkit": "npm:@pdf-lib/fontkit@1.1.1"');
            assertStringIncludes(files.get('src/main.ts')!, "import './shared/pdfRender.ts';");
            assertStringIncludes(files.get('src/http.ts')!, "import './shared/pdfRender.ts';");
            assertStringIncludes(files.get('src/pdfHoles.ts')!, "'row.listedOn': (v) => feel.path(v.row, 'listedOn'),");
            assertStringIncludes(files.get('src/pdfHoles.ts')!, "'now': (v) => v.exportTime,");
            assertStringIncludes(files.get('src/shared/pdfFont.ts')!, 'SIL Open Font License 1.1');
            assertStringIncludes(files.get('licenses/NotoSans-OFL.txt')!, 'SIL OPEN FONT LICENSE Version 1.1');
            assertStringIncludes(files.get('Dockerfile')!, 'COPY licenses/NotoSans-OFL.txt licenses/NotoSans-OFL.txt');
            assert(files.has('src/shared/pdfTemplate.ts') && files.has('src/shared/pdfRender.ts'), target);
            // The key of the holes is the template as src/exports.ts embeds it.
            const key = /\['(\{.*\})', \{/.exec(files.get('src/pdfHoles.ts')!)![1];
            assertStringIncludes(files.get('src/exports.ts')!, `pdf: ${key},`);
        }
    },
);

privateTest('an export without pdf has no renderer, no font and no pdf library', async () => {
    const files = await generated(
        'nimbus-eventsourcingdb',
        (text) =>
            text.replace('export: csv, json, pdf', 'export: csv, json').replace(
                /\n\s*esdm-extensions\.io\/export-pdf: [^\n]+/,
                '',
            ),
    );
    assert(files.has('src/shared/exportPdf.ts'));
    for (
        const path of [
            'src/shared/pdfRender.ts',
            'src/shared/pdfFont.ts',
            'src/pdfHoles.ts',
            'licenses/NotoSans-OFL.txt',
        ]
    ) {
        assert(!files.has(path), path);
    }
    assert(!files.get('deno.json')!.includes('pdf-lib'));
});

/** Renders the example's template in its generated app with the app's own import map; answers the pdf's text. */
const RENDER = `const [app, locale, count] = Deno.args;
const { renderPdf } = await import(app + '/src/shared/exportPdf.ts');
await import(app + '/src/shared/pdfRender.ts');
const { PDF_HOLES } = await import(app + '/src/pdfHoles.ts');
const layout = JSON.parse([...PDF_HOLES.keys()][0]);
const rows = [{ name: 'North Mill', city: 'Springfield', listedOn: '2026-10-01' }, { name: 'South Works', city: 'Ижевск', listedOn: '2026-10-02' }];
async function* chunks() { yield rows.slice(0, Number(count)); }
const bytes = await renderPdf(layout, chunks(), { locale, params: {}, caller: { subject: 'u', tenant: 't' }, now: '2026-12-15T07:50:00.000Z', total: Number(count) });
await Deno.stdout.write(bytes);
`;

const writeTree = async (dir: string, files: Map<string, string>): Promise<void> => {
    for (const [path, text] of files) {
        await Deno.mkdir(`${dir}/${path}`.replace(/\/[^/]+$/, ''), { recursive: true });
        await Deno.writeTextFile(`${dir}/${path}`, text);
    }
};

// blueprint-test: R17-118.pdf
privateTest(
    'the pdf of the example holds title, header, column titles and rows in the asked locale, or empty',
    async () => {
        const files = await generated('nimbus-eventsourcingdb');
        const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-pdf-' });
        try {
            await writeTree(dir, files);
            await Deno.writeTextFile(`${dir}/render.ts`, RENDER);
            const render = async (locale: string, count: number): Promise<string> => {
                const out = await new Deno.Command(Deno.execPath(), {
                    args: [
                        'run',
                        '-A',
                        '--quiet',
                        '--config',
                        `${dir}/deno.json`,
                        `${dir}/render.ts`,
                        dir,
                        locale,
                        String(count),
                    ],
                    stdout: 'piped',
                    stderr: 'piped',
                }).output();
                assert(out.success, new TextDecoder().decode(out.stderr));
                assertEquals(new TextDecoder().decode(out.stdout.slice(0, 5)), '%PDF-');
                return (await pdfText(out.stdout)) ?? '';
            };
            const en = await render('en', 2);
            for (
                const text of [
                    'Companies in the directory',
                    'As of 12/15/2026 07:50 UTC, 2 companies',
                    'Company',
                    'City',
                    'Listed since',
                    'North Mill',
                    'South Works',
                    'Ижевск',
                    '10/2/2026',
                    'Page 1 of 1',
                ]
            ) {
                assertStringIncludes(en, text);
            }
            const de = await render('de', 2);
            for (
                const text of [
                    'Firmen im Verzeichnis',
                    '2 Firmen',
                    'Firma',
                    'Gelistet seit',
                    'North Mill',
                    '02.10.2026',
                    'Seite 1 von 1',
                ]
            ) {
                assertStringIncludes(de, text);
            }
            assertStringIncludes(await render('en', 0), 'No company matches the filter.');
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    },
);
