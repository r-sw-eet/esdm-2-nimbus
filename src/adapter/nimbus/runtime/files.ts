// Files of upload fields (0012): the kind from the content, a pending file per upload, kept once its event is stored,
// dropped when the command is refused, swept when a crash left it; read back only by a caller a query shows it to.

import { Exception, getLogger } from '@nimbus-cqrs/core';
import { InvalidInputException } from '@nimbus-cqrs/core'; // @v05
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/core';
import { ulid } from '@std/ulid';
import { newId } from './reaction.ts';
import type { Context } from 'hono';
import type { Caller } from './caller.ts';
import { ANONYMOUS } from './caller.ts'; // @v05
import { downloadHeaders, namedDoor, scanUploads } from './doorChecks.ts'; // @v05
import { FILE_CORP } from './framing.ts'; // @v05
import { accessDenied, fileKind, notFound } from './errors.ts';
import { describe } from './failure.ts';
import { withMinted } from './fields.ts';

/** FILE_SNIFF_BYTES of the blueprint constants: the kind is read from this many first bytes only (R15-48). */
export const FILE_SNIFF_BYTES = 8_192;
/** PENDING_FILE_MS: a pending file older than this belongs to no request any more (R15-49). */
export const PENDING_FILE_MS = 3_600_000;
/** How often the pending files are swept beside the sweep at boot. */
export const PENDING_SWEEP_MS = 3_600_000;

export type UploadKind = 'image' | 'document' | 'any';

/** One upload field of a command, generated per command. */
export interface UploadField {
    kind: UploadKind;
    /** upload-max in bytes. */
    max: number;
    /** Every command that sets the field is public: then anyone reads the file (0012 section 5). */
    public: boolean;
    /** `x-data-class: personal`: the file lives under its data subject (0012 section 6). */
    personal: boolean;
}

export interface UploadSpec {
    fields: Readonly<Record<string, UploadField>>;
    /** The field of the body that names the data subject of personal files. */
    subject: string | null;
    /** A create whose personal files belong to the new record: the door mints its id when the body has none. */
    mint?: boolean;
    // @v05 {
    /** R16-1: the command's input schema, checked before the scan with each file field as a file id. */
    input?: { safeParse(data: unknown): { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } };
    // @v05 }
}

// ---- the kind (0012 section 2) -----------------------------------------

const starts = (bytes: Uint8Array, signature: number[], at = 0): boolean =>
    signature.every((byte, i) => bytes[at + i] === byte);

const text = (bytes: Uint8Array, from: number, to: number): string =>
    String.fromCharCode(...bytes.subarray(from, Math.min(to, bytes.length)));

const u16 = (bytes: Uint8Array, at: number) => bytes[at] | bytes[at + 1] << 8;
const u32 = (bytes: Uint8Array, at: number) => (u16(bytes, at) | u16(bytes, at + 2) << 16) >>> 0;

/** ODF names its format in an uncompressed `mimetype` entry; OOXML has a `[Content_Types].xml` entry. */
const zipType = (head: Uint8Array): string => {
    const names: string[] = [];
    let odf: string | null = null;
    for (let at = 0; at + 30 <= head.length && starts(head, [0x50, 0x4b, 0x03, 0x04], at);) {
        const nameLength = u16(head, at + 26);
        const extraLength = u16(head, at + 28);
        const size = u32(head, at + 18);
        const name = text(head, at + 30, at + 30 + nameLength);
        names.push(name);
        const data = at + 30 + nameLength + extraLength;
        if (name === 'mimetype' && u16(head, at + 8) === 0) odf = text(head, data, data + size);
        // An entry with a data descriptor names no size here; the next header cannot be found then.
        if ((u16(head, at + 6) & 0x08) !== 0) break;
        at = data + size;
    }
    if (odf !== null && /^application\/vnd\.oasis\.opendocument\.[a-z.-]+$/.test(odf)) return odf;
    if (names.includes('[Content_Types].xml')) {
        const part = names.find((n) => /^(word|xl|ppt)\//.test(n))?.split('/')[0];
        return part === 'word'
            ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            : part === 'xl'
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : part === 'ppt'
            ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
            : 'application/vnd.openxmlformats-officedocument';
    }
    return 'application/zip';
};

/** Valid UTF-8 without NUL in the first bytes; a character cut at the end of the window still counts. */
const isText = (head: Uint8Array, whole: boolean): boolean => {
    if (head.includes(0)) return false;
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: !whole });
        return true;
    } catch {
        return false;
    }
};

/** The type of a file from its first FILE_SNIFF_BYTES only, never from its name (R15-48). */
export const sniff = (bytes: Uint8Array): string => {
    const head = bytes.subarray(0, FILE_SNIFF_BYTES);
    if (starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
    if (starts(head, [0xff, 0xd8, 0xff])) return 'image/jpeg';
    if (text(head, 0, 6) === 'GIF87a' || text(head, 0, 6) === 'GIF89a') return 'image/gif';
    if (text(head, 0, 4) === 'RIFF' && text(head, 8, 12) === 'WEBP') return 'image/webp';
    if (text(head, 0, 5) === '%PDF-') return 'application/pdf';
    if (starts(head, [0x50, 0x4b, 0x03, 0x04])) return zipType(head);
    if (starts(head, [0x4d, 0x5a])) return 'application/x-msdownload';
    if (starts(head, [0x7f, 0x45, 0x4c, 0x46])) return 'application/x-executable';
    if (isText(head, bytes.length <= FILE_SNIFF_BYTES)) return 'text/plain; charset=utf-8';
    return 'application/octet-stream';
};

// OOXML whose part folder lies past the first entries is still a document: its content types entry came first.
const DOCUMENTS =
    /^(application\/pdf|application\/vnd\.oasis\.opendocument\.|application\/vnd\.openxmlformats-officedocument|text\/plain)/;

/** Whether a detected type is of the kind an upload field takes. */
export const fitsKind = (kind: UploadKind, type: string): boolean =>
    kind === 'any' || (kind === 'image' ? type.startsWith('image/') : DOCUMENTS.test(type));

/** Every file of the request with its detected type; one of a wrong kind is 415 (0012 section 2). */
export const sniffed = (
    spec: UploadSpec,
    files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
): { field: string; bytes: Uint8Array<ArrayBuffer>; type: string }[] =>
    [...files].map(([field, bytes]) => {
        const type = sniff(bytes);
        if (!fitsKind(spec.fields[field].kind, type)) throw fileKind(field, type);
        return { field, bytes, type };
    });

// ---- the store (local) -------------------------------------------------

interface FileMeta {
    path: string;
    type: string;
    size: number;
    public: boolean;
    state: 'pending' | 'kept';
    at: number;
}

const FILE_ID = /^file_[0-9A-HJKMNP-TV-Z]{26}$/;

/** UPLOAD_ENDPOINT is the folder of the `local` store. */
export const fileRoot = (): string => (Deno.env.get('UPLOAD_ENDPOINT') || 'files').replace(/\/+$/, '');

const metaPath = (id: string) => `${fileRoot()}/.meta/${id}.json`;

/** A tenant or subject as one path segment that never climbs out of its folder. */
const segment = (value: string | null): string =>
    value === null || value === '' ? '_' : encodeURIComponent(value).replace(/^\./, '%2E');

const writeMeta = async (id: string, meta: FileMeta): Promise<void> => {
    const path = metaPath(id);
    await Deno.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
    const temp = `${path}.${crypto.randomUUID()}.tmp`;
    await Deno.writeTextFile(temp, JSON.stringify(meta));
    await Deno.rename(temp, path);
};

const readMeta = async (id: string): Promise<FileMeta | null> => {
    if (!FILE_ID.test(id)) return null;
    try {
        return JSON.parse(await Deno.readTextFile(metaPath(id)));
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) return null;
        throw error;
    }
};

const removeFile = async (path: string): Promise<void> => {
    await Deno.remove(path).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
};

/**
 * Stores the files as pending under `<tenant>/<file id>`, personal ones under `<tenant>/persons/<subject>/<file id>`,
 * and puts their minted ids into the data (0012 section 3).
 */
export const storePending = async (
    spec: UploadSpec,
    caller: Caller,
    data: Record<string, unknown>,
    files: { field: string; bytes: Uint8Array<ArrayBuffer>; type: string }[],
): Promise<string[]> => {
    const ids: string[] = [];
    // R15-66: the record a create makes is the data subject; its id is known before the files are stored.
    if (spec.mint === true && spec.subject !== null && (data[spec.subject] ?? '') === '') data[spec.subject] = newId();
    // @v05 {
    // R16-1, R16-51: the fields are checked, then every part is scanned after its size and kind check, before any file
    // id is minted.
    checkUploadInput(spec, data);
    await scanUploads(files, caller);
    // @v05 }
    try {
        for (const { field, bytes, type } of files) {
            const id = 'file_' + ulid();
            const subject = spec.subject === null ? null : data[spec.subject];
            const folder = spec.fields[field].personal
                ? `${segment(caller.tenant)}/persons/${segment(typeof subject === 'string' ? subject : null)}`
                : segment(caller.tenant);
            const path = `${folder}/${id}`;
            await Deno.mkdir(`${fileRoot()}/${folder}`, { recursive: true });
            await Deno.writeFile(`${fileRoot()}/${path}`, bytes);
            ids.push(id);
            await writeMeta(id, {
                path,
                type,
                size: bytes.byteLength,
                public: spec.fields[field].public,
                state: 'pending',
                at: Date.now(),
            });
            // A custom upload field is named `<property>.<field>` (R15-90).
            const [property, custom] = field.split('.', 2);
            if (custom === undefined) data[field] = id;
            else data[property] = { ...(data[property] as Record<string, unknown> | undefined ?? {}), [custom]: id };
        }
    } catch (error) {
        await dropPending(ids);
        throw error;
    }
    return ids;
};

// @v05 {
/** A well-formed file id that stands for a file not stored yet. */
const PLACEHOLDER_ID = 'file_' + '0'.repeat(26);

/** R16-1: the refusal the router would give the data, with every upload field holding a file id. */
export const checkUploadInput = (spec: UploadSpec, data: Record<string, unknown>): void => {
    if (spec.input === undefined) return;
    const filled: Record<string, unknown> = { ...data };
    for (const field of Object.keys(spec.fields)) {
        const [property, custom] = field.split('.', 2);
        const inner = filled[property] as Record<string, unknown> | undefined;
        filled[property] = custom === undefined ? PLACEHOLDER_ID : { ...inner, [custom]: PLACEHOLDER_ID };
    }
    const parsed = spec.input.safeParse(filled);
    if (parsed.success) return;
    const issues = (parsed.error?.issues ?? []).map((issue) => ({ ...issue, path: ['data', ...issue.path] }));
    throw new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues });
};

// @v05 }
/** The files of a stored event: from now on they answer reads (R15-49). */
export const keepPending = async (ids: string[]): Promise<void> => {
    for (const id of ids) {
        const meta = await readMeta(id);
        if (meta !== null && meta.state === 'pending') await writeMeta(id, { ...meta, state: 'kept' });
    }
};

/** The files of a refused or failed command; a file kept already stays. */
export const dropPending = async (ids: string[]): Promise<void> => {
    for (const id of ids) {
        const meta = await readMeta(id);
        if (meta === null || meta.state !== 'pending') continue;
        await removeFile(`${fileRoot()}/${meta.path}`);
        await removeFile(metaPath(id));
    }
};

const KEEP_ATTEMPTS = 3;

/** The stored event refers to the files from now on: a failed keep is tried again, never answered as a refusal. */
const keepStored = async (ids: string[]): Promise<void> => {
    for (let attempt = 1;; attempt++) {
        try {
            return await keepPending(ids);
        } catch (error) {
            if (attempt >= KEEP_ATTEMPTS) {
                getLogger().error({ category: 'Files', message: 'stored files stay pending', error: error as Error });
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
        }
    }
};

/**
 * Runs the command of the files: kept once it answers, dropped when it is refused (4xx). Any other failure leaves
 * them pending, since the event may be stored; the sweep settles them.
 */
export const withFiles = async <T>(ids: string[], run: () => Promise<T>): Promise<T> => {
    let result: T;
    try {
        result = await withMinted(ids, run);
    } catch (error) {
        if (error instanceof Exception && (error.statusCode ?? 500) < 500) await dropPending(ids);
        throw error;
    }
    await keepStored(ids);
    return result;
};

/** Deletes the pending files older than PENDING_FILE_MS: what a crash between store and keep left (R15-49). */
export const sweepPending = async (now = Date.now()): Promise<number> => {
    let swept = 0;
    try {
        for await (const entry of Deno.readDir(`${fileRoot()}/.meta`)) {
            const id = entry.name.replace(/\.json$/, '');
            if (!entry.isFile || !FILE_ID.test(id)) continue;
            const meta = await readMeta(id).catch(() => null);
            if (meta === null || meta.state !== 'pending' || now - meta.at < PENDING_FILE_MS) continue;
            await dropPending([id]);
            swept++;
        }
    } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return swept;
};

let sweeping: ReturnType<typeof setInterval> | null = null;

/** The sweep at boot and then once per PENDING_SWEEP_MS. */
export const startFileSweep = async (): Promise<void> => {
    await sweepPending();
    if (sweeping !== null) return;
    const timer = setInterval(
        () =>
            void sweepPending().catch((error) =>
                getLogger().warn({ category: 'Files', message: `the pending files were not swept: ${describe(error)}` })
            ),
        PENDING_SWEEP_MS,
    );
    Deno.unrefTimer(timer);
    sweeping = timer;
};

/** `forget` of a data subject deletes the person's files in every tenant (0012 section 6). */
export const forgetFiles = async (subject: string): Promise<void> => {
    try {
        for await (const tenant of Deno.readDir(fileRoot())) {
            if (!tenant.isDirectory || tenant.name === '.meta') continue;
            await Deno.remove(`${fileRoot()}/${tenant.name}/persons/${segment(subject)}`, { recursive: true })
                .catch((error) => {
                    if (!(error instanceof Deno.errors.NotFound)) throw error;
                });
        }
    } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
};

// @v06 {
/** One kept personal file of a data subject (R17-125): its id, the tenant folder, its detected type, size and time. */
export interface PersonalFile {
    id: string;
    tenant: string | null;
    type: string;
    size: number;
    createdAt: string;
}

/** The kept files under `<tenant>/persons/<subject>/` in every tenant folder, by id (0012 section 6). */
export const personalFiles = async (subject: string): Promise<PersonalFile[]> => {
    const out: PersonalFile[] = [];
    try {
        for await (const tenant of Deno.readDir(fileRoot())) {
            if (!tenant.isDirectory || tenant.name === '.meta' || tenant.name === 'exports') continue;
            const folder = `${fileRoot()}/${tenant.name}/persons/${segment(subject)}`;
            try {
                for await (const entry of Deno.readDir(folder)) {
                    const meta = entry.isFile ? await readMeta(entry.name) : null;
                    if (meta === null || meta.state !== 'kept') continue;
                    out.push({
                        id: entry.name,
                        tenant: tenant.name === '_' ? null : decodeURIComponent(tenant.name),
                        type: meta.type,
                        size: meta.size,
                        createdAt: new Date(meta.at).toISOString(),
                    });
                }
            } catch (error) {
                if (!(error instanceof Deno.errors.NotFound)) throw error;
            }
        }
    } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};

/** The bytes of a kept file in pieces; null when it is gone. */
export const fileBytes = async (id: string): Promise<AsyncIterable<Uint8Array> | null> => {
    const meta = await readMeta(id);
    if (meta === null || meta.state !== 'kept') return null;
    try {
        return (await Deno.open(`${fileRoot()}/${meta.path}`, { read: true })).readable;
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) return null;
        throw error;
    }
};

// @v06 }
// ---- reading a file (0012 section 5, R15-50) ---------------------------

/** A query whose read model may hold file ids: who passes its door and which of its rows the caller sees. */
export interface FileReader {
    collection: string;
    /** The columns that hold file ids. */
    fields: readonly string[];
    /** The door's actors; null on a public query. */
    actors: readonly string[] | null;
    /** The row rule as a store filter; null without one. */
    rows: ((caller: Caller) => Record<string, unknown>) | null;
    /** File columns whose ids are personal values: the row holds a reference, the join puts the newest id in. */
    personal?: {
        columns: readonly (readonly [column: string, subject: string])[];
        join(rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
    };
}

/** The data subject of a personal file, from its path `<tenant>/persons/<subject>/<file id>`. */
const subjectOf = (path: string): string | null => {
    const parts = path.split('/');
    return parts.length === 4 && parts[1] === 'persons' ? decodeURIComponent(parts[2]) : null;
};

const PERSONAL_PAGE = 100;

const showsPersonal = async (
    personal: NonNullable<FileReader['personal']>,
    find: (holds: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>,
    subject: string,
    id: string,
): Promise<boolean> => {
    const held = async (page: Record<string, unknown>[]): Promise<boolean> =>
        (await personal.join(page)).some((row) => personal.columns.some(([column]) => row[column] === id));
    const subjects = [...new Set(personal.columns.map(([, column]) => column))];
    let page: Record<string, unknown>[] = [];
    for await (const row of find({ $or: subjects.map((column) => ({ [column]: subject })) })) {
        page.push(row);
        if (page.length < PERSONAL_PAGE) continue;
        if (await held(page)) return true;
        page = [];
    }
    return page.length > 0 && await held(page);
};

const shows = async (reader: FileReader, caller: Caller, id: string, path: string): Promise<boolean> => {
    if (reader.actors !== null && !caller.actors.some((actor) => reader.actors!.includes(actor))) return false;
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    const collection = db.collection(reader.collection);
    const allowed = (holds: Record<string, unknown>): Record<string, unknown> =>
        reader.rows === null ? holds : { $and: [holds, reader.rows(caller)] };
    if (reader.fields.length > 0) {
        const holds = { $or: reader.fields.map((field) => ({ [field]: id })) };
        if (await collection.findOne(allowed(holds), { projection: { _id: 1 } }) !== null) return true;
    }
    const subject = reader.personal === undefined ? null : subjectOf(path);
    if (subject === null) return false;
    return await showsPersonal(reader.personal!, (holds) => collection.find(allowed(holds)), subject, id);
};

/** GET /files/<id>: a kept file to anyone when it is public, else to a caller a query shows it to. */
export const fileAnswer = async (
    c: Context,
    readers: readonly FileReader[],
    callerOf: (c: Context) => Promise<Caller>,
): Promise<Response> => {
    const id = c.req.param('id') ?? '';
    const meta = await readMeta(id);
    if (meta === null || meta.state !== 'kept') throw notFound();
    if (!meta.public) {
        const caller = await callerOf(c);
        await namedDoor(c, 'files', caller); // @v05
        let seen = false;
        for (const reader of readers) if (!seen) seen = await shows(reader, caller, id, meta.path);
        if (!seen) throw accessDenied('files');
    }
    if (meta.public) await namedDoor(c, 'files', ANONYMOUS); // @v05
    let bytes: Uint8Array<ArrayBuffer>;
    try {
        bytes = await Deno.readFile(`${fileRoot()}/${meta.path}`);
    } catch (error) {
        // A forgotten person's file: the bytes are gone, the record of them goes too.
        if (error instanceof Deno.errors.NotFound) {
            await removeFile(metaPath(id));
            throw notFound();
        }
        throw error;
    }
    // @v05 {
    // R16-50: attachment, file CSP and resource policy come from the download hook.
    const headers = downloadHeaders({
        'Content-Type': meta.type,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': meta.public ? 'public, max-age=300' : 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
    }, { id, type: meta.type, public: meta.public });
    const corp = headers['Cross-Origin-Resource-Policy'];
    if (corp !== undefined) c.set(FILE_CORP, corp);
    return new Response(bytes, { headers });
    // @v05 }
    // @v04 {
    // return new Response(bytes, {
    //     headers: {
    //         'Content-Type': meta.type,
    //         'Content-Length': String(bytes.byteLength),
    //         'Cache-Control': meta.public ? 'public, max-age=300' : 'private, no-store',
    //         'X-Content-Type-Options': 'nosniff',
    //     },
    // });
    // @v04 }
};
