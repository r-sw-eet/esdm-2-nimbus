// The verbs of `ops` for the key ring and the forget list (R16-25, R16-27): `rekey`, `forgotten-export` and
// `forgotten-import`. Like every verb they talk to the stores only, never to a running process.

import { resolve, sep } from 'node:path';
import { appends, ensurePersonalSchema, jsonb, read, type Sql, WRITE_DEADLINE_MS } from './db.ts';
import { eraseSubjects, lookupText, rowsByKeyId, summed } from './personalStore.ts';
import { currentKeyId, keyedHash, open, seal } from './secrets.ts';
import { connect } from './store.ts';

/** REKEY_BATCH of the blueprint constants: rows read and moved per batch. */
export const REKEY_BATCH = 500;
export const BAD_FORGET_LIST = 'BAD_FORGET_LIST';

type Answer = { code: number; body: unknown };

const write = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => appends().call(query, WRITE_DEADLINE_MS);

export type RekeyOptions = {
    batch?: number;
    /** Batches to run before stopping; a later run goes on with what is left. */
    batches?: number;
    /** Runs between the read and the write of each batch (tests: a live write in the meantime). */
    between?: () => Promise<void>;
};

/** Opens and seals each `encrypt` secret again under the current key; an update holds only on an unchanged row. */
export const rekeySecrets = async (options: RekeyOptions = {}): Promise<number> => {
    const { batch = REKEY_BATCH, batches = Infinity, between } = options;
    const current = await currentKeyId();
    let [after, moved] = ['', 0];
    for (let n = 0; n < batches; n++) {
        const rows = await read((sql) =>
            sql`SELECT key, value, nonce, key_id FROM secrets
                WHERE kind = 'encrypt' AND key_id IS DISTINCT FROM ${current} AND key > ${after}
                ORDER BY key LIMIT ${batch}`
        );
        if (rows.length === 0) break;
        after = String(rows.at(-1)!.key);
        const moves: Record<string, unknown>[] = [];
        for (const row of rows) {
            const key = String(row.key);
            const old = {
                key,
                kind: 'encrypt' as const,
                value: String(row.value),
                nonce: row.nonce,
                keyId: row.key_id,
            };
            // A row no key of the ring opens stays where it is and counts as left.
            const plain = await open(old).catch(() => null);
            if (plain === null) continue;
            const next = await seal({ key, kind: 'encrypt', value: plain });
            moves.push({ ...next, oldKeyId: row.key_id, oldValue: old.value });
        }
        await between?.();
        if (moves.length > 0) {
            const done = await write((sql) =>
                sql`UPDATE secrets s SET value = x->>'value', nonce = x->>'nonce', key_id = x->>'keyId'
                    FROM jsonb_array_elements(${jsonb(sql, moves)}::jsonb) x
                    WHERE s.key = x->>'key' AND s.kind = 'encrypt'
                        AND s.key_id IS NOT DISTINCT FROM x->>'oldKeyId' AND s.value = x->>'oldValue'
                    RETURNING s.key`
            );
            moved += done.length;
        }
        if (rows.length < batch) break;
    }
    return moved;
};

/** Recomputes each lookup hash under the current key from its personal value; an update holds on an unchanged row. */
export const rekeyLookups = async (options: RekeyOptions = {}): Promise<number> => {
    const { batch = REKEY_BATCH, batches = Infinity, between } = options;
    const current = await currentKeyId();
    let [after, moved] = ['0', 0];
    for (let n = 0; n < batches; n++) {
        const rows = await read((sql) =>
            sql`SELECT l.id::text AS id, l.scope, l.hash, l.key_id,
                    (SELECT p.data FROM personal_events p WHERE p.subject = l.subject AND p.event_id = l.event_id
                        ORDER BY p.position LIMIT 1) AS data
                FROM personal_lookup l
                WHERE l.key_id IS DISTINCT FROM ${current} AND l.id > ${after}::bigint
                ORDER BY l.id LIMIT ${batch}`
        );
        if (rows.length === 0) break;
        after = String(rows.at(-1)!.id);
        const moves: Record<string, unknown>[] = [];
        for (const row of rows) {
            // A row whose personal value is gone cannot be hashed again; it stays and counts as left.
            const text = lookupText(String(row.scope), row.data);
            if (text === null) continue;
            moves.push({
                id: row.id,
                hash: await keyedHash(text),
                keyId: current,
                oldKeyId: row.key_id,
                oldHash: row.hash,
            });
        }
        await between?.();
        if (moves.length > 0) {
            const done = await write((sql) =>
                sql`UPDATE personal_lookup l SET hash = x->>'hash', key_id = x->>'keyId'
                    FROM jsonb_array_elements(${jsonb(sql, moves)}::jsonb) x
                    WHERE l.id = (x->>'id')::bigint
                        AND l.key_id IS NOT DISTINCT FROM x->>'oldKeyId' AND l.hash = x->>'oldHash'
                    RETURNING l.id`
            );
            moved += done.length;
        }
        if (rows.length < batch) break;
    }
    return moved;
};

/** The rows not under the current key: per key id summed over both tables, and per table. */
export const leftOfRing = async () => {
    const byTable = await rowsByKeyId(await currentKeyId());
    return { left: summed(byTable), left_by_table: byTable };
};

/** R16-25: `ops rekey [--check]`; exit 1 while rows of another key are left. */
export const rekey = async (check: boolean, options: RekeyOptions = {}): Promise<Answer> => {
    if (check) return { code: 0, body: { verb: 'rekey', check: true, ...await leftOfRing() } };
    const moved = { secrets: await rekeySecrets(options), lookups: await rekeyLookups(options) };
    const left = await leftOfRing();
    return { code: Object.keys(left.left).length === 0 ? 0 : 1, body: { verb: 'rekey', moved, ...left } };
};

/** The schema of this release first: a database the app has not booted on yet has no key id columns. */
const connected = async (): Promise<void> => {
    connect();
    await ensurePersonalSchema(false);
};

export const opsRekey = async (rest: string[]): Promise<Answer | null> => {
    if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--check')) return null;
    await connected();
    return await rekey(rest.length === 1);
};

// ---- the forget list (R16-27) ----

export type Forgotten = { subject: string; at: string };

/** Every row of `forgotten`, sorted by subject. */
export const exportForgotten = async (file: string): Promise<number> => {
    const rows = await read((sql) => sql`SELECT subject, at FROM forgotten ORDER BY subject COLLATE "C"`);
    const forgotten: Forgotten[] = rows.map((row) => ({
        subject: String(row.subject),
        at: new Date(row.at as Date).toISOString(),
    }));
    const text = JSON.stringify({ exportedAt: new Date().toISOString(), forgotten }, null, 2) + '\n';
    // Written beside the target and renamed, so a reader never sees half a list.
    await Deno.writeTextFile(file + '.part', text);
    await Deno.rename(file + '.part', file);
    return forgotten.length;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

/** The entries of a forget list, one per subject; null for anything that is not one. */
export const parseForgetList = (text: string): Forgotten[] | null => {
    let doc: unknown;
    try {
        doc = JSON.parse(text);
    } catch {
        return null;
    }
    if (!isObject(doc) || !Array.isArray(doc.forgotten)) return null;
    const bySubject = new Map<string, Forgotten>();
    for (const entry of doc.forgotten) {
        if (!isObject(entry) || typeof entry.subject !== 'string' || entry.subject === '') return null;
        if (typeof entry.at !== 'string' || Number.isNaN(Date.parse(entry.at))) return null;
        if (!bySubject.has(entry.subject)) {
            bySubject.set(entry.subject, { subject: entry.subject, at: new Date(entry.at).toISOString() });
        }
    }
    return [...bySubject.values()];
};

/** Adds the subjects to `forgotten` (an existing row keeps its time) and erases each; no event is written. */
export const importForgotten = async (list: readonly Forgotten[]): Promise<{ imported: number; new: number }> => {
    const added = list.length === 0 ? [] : await write((sql) =>
        sql`INSERT INTO forgotten (subject, at)
            SELECT x->>'subject', (x->>'at')::timestamptz FROM jsonb_array_elements(${jsonb(sql, [...list])}::jsonb) x
            ON CONFLICT (subject) DO NOTHING RETURNING subject`
    );
    await eraseSubjects(list.map((entry) => entry.subject));
    return { imported: list.length, new: added.length };
};

const badList = (message: string): Answer => ({ code: 1, body: { error: BAD_FORGET_LIST, message } });

/** OPS_FILES_DIR default: the one folder the `ops` wrapper may read and write (decision S3). */
export const OPS_FILES_DEFAULT = '/app/ops-files';

/** A refusal when the file lies outside OPS_FILES_DIR, the only folder the wrapper grants; else null. */
export const outsideOpsFiles = (
    file: string,
    dir = Deno.env.get('OPS_FILES_DIR') || OPS_FILES_DEFAULT,
): Answer | null =>
    resolve(file).startsWith(resolve(dir) + sep)
        ? null
        : badList(`the forget list ${file} is not inside OPS_FILES_DIR (${dir})`);

export const opsForgottenExport = async (rest: string[]): Promise<Answer | null> => {
    if (rest.length !== 1) return null;
    const outside = outsideOpsFiles(rest[0]);
    if (outside !== null) return outside;
    await connected();
    return { code: 0, body: { exported: await exportForgotten(rest[0]) } };
};

export const opsForgottenImport = async (rest: string[]): Promise<Answer | null> => {
    if (rest.length !== 1) return null;
    const outside = outsideOpsFiles(rest[0]);
    if (outside !== null) return outside;
    let text: string;
    try {
        text = await Deno.readTextFile(rest[0]);
    } catch {
        return badList(`the forget list ${rest[0]} cannot be read`);
    }
    const list = parseForgetList(text);
    if (list === null) return badList(`${rest[0]} is no forget list: {"forgotten": [{"subject", "at"}]}`);
    await connected();
    return { code: 0, body: await importForgotten(list) };
};
