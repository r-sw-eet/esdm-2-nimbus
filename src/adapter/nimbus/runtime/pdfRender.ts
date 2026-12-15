// The pdf renderer of the export (R17-118): the planned pages drawn with the one embedded open font, every text as
// text so it can be extracted. Loading this module puts the renderer in the seat of exportPdf.ts.

import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb } from 'pdf-lib';
import { type PdfRenderer, usePdfRenderer } from './exportPdf.ts';
import { FONT } from './pdfFont.ts';
import { type Measure, type PdfHoles, planPdf } from './pdfTemplate.ts';
import { PDF_HOLES } from '../pdfHoles.ts';

const RULE = rgb(0.75, 0.75, 0.75);
const INK = rgb(0, 0, 0);

/** The renderer over the compiled holes of each template (keyed by the template's JSON) and the font's bytes. */
export const pdfRenderer =
    (holes: ReadonlyMap<string, PdfHoles>, font: Uint8Array): PdfRenderer => async (layout, rows, context) => {
        const doc = await PDFDocument.create();
        doc.registerFontkit(fontkit);
        // Whole, not subset: the subsetter of pdf-lib 1.17.1 draws wrong glyphs of this font (the text still extracts).
        const embedded = await doc.embedFont(font, { subset: false });
        const widths = new Map<string, number>();
        const measure: Measure = (text, size) => {
            let width = widths.get(text);
            if (width === undefined) {
                width = embedded.widthOfTextAtSize(text, 1);
                if (widths.size < 50_000) widths.set(text, width);
            }
            return width * size;
        };
        const pages = await planPdf(layout, rows, context, holes.get(JSON.stringify(layout)) ?? {}, measure);
        for (const planned of pages) {
            const page = doc.addPage([planned.width, planned.height]);
            for (const line of planned.lines) {
                page.drawLine({
                    start: { x: line.x1, y: line.y1 },
                    end: { x: line.x2, y: line.y2 },
                    thickness: 0.5,
                    color: RULE,
                });
            }
            for (const text of planned.texts) {
                if (text.text === '') continue;
                page.drawText(text.text, { x: text.x, y: text.y, size: text.size, font: embedded, color: INK });
            }
        }
        const at = new Date(context.now);
        doc.setCreationDate(at);
        doc.setModificationDate(at);
        doc.setProducer('esdm export');
        return await doc.save();
    };

usePdfRenderer(pdfRenderer(PDF_HOLES, FONT));
