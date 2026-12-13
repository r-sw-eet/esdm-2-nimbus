export const BODY_PATH = 'src/write/body.ts';

/**
 * The emitted \`src/write/body.ts\`: a command body that is not JSON is the caller's error (400). With upload fields
 * (0012) it also reads \`multipart/form-data\`.
 */
export const bodyModule = (multipart = false): string =>
    `import { InvalidInputException } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import { bodyTooLarge${multipart ? ', fileTooLarge' : ''} } from '../shared/errors.ts';

// The router validates the data against the command schema, as it did for c.req.json().
// deno-lint-ignore no-explicit-any
export const commandBody = async (c: Context): Promise<any> => {
    return parseBody(await rawBody(c));
};

/** The largest body of a request: an event made of it fits into every store and every page of a feed. */
export const MAX_BODY_BYTES = 1_048_576;

/** The body as it came, counted while it arrives: what Content-Length says changes nothing. */
export const rawBody = async (c: Context): Promise<Uint8Array<ArrayBuffer>> => {
    // Never unpacked: a small body could become a large one.
    if (!['', 'identity'].includes((c.req.raw.headers.get('content-encoding') ?? '').trim().toLowerCase())) throw invalidBody();
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of c.req.raw.body ?? []) {
        size += part.byteLength;
        if (size > MAX_BODY_BYTES) throw bodyTooLarge(MAX_BODY_BYTES);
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

const invalidBody = () =>
    new InvalidInputException('The request body is not valid JSON', { errorCode: 'INVALID_BODY' });

/** Objects and lists of a body inside each other: below what every JSON parser and store takes. */
export const MAX_BODY_DEPTH = 100;

/** What no command may hold, at any depth: a list of open values instead of recursion, so no body ends the stack. */
const unfit = (body: unknown): string | null => {
    const open: [unknown, number][] = [[body, 1]];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
        const [value, depth] = next;
        if (typeof value === 'string') {
            if (value.includes('\\0')) return 'A text of the request body holds a NUL character';
            if (!value.isWellFormed()) return 'A text of the request body holds half a character (a lone surrogate)';
        }
        if (value === null || typeof value !== 'object') continue;
        if (depth > MAX_BODY_DEPTH) return 'The request body is nested deeper than ' + MAX_BODY_DEPTH + ' levels';
        for (const [key, child] of Object.entries(value)) open.push([key, depth + 1], [child, depth + 1]);
    }
    return null;
};

/** A body that is no UTF-8 or no JSON, or starts with a byte order mark, is refused, and so is a text that a store would refuse or change. */
// deno-lint-ignore no-explicit-any
export const parseBody = (raw: Uint8Array<ArrayBuffer>): any => {
    let body: unknown;
    try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw));
    } catch (_error) {
        throw invalidBody();
    }
    const problem = unfit(body);
    if (problem !== null) throw new InvalidInputException(problem, { errorCode: 'INVALID_INPUT' });
    return body;
};
` + (multipart ? MULTIPART : '');

// No template literal and no backslash escape inside: the text is copied as it stands.
const MULTIPART = String.raw`
/** A part of a multipart body: a file part has a file name in its Content-Disposition. */
export interface BodyPart {
    name: string;
    file: boolean;
    bytes: Uint8Array<ArrayBuffer>;
}

/** The headers of one part; more is no form a client sends. */
const MAX_PART_HEADER_BYTES = 8_192;

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);

const find = (haystack: Uint8Array, needle: Uint8Array, from = 0): number => {
    outer: for (let i = from; i <= haystack.length - needle.length; i++) {
        for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
        return i;
    }
    return -1;
};

const join = (parts: Uint8Array[], size: number): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.byteLength;
    }
    return out;
};

const notMultipart = (message: string) => new InvalidInputException(message, { errorCode: 'INVALID_BODY' });

/** The value of one parameter of a header, quoted or not; the names compare without case. */
const parameter = (header: string, name: string): string | null => {
    let key = '';
    let value = '';
    let inValue = false;
    let quoted = false;
    const done = (): string | null => key.trim().toLowerCase() === name ? (quoted ? value : value.trim()) : null;
    for (let i = 0; i < header.length; i++) {
        const char = header[i];
        if (quoted) {
            if (char === '"') quoted = false;
            else value += char === String.fromCharCode(92) && i + 1 < header.length ? header[++i] : char;
        } else if (char === ';') {
            const found = done();
            if (found !== null) return found;
            [key, value, inValue] = ['', '', false];
        } else if (!inValue && char === '=') inValue = true;
        else if (inValue && char === '"' && value.trim() === '') [value, quoted] = ['', true];
        else if (inValue) value += char;
        else key += char;
    }
    return done();
};

/**
 * The parts of a multipart/form-data body, counted while they arrive (R15-47): a file part stops the read at the
 * limit of its upload field, the whole body at the sum of the limits plus MAX_BODY_BYTES, the text parts together at
 * MAX_BODY_BYTES.
 */
export const multipartParts = async (c: Context, uploads: Readonly<Record<string, number>>): Promise<BodyPart[]> => {
    if (!['', 'identity'].includes((c.req.raw.headers.get('content-encoding') ?? '').trim().toLowerCase())) {
        throw notMultipart('The request body is encoded');
    }
    const type = c.req.raw.headers.get('content-type') ?? '';
    const boundary = /^multipart\/form-data\s*;/i.test(type) ? parameter(type.slice(type.indexOf(';')), 'boundary') : null;
    if (boundary === null || boundary === '' || boundary.length > 70) {
        throw notMultipart('The request body is not multipart/form-data with a boundary');
    }
    const total = Object.values(uploads).reduce((sum, limit) => sum + limit, MAX_BODY_BYTES);
    const reader = (c.req.raw.body ?? new ReadableStream<Uint8Array>()).getReader();
    let buffer = new Uint8Array(0);
    let read = 0;
    let texts = 0;
    const more = async (): Promise<boolean> => {
        const next = await reader.read();
        if (next.done) return false;
        read += next.value.byteLength;
        if (read > total) throw bodyTooLarge(total);
        const grown = new Uint8Array(buffer.length + next.value.byteLength);
        grown.set(buffer);
        grown.set(next.value, buffer.length);
        buffer = grown;
        return true;
    };
    const first = ascii('--' + boundary);
    const delimiter = ascii('\r\n--' + boundary);
    const parts: BodyPart[] = [];
    try {
        let at = find(buffer, first);
        while (at < 0) {
            if (!await more()) throw notMultipart('The multipart body has no first boundary');
            at = find(buffer, first);
        }
        buffer = buffer.slice(at + first.length);
        for (;;) {
            while (buffer.length < 2) if (!await more()) throw notMultipart('The multipart body ends too early');
            if (buffer[0] === 45 && buffer[1] === 45) break;
            let end = find(buffer, ascii('\r\n\r\n'));
            while (end < 0) {
                if (buffer.length > MAX_PART_HEADER_BYTES) throw notMultipart('A part has too many headers');
                if (!await more()) throw notMultipart('The multipart body ends in the headers of a part');
                end = find(buffer, ascii('\r\n\r\n'));
            }
            const head = new TextDecoder().decode(buffer.slice(0, end));
            buffer = buffer.slice(end + 4);
            const disposition = head.split('\r\n').find((line) => /^content-disposition\s*:/i.test(line)) ?? '';
            const name = parameter(disposition.slice(disposition.indexOf(':') + 1), 'name');
            if (name === null) throw notMultipart('A part has no name');
            if (parts.some((part) => part.name === name)) throw notMultipart('The part ' + name + ' comes twice');
            const file = parameter(disposition, 'filename') !== null || parameter(disposition, 'filename*') !== null;
            const limit = file ? uploads[name] : undefined;
            const kept: Uint8Array[] = [];
            let size = 0;
            const keep = (bytes: Uint8Array) => {
                size += bytes.byteLength;
                if (limit !== undefined && size > limit) throw fileTooLarge(name, limit);
                if (!file && (texts += bytes.byteLength) > MAX_BODY_BYTES) throw bodyTooLarge(MAX_BODY_BYTES);
                kept.push(bytes);
            };
            let next = find(buffer, delimiter);
            while (next < 0) {
                // Bytes that may be the start of the delimiter stay until the next chunk.
                const safe = buffer.length - delimiter.length + 1;
                if (safe > 0) {
                    keep(buffer.slice(0, safe));
                    buffer = buffer.slice(safe);
                }
                if (!await more()) throw notMultipart('The multipart body ends inside a part');
                next = find(buffer, delimiter);
            }
            keep(buffer.slice(0, next));
            buffer = buffer.slice(next + delimiter.length);
            parts.push({ name, file, bytes: join(kept, size) });
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
    return parts;
};

/** A multipart body as the command's data: each text part is the JSON text of its field (0012 section 3). */
export const multipartBody = async (
    c: Context,
    uploads: Readonly<Record<string, number>>,
    // The router validates the data against the command schema, as for a JSON body.
    // deno-lint-ignore no-explicit-any
): Promise<{ body: any; files: Map<string, Uint8Array<ArrayBuffer>> }> => {
    const body: Record<string, unknown> = {};
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    const issues: { path: string[]; rule: string; message: string }[] = [];
    for (const part of await multipartParts(c, uploads)) {
        const upload = Object.hasOwn(uploads, part.name);
        if (upload !== part.file) {
            issues.push({
                path: ['data', part.name],
                rule: 'upload',
                message: upload ? 'an upload field takes a file' : 'only an upload field takes a file',
            });
            continue;
        }
        if (part.file) files.set(part.name, part.bytes);
        else body[part.name] = parseBody(part.bytes);
    }
    if (issues.length > 0) {
        throw new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues });
    }
    return { body, files };
};
`;
