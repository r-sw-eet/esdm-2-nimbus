// The pdf format of the export (R17-118): the seat the export door and the job runner call. An app whose model asks
// for a pdf loads the renderer (pdfRender.ts), which takes the seat; without it the seat answers 501.

import { Exception } from '@nimbus-cqrs/core';
import type { Doc } from './rows.ts';

/** A template of `export-pdf` as the generator embeds it (keys of 0008 amendment section 5). */
export interface PdfLayout {
    readonly page?: { readonly size?: string; readonly orientation?: string };
    readonly locales: Readonly<Record<string, Readonly<Record<string, string>>>>;
    readonly table?: readonly Readonly<Record<string, unknown>>[];
    readonly fields?: readonly Readonly<Record<string, unknown>>[];
    readonly 'default-locale': string;
}

/** What a hole of the template reads besides `row`, `page` and `pages`. */
export interface PdfContext {
    /** The locale the door chose: `locale`, else the first `Accept-Language` the template has, else its default. */
    readonly locale: string;
    /** The query parameters as sent, a list where one was given more than once. */
    readonly params: Readonly<Record<string, string | string[]>>;
    readonly caller: { readonly subject: string | null; readonly tenant: string | null };
    /** The export time on the app clock, ISO 8601 UTC. */
    readonly now: string;
    readonly total: number;
}

/** Lays out and writes the PDF of the rows. */
export type PdfRenderer = (layout: PdfLayout, rows: AsyncIterable<Doc[]>, context: PdfContext) => Promise<Uint8Array>;

let renderer: PdfRenderer | null = null;

/** Puts the renderer in the seat; the module of the renderer calls it when it loads. */
export const usePdfRenderer = (next: PdfRenderer): void => {
    renderer = next;
};

/** The PDF of the rows, read chunk by chunk in the query's order; a row without values is an empty cell. */
export const renderPdf = (layout: PdfLayout, rows: AsyncIterable<Doc[]>, context: PdfContext): Promise<Uint8Array> =>
    renderer === null
        ? Promise.reject(
            new Exception('NOT_IMPLEMENTED', 'The pdf format is not built', { errorCode: 'NOT_IMPLEMENTED' }, 501),
        )
        : renderer(layout, rows, context);
