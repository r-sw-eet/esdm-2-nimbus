// The pdf format of the export (0008 amendment section 5, R17-118): the renderer with its pinned library, the one
// embedded open font and the compiled holes of each template. Used by a model whose export door names `pdf`.

import { ANY, type FeelScope, readFeel } from '../../../feel/feel.ts';
import { CALLER } from '../../../model/callers.ts';
import type { Model } from '../../../model/types.ts';
import { searchConfig } from '../../../model/queryPlan.ts';
import { objectOf } from '../../../lint/accessRules.ts';
import { exportedQueries, exportFormats, holeSource, NOW_NAME, readPdfTemplate } from '../../../lint/v06/exports.ts';
import { splitHoles } from '../../../lint/v06/mailTemplate.ts';
import { compileFeel, type Scope } from '../feelTs.ts';
import type { Part05 } from '../parts.ts';
import { exported } from '../queryEmitter.ts';
import { q } from '../quote.ts';
import { createHash } from 'node:crypto';

/** The pinned pdf library and its font engine (both MIT); the SBOM lists them from deno.lock. */
export const PDF_PACKAGES: Readonly<Record<string, string>> = {
    'pdf-lib': 'npm:pdf-lib@1.17.1',
    '@pdf-lib/fontkit': 'npm:@pdf-lib/fontkit@1.1.1',
};

/** The one font of every pdf: Noto Sans Regular 2.015, unhinted, under the SIL Open Font License 1.1. */
export const PDF_FONT = 'NotoSans-Regular.ttf';
const FONT_LICENCE = 'NotoSans-OFL.txt';

const RENDER_PATH = 'src/shared/pdfRender.ts';
const TEMPLATE_PATH = 'src/shared/pdfTemplate.ts';
const FONT_PATH = 'src/shared/pdfFont.ts';
const HOLES_PATH = 'src/pdfHoles.ts';
const LICENCE_PATH = 'licenses/' + FONT_LICENCE;

/** The parsed template of each export door that names `pdf`, with the read model its cells read. */
const pdfDoors = (model: Model) =>
    exportedQueries(model).flatMap(({ query, readModel }) => {
        if (!exported(query) || !query.isList || readModel === null || searchConfig(readModel) !== null) return [];
        if (!exportFormats(query).includes('pdf')) return [];
        const read = readPdfTemplate(model, query);
        return 'template' in read ? [{ query, readModel, template: read.template }] : [];
    });

/** Whether the model has an export door with the format pdf and a template the generator could read. */
export const usesPdf = (model: Model): boolean => pdfDoors(model).length > 0;

const fontAsset = (name: string): Uint8Array => Deno.readFileSync(new URL('../runtime/fonts/' + name, import.meta.url));

/** The generated `src/shared/pdfFont.ts`: the font's bytes, so the app reads no file for it. */
export const pdfFontTs = (): string => {
    const bytes = fontAsset(PDF_FONT);
    let binary = '';
    for (let at = 0; at < bytes.length; at += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    }
    return [
        `// Noto Sans Regular 2.015 (SIL Open Font License 1.1, ${LICENCE_PATH}): the one font of every pdf export`,
        '// (R17-118); generated.',
        '',
        `const BASE64 = '${btoa(binary)}';`,
        '',
        'export const FONT: Uint8Array = Uint8Array.from(atob(BASE64), (char) => char.charCodeAt(0));',
        '',
    ].join('\n');
};

const ROOTS = ['params', 'caller', NOW_NAME, 'total', 'page', 'pages', 'row'];
const HOLE_SCOPE: Scope = (name) => ROOTS.includes(name) ? 'v.' + name : undefined;

/** The sources of a template, as written and as read: every hole of its texts (`now` the export time), every `from`. */
const sourcesOf = (template: Record<string, unknown>): [string, string][] => {
    const out: [string, string][] = [];
    for (const entry of Object.values((template.locales ?? {}) as Record<string, unknown>)) {
        for (const text of Object.values((entry ?? {}) as Record<string, unknown>)) {
            if (typeof text !== 'string') continue;
            for (const piece of splitHoles(text).pieces) {
                if ('source' in piece) out.push([piece.source, holeSource(piece.source)]);
            }
        }
    }
    for (const list of [template.table, template.fields]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
            const from = (item as Record<string, unknown> | null)?.from;
            if (typeof from === 'string') out.push([from.trim(), from.trim()]);
        }
    }
    return out;
};

/** The generated `src/pdfHoles.ts`: per template (by its JSON, as `src/exports.ts` embeds it) its compiled holes. */
export const pdfHolesTs = (model: Model): string => {
    const entries: string[] = [];
    for (const { readModel, template } of pdfDoors(model)) {
        const scope: FeelScope = {
            params: ANY,
            caller: CALLER,
            [NOW_NAME]: { is: 'string' },
            total: { is: 'number' },
            page: { is: 'number' },
            pages: { is: 'number' },
            row: objectOf(readModel.columns.fields),
        };
        const holes = new Map<string, string>();
        for (const [key, source] of sourcesOf(template)) {
            if (holes.has(key)) continue;
            const { node, errors } = readFeel(source, scope, 'value');
            if (node === null || errors.length > 0) continue;
            holes.set(key, compileFeel(node, HOLE_SCOPE));
        }
        entries.push(
            [
                `    [${q(JSON.stringify(template))}, {`,
                ...[...holes].map(([key, code]) => `        ${q(key)}: (v) => ${code},`),
                '    }],',
            ].join('\n'),
        );
    }
    const text = entries.join('\n');
    return [
        '// The holes of the pdf templates (R17-118), one compiled 0002 expression per source text; generated.',
        '',
        ...(text.includes('feel.') ? ["import * as feel from './shared/feel.ts';"] : []),
        "import type { PdfHoles } from './shared/pdfTemplate.ts';",
        '',
        'export const PDF_HOLES: ReadonlyMap<string, PdfHoles> = new Map<string, PdfHoles>([',
        text,
        ']);',
        '',
    ].join('\n');
};

const README = `## PDF exports

- \`format=pdf\` lays the rows out with the query's \`export-pdf\` template: the title on the first page, the header
  on each page, the table with its column titles repeated on each page (a row never splits across pages), or one
  record per page with \`fields\`; \`empty\` when no row matches; the footer with \`page\` and \`pages\`. \`locale\`, else
  the first \`Accept-Language\` the template has, else \`default-locale\`, picks the texts and the forms of dates,
  numbers and yes or no.
- Text is drawn as text with one embedded font, Noto Sans Regular 2.015 under the SIL Open Font License 1.1
  (\`${LICENCE_PATH}\`), so it can be searched and copied. The library is pdf-lib 1.17.1 with @pdf-lib/fontkit 1.1.1
  (MIT), listed in the SBOM.`;

export const exportPdfPart: Part05 = {
    release: '0.6',
    moduleNames: ['exports'],
    used: usesPdf,
    runtime: () => [
        ['pdfRender.ts', RENDER_PATH],
        ['pdfTemplate.ts', TEMPLATE_PATH],
    ],
    files: (model) => [
        [FONT_PATH, pdfFontTs()],
        [HOLES_PATH, pdfHolesTs(model)],
        [LICENCE_PATH, new TextDecoder().decode(fontAsset(FONT_LICENCE))],
    ],
    packages: () => ({ ...PDF_PACKAGES }),
    // The api answers a small pdf itself and the worker writes a large one, so both load the renderer.
    routes: () => ({ imports: ["import './shared/pdfRender.ts';"], beforeReady: [], afterReady: [] }),
    bootLines: () => ({ imports: ["import './shared/pdfRender.ts';"], lines: [] }),
    dockerCopies: () => [LICENCE_PATH],
    shippedFiles: () => [{
        path: FONT_PATH,
        name: 'Noto Sans Regular',
        version: '2.015',
        licence: 'OFL-1.1',
        sha256: createHash('sha256').update(fontAsset(PDF_FONT)).digest('hex'),
    }],
    moduleFiles: () => ({ exports: [RENDER_PATH, TEMPLATE_PATH, FONT_PATH, HOLES_PATH] }),
    readme: () => README,
};
