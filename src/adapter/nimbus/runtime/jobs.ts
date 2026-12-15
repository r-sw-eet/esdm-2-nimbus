// Background jobs of the exports (R17-108 to R17-113): the rows of `export_jobs` in PostgreSQL, the file of a job in
// the 0012 file store under `exports/<job id>` (sealed in chunks with a key ring), the two job routes, the runner of
// the worker with its lease, and the sweep. One machinery for every door that answers in the background.

import process from 'node:process';
import { createHash } from 'node:crypto';
import { Exception, getLogger } from '@nimbus-cqrs/core';
import { ulid } from '@std/ulid';
import type { Context, Hono } from 'hono';
import { commands, SCHEMA_LOCK, SCHEMA_LOCK_TIMEOUT_MS, setupEventStore, type Sql } from './db.ts';
import type { Caller } from '../shared/caller.ts';
import { clockNow } from '../shared/clock.ts';
import { accessDenied, Misconfigured, tokenMissing } from '../shared/errors.ts';
import { describe } from '../shared/failure.ts';
import { bearer, type DoorSpec, gate } from '../shared/gate.ts';

/** EXPORT_JOB_MAX_MS: a job running longer fails. */
export const EXPORT_JOB_MAX_MS = 3_600_000;
/** EXPORT_JOB_LEASE_MS: a runner renews its lease after every chunk; a lost one puts the job back. */
export const EXPORT_JOB_LEASE_MS = 60_000;
/** EXPORT_JOB_ATTEMPTS: starts of one job before it fails. */
export const EXPORT_JOB_ATTEMPTS = 3;
/** EXPORT_JOBS_PER_WORKER: jobs one worker runs at once. */
export const EXPORT_JOBS_PER_WORKER = 1;
/** EXPORT_JOBS_PER_CALLER: open (queued or running) jobs of one caller. */
export const EXPORT_JOBS_PER_CALLER = 3;
/** EXPORT_KEEP_MS: a ready file is kept this long after it was finished, its expired row as long again. */
export const EXPORT_KEEP_MS = 86_400_000;
/** EXPORT_SWEEP_MS: the sweep of expired files runs at boot and then this often. */
export const EXPORT_SWEEP_MS = 600_000;
/** EXPORT_SEAL_CHUNK_BYTES: the plain bytes of one sealed chunk. */
export const EXPORT_SEAL_CHUNK_BYTES = 65_536;
/** How often an idle runner looks for a queued job. */
export const EXPORT_JOB_POLL_MS = 1_000;
/** The `Retry-After` of a status while the job is open, and of EXPORT_JOBS_BUSY. */
export const EXPORT_RETRY_S = 5;

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const JOB_ID = /^job_[0-9A-HJKMNP-TV-Z]{26}$/;

export type JobStatus = 'queued' | 'running' | 'ready' | 'failed' | 'expired';
export type JobKind = 'query' | 'personal';

/** One row of `export_jobs` (blueprint section D). */
export interface JobRow {
    id: string;
    kind: JobKind;
    door: string;
    format: string;
    locale: string | null;
    ownerSubject: string;
    ownerReal: string | null;
    ownerTenant: string | null;
    subject: string | null;
    status: JobStatus;
    attempts: number;
    total: number;
    size: number | null;
    sha256: string | null;
    keyId: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    expiresAt: string | null;
}

/** What a door that answers in the background gives the job machinery, registered under its door name. */
export interface JobDoor {
    /** The door's gate: its actor list must still hold on both job routes (R17-111). */
    readonly spec: DoorSpec;
    /** The headers of the door's synchronous answer for the file (R17-110). */
    headers(job: JobRow): Record<string, string>;
    /** The file of the job: its total and its bytes, one piece per chunk of rows; the runner renews per piece. */
    file(job: JobRow, request: unknown): Promise<{ total: number; pieces: AsyncIterable<Uint8Array> }>;
}

const doors = new Map<string, JobDoor>();

/** Registers the door of a job (the export of a query, the personal export of 0019). */
export const registerJobDoor = (door: string, handler: JobDoor): void => void doors.set(door, handler);

// ---- keys: an app with the key ring seals the file and the request (R17-113) ----------------------------------

/** The current key of the ring and the key of a key id (null when the ring no longer has it). */
export interface JobKeys {
    current(): Promise<{ id: string; key: CryptoKey }>;
    keyOf(id: string): Promise<CryptoKey | null>;
}

let keys: JobKeys | null = null;

/** The ring of the app; without one the files are written plain. */
export const useJobKeys = (ring: JobKeys): void => void (keys = ring);

const encoder = new TextEncoder();

const sealChunk = async (key: CryptoKey, ad: string, plain: Uint8Array): Promise<Uint8Array> => {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: nonce, additionalData: encoder.encode(ad) },
            key,
            plain as BufferSource,
        ),
    );
    const out = new Uint8Array(NONCE_BYTES + sealed.byteLength);
    out.set(nonce, 0);
    out.set(sealed, NONCE_BYTES);
    return out;
};

const openChunk = async (key: CryptoKey, ad: string, chunk: Uint8Array): Promise<Uint8Array> =>
    new Uint8Array(
        await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: chunk.slice(0, NONCE_BYTES), additionalData: encoder.encode(ad) },
            key,
            chunk.slice(NONCE_BYTES) as BufferSource,
        ),
    );

/** The additional data of a chunk: `exports/<job id>|<chunk index>|<1 for the last chunk, else 0>`. */
export const chunkAd = (id: string, index: number, last: boolean): string => `exports/${id}|${index}|${last ? 1 : 0}`;

const REQUEST_AD = (id: string) => `exports/${id}|request`;

const sealRequest = async (id: string, request: unknown): Promise<{ text: string; keyId: string | null }> => {
    const text = JSON.stringify(request);
    if (keys === null) return { text, keyId: null };
    const { id: keyId, key } = await keys.current();
    return { text: btoa(String.fromCharCode(...await sealChunk(key, REQUEST_AD(id), encoder.encode(text)))), keyId };
};

const openRequest = async (id: string, text: string, keyId: string | null): Promise<unknown> => {
    if (keyId === null || keys === null) return JSON.parse(text);
    const key = await keys.keyOf(keyId);
    if (key === null) throw new Error(`no key of the ring has the key id ${keyId}`);
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(await openChunk(key, REQUEST_AD(id), bytes)));
};

// ---- the file ------------------------------------------------------------------------------------------------

/** The folder of the `local` file store (UPLOAD_ENDPOINT, as 0012). */
const fileRoot = (): string => (Deno.env.get('UPLOAD_ENDPOINT') || 'files').replace(/\/+$/, '');

/** Where the file of a job lives. */
export const jobFilePath = (id: string): string => `${fileRoot()}/exports/${id}`;

const removeFile = (path: string): Promise<void> =>
    Deno.remove(path).catch((error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
    });

/** Writes the plain pieces as the file of a job, sealed in chunks when there is a key; answers size, hash, key id. */
export const writeJobFile = async (
    id: string,
    pieces: AsyncIterable<Uint8Array>,
): Promise<{ size: number; sha256: string; keyId: string | null }> => {
    const path = jobFilePath(id);
    await Deno.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
    const temp = `${path}.${crypto.randomUUID()}.tmp`;
    const file = await Deno.open(temp, { write: true, create: true, truncate: true });
    const hash = createHash('sha256');
    let size = 0;
    const sealing = keys === null ? null : await keys.current();
    let pending = new Uint8Array(0);
    let index = 0;
    const writeAll = async (bytes: Uint8Array) => {
        for (let done = 0; done < bytes.byteLength;) done += await file.write(bytes.subarray(done));
    };
    try {
        for await (const piece of pieces) {
            hash.update(piece);
            size += piece.byteLength;
            if (sealing === null) {
                await writeAll(piece);
                continue;
            }
            const joined = new Uint8Array(pending.byteLength + piece.byteLength);
            joined.set(pending, 0);
            joined.set(piece, pending.byteLength);
            pending = joined;
            // The last chunk is sealed only at the end, so one full chunk always waits.
            while (pending.byteLength > EXPORT_SEAL_CHUNK_BYTES) {
                const plain = pending.slice(0, EXPORT_SEAL_CHUNK_BYTES);
                pending = pending.slice(EXPORT_SEAL_CHUNK_BYTES);
                await writeAll(await sealChunk(sealing.key, chunkAd(id, index++, false), plain));
            }
        }
        if (sealing !== null) await writeAll(await sealChunk(sealing.key, chunkAd(id, index, true), pending));
    } catch (error) {
        file.close();
        await removeFile(temp);
        throw error;
    }
    file.close();
    await Deno.rename(temp, path);
    return { size, sha256: hash.digest('hex'), keyId: sealing?.id ?? null };
};

const readFull = async (file: Deno.FsFile, length: number): Promise<Uint8Array> => {
    const buffer = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
        const n = await file.read(buffer.subarray(filled));
        if (n === null) break;
        filled += n;
    }
    return buffer.subarray(0, filled);
};

/** The plain bytes of a job's file as a stream; a sealed chunk that does not open ends it with an error. */
export const readJobFile = async (job: Pick<JobRow, 'id' | 'keyId'>): Promise<ReadableStream<Uint8Array>> => {
    const file = await Deno.open(jobFilePath(job.id), { read: true });
    const key = job.keyId === null || keys === null ? null : await keys.keyOf(job.keyId);
    if (job.keyId !== null && key === null) {
        file.close();
        throw new Error(`no key of the ring has the key id ${job.keyId}`);
    }
    const sealedSize = NONCE_BYTES + EXPORT_SEAL_CHUNK_BYTES + TAG_BYTES;
    let index = 0;
    let next: Uint8Array | null = null;
    let closed = false;
    const close = () => {
        if (!closed) file.close();
        closed = true;
    };
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                if (key === null) {
                    const bytes = await readFull(file, EXPORT_SEAL_CHUNK_BYTES);
                    if (bytes.byteLength > 0) controller.enqueue(bytes);
                    if (bytes.byteLength < EXPORT_SEAL_CHUNK_BYTES) {
                        close();
                        controller.close();
                    }
                    return;
                }
                const chunk: Uint8Array = next ?? await readFull(file, sealedSize);
                next = chunk.byteLength < sealedSize ? new Uint8Array(0) : await readFull(file, sealedSize);
                const last = next.byteLength === 0;
                controller.enqueue(await openChunk(key, chunkAd(job.id, index++, last), chunk));
                if (last) {
                    close();
                    controller.close();
                }
            } catch (error) {
                close();
                controller.error(error);
            }
        },
        cancel: () => close(),
    });
};

// ---- the rows ------------------------------------------------------------------------------------------------

const TABLE = [
    `CREATE TABLE IF NOT EXISTS export_jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        door TEXT NOT NULL,
        format TEXT NOT NULL,
        locale TEXT,
        request TEXT NOT NULL,
        owner_subject TEXT NOT NULL,
        owner_real TEXT,
        owner_tenant TEXT,
        subject TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        total BIGINT NOT NULL,
        size BIGINT,
        sha256 TEXT,
        key_id TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        expires_at TIMESTAMPTZ,
        lease_until TIMESTAMPTZ
    )`,
    'CREATE INDEX IF NOT EXISTS export_jobs_status ON export_jobs (status, created_at)',
    'CREATE INDEX IF NOT EXISTS export_jobs_owner ON export_jobs (owner_subject, status)',
    'CREATE INDEX IF NOT EXISTS export_jobs_subject ON export_jobs (subject)',
];

/** On EventSourcingDB without personal data no store module opens PostgreSQL: the jobs open it from PG_URL. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    const url = process.env.PG_URL;
    if (url === undefined || url === '') {
        throw new Misconfigured('PG_URL must be set: the export jobs live in PostgreSQL');
    }
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    setupEventStore(url, 2);
};

/** One statement on the pool of the command reads, so the appends of the store never wait for a job. */
const db = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return commands().call(query, 10_000);
};

/** Boot of both roles: the table, made by the app's role, which owns it; without PG_URL exit 78. */
export const prepareJobs = async (): Promise<void> => {
    opened();
    const [have] = await db((sql) => sql`SELECT to_regclass('export_jobs') IS NOT NULL AS present`);
    if (have.present === true) return;
    await db((sql) =>
        sql.unsafe([
            `SELECT set_config('statement_timeout', '0', true), set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
            `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
            ...TABLE,
        ].join(';\n'))
    );
};

const iso = (
    value: unknown,
): string | null => (value === null || value === undefined ? null : new Date(value as string).toISOString());

// deno-lint-ignore no-explicit-any
const rowOf = (row: Record<string, any>): JobRow => ({
    id: String(row.id),
    kind: row.kind as JobKind,
    door: String(row.door),
    format: String(row.format),
    locale: row.locale ?? null,
    ownerSubject: String(row.owner_subject),
    ownerReal: row.owner_real ?? null,
    ownerTenant: row.owner_tenant ?? null,
    subject: row.subject ?? null,
    status: row.status as JobStatus,
    attempts: Number(row.attempts),
    total: Number(row.total),
    size: row.size === null ? null : Number(row.size),
    sha256: row.sha256 ?? null,
    keyId: row.key_id ?? null,
    createdAt: iso(row.created_at)!,
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
    expiresAt: iso(row.expires_at),
});

const logState = (job: Pick<JobRow, 'id' | 'door' | 'ownerSubject'>, status: JobStatus, why = ''): void =>
    getLogger().info({
        category: 'Exports',
        message: `export job ${job.id} of ${job.door} by ${job.ownerSubject}: ${status}${
            why === '' ? '' : ` (${why})`
        }`,
    });

/** 429 EXPORT_JOBS_BUSY (R17-112). */
export const jobsBusy = (): Exception =>
    new Exception('TOO_MANY_REQUESTS', `At most ${EXPORT_JOBS_PER_CALLER} exports may run at once for one caller`, {
        errorCode: 'EXPORT_JOBS_BUSY',
        retryAfter: EXPORT_RETRY_S,
    }, 429);

/** 409 EXPORT_NOT_READY (R17-110). */
export const notReady = (status: JobStatus): Exception =>
    new Exception('CONFLICT', 'The export is not ready', { errorCode: 'EXPORT_NOT_READY', status }, 409);

/** 410 EXPORT_EXPIRED (R17-110). */
export const expired = (): Exception =>
    new Exception('GONE', 'The export has expired', { errorCode: 'EXPORT_EXPIRED' }, 410);

/** What a door gives to make a job. */
export interface NewJob {
    kind: JobKind;
    door: string;
    format: string;
    locale: string | null;
    request: unknown;
    owner: Caller;
    /** The data subject of a personal export; null for the export of a query. */
    subject: string | null;
    total: number;
}

/** R17-108, R17-112: a queued job, or 429 when the caller has EXPORT_JOBS_PER_CALLER open ones. */
export const createJob = async (input: NewJob): Promise<JobRow> => {
    if (input.owner.subject === null) throw new Error('an anonymous caller gets no job');
    const id = 'job_' + ulid();
    const { text, keyId } = await sealRequest(id, input.request);
    const now = new Date(clockNow()).toISOString();
    const rows = await db((sql) =>
        sql`INSERT INTO export_jobs (id, kind, door, format, locale, request, owner_subject, owner_real, owner_tenant,
                subject, status, attempts, total, key_id, created_at)
            SELECT ${id}, ${input.kind}, ${input.door}, ${input.format}, ${input.locale}, ${text},
                ${input.owner.subject}, ${input.owner.realSubject}, ${input.owner.tenant}, ${input.subject}, 'queued', 0,
                ${input.total}, ${keyId}, ${now}::timestamptz
            WHERE (SELECT count(*) FROM export_jobs WHERE owner_subject = ${input.owner.subject}
                AND status IN ('queued', 'running')) < ${EXPORT_JOBS_PER_CALLER}
            RETURNING *`
    );
    if (rows.length === 0) throw jobsBusy();
    const job = rowOf(rows[0]);
    logState(job, 'queued');
    return job;
};

/** The row of a job id, or null. */
export const jobOf = async (id: string): Promise<JobRow | null> => {
    if (!JOB_ID.test(id)) return null;
    const rows = await db((sql) => sql`SELECT * FROM export_jobs WHERE id = ${id}`);
    return rows.length === 0 ? null : rowOf(rows[0]);
};

/** The answer of a job (R17-108, R17-109). */
export const jobView = (job: JobRow, full = true): Record<string, unknown> =>
    full
        ? {
            job: job.id,
            door: job.door,
            format: job.format,
            status: job.status,
            total: job.total,
            createdAt: job.createdAt,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            expiresAt: job.expiresAt,
            size: job.size,
            sha256: job.sha256,
            file: `/exports/${job.id}/file`,
        }
        : {
            job: job.id,
            door: job.door,
            format: job.format,
            status: job.status,
            total: job.total,
            createdAt: job.createdAt,
        };

/** Deletes the file of a job and marks it expired; true when this call did it. */
const expireJob = async (job: Pick<JobRow, 'id' | 'door' | 'ownerSubject'>, why: string): Promise<boolean> => {
    await removeFile(jobFilePath(job.id));
    const done = await db((sql) =>
        sql`UPDATE export_jobs SET status = 'expired' WHERE id = ${job.id} AND status = 'ready' RETURNING id`
    );
    if (done.length > 0) logState(job, 'expired', why);
    return done.length > 0;
};

/** A ready job past its time on this process's clock, or whose key left the ring, is expired from now on. */
const settled = async (job: JobRow): Promise<JobRow> => {
    if (job.status !== 'ready') return job;
    const late = job.expiresAt !== null && Date.parse(job.expiresAt) <= clockNow();
    const keyGone = job.keyId !== null && (keys === null || (await keys.keyOf(job.keyId)) === null);
    if (!late && !keyGone) return job;
    await expireJob(job, keyGone ? 'its key left the ring' : 'kept long enough');
    return { ...job, status: 'expired' };
};

/** R17-111: the job of the route, if the caller made it and still passes its door; else one 403 for every case. */
const ownedJob = async (c: Context): Promise<{ job: JobRow; door: JobDoor }> => {
    if (bearer(c) === null) throw tokenMissing();
    const job = await jobOf(c.req.param('job') ?? '');
    const door = job === null ? undefined : doors.get(job.door);
    const spec: DoorSpec = {
        name: 'exports',
        path: door?.spec.path ?? 'exports',
        actors: door?.spec.actors ?? [],
        refusesActingAs: false,
        needsConfirmed: false,
    };
    let caller: Caller;
    try {
        caller = await gate(c, spec);
    } catch (error) {
        if (error instanceof Exception && error.details?.errorCode === 'FORBIDDEN') throw accessDenied('exports');
        throw error;
    }
    if (
        job === null || door === undefined || job.ownerSubject !== caller.subject ||
        job.ownerReal !== caller.realSubject || job.ownerTenant !== caller.tenant
    ) {
        throw accessDenied('exports');
    }
    return { job: await settled(job), door };
};

const PRIVATE = { 'Cache-Control': 'private, no-store' };

/** GET /exports/<job id> and GET /exports/<job id>/file (R17-109 to R17-111). */
export const jobRoutes = (app: Hono): void => {
    app.get('/exports/:job', async (c) => {
        const { job } = await ownedJob(c);
        const open = job.status === 'queued' || job.status === 'running';
        return c.json(jobView(job), 200, { ...PRIVATE, ...(open ? { 'Retry-After': String(EXPORT_RETRY_S) } : {}) });
    });
    app.get('/exports/:job/file', async (c) => {
        const { job, door } = await ownedJob(c);
        if (job.status === 'expired') throw expired();
        if (job.status !== 'ready') throw notReady(job.status);
        let body: ReadableStream<Uint8Array>;
        try {
            body = await readJobFile(job);
        } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
            await expireJob(job, 'its file is gone');
            throw expired();
        }
        return new Response(body, {
            status: 200,
            headers: { ...door.headers(job), 'Content-Length': String(job.size ?? 0), ...PRIVATE },
        });
    });
};

// ---- the runner of the worker (R17-112) ------------------------------------------------------------------------

const at = (ms: number): string => new Date(ms).toISOString();

/** Leases that ran out put their jobs back; after the last attempt or past EXPORT_JOB_MAX_MS they fail. */
export const reclaimJobs = async (now = clockNow()): Promise<number> => {
    const failed = await db((sql) =>
        sql`UPDATE export_jobs SET status = 'failed', lease_until = NULL, finished_at = ${at(now)}::timestamptz
            WHERE status = 'running' AND (started_at <= ${at(now - EXPORT_JOB_MAX_MS)}::timestamptz
                OR (lease_until < ${at(now)}::timestamptz AND attempts >= ${EXPORT_JOB_ATTEMPTS}))
            RETURNING id, door, owner_subject`
    );
    for (const row of failed) {
        await removeFile(jobFilePath(String(row.id)));
        logState({ id: String(row.id), door: String(row.door), ownerSubject: String(row.owner_subject) }, 'failed');
    }
    const back = await db((sql) =>
        sql`UPDATE export_jobs SET status = 'queued', lease_until = NULL
            WHERE status = 'running' AND lease_until < ${at(now)}::timestamptz RETURNING id, door, owner_subject`
    );
    for (const row of back) {
        logState({ id: String(row.id), door: String(row.door), ownerSubject: String(row.owner_subject) }, 'queued');
    }
    return failed.length + back.length;
};

/** The oldest queued job, now running under a fresh lease, or null. */
export const claimJob = async (now = clockNow()): Promise<JobRow | null> => {
    const rows = await db((sql) =>
        sql`UPDATE export_jobs SET status = 'running', attempts = attempts + 1,
                started_at = COALESCE(started_at, ${at(now)}::timestamptz),
                lease_until = ${at(now + EXPORT_JOB_LEASE_MS)}::timestamptz
            WHERE id = (SELECT id FROM export_jobs WHERE status = 'queued' ORDER BY created_at, id LIMIT 1
                FOR UPDATE SKIP LOCKED)
            RETURNING *`
    );
    if (rows.length === 0) return null;
    const job = rowOf(rows[0]);
    logState(job, 'running');
    return job;
};

/** A lease that is still this runner's is renewed; false when the job was taken from it. */
const renewLease = async (job: JobRow): Promise<boolean> => {
    const rows = await db((sql) =>
        sql`UPDATE export_jobs SET lease_until = ${at(clockNow() + EXPORT_JOB_LEASE_MS)}::timestamptz
            WHERE id = ${job.id} AND status = 'running' AND attempts = ${job.attempts} RETURNING id`
    );
    return rows.length > 0;
};

class LeaseLost extends Error {}

/** Runs one claimed job to `ready`, or leaves it to the reclaim when it fails or loses its lease. */
export const runJob = async (job: JobRow): Promise<void> => {
    const door = doors.get(job.door);
    const request = await db((sql) => sql`SELECT request FROM export_jobs WHERE id = ${job.id}`);
    try {
        if (door === undefined) throw new Error(`no door ${job.door} is registered`);
        const plain = await openRequest(job.id, String(request[0]?.request ?? 'null'), job.keyId);
        const { total, pieces } = await door.file(job, plain);
        const renewed = async function* (): AsyncGenerator<Uint8Array> {
            for await (const piece of pieces) {
                yield piece;
                if (!await renewLease(job)) throw new LeaseLost(`the lease of ${job.id} was lost`);
            }
        };
        const written = await writeJobFile(job.id, renewed());
        // The worker's clock may trail the clock the job was made on (another process); a job never ends before it starts.
        const finished = Math.max(clockNow(), Date.parse(job.createdAt));
        const done = await db((sql) =>
            sql`UPDATE export_jobs SET status = 'ready', lease_until = NULL, total = ${total}, size = ${written.size},
                    sha256 = ${written.sha256}, key_id = ${written.keyId}, finished_at = ${at(finished)}::timestamptz,
                    expires_at = ${at(finished + EXPORT_KEEP_MS)}::timestamptz
                WHERE id = ${job.id} AND status = 'running' AND attempts = ${job.attempts} RETURNING id`
        );
        if (done.length === 0) throw new LeaseLost(`the lease of ${job.id} was lost`);
        logState(job, 'ready');
    } catch (error) {
        if (!(error instanceof LeaseLost)) await removeFile(jobFilePath(job.id));
        getLogger().warn({ category: 'Exports', message: `export job ${job.id} of ${job.door}: ${describe(error)}` });
        // The lease runs out and the reclaim puts the job back or fails it after its last attempt.
        await db((sql) =>
            sql`UPDATE export_jobs SET lease_until = ${at(clockNow() - 1)}::timestamptz
                WHERE id = ${job.id} AND status = 'running' AND attempts = ${job.attempts}`
        ).catch(() => {});
    }
};

/** R17-112: expired files go, and the rows of expired jobs EXPORT_KEEP_MS later. */
export const sweepJobs = async (now = clockNow()): Promise<number> => {
    const due = await db((sql) =>
        sql`SELECT id, door, owner_subject FROM export_jobs WHERE status = 'ready'
            AND expires_at <= ${at(now)}::timestamptz`
    );
    let swept = 0;
    for (const row of due) {
        const job = { id: String(row.id), door: String(row.door), ownerSubject: String(row.owner_subject) };
        if (await expireJob(job, 'kept long enough')) swept++;
    }
    const gone = await db((sql) =>
        sql`DELETE FROM export_jobs WHERE status IN ('expired', 'failed')
            AND COALESCE(expires_at, finished_at, created_at) <= ${at(now - EXPORT_KEEP_MS)}::timestamptz RETURNING id`
    );
    return swept + gone.length;
};

/** R17-113: forget deletes every job whose data subject is the forgotten id, row and file. */
export const forgetJobs = async (subject: string): Promise<void> => {
    const rows = await db((sql) => sql`DELETE FROM export_jobs WHERE subject = ${subject} RETURNING id`);
    for (const row of rows) await removeFile(jobFilePath(String(row.id)));
};

const sleepFor = (ms: number, stop: Promise<void>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))), stop]).finally(() =>
        clearTimeout(timer)
    );
};

/** The runner and the sweep of the worker role: one job at a time (EXPORT_JOBS_PER_WORKER), the sweep at boot. */
export const startJobs = (): { stop(): Promise<void> } => {
    let stopping = false;
    let stopNow: () => void = () => {};
    const stopped = new Promise<void>((resolve) => (stopNow = resolve));
    const warn = (what: string, error: unknown) =>
        getLogger().warn({ category: 'Exports', message: `${what}: ${describe(error)}` });
    const runner = (async () => {
        let swept = 0;
        while (!stopping) {
            try {
                if (Date.now() - swept >= EXPORT_SWEEP_MS) {
                    swept = Date.now();
                    await sweepJobs();
                }
                await reclaimJobs();
                const job = await claimJob();
                if (job !== null) {
                    await runJob(job);
                    continue;
                }
            } catch (error) {
                warn('the export jobs did not run', error);
            }
            await sleepFor(EXPORT_JOB_POLL_MS, stopped);
        }
    })();
    return {
        stop: async () => {
            stopping = true;
            stopNow();
            await runner;
        },
    };
};
