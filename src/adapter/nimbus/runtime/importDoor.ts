// The import door of a command (1004 bulk import amendment, R17-132 to R17-137): the checks once per request, the file
// read through the shared cell table, each row through the single door's checks and handler, mode `each` or `all`,
// a report per row that never echoes a cell value, and the rows an earlier request stored.

import { createHash } from 'node:crypto';
import { Exception, InvalidInputException } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import type { Caller } from './caller.ts';
import { BOM, type CellType, readCell } from './cells.ts';
import { concurrencyConflict } from './errors.ts';
import { classify } from './failure.ts';
import { rememberRows, storedRows } from '../eventstore/importRows.ts';
import { type ImportSession, inSession } from '../eventstore/importStore.ts';
import { append as storeAppend } from '../eventstore/store.ts';
import { lostRace } from '../write/decide.ts';

/** IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, IMPORT_ATOMIC_MAX_ROWS, IMPORT_RETRIES (section C). */
export const IMPORT_MAX_BYTES = 10_000_000;
export const IMPORT_MAX_ROWS = 10_000;
export const IMPORT_ATOMIC_MAX_ROWS = 1_000;
export const IMPORT_RETRIES = 3;

export type ImportMode = 'each' | 'all';

/** One column of the file: the field it fills (a custom field under the command's custom property). */
export interface ImportColumn {
    name: string;
    field: string;
    type: CellType;
    custom?: boolean;
}

/** What the generator knows of an importable command. */
export interface ImportSpec {
    door: string;
    modes: readonly ImportMode[];
    key: { field: string; column: string } | null;
    columns: readonly ImportColumn[];
    /** The property of the command's custom field values (0003 section 8); null without. */
    custom: string | null;
    /** The property the handler answers the record's id under. */
    identity: string;
}

/** The steps of the door that the generated router gives. */
export interface ImportSteps {
    /** The checks once per request after the body size: flag gate, token, rate, factor, actors, acting-as, confirmed. */
    gate: () => Promise<Caller>;
    /** One row through the field checks and the handler of the single door; answers the handler's result. */
    row: (body: Record<string, unknown>, caller: Caller, causation: string) => Promise<unknown>;
    /** The `cf.<name>` columns of the caller's tenant. */
    customColumns?: (caller: Caller) => Promise<ImportColumn[]>;
}

type Json = Record<string, unknown>;

/** One row of a file, ready to run or refused before it runs. */
interface Row {
    row: number;
    line: number | null;
    key: unknown;
    body: Json;
    causation: string;
    refusal: Json | null;
}

type Result = Json & { row: number; status: string };

// ---- refusals of the whole request (R17-132) ---------------------------------------------------------------------

const tooLarge = (limit: number): Exception =>
    new Exception('BODY_TOO_LARGE', `An import takes at most ${limit} bytes`, {
        errorCode: 'BODY_TOO_LARGE',
        limit,
    }, 413);

const tooManyRows = (limit: number): Exception =>
    new Exception(
        'BODY_TOO_LARGE',
        `An import takes at most ${limit} rows`,
        { errorCode: 'TOO_MANY_ROWS', limit },
        413,
    );

const unsupported = (): Exception =>
    new Exception('UNSUPPORTED_MEDIA_TYPE', 'An import takes text/csv or application/json', {
        errorCode: 'UNSUPPORTED_MEDIA_TYPE',
    }, 415);

const invalidFile = (line: number, message: string): Exception =>
    new InvalidInputException(`The file is not valid: ${message}`, { errorCode: 'INVALID_FILE', line });

const invalidParameter = (door: string, parameter: string): Exception =>
    new InvalidInputException(`${parameter} is not a value the import of ${door} takes`, {
        errorCode: 'INVALID_PARAMETER',
        parameter,
    });

const unknownColumn = (column: string): Exception =>
    new InvalidInputException('The file names a column that is no field of the command', {
        errorCode: 'UNKNOWN_COLUMN',
        column,
    });

// ---- the body -----------------------------------------------------------------------------------------------------

/** The body as it came, counted while it arrives; above the limit before anything else (R17-132). */
const importBody = async (c: Context): Promise<Uint8Array> => {
    const declared = Number(c.req.header('content-length') ?? '0');
    if (declared > IMPORT_MAX_BYTES) throw tooLarge(IMPORT_MAX_BYTES);
    if (!['', 'identity'].includes((c.req.header('content-encoding') ?? '').trim().toLowerCase())) {
        throw new InvalidInputException('An import body is never packed', { errorCode: 'INVALID_BODY' });
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of c.req.raw.body ?? []) {
        size += part.byteLength;
        if (size > IMPORT_MAX_BYTES) throw tooLarge(IMPORT_MAX_BYTES);
        parts.push(part);
    }
    const body = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
        body.set(part, at);
        at += part.byteLength;
    }
    return body;
};

/** The text of the file; a line that is no UTF-8 refuses the file with its number. */
const textOf = (bytes: Uint8Array): string => {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        let line = 1;
        let start = 0;
        for (let i = 0; i <= bytes.length; i++) {
            if (i < bytes.length && bytes[i] !== 0x0a) continue;
            try {
                new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, i));
            } catch {
                break;
            }
            line++;
            start = i + 1;
        }
        throw invalidFile(line, 'it is no UTF-8');
    }
};

/** The records of a CSV text with the line each starts on (RFC 4180, CRLF or LF, a byte order mark dropped). */
export const csvRecords = (text: string, delimiter: string): { cells: string[]; line: number }[] => {
    const body = text.startsWith(BOM) ? text.slice(BOM.length) : text;
    const records: { cells: string[]; line: number }[] = [];
    let cells: string[] = [];
    let cell = '';
    let quoted = false;
    let wasQuoted = false;
    let line = 1;
    let start = 1;
    const endCell = () => {
        cells.push(cell);
        cell = '';
        wasQuoted = false;
    };
    const endRecord = () => {
        endCell();
        records.push({ cells, line: start });
        cells = [];
    };
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (quoted) {
            if (ch === '\n') line++;
            if (ch !== '"') cell += ch;
            else if (body[i + 1] === '"') {
                cell += '"';
                i++;
            } else quoted = false;
            continue;
        }
        if (ch === '"' && cell === '' && !wasQuoted) {
            quoted = true;
            wasQuoted = true;
        } else if (ch === delimiter) endCell();
        else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && body[i + 1] === '\n') i++;
            endRecord();
            line++;
            start = line;
        } else if (wasQuoted) throw invalidFile(start, 'a quoted cell goes on after its closing quote');
        else cell += ch;
    }
    if (quoted) throw invalidFile(start, 'a quoted cell is not closed');
    if (cell !== '' || wasQuoted || cells.length > 0) endRecord();
    // A blank line holds no row.
    return records.filter((record) => !(record.cells.length === 1 && record.cells[0] === ''));
};

/** The line of a JSON parse failure, from the position the parser names; 1 when it names none. */
const jsonLine = (text: string, error: unknown): number => {
    const message = error instanceof Error ? error.message : '';
    const byLine = /line (\d+)/.exec(message);
    if (byLine !== null) return Number(byLine[1]);
    const byPosition = /position (\d+)/.exec(message);
    if (byPosition === null) return 1;
    return text.slice(0, Number(byPosition[1])).split('\n').length;
};

const isObject = (value: unknown): value is Json =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

/** A JSON body: a list of rows in the command's request shape, or the export's `{items}` object (R17-131). */
const jsonRows = (text: string): Json[] => {
    let value: unknown;
    try {
        value = JSON.parse(text.startsWith(BOM) ? text.slice(BOM.length) : text);
    } catch (error) {
        throw invalidFile(jsonLine(text, error), 'it is no JSON');
    }
    const items = Array.isArray(value) ? value : isObject(value) && Array.isArray(value.items) ? value.items : null;
    if (items === null) throw invalidFile(1, 'it is neither a list of rows nor an object with items');
    if (!items.every(isObject)) throw invalidFile(1, 'a row is no object');
    return items;
};

// ---- the rows -----------------------------------------------------------------------------------------------------

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** R17-135: the causation of a row, from the request's key and the row's identity. */
const causationOf = (keyHash: string, identity: unknown): string => `import:${keyHash}:${String(identity)}`;

const columnsByField = (columns: readonly ImportColumn[], custom: string | null): Map<string, string> =>
    new Map(columns.map((column) => [column.custom ? `${custom}.${column.field}` : column.field, column.name]));

/** The rule of an issue of the field checks (0017) or of the command schema. */
const ruleOf = (issue: Json): { rule: string; limit?: unknown } => {
    if (typeof issue.rule === 'string') {
        return issue.limit === undefined ? { rule: issue.rule } : {
            rule: issue.rule,
            limit: issue.limit,
        };
    }
    const message = typeof issue.message === 'string' ? issue.message : '';
    switch (issue.code) {
        case 'invalid_type':
            return { rule: message.endsWith('received undefined') ? 'required' : 'type' };
        case 'invalid_value':
            return { rule: 'enum' };
        case 'too_small':
            return {
                rule: issue.origin === 'string' ? 'minLength' : issue.origin === 'array' ? 'minItems' : 'minimum',
            };
        case 'too_big':
            return {
                rule: issue.origin === 'string' ? 'maxLength' : issue.origin === 'array' ? 'maxItems' : 'maximum',
            };
        case 'invalid_format':
            return { rule: 'format' };
        case 'unrecognized_keys':
            return { rule: 'unknown' };
    }
    if (message === 'is required') return { rule: 'required' };
    const breaks = /^breaks (\w+): (.*)$/.exec(message);
    if (breaks === null) return { rule: String(issue.code ?? 'invalid') };
    try {
        return { rule: breaks[1], limit: JSON.parse(breaks[2]) };
    } catch {
        return { rule: breaks[1], limit: breaks[2] };
    }
};

/** R17-133, R17-137: an issue as the report names it, with its column and never its value. */
const reportIssue = (issue: unknown, columns: Map<string, string>): Json => {
    const raw = isObject(issue) ? issue : {};
    const segments = Array.isArray(raw.path)
        ? raw.path.map(String)
        : String(raw.path ?? '').split('.').filter((s) => s !== '');
    const path = (segments[0] === 'data' ? segments.slice(1) : segments).join('.');
    let column: string | null = null;
    for (let n = path.split('.').length; n > 0 && column === null; n--) {
        const head = path.split('.').slice(0, n).join('.');
        const named = columns.get(head);
        if (named !== undefined) column = [named, ...path.split('.').slice(n)].join('.');
    }
    return { path, ...(column === null ? {} : { column }), ...ruleOf(raw) };
};

/** The error body of a refused row (the single door's), its issues named by column; null for no refusal. */
const refusalOf = (error: unknown, columns: Map<string, string>): Json | null => {
    if (!(error instanceof Exception) || (error.statusCode ?? 500) >= 500) return null;
    const details: Json = { errorCode: error.name, ...(error.details ?? {}) };
    if (Array.isArray(details.issues)) details.issues = details.issues.map((issue) => reportIssue(issue, columns));
    return { error: error.name, message: error.message, details };
};

const invalidRow = (issues: Json[]): Json => ({
    error: 'INVALID_INPUT',
    message: 'The provided input is invalid',
    details: { errorCode: 'INVALID_INPUT', issues },
});

/** Sets a value under a dotted path of the body. */
const put = (body: Json, path: readonly string[], value: unknown): void => {
    let at = body;
    for (const segment of path.slice(0, -1)) at = (isObject(at[segment]) ? at[segment] : at[segment] = {}) as Json;
    at[path[path.length - 1]] = value;
};

/** The rows of a CSV file: each cell read by the cell table under its column's type (R17-131). */
const csvRows = (
    records: { cells: string[]; line: number }[],
    known: Map<string, ImportColumn>,
    spec: ImportSpec,
    mode: ImportMode,
): { body: Json; line: number; issues: Json[] }[] => {
    const [header, ...rest] = records;
    const names = header.cells;
    if (new Set(names).size !== names.length) throw invalidFile(header.line, 'a column is named twice');
    for (const { cells, line } of rest) {
        if (cells.length !== names.length) {
            throw invalidFile(line, `the line has ${cells.length} cells, the header ${names.length}`);
        }
    }
    const limit = mode === 'all' ? IMPORT_ATOMIC_MAX_ROWS : IMPORT_MAX_ROWS;
    if (rest.length > limit) throw tooManyRows(limit);
    const columns = names.map((name) => {
        const column = known.get(name);
        if (column === undefined) throw unknownColumn(name);
        return column;
    });
    return rest.map(({ cells, line }) => {
        const body: Json = {};
        const issues: Json[] = [];
        columns.forEach((column, i) => {
            const path = column.custom ? [spec.custom!, column.field] : [column.field];
            try {
                const value = readCell(cells[i], column.type);
                if (value !== null) put(body, path, value);
            } catch {
                issues.push({ path: path.join('.'), column: column.name, rule: 'type' });
            }
        });
        return { body, line, issues };
    });
};

/** A CSV file: parsed, counted, its columns known, each cell read (R17-132 order). */
const csvFile = (text: string, delimiter: string, columns: ImportColumn[], spec: ImportSpec, mode: ImportMode) => {
    const records = csvRecords(text, delimiter);
    if (records.length === 0) throw invalidFile(1, 'the file has no header line');
    return csvRows(records, new Map(columns.map((column) => [column.name, column])), spec, mode);
};

/** A JSON file: parsed, counted, and each key a field of the command (or its custom field values). */
const jsonFile = (text: string, spec: ImportSpec, mode: ImportMode): { body: Json; line: null; issues: Json[] }[] => {
    const rows = jsonRows(text);
    const limit = mode === 'all' ? IMPORT_ATOMIC_MAX_ROWS : IMPORT_MAX_ROWS;
    if (rows.length > limit) throw tooManyRows(limit);
    const fields = new Set([...spec.columns.map((column) => column.field), ...(spec.custom ? [spec.custom] : [])]);
    for (const body of rows) for (const name of Object.keys(body)) if (!fields.has(name)) throw unknownColumn(name);
    return rows.map((body) => ({ body, line: null, issues: [] }));
};

/** The cell type of a custom field's column, by the base of its type (0017). */
const CUSTOM_CELLS: Record<string, CellType> = {
    integer: 'integer',
    rating: 'integer',
    duration: 'integer',
    number: 'number',
    boolean: 'boolean',
    'multi-select': 'array',
    location: 'object',
};

/** R17-137: the `cf.<name>` columns of the custom field definitions of the caller's tenant. */
export const customImportColumns = (definitions: readonly { name: string; type: string }[]): ImportColumn[] =>
    definitions.map((d) => ({
        name: `cf.${d.name}`,
        field: d.name,
        type: CUSTOM_CELLS[d.type] ?? 'string',
        custom: true,
    }));

/** The record id a handler answered. */
const recordIdOf = (result: unknown, spec: ImportSpec): string | null => {
    const id = isObject(result) ? result[spec.identity] : undefined;
    return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
};

const report = (mode: ImportMode, results: Result[]): Json => ({
    mode,
    rows: results.length,
    stored: results.filter((r) => r.status === 'stored').length,
    refused: results.filter((r) => r.status === 'refused').length,
    results,
});

const transient = (error: unknown): boolean => classify(error) === 'transient';

const stopped = (mode: ImportMode, results: Result[]): Exception =>
    new Exception('SERVICE_UNAVAILABLE', 'A store failed in the middle of the import', {
        errorCode: 'STORE_UNAVAILABLE',
        report: report(mode, results),
    }, 503);

const backoff = (attempt: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, attempt * 5 + Math.floor(Math.random() * 10)));

/** A lost race of the one write of mode `all`: a precondition no longer holds. */
const lost = (error: unknown): boolean =>
    lostRace(error) || (error instanceof Exception && error.details?.errorCode === 'SUBJECT_NOT_PRISTINE');

// ---- the door -----------------------------------------------------------------------------------------------------

/** `POST /<context>/<command>/import` (R17-130 to R17-137). */
export const importDoor = async (c: Context, spec: ImportSpec, steps: ImportSteps): Promise<Response> => {
    const bytes = await importBody(c);
    const caller = await steps.gate();
    const type = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'text/csv' && type !== 'application/json') throw unsupported();
    const idempotencyKey = c.req.header('idempotency-key') ?? '';
    if (idempotencyKey.trim() === '') {
        throw new InvalidInputException('An import needs an Idempotency-Key', {
            errorCode: 'IDEMPOTENCY_KEY_MISSING',
        });
    }
    const modeParam = c.req.query('mode');
    const mode = (modeParam ?? spec.modes[0]) as ImportMode;
    if (!spec.modes.includes(mode)) throw invalidParameter(spec.door, 'mode');
    const delimiter = c.req.query('delimiter') ?? ',';
    if (delimiter !== ',' && delimiter !== ';') throw invalidParameter(spec.door, 'delimiter');
    const text = textOf(bytes);
    const custom = spec.custom === null || steps.customColumns === undefined ? [] : await steps.customColumns(caller);
    const columns = [...spec.columns, ...custom];
    const read = type === 'text/csv' ? csvFile(text, delimiter, columns, spec, mode) : jsonFile(text, spec, mode);
    const byField = columnsByField(columns, spec.custom);
    const keyHash = sha256(idempotencyKey);
    const seen = new Set<string>();
    const rows: Row[] = read.map(({ body, line, issues }, i) => {
        const key = spec.key === null ? undefined : body[spec.key.field];
        const known = key !== undefined && key !== null;
        let refusal: Json | null = issues.length > 0 ? invalidRow(issues) : null;
        if (known && seen.has(JSON.stringify(key))) {
            refusal = {
                error: 'INVALID_INPUT',
                message: 'The import key repeats an earlier row of the file',
                details: {
                    errorCode: 'DUPLICATE_IMPORT_KEY',
                    issues: [{ path: spec.key!.field, column: spec.key!.column, rule: 'unique' }],
                },
            };
        }
        if (known) seen.add(JSON.stringify(key));
        return {
            row: i + 1,
            line,
            key: spec.key === null ? undefined : key ?? null,
            body,
            causation: causationOf(keyHash, known ? key : i + 1),
            refusal,
        };
    });
    const earlier = await storedRows(rows.filter((row) => row.refusal === null).map((row) => row.causation));
    const head = (row: Row): Result => ({
        row: row.row,
        line: row.line,
        ...(spec.key === null ? {} : { key: row.key }),
        status: '',
    });
    const repeated = (row: Row): Result | null => {
        const before = earlier.get(row.causation);
        return before === undefined ? null : { ...head(row), status: 'stored', id: before.recordId, repeated: true };
    };
    if (mode === 'each') {
        const results: Result[] = [];
        for (const [i, row] of rows.entries()) {
            if (row.refusal !== null) {
                results.push({ ...head(row), status: 'refused', error: row.refusal });
                continue;
            }
            const again = repeated(row);
            if (again !== null) {
                results.push(again);
                continue;
            }
            const session: ImportSession = { dry: false, events: [], preconditions: [] };
            try {
                const result = await inSession(session, () => steps.row(row.body, caller, row.causation));
                const id = recordIdOf(result, spec);
                await rememberRows([{
                    causation: row.causation,
                    eventId: session.events[0]?.id ?? null,
                    recordId: id,
                }]);
                results.push({ ...head(row), status: 'stored', id, repeated: false });
            } catch (error) {
                const refusal = refusalOf(error, byField);
                if (refusal !== null) {
                    results.push({ ...head(row), status: 'refused', error: refusal });
                    continue;
                }
                if (!transient(error) && !(error instanceof Exception)) throw error;
                results.push({ ...head(row), status: 'failed' });
                for (const later of rows.slice(i + 1)) results.push({ ...head(later), status: 'not-run' });
                throw stopped(mode, results);
            }
        }
        return c.json(report(mode, results));
    }
    for (let attempt = 0;; attempt++) {
        const session: ImportSession = { dry: true, events: [], preconditions: [] };
        const results: Result[] = [];
        const decided: { causation: string; from: number; recordId: string | null }[] = [];
        for (const row of rows) {
            if (row.refusal !== null) {
                results.push({ ...head(row), status: 'refused', error: row.refusal });
                continue;
            }
            const again = repeated(row);
            if (again !== null) {
                results.push(again);
                continue;
            }
            const events = session.events.length;
            const preconditions = session.preconditions.length;
            try {
                const result = await inSession(session, () => steps.row(row.body, caller, row.causation));
                const id = recordIdOf(result, spec);
                decided.push({ causation: row.causation, from: events, recordId: id });
                results.push({ ...head(row), status: 'passed', id });
            } catch (error) {
                session.events.length = events;
                session.preconditions.length = preconditions;
                const refusal = refusalOf(error, byField);
                if (refusal === null) throw error;
                results.push({ ...head(row), status: 'refused', error: refusal });
            }
        }
        if (results.some((r) => r.status === 'refused')) {
            throw new InvalidInputException('A row of the import is refused, so none is stored', {
                errorCode: 'IMPORT_REFUSED',
                report: report(mode, results),
            });
        }
        try {
            if (session.events.length > 0) await storeAppend(session.events, session.preconditions);
        } catch (error) {
            if (!lost(error)) throw error;
            if (attempt >= IMPORT_RETRIES) throw concurrencyConflict(spec.door, attempt + 1);
            await backoff(attempt + 1);
            continue;
        }
        await rememberRows(decided.map(({ causation, from, recordId }) => ({
            causation,
            eventId: session.events[from]?.id ?? null,
            recordId,
        })));
        const stored = results.map((r) => r.status === 'passed' ? { ...r, status: 'stored', repeated: false } : r);
        return c.json(report(mode, stored));
    }
};
