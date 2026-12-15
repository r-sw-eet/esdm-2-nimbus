// The answer bodies the 0.6 expectations read as files: CSV (RFC 4180), ZIP and the text of a PDF.

import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type { Json } from './conformanceRules.ts';

const BOM = [0xef, 0xbb, 0xbf];

export const hasBom = (bytes: Uint8Array): boolean => BOM.every((b, i) => bytes[i] === b);

/** The records of an RFC 4180 text: quoted cells may hold the delimiter, quotes (doubled) and line breaks. */
export const parseCsv = (text: string, delimiter = ','): string[][] => {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;
    let i = 0;
    const endRow = () => {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
    };
    while (i < text.length) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') {
                cell += '"';
                i += 2;
                continue;
            }
            if (c === '"') quoted = false;
            else cell += c;
            i++;
            continue;
        }
        if (c === '"' && cell === '') quoted = true;
        else if (text.startsWith(delimiter, i)) {
            row.push(cell);
            cell = '';
            i += delimiter.length;
            continue;
        } else if (c === '\r' && text[i + 1] === '\n') {
            endRow();
            i += 2;
            continue;
        } else if (c === '\n' || c === '\r') endRow();
        else cell += c;
        i++;
    }
    if (quoted) throw new Error('csv: a quoted cell is not closed');
    if (cell !== '' || row.length > 0) endRow();
    return rows;
};

/** Why a CSV answer misses `csv: { delimiter, bom, header, rows, lines }`; cells are compared as text. */
export const csvMisses = (bytes: Uint8Array, want: Json): string[] => {
    const misses: string[] = [];
    const bom = hasBom(bytes);
    if (want.bom !== undefined && bom !== (want.bom === true)) misses.push(`csv: bom ${bom} instead of ${want.bom}`);
    let records: string[][];
    try {
        records = parseCsv(new TextDecoder().decode(bom ? bytes.slice(3) : bytes), String(want.delimiter ?? ','));
    } catch (error) {
        return [...misses, (error as Error).message];
    }
    const [header = [], ...rows] = records;
    if (want.header !== undefined && JSON.stringify(header) !== JSON.stringify(want.header.map(String))) {
        misses.push(`csv: header ${JSON.stringify(header)}`);
    }
    if (want.rows !== undefined && rows.length !== Number(want.rows)) {
        misses.push(`csv: ${rows.length} rows instead of ${want.rows}`);
    }
    for (const line of want.lines ?? []) {
        const record = records[Number(line.line) - 1];
        if (record === undefined) {
            misses.push(`csv: no line ${line.line}`);
            continue;
        }
        for (const [column, cell] of Object.entries<Json>(line)) {
            if (column === 'line') continue;
            const at = header.indexOf(column);
            const got = at < 0 ? undefined : record[at];
            if (got !== String(cell)) misses.push(`csv: line ${line.line} ${column} ${JSON.stringify(got ?? null)}`);
        }
    }
    return misses;
};

/** The entries of a ZIP file by name, inflated (stored and deflate only), read through the central directory. */
export const unzip = (bytes: Uint8Array): Map<string, Uint8Array> => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_535); i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            end = i;
            break;
        }
    }
    if (end < 0) throw new Error('zip: no end of central directory');
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    const out = new Map<string, Uint8Array>();
    for (let n = 0; n < count; n++) {
        if (view.getUint32(at, true) !== 0x02014b50) throw new Error('zip: bad central directory');
        const method = view.getUint16(at + 10, true);
        const size = view.getUint32(at + 20, true);
        const nameLength = view.getUint16(at + 28, true);
        const extraLength = view.getUint16(at + 30, true);
        const commentLength = view.getUint16(at + 32, true);
        const local = view.getUint32(at + 42, true);
        const name = new TextDecoder().decode(bytes.slice(at + 46, at + 46 + nameLength));
        const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const data = bytes.slice(start, start + size);
        if (method === 0) out.set(name, data);
        else if (method === 8) out.set(name, new Uint8Array(inflateRawSync(data)));
        else throw new Error(`zip: ${name} uses method ${method}`);
        at += 46 + nameLength + extraLength + commentLength;
    }
    return out;
};

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Why a ZIP answer misses `zip: { entries, files-match }`. */
export const zipMisses = (bytes: Uint8Array, want: Json): string[] => {
    let entries: Map<string, Uint8Array>;
    try {
        entries = unzip(bytes);
    } catch (error) {
        return [(error as Error).message];
    }
    const misses: string[] = [];
    const names = [...entries.keys()].sort();
    if (want.entries !== undefined && JSON.stringify(names) !== JSON.stringify(want.entries.map(String).sort())) {
        misses.push(`zip: entries ${JSON.stringify(names)}`);
    }
    if (want['files-match'] !== undefined) {
        const doc = entries.get(String(want['files-match']));
        let files: Json[] = [];
        try {
            files = JSON.parse(new TextDecoder().decode(doc)).files ?? [];
        } catch {
            return [...misses, `zip: ${want['files-match']} is no JSON`];
        }
        for (const file of files) {
            const entry = entries.get(`files/${file.id}`);
            if (entry === undefined) misses.push(`zip: no files/${file.id}`);
            else if (sha256Hex(entry) !== file.sha256) misses.push(`zip: files/${file.id} has another sha256`);
        }
    }
    return misses;
};

/** The PDF text extractor, pinned; it runs in its own process so the repo's lock file never holds it. */
export const PDF_EXTRACTOR = 'npm:pdfjs-dist@4.10.38/legacy/build/pdf.mjs';

const PDF_SOURCE = `import * as pdfjs from '${PDF_EXTRACTOR}';
const data = new Uint8Array(await new Response(Deno.stdin.readable).arrayBuffer());
const pdf = await pdfjs.getDocument({ data, isEvalSupported: false, verbosity: 0 }).promise;
const parts = [];
for (let i = 1; i <= pdf.numPages; i++) {
    const content = await (await pdf.getPage(i)).getTextContent();
    parts.push(content.items.map((item) => item.str ?? '').join(' '));
}
console.log(JSON.stringify(parts.join(' ')));
`;

/** The text of every page of a PDF, white space collapsed; null when the bytes are no PDF. */
export const pdfText = async (bytes: Uint8Array): Promise<string | null> => {
    const child = new Deno.Command(Deno.execPath(), {
        args: ['eval', '--no-config', '--no-lock', '--quiet', PDF_SOURCE],
        stdin: 'piped',
        stdout: 'piped',
        stderr: 'piped',
        env: { NO_COLOR: '1' },
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(bytes);
    await writer.close();
    const out = await child.output();
    if (!out.success) return null;
    const line = new TextDecoder().decode(out.stdout).trim().split('\n').pop() ?? '';
    try {
        return String(JSON.parse(line)).replace(/\s+/g, ' ').trim();
    } catch {
        return null;
    }
};
