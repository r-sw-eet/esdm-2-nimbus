// The pdf format of the export (R17-118): the seat the export door and the job runner call. This module is a stub
// that answers 501 until the pdf renderer lands; its exported names and types are the contract both sides keep.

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

/** The PDF of the rows, read chunk by chunk in the query's order; a row without values is an empty cell. */
export const renderPdf = (
    _layout: PdfLayout,
    _rows: AsyncIterable<Doc[]>,
    _context: PdfContext,
): Promise<Uint8Array> =>
    Promise.reject(
        new Exception('NOT_IMPLEMENTED', 'The pdf format is not built yet', { errorCode: 'NOT_IMPLEMENTED' }, 501),
    );
