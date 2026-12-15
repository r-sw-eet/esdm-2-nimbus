// The checks of R16-1 between the token and the actor list, and the hooks of uploads and downloads. The parts fill
// them at boot through the setters (src/hooks.ts); an app without a part keeps the empty defaults, which pass all.

import type { Context } from 'hono';
import { ANONYMOUS, type Caller } from './caller.ts';

/** `rate-key` kinds (R16-7). */
export type RateKey = 'caller' | 'tenant' | 'address';

/** A door's rate limit as the model gives it (R16-5): `count` per `windowS` seconds, `burst`, and the key kinds. */
export interface RateLimitSpec {
    count: number;
    windowS: number;
    burst: number;
    key: readonly RateKey[];
}

/** What the checks read of a door: its name for limits and challenges, its route, and the marks of the model. */
export interface DoorMarks {
    /** The door name of R16-5: a command or query name, `auth/<verb>`, `files`, `inbound/<route>`, ... */
    name: string;
    path: string;
    /** R16-5; absent or null: the default of the domain or of the settings file, if any. */
    limit?: RateLimitSpec | null;
    /** R16-15: the door takes a challenge. */
    challenge?: boolean;
    /** R16-35: the door needs a second factor. */
    factor?: boolean;
}

/** One check of a slot; it passes by returning and refuses by throwing the answer of section A. */
export type DoorCheck = (c: Context, door: DoorMarks, caller: Caller) => Promise<void>;

const pass: DoorCheck = () => Promise.resolve();

const checks: { rate: DoorCheck; factor: DoorCheck; challenge: DoorCheck } = {
    rate: pass,
    factor: pass,
    challenge: pass,
};

/** R16-11: the rate check (429). */
export const setRateCheck = (check: DoorCheck): void => void (checks.rate = check);
/** R16-35: the second factor (401 FACTOR_REQUIRED). */
export const setFactorCheck = (check: DoorCheck): void => void (checks.factor = check);
/** R16-17: the challenge (428, 403, 503 BUSY). */
export const setChallengeCheck = (check: DoorCheck): void => void (checks.challenge = check);

/**
 * R16-1 after the token: the rate limit, then the second factor or the challenge (a door never has both). The gate
 * calls it before the actor list, an open door with a limit or a challenge mark calls it in place of the gate.
 */
export const afterToken = async (c: Context, door: DoorMarks, caller: Caller): Promise<void> => {
    await checks.rate(c, door, caller);
    await checks.factor(c, door, caller);
    await checks.challenge(c, door, caller);
};

// ---- doors the runtime defines -----------------------------------------

const marks = new Map<string, Omit<DoorMarks, 'name' | 'path'>>();

/** The marks of doors that are no model door (`auth/<verb>`, `access/<command>`, `files`, ...), from src/hooks.ts. */
export const setDoorMarks = (entries: Record<string, Omit<DoorMarks, 'name' | 'path'>>): void => {
    for (const [name, entry] of Object.entries(entries)) marks.set(name, entry);
};

/** The marks of a runtime door; empty without any. */
export const doorMarks = (name: string): Omit<DoorMarks, 'name' | 'path'> => marks.get(name) ?? {};

/** {@linkcode afterToken} for a door of the runtime, by its R16-5 name. */
export const namedDoor = (c: Context, name: string, caller: Caller = ANONYMOUS): Promise<void> =>
    afterToken(c, { name, path: name, ...doorMarks(name) }, caller);

// ---- uploads and downloads ---------------------------------------------

/** One file part after its size and kind check, before any file id is minted. */
export interface UploadPart {
    field: string;
    bytes: Uint8Array<ArrayBuffer>;
    type: string;
}

/** R16-51: refuses an infected file (422) or a failed scan (503) by throwing; returns when every part is clean. */
export type UploadScan = (parts: readonly UploadPart[], caller: Caller) => Promise<void>;

/** A stored file as the download answers it. */
export interface DownloadFile {
    id: string;
    type: string;
    public: boolean;
}

/** R16-50: the headers of a download, from the headers of 0.4. */
export type DownloadHeaders = (headers: Record<string, string>, file: DownloadFile) => Record<string, string>;

let scan: UploadScan = () => Promise.resolve();
let download: DownloadHeaders = (headers) => headers;

export const setUploadScan = (check: UploadScan): void => void (scan = check);
export const setDownloadHeaders = (headers: DownloadHeaders): void => void (download = headers);

/** Runs the scan of R16-51 over the file parts of one request. */
export const scanUploads = (parts: readonly UploadPart[], caller: Caller): Promise<void> => scan(parts, caller);

/** The headers of one download answer. */
export const downloadHeaders = (headers: Record<string, string>, file: DownloadFile): Record<string, string> =>
    download(headers, file);
