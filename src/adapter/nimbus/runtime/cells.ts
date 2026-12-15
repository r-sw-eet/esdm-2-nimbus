// The cell table of the export and the import (R17-116, R17-131): one JSON value per CSV cell in both directions, the
// formula guard, RFC 4180 lines and their reader. Free of store and framework, so the two doors cannot drift.

/** The JSON types a column can hold; `date` and `date-time` are strings and read as text. */
export type CellType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';

/** A cell that does not hold a value of its column's type; the import refuses its row. */
export class CellRefusal extends Error {
    constructor(message: string, readonly type: CellType) {
        super(message);
    }
}

/** The first characters a spreadsheet takes as the start of a formula. */
const FORMULA_START = ['=', '+', '-', '@', '\t', '\r'];

/** The byte order mark a spreadsheet program reads as UTF-8. */
export const BOM = '﻿';

/** The delimiters the export writes and the import reads. */
export const DELIMITERS = [',', ';'] as const;
export type Delimiter = typeof DELIMITERS[number];

/** The cell of a value: empty for null, the formula guard on a text, the JSON form of anything else. */
export const cellOf = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return FORMULA_START.includes(value.charAt(0)) ? "'" + value : value;
    if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : '';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    return JSON.stringify(value);
};

/** The text of a guarded cell: one leading `'` goes when a formula start follows it. */
export const unguarded = (cell: string): string =>
    cell.startsWith("'") && FORMULA_START.includes(cell.charAt(1)) ? cell.slice(1) : cell;

const INTEGER = /^-?(0|[1-9]\d*)$/;
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?$/;

/** The value of a cell for a column of the given type; null for an empty cell (an absent value). */
export const readCell = (cell: string, type: CellType): unknown => {
    if (cell === '') return null;
    switch (type) {
        case 'string':
            return unguarded(cell);
        case 'integer':
            if (!INTEGER.test(cell) || !Number.isSafeInteger(Number(cell))) {
                throw new CellRefusal('the cell holds no integer', type);
            }
            return Number(cell) + 0;
        case 'number':
            if (!NUMBER.test(cell) || !Number.isFinite(Number(cell))) {
                throw new CellRefusal('the cell holds no number', type);
            }
            return Number(cell) + 0;
        case 'boolean':
            if (cell !== 'true' && cell !== 'false') {
                throw new CellRefusal('the cell holds neither true nor false', type);
            }
            return cell === 'true';
        case 'array':
        case 'object': {
            let value: unknown;
            try {
                value = JSON.parse(cell);
            } catch {
                throw new CellRefusal(`the cell holds no JSON ${type}`, type);
            }
            const fits = type === 'array'
                ? Array.isArray(value)
                : value !== null && typeof value === 'object' && !Array.isArray(value);
            if (!fits) throw new CellRefusal(`the cell holds no JSON ${type}`, type);
            return value;
        }
    }
};

/** One CSV line without its end: a cell is quoted when it holds the delimiter, a quote or a line break (RFC 4180). */
export const csvLine = (cells: readonly string[], delimiter: Delimiter = ','): string =>
    cells.map((cell) =>
        cell.includes(delimiter) || cell.includes('"') || cell.includes('\r') || cell.includes('\n')
            ? '"' + cell.replaceAll('"', '""') + '"'
            : cell
    ).join(delimiter);

/** The line end of every CSV line the export writes. */
export const CRLF = '\r\n';

/** The records of a CSV text: a byte order mark is dropped, CRLF and LF end a line, quoted cells span lines. */
export const parseCsv = (text: string, delimiter: Delimiter = ','): string[][] => {
    const body = text.startsWith(BOM) ? text.slice(BOM.length) : text;
    const records: string[][] = [];
    let record: string[] = [];
    let cell = '';
    let quoted = false;
    let wasQuoted = false;
    const endCell = () => {
        record.push(cell);
        cell = '';
        wasQuoted = false;
    };
    const endRecord = () => {
        endCell();
        records.push(record);
        record = [];
    };
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (quoted) {
            if (c !== '"') cell += c;
            else if (body[i + 1] === '"') {
                cell += '"';
                i++;
            } else quoted = false;
            continue;
        }
        if (c === '"' && cell === '' && !wasQuoted) {
            quoted = true;
            wasQuoted = true;
        } else if (c === delimiter) endCell();
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && body[i + 1] === '\n') i++;
            endRecord();
        } else if (wasQuoted) throw new CellRefusal('a quoted cell goes on after its closing quote', 'string');
        else cell += c;
    }
    if (quoted) throw new CellRefusal('a quoted cell is not closed', 'string');
    if (cell !== '' || wasQuoted || record.length > 0) endRecord();
    return records;
};
