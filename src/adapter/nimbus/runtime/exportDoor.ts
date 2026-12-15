// The export door of a list query (R17-114 to R17-117, R17-119, R17-120): the same parameters, row rule and order as
// the paged query, every row read by keyset, streamed as CSV or JSON, laid out as a PDF, or made a background job.

import { Exception, getLogger, InvalidInputException } from '@nimbus-cqrs/core';
import type { Context, Hono } from 'hono';
import type { Caller } from './caller.ts';
import { BOM, cellOf, CRLF, csvLine, type Delimiter } from './cells.ts';
import { clockNow } from './clock.ts';
import { type PdfLayout, renderPdf } from './exportPdf.ts';
import { type DoorSpec, gate, privateAnswer } from './gate.ts';
import type { RowCaller } from './rowRules.ts';
import type { Doc } from './rows.ts';
import { createJob, type JobRow, jobView, registerJobDoor } from '../eventstore/jobs.ts';

/** EXPORT_MAX_ROWS: the cap of an export without `export-max`. */
export const EXPORT_MAX_ROWS = 100_000;
/** EXPORT_MAX_ROWS_LIMIT: the largest `export-max`. */
export const EXPORT_MAX_ROWS_LIMIT = 1_000_000;
/** EXPORT_PDF_MAX_ROWS: the cap of a PDF. */
export const EXPORT_PDF_MAX_ROWS = 5_000;
/** EXPORT_SYNC_MAX_ROWS: above it a CSV or JSON export runs in the background. */
export const EXPORT_SYNC_MAX_ROWS = 10_000;
/** EXPORT_PDF_SYNC_MAX_ROWS: above it a PDF runs in the background. */
export const EXPORT_PDF_SYNC_MAX_ROWS = 500;
/** EXPORT_CHUNK_ROWS: the rows of one keyset read. */
export const EXPORT_CHUNK_ROWS = 1_000;
/** EXPORT_MAX_MS: a synchronous stream ends after this time, without `"complete": true`. */
export const EXPORT_MAX_MS = 300_000;

export type ExportFormat = 'csv' | 'json' | 'pdf';

/** The part of a MongoDB collection the export reads. */
export interface ExportCollection {
    find(
        filter: Doc,
        options: { projection: Doc; sort: [string, 1 | -1][]; limit: number },
    ): { toArray(): Promise<Doc[]> };
    aggregate(pipeline: Doc[]): { toArray(): Promise<Doc[]> };
}

/** What the query module gives the export: the filter and order of a page, every column, the joins. */
export interface ExportRead {
    collection: ExportCollection;
    filter: Doc;
    /** The order of the paged query, the key last (0008 section 4). */
    order: [string, 1 | -1][];
    /** The projection of an answer's columns. */
    columns: Doc;
    toRow(doc: Doc): Doc;
    /** Personal values and custom fields joined per row, as the query joins them (R15-32). */
    join(rows: Doc[]): Promise<Doc[]>;
    /** The custom fields of the caller's tenant in definition order, and the row column that holds them. */
    custom: { column: string; names: string[] } | null;
}

/** The export source of a query module: the request's query parameters and the caller in, the read out. */
export type ExportSource = (raw: [string, string][], caller: RowCaller) => Promise<ExportRead>;

/** One column of the read model: its name in a file (`esdm-extensions.io/column` or the field path) and its field. */
export interface ExportColumn {
    name: string;
    field: string;
}

/** The export of one query, generated per query with `esdm-extensions.io/export`. */
export interface ExportSpec {
    /** The query name, the start of the file name. */
    query: string;
    /** The gate: name `<query>/export` (the rate door, R17-115), path the query's, so its custom roles open it. */
    door: DoorSpec;
    formats: readonly ExportFormat[];
    /** `export-max`, or EXPORT_MAX_ROWS. */
    max: number;
    columns: readonly ExportColumn[];
    pdf: PdfLayout | null;
    source: ExportSource;
}

/** The parameters of the door itself; every other one is the query's. */
interface ExportRequest {
    format: ExportFormat;
    columns: string[] | null;
    delimiter: Delimiter;
    bom: boolean;
    locale: string | null;
    /** The query's own parameters, as sent. */
    raw: [string, string][];
}

/** What a job keeps of its request, sealed with the file in an app with a key ring. */
interface StoredRequest extends ExportRequest {
    caller: RowCaller;
}

const OWN = ['format', 'columns', 'delimiter', 'bom', 'locale'];
const FORMAT_OF: Record<string, readonly ExportFormat[]> = {
    columns: ['csv', 'json'],
    delimiter: ['csv'],
    bom: ['csv'],
    locale: ['pdf'],
};

const refused = (spec: ExportSpec, parameter: string, message: string): Exception =>
    new InvalidInputException(message, { errorCode: 'INVALID_PARAMETER', query: spec.query, parameter });

/** 400 EXPORT_TOO_LARGE with the count and the limit it is above (R17-115, R17-119). */
export const tooLarge = (total: number, limit: number): Exception =>
    new InvalidInputException(`The export holds ${total} rows, more than ${limit}`, {
        errorCode: 'EXPORT_TOO_LARGE',
        total,
        limit,
    });

/** R17-114: the door's own parameters, checked; paging and a parameter of another format are refused. */
export const exportRequest = (spec: ExportSpec, raw: [string, string][]): ExportRequest => {
    for (const [name] of raw) {
        if (name === 'page' || name === 'pageSize') {
            throw refused(spec, name, `${name} does not apply to an export: it holds every row`);
        }
    }
    const one = (name: string): string | null => {
        const values = raw.filter(([key]) => key === name).map(([, value]) => value);
        if (values.length > 1) throw refused(spec, name, `${name} takes one value`);
        return values[0] ?? null;
    };
    const format = one('format');
    if (format === null) throw refused(spec, 'format', `format is required: one of ${spec.formats.join(', ')}`);
    if (!(spec.formats as readonly string[]).includes(format)) {
        throw refused(spec, 'format', `format must be one of: ${spec.formats.join(' | ')}`);
    }
    for (const [name, formats] of Object.entries(FORMAT_OF)) {
        if (one(name) !== null && !formats.includes(format as ExportFormat)) {
            throw refused(spec, name, `${name} does not apply to the format ${format}`);
        }
    }
    const delimiter = one('delimiter') ?? ',';
    if (delimiter !== ',' && delimiter !== ';') throw refused(spec, 'delimiter', 'delimiter must be , or ;');
    const bom = one('bom') ?? 'false';
    if (bom !== 'true' && bom !== 'false') throw refused(spec, 'bom', 'bom must be true or false');
    const columns = one('columns');
    const locale = one('locale');
    if (locale !== null && (spec.pdf === null || spec.pdf.locales[locale] === undefined)) {
        throw refused(spec, 'locale', `locale must be one of: ${Object.keys(spec.pdf?.locales ?? {}).join(' | ')}`);
    }
    return {
        format: format as ExportFormat,
        columns: columns === null ? null : columns.split(',').map((name) => name.trim()),
        delimiter,
        bom: bom === 'true',
        locale,
        raw: raw.filter(([name]) => !OWN.includes(name)),
    };
};

/** R17-118: `locale`, else the first `Accept-Language` entry the template has, else its `default-locale`. */
export const pdfLocale = (layout: PdfLayout, asked: string | null, accept: string | null): string => {
    if (asked !== null) return asked;
    const ranked = (accept ?? '').split(',').map((entry, at) => {
        const [tag, ...rest] = entry.trim().split(';');
        const q = rest.map((p) => /^\s*q=([0-9.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
        return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q), at };
    }).filter((e) => e.tag !== '' && e.q > 0).sort((a, b) => b.q - a.q || a.at - b.at);
    const locales = Object.keys(layout.locales);
    for (const { tag } of ranked) {
        const hit = locales.find((l) => l.toLowerCase() === tag) ??
            locales.find((l) => l.toLowerCase() === tag.split('-')[0]);
        if (hit !== undefined) return hit;
    }
    return layout['default-locale'];
};

/** The columns of a file: the read model's, then `cf.<name>` of the caller's tenant; `columns` picks and orders. */
export const fileColumns = (spec: ExportSpec, read: ExportRead, picked: string[] | null): ExportColumn[] => {
    const all: ExportColumn[] = [
        ...spec.columns,
        ...(read.custom?.names ?? []).map((name) => ({ name: 'cf.' + name, field: 'cf.' + name })),
    ];
    if (picked === null) return all;
    return picked.map((name) => {
        const column = all.find((c) => c.name === name);
        if (column === undefined) throw refused(spec, 'columns', `columns: ${name} is no column of ${spec.query}`);
        return column;
    });
};

const valueOf = (row: Doc, column: ExportColumn, read: ExportRead): unknown =>
    column.field.startsWith('cf.')
        ? (row[read.custom?.column ?? ''] as Doc | undefined)?.[column.field.slice(3)] ?? null
        : row[column.field] ?? null;

// ---- the rows by keyset (R17-117) ------------------------------------------------------------------------------

const valueAt = (doc: Doc, path: string): unknown =>
    path.split('.').reduce<unknown>((value, key) => (value == null ? undefined : (value as Doc)[key]), doc) ?? null;

/**
 * The filter of the rows after `last` in the order: an earlier field equal and this one later. A missing value
 * sorts as null, first in an ascending and last in a descending order, as the store sorts it.
 */
export const keysetAfter = (order: readonly [string, 1 | -1][], last: Doc): Doc => {
    const branches: Doc[] = [];
    for (let i = 0; i < order.length; i++) {
        const [field, dir] = order[i];
        const value = valueAt(last, field);
        const later = value === null
            ? (dir === 1 ? { [field]: { $ne: null } } : null)
            : dir === 1
            ? { [field]: { $gt: value } }
            : { $or: [{ [field]: { $lt: value } }, { [field]: null }] };
        if (later === null) continue;
        const equal = order.slice(0, i).map(([f]) => ({ [f]: valueAt(last, f) }));
        branches.push(equal.length === 0 ? later : { $and: [...equal, later] });
    }
    return branches.length === 0 ? { _id: { $exists: false } } : { $or: branches };
};

/** Every row under the filter in the query's order, EXPORT_CHUNK_ROWS at a time, joined; never by offset. */
export async function* keysetChunks(read: ExportRead, size = EXPORT_CHUNK_ROWS): AsyncGenerator<Doc[]> {
    const projection: Doc = { ...read.columns };
    for (const [field] of read.order) projection[field] = 1;
    let after: Doc | null = null;
    for (;;) {
        const filter: Doc = after === null ? read.filter : { $and: [read.filter, after] };
        const docs = await read.collection.find(filter, { projection, sort: [...read.order], limit: size }).toArray();
        if (docs.length === 0) return;
        yield await read.join(docs.map((doc) => read.toRow(doc)));
        if (docs.length < size) return;
        after = keysetAfter(read.order, docs[docs.length - 1]);
    }
}

/** The count of the rows under the filter, before the first byte (R17-115). */
export const countRows = async (read: ExportRead): Promise<number> =>
    Number((await read.collection.aggregate([{ $match: read.filter }, { $count: 'n' }]).toArray())[0]?.n ?? 0);

// ---- the file --------------------------------------------------------------------------------------------------

const encoder = new TextEncoder();

/** The extension and type of a format. */
const MEDIA: Record<ExportFormat, string> = {
    csv: 'text/csv; charset=utf-8',
    json: 'application/json',
    pdf: 'application/pdf',
};

/** The headers of an export answer, the same for the stream and the file of a job (R17-110, R17-115). */
export const exportHeaders = (
    query: string,
    format: ExportFormat,
    total: number,
    at: number,
): Record<string, string> => ({
    'Content-Type': MEDIA[format],
    'Content-Disposition': `attachment; filename="${query}-${new Date(at).toISOString().slice(0, 10)}.${format}"`,
    'X-Export-Total': String(total),
    'Cache-Control': 'private, no-store',
});

/** One JSON item: the 0008 row, or with `columns` only those fields under their field names (R17-116). */
const jsonItem = (row: Doc, columns: ExportColumn[] | null, read: ExportRead): Doc => {
    if (columns === null) return row;
    const item: Doc = {};
    for (const column of columns) {
        if (!column.field.startsWith('cf.')) item[column.field] = row[column.field] ?? null;
        else {
            const at = read.custom!.column;
            item[at] = { ...(item[at] ?? {}), [column.field.slice(3)]: valueOf(row, column, read) };
        }
    }
    return item;
};

/** What a file is written from: the read, the checked request, the caller, the count and the time it was asked. */
export interface ExportRun {
    spec: ExportSpec;
    read: ExportRead;
    request: ExportRequest;
    caller: Pick<Caller, 'subject' | 'tenant'>;
    locale: string | null;
    total: number;
    at: number;
    /** A synchronous stream ends here (EXPORT_MAX_MS); a job runs to the end. */
    deadline: number | null;
}

/** The bytes of an export, one piece per chunk of rows; the counter learns how many rows went out. */
export async function* exportPieces(run: ExportRun, counted: (rows: number) => void): AsyncGenerator<Uint8Array> {
    const { spec, read, request } = run;
    let rows = 0;
    const late = () => run.deadline !== null && Date.now() > run.deadline;
    if (request.format === 'pdf') {
        const chunks = async function* () {
            for await (const chunk of keysetChunks(read)) {
                rows += chunk.length;
                yield chunk;
            }
        };
        const params: Record<string, string | string[]> = {};
        for (const [name, value] of request.raw) {
            const had = params[name];
            params[name] = had === undefined ? value : [...[had].flat(), value];
        }
        yield await renderPdf(spec.pdf!, chunks(), {
            locale: run.locale!,
            params,
            caller: { subject: run.caller.subject, tenant: run.caller.tenant },
            now: new Date(run.at).toISOString(),
            total: run.total,
        });
        counted(rows);
        return;
    }
    const columns = request.columns === null && request.format === 'json'
        ? null
        : fileColumns(spec, read, request.columns);
    if (request.format === 'csv') {
        yield encoder.encode((request.bom ? BOM : '') + csvLine(columns!.map((c) => c.name), request.delimiter) + CRLF);
        for await (const chunk of keysetChunks(read)) {
            rows += chunk.length;
            const text = chunk.map((row) =>
                csvLine(columns!.map((c) => cellOf(valueOf(row, c, read))), request.delimiter) + CRLF
            ).join('');
            yield encoder.encode(text);
            if (late()) break;
        }
        counted(rows);
        return;
    }
    yield encoder.encode(`{"total":${run.total},"items":[`);
    let complete = true;
    for await (const chunk of keysetChunks(read)) {
        const text = chunk.map((row) => JSON.stringify(jsonItem(row, columns, read))).join(',');
        yield encoder.encode((rows > 0 && text !== '' ? ',' : '') + text);
        rows += chunk.length;
        if (late()) {
            complete = false;
            break;
        }
    }
    yield encoder.encode(`],"snapshot":false${complete ? ',"complete":true' : ''}}`);
    counted(rows);
}

/** R17-120: one line per export at info level; door, caller subject, row count, format, never a value. */
export const logExport = (door: string, subject: string | null, rows: number, format: string, job: string | null) =>
    getLogger().info({
        category: 'Exports',
        message: `export ${door} by ${subject ?? 'anonymous'}: ${rows} rows as ${format}${
            job === null ? '' : ` (${job})`
        }`,
    });

const stream = (pieces: AsyncGenerator<Uint8Array>, first: IteratorResult<Uint8Array>): ReadableStream<Uint8Array> => {
    let held: IteratorResult<Uint8Array> | null = first;
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const next = held ?? await pieces.next();
                held = null;
                if (next.done) controller.close();
                else controller.enqueue(next.value);
            } catch (error) {
                controller.error(error);
            }
        },
        cancel: async () => void (await pieces.return(undefined)),
    });
};

const rowCaller = (caller: Caller): RowCaller => ({
    subject: caller.subject,
    tenant: caller.tenant,
    actors: [...caller.actors],
    roles: [...caller.roles],
});

/** GET /<context>/<query>/export (R17-114, R17-115, R17-108). */
export const exportAnswer = async (c: Context, spec: ExportSpec): Promise<Response> => {
    const caller = await gate(c, spec.door);
    const request = exportRequest(spec, [...new URL(c.req.url).searchParams]);
    const read = await spec.source(request.raw, rowCaller(caller));
    if (request.format !== 'pdf') fileColumns(spec, read, request.columns);
    const locale = request.format === 'pdf'
        ? pdfLocale(spec.pdf!, request.locale, c.req.header('Accept-Language') ?? null)
        : null;
    const total = await countRows(read);
    const cap = request.format === 'pdf' ? Math.min(spec.max, EXPORT_PDF_MAX_ROWS) : spec.max;
    if (total > cap) throw tooLarge(total, cap);
    const syncLimit = request.format === 'pdf' ? EXPORT_PDF_SYNC_MAX_ROWS : EXPORT_SYNC_MAX_ROWS;
    const asked = /(^|[\s,;])respond-async($|[\s,;=])/i.test(c.req.header('Prefer') ?? '');
    if ((asked || total > syncLimit) && caller.subject === null) {
        // An anonymous caller never gets a job (R17-108).
        if (total > syncLimit) throw tooLarge(total, syncLimit);
    } else if (asked || total > syncLimit) {
        const stored: StoredRequest = { ...request, locale, caller: rowCaller(caller) };
        const job = await createJob({
            kind: 'query',
            door: spec.door.name,
            format: request.format,
            locale,
            request: stored,
            owner: caller,
            subject: null,
            total,
        });
        return c.json(jobView(job, false), 202, {
            Location: `/exports/${job.id}`,
            ...(asked ? { 'Preference-Applied': 'respond-async' } : {}),
            'Cache-Control': 'private, no-store',
        });
    }
    const at = clockNow();
    const pieces = exportPieces(
        { spec, read, request, caller, locale, total, at, deadline: Date.now() + EXPORT_MAX_MS },
        (rows) => logExport(spec.door.name, caller.subject, rows, request.format, null),
    );
    // The first piece is read before the status goes out, so a failure there is an error answer, not a cut body.
    const first = await pieces.next();
    return new Response(stream(pieces, first), {
        status: 200,
        headers: exportHeaders(spec.query, request.format, total, at),
    });
};

/** The job door of an export: the same pieces as the stream, for the stored request and caller (R17-110). */
const exportJobDoor = (spec: ExportSpec) => ({
    spec: spec.door,
    headers: (job: JobRow) =>
        exportHeaders(spec.query, job.format as ExportFormat, job.total, Date.parse(job.createdAt)),
    file: async (job: JobRow, stored: unknown) => {
        const request = stored as StoredRequest;
        const read = await spec.source(request.raw, request.caller);
        const total = await countRows(read);
        const caller = { subject: request.caller.subject, tenant: request.caller.tenant };
        const run: ExportRun = {
            spec,
            read,
            request,
            caller,
            locale: request.locale,
            total,
            at: Date.parse(job.createdAt),
            deadline: null,
        };
        return {
            total,
            pieces: exportPieces(run, (rows) => logExport(spec.door.name, caller.subject, rows, job.format, job.id)),
        };
    },
});

/** The export doors of the app and their jobs: mounted in `src/http.ts`, registered in every process. */
export const exportRoutes = (app: Hono, specs: readonly ExportSpec[]): void => {
    for (const spec of specs) app.get(`/${spec.door.path}/export`, privateAnswer, (c) => exportAnswer(c, spec));
};

/** Registers the job door of every export, in the api and in the worker. */
export const registerExportJobs = (specs: readonly ExportSpec[]): void => {
    for (const spec of specs) registerJobDoor(spec.door.name, exportJobDoor(spec));
};
