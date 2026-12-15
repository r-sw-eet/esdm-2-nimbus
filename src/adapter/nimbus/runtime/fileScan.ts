// Safe downloads and the upload scan (R16-50 to R16-52): the headers of every file answer, and with UPLOAD_SCAN each
// file part goes to clamd before its id is minted. Without UPLOAD_SCAN uploads behave as in 0.4.

import { Exception, getLogger } from '@nimbus-cqrs/core';
import type { Caller } from './caller.ts';
import { type DownloadFile, setDownloadHeaders, setUploadScan, type UploadPart } from './doorChecks.ts';
import { Misconfigured } from './errors.ts';
import { fileCsp } from './framing.ts';
import { count } from './telemetry.ts'; // @v06

/** UPLOAD_SCAN_MS and SCAN_RETRY_AFTER_S of the blueprint constants. */
export const UPLOAD_SCAN_MS = 30_000;
export const SCAN_RETRY_AFTER_S = 5;
/** SCAN_CHUNK_BYTES and SCAN_PING_MS of the blueprint constants. */
export const SCAN_CHUNK_BYTES = 65_536;
export const SCAN_PING_MS = 10_000;
/** `uploads` reads `ok` while the last PONG is this recent (decision 2 after the scenarios). */
export const SCAN_FRESH_MS = 30_000;
/** A clamd answer is one short line; more than this is no answer. */
const ANSWER_MAX_BYTES = 4_096;

/** INLINE_IMAGE_TYPES: the only types a browser may show in place (R16-50). */
export const INLINE_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** FILE_EXTENSIONS: the name extension of a stored type; any other type is `bin`. */
export const FILE_EXTENSIONS: Readonly<Record<string, string>> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
    'application/vnd.oasis.opendocument.text': 'odt',
    'application/vnd.oasis.opendocument.spreadsheet': 'ods',
    'application/vnd.oasis.opendocument.presentation': 'odp',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'text/plain': 'txt',
};

const baseType = (type: string): string => type.split(';')[0].trim().toLowerCase();

export const extensionOf = (type: string): string => FILE_EXTENSIONS[baseType(type)] ?? 'bin';

// ---- settings ------------------------------------------------------------

export type ScanTarget = { transport: 'tcp'; hostname: string; port: number } | { transport: 'unix'; path: string };
export type ScanFail = 'closed' | 'open';
export type FilesCorp = 'same-origin' | 'cross-origin';

/** UPLOAD_SCAN: unset or empty is no scan; `clamd://<host>:<port>` or `unix:///<path>`; anything else is Misconfigured. */
export const scanTarget = (text: string | undefined): ScanTarget | null => {
    if (text === undefined || text.trim() === '') return null;
    const tcp = /^clamd:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):(\d{1,5})$/.exec(text.trim());
    if (tcp !== null && Number(tcp[2]) >= 1 && Number(tcp[2]) <= 65_535) {
        return { transport: 'tcp', hostname: tcp[1].replace(/^\[|\]$/g, ''), port: Number(tcp[2]) };
    }
    const unix = /^unix:\/\/(\/[^\0]+)$/.exec(text.trim());
    if (unix !== null) return { transport: 'unix', path: unix[1] };
    throw new Misconfigured(`UPLOAD_SCAN "${text}" is neither clamd://<host>:<port> nor unix:///<path>`);
};

/** UPLOAD_SCAN_FAIL: `closed` (also when unset) or `open`. */
export const scanFail = (text: string | undefined): ScanFail => {
    const value = (text ?? '').trim();
    if (value === '' || value === 'closed') return 'closed';
    if (value === 'open') return 'open';
    throw new Misconfigured(`UPLOAD_SCAN_FAIL "${text}" is neither closed nor open`);
};

/** FILES_CORP: unset or `same-origin`, or `cross-origin` for public files. */
export const filesCorp = (text: string | undefined): FilesCorp => {
    const value = (text ?? '').trim();
    if (value === '' || value === 'same-origin') return 'same-origin';
    if (value === 'cross-origin') return 'cross-origin';
    throw new Misconfigured(`FILES_CORP "${text}" is neither same-origin nor cross-origin`);
};

// ---- R16-50: downloads ---------------------------------------------------

/** The headers of a file answer: FILE_CSP and nosniff always, an attachment unless an image, CORP per FILES_CORP. */
export const fileHeaders = (
    headers: Record<string, string>,
    file: DownloadFile,
    corp: FilesCorp,
): Record<string, string> => {
    const out: Record<string, string> = {
        ...headers,
        'Content-Security-Policy': fileCsp(),
        'X-Content-Type-Options': 'nosniff',
        // A private file is never for another origin, whatever the app's own policy says.
        'Cross-Origin-Resource-Policy': file.public && corp === 'cross-origin' ? 'cross-origin' : 'same-origin',
    };
    if (!INLINE_IMAGE_TYPES.includes(baseType(file.type))) {
        out['Content-Disposition'] = `attachment; filename="${file.id}.${extensionOf(file.type)}"`;
    }
    return out;
};

// ---- R16-52: the clamd protocol ------------------------------------------

/** `zINSTREAM`, then each chunk of at most SCAN_CHUNK_BYTES after its 4-byte big-endian length, then a zero length. */
export function* instreamFrames(bytes: Uint8Array, chunk = SCAN_CHUNK_BYTES): Generator<Uint8Array> {
    yield new TextEncoder().encode('zINSTREAM\0');
    for (let at = 0; at < bytes.byteLength; at += chunk) {
        const part = bytes.subarray(at, Math.min(at + chunk, bytes.byteLength));
        const length = new Uint8Array(4);
        new DataView(length.buffer).setUint32(0, part.byteLength);
        yield length;
        yield part;
    }
    yield new Uint8Array(4);
}

export type Verdict = { kind: 'clean' } | { kind: 'infected'; signature: string } | { kind: 'error'; reason: string };

/** `stream: OK` is clean, `stream: <name> FOUND` infected; any other answer is an error. */
export const verdictOf = (answer: string): Verdict => {
    const line = answer.replace(/\0+$/, '').trim();
    if (line === 'stream: OK') return { kind: 'clean' };
    const found = /^stream: (.+) FOUND$/.exec(line);
    if (found !== null) return { kind: 'infected', signature: found[1] };
    return { kind: 'error', reason: `clamd answered "${line.slice(0, 200)}"` };
};

const connectTo = (target: ScanTarget): Promise<Deno.Conn> =>
    target.transport === 'tcp'
        ? Deno.connect({ hostname: target.hostname, port: target.port })
        : Deno.connect({ transport: 'unix', path: target.path });

const writeAll = async (conn: Deno.Conn, bytes: Uint8Array): Promise<void> => {
    for (let at = 0; at < bytes.byteLength;) at += await conn.write(bytes.subarray(at));
};

/** Sends the frames and reads the answer up to its NUL; the deadline closes the connection. */
const talk = async (target: ScanTarget, frames: Iterable<Uint8Array>, ms: number): Promise<string> => {
    const conn = await connectTo(target);
    const timer = setTimeout(() => {
        try {
            conn.close();
        } catch {
            // closed already
        }
    }, ms);
    try {
        // clamd may answer and close before every frame is sent (a size limit): its answer still counts.
        void (async () => {
            for (const frame of frames) await writeAll(conn, frame);
        })().catch(() => {});
        const answer: number[] = [];
        const buffer = new Uint8Array(1_024);
        for (;;) {
            const n = await conn.read(buffer);
            if (n === null) break;
            const end = buffer.subarray(0, n).indexOf(0);
            answer.push(...buffer.subarray(0, end === -1 ? n : end));
            if (end !== -1 || answer.length > ANSWER_MAX_BYTES) break;
        }
        if (answer.length === 0) throw new Error('clamd closed the connection without an answer');
        return new TextDecoder().decode(new Uint8Array(answer));
    } finally {
        clearTimeout(timer);
        try {
            conn.close();
        } catch {
            // closed by the deadline
        }
    }
};

/** One file through clamd within `ms`; a failure of any kind is an error verdict, never a pass. */
export const scanBytes = async (target: ScanTarget, bytes: Uint8Array, ms = UPLOAD_SCAN_MS): Promise<Verdict> => {
    try {
        return verdictOf(await talk(target, instreamFrames(bytes), ms));
    } catch (error) {
        return { kind: 'error', reason: (error as Error).message ?? String(error) };
    }
};

/** `zPING` answered with `PONG`. */
export const ping = async (target: ScanTarget, ms = 2_000): Promise<boolean> => {
    try {
        return (await talk(target, [new TextEncoder().encode('zPING\0')], ms)).trim() === 'PONG';
    } catch {
        return false;
    }
};

// ---- R16-51: the scan of an upload ---------------------------------------

export const fileInfected = (field: string, signature: string): Exception =>
    new Exception('UNPROCESSABLE', `${field}: the file is infected`, {
        errorCode: 'FILE_INFECTED',
        field,
        signature,
    }, 422);

export const scanUnavailable = (): Exception =>
    new Exception('SERVICE_UNAVAILABLE', 'The upload scan is not available, try again later', {
        errorCode: 'SCAN_UNAVAILABLE',
        retryAfter: SCAN_RETRY_AFTER_S,
    }, 503);

export type ScanSettings = { target: ScanTarget | null; fail: ScanFail; ms?: number };

/** Each part in turn; the first infected one refuses the request, and the log names field, signature and caller. */
export const scanParts = async (
    settings: ScanSettings,
    parts: readonly UploadPart[],
    caller: Caller,
): Promise<void> => {
    if (settings.target === null) return;
    const who = caller.subject ?? 'anonymous';
    for (const part of parts) {
        const verdict = await scanBytes(settings.target, part.bytes, settings.ms);
        if (verdict.kind === 'clean') continue;
        if (verdict.kind === 'infected') {
            getLogger().warn({
                category: 'Files',
                message:
                    `an infected upload was refused: field ${part.field}, signature ${verdict.signature}, caller ${who}`,
            });
            count('esdm_upload_infected_total', { field: part.field }); // @v06
            throw fileInfected(part.field, verdict.signature);
        }
        if (settings.fail === 'closed') {
            getLogger().error({
                category: 'Files',
                message: `the upload scan failed, the upload is refused: ${verdict.reason}`,
            });
            throw scanUnavailable();
        }
        getLogger().warn({
            category: 'Files',
            message:
                `the upload scan failed, the file of ${part.field} is kept unscanned (UPLOAD_SCAN_FAIL=open): ${verdict.reason}`,
        });
    }
};

// ---- the health line and the setup of an isolate ---------------------------

let target: ScanTarget | null = null;
let lastPong = 0;
let pinging: ReturnType<typeof setInterval> | null = null;

/** R16-52: `ok` without a scanner or after a recent PONG; `degraded` until the first one. */
export const uploadsHealth = (): 'ok' | 'degraded' =>
    target === null || Date.now() - lastPong < SCAN_FRESH_MS ? 'ok' : 'degraded';

const pingOnce = async (): Promise<void> => {
    if (target !== null && await ping(target)) lastPong = Date.now();
};

/**
 * Reads UPLOAD_SCAN, UPLOAD_SCAN_FAIL and FILES_CORP and installs the scan and the download headers. A bad value ends
 * the process (exit 78) before it serves; a scanner that is down only makes the uploads degraded (decision 9).
 */
export const setupUploads = (): void => {
    let settings: ScanSettings;
    let corp: FilesCorp;
    try {
        settings = {
            target: scanTarget(Deno.env.get('UPLOAD_SCAN')),
            fail: scanFail(Deno.env.get('UPLOAD_SCAN_FAIL')),
        };
        corp = filesCorp(Deno.env.get('FILES_CORP'));
    } catch (error) {
        console.error(`configuration error: ${(error as Error).message}`);
        Deno.exit(78);
    }
    target = settings.target;
    setDownloadHeaders((headers, file) => fileHeaders(headers, file, corp));
    setUploadScan((parts, caller) => scanParts(settings, parts, caller));
    if (target === null || pinging !== null) return;
    void pingOnce();
    pinging = setInterval(() => void pingOnce(), SCAN_PING_MS);
    Deno.unrefTimer(pinging);
};
