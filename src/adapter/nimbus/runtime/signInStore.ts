// The PostgreSQL side of own sign-in (0004 section 10): sessions, single-use tokens, failure counters, and the
// accounts a sign-in name leads to. Tables are made at boot; only hashes of tokens are stored (R15-25, R15-26).

import postgres from 'postgres';
import { Misconfigured } from './errors.ts';

type Sql = ReturnType<typeof postgres>;

export const SIGN_IN_WINDOW_MS = 900_000;
export const SIGN_IN_MAX_FAILURES = 5;
export const SIGN_IN_WAIT_MS = 60_000;
export const SIGN_IN_MAX_WAIT_MS = 3_600_000;
const STATEMENT_TIMEOUT_MS = 10_000;

export const SIGN_IN_SCHEMA = [
    `CREATE TABLE IF NOT EXISTS sessions (
        hash text PRIMARY KEY,
        family text NOT NULL,
        account text NOT NULL,
        created_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        ended_at timestamptz
    )`,
    'CREATE INDEX IF NOT EXISTS sessions_family ON sessions (family)',
    'CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account)',
    `CREATE TABLE IF NOT EXISTS sign_in_tokens (
        hash text PRIMARY KEY,
        account text NOT NULL,
        purpose text NOT NULL,
        expires_at timestamptz NOT NULL,
        used_at timestamptz
    )`,
    `CREATE TABLE IF NOT EXISTS sign_in_failures (
        key text PRIMARY KEY,
        count integer NOT NULL,
        window_start timestamptz NOT NULL,
        wait_until timestamptz
    )`,
    // The sign-in name (folded) to its account; the name is personal data and leaves with the account.
    `CREATE TABLE IF NOT EXISTS sign_in_accounts (
        name text PRIMARY KEY,
        account text NOT NULL UNIQUE,
        hash text NOT NULL,
        tenant text,
        actors jsonb NOT NULL,
        confirmed_at timestamptz,
        created_at timestamptz NOT NULL
    )`,
];

let sql: Sql | null = null;

/** Opens the pool from PG_URL (or the event store's POSTGRES_URL) and makes the tables; no URL exits 78. */
export const prepareSignInStore = (): Promise<void> => {
    preparing ??= open().catch((error) => {
        preparing = null;
        throw error;
    });
    return preparing;
};

let preparing: Promise<void> | null = null;

const open = async (): Promise<void> => {
    const url = Deno.env.get('PG_URL') ?? Deno.env.get('POSTGRES_URL');
    if (url === undefined || url === '') throw new Misconfigured('own sign-in needs PostgreSQL: PG_URL is not set');
    const opened = postgres(url, {
        max: 4,
        onnotice: () => {},
        connect_timeout: 5,
        fetch_types: false,
        connection: { statement_timeout: STATEMENT_TIMEOUT_MS },
    });
    for (const statement of SIGN_IN_SCHEMA) await opened.unsafe(statement);
    sql = opened;
};

const db = (): Sql => {
    if (sql === null) throw new Error('the sign-in store is not prepared');
    return sql;
};

export const closeSignInStore = async (): Promise<void> => {
    await sql?.end({ timeout: 1 });
    sql = null;
    preparing = null;
};

/** The SHA-256 of a token as hex: what the tables hold in its place. */
export const tokenHash = async (token: string): Promise<string> =>
    [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))]
        .map((b) => b.toString(16).padStart(2, '0')).join('');

/** R15-23: names are counted folded to lower case. */
export const foldName = (name: string): string => name.normalize('NFC').toLowerCase();

// ---- accounts ---------------------------------------------------------

export interface Account {
    account: string;
    hash: string;
    tenant: string | null;
    actors: string[];
    confirmed: boolean;
}

/** Reserves the name for the account; false when the name is taken. */
export const reserveAccount = async (
    name: string,
    account: Omit<Account, 'confirmed'>,
): Promise<boolean> => {
    const rows = await db()`
        INSERT INTO sign_in_accounts (name, account, hash, tenant, actors, confirmed_at, created_at)
        VALUES (${foldName(name)}, ${account.account}, ${account.hash}, ${account.tenant},
                ${db().json(account.actors)}, NULL, now())
        ON CONFLICT DO NOTHING RETURNING account`;
    return rows.length === 1;
};

/** Gives a reserved name back when its register command was refused. */
export const releaseAccount = async (name: string, account: string): Promise<void> => {
    await db()`DELETE FROM sign_in_accounts WHERE name = ${foldName(name)} AND account = ${account}`;
};

/** Whether an account of this id is known already. */
export const accountExists = async (account: string): Promise<boolean> =>
    (await db()`SELECT 1 FROM sign_in_accounts WHERE account = ${account}`).length > 0;

const toAccount = (row: Record<string, unknown>): Account => ({
    account: String(row['account']),
    hash: String(row['hash']),
    tenant: row['tenant'] == null ? null : String(row['tenant']),
    actors: Array.isArray(row['actors']) ? (row['actors'] as unknown[]).map(String) : [],
    confirmed: row['confirmed_at'] != null,
});

export const accountByName = async (name: string): Promise<Account | null> => {
    const rows = await db()`SELECT * FROM sign_in_accounts WHERE name = ${foldName(name)}`;
    return rows.length === 0 ? null : toAccount(rows[0]);
};

export const accountById = async (account: string): Promise<Account | null> => {
    const rows = await db()`SELECT * FROM sign_in_accounts WHERE account = ${account}`;
    return rows.length === 0 ? null : toAccount(rows[0]);
};

export const setPasswordHash = async (account: string, hash: string): Promise<void> => {
    await db()`UPDATE sign_in_accounts SET hash = ${hash} WHERE account = ${account}`;
};

export const confirmAccount = async (account: string): Promise<void> => {
    await db()`UPDATE sign_in_accounts SET confirmed_at = coalesce(confirmed_at, now()) WHERE account = ${account}`;
};

/** Erasure (0003): the name, the hash, every session and token of the account. */
export const forgetAccount = async (account: string): Promise<void> => {
    await db().begin(async (tx) => {
        await tx`DELETE FROM sign_in_accounts WHERE account = ${account}`;
        await tx`DELETE FROM sessions WHERE account = ${account}`;
        await tx`DELETE FROM sign_in_tokens WHERE account = ${account}`;
    });
};

// ---- sessions (refresh tokens) ----------------------------------------

export const startSession = async (hash: string, family: string, account: string, expiresAt: Date): Promise<void> => {
    await db()`
        INSERT INTO sessions (hash, family, account, created_at, expires_at, ended_at)
        VALUES (${hash}, ${family}, ${account}, now(), ${expiresAt}, NULL)`;
};

export type Rotation = { account: string; family: string } | 'reused' | 'unknown';

/** R15-25: a live refresh token is replaced by the new one; a used one ends its whole family. */
export const rotateSession = (oldHash: string, newHash: string, expiresAt: Date): Promise<Rotation> =>
    db().begin(async (tx) => {
        const rows = await tx`
            SELECT family, account, ended_at, expires_at < now() AS expired FROM sessions WHERE hash = ${oldHash}
            FOR UPDATE`;
        if (rows.length === 0) return 'unknown' as const;
        const { family, account, ended_at, expired } = rows[0];
        if (ended_at !== null) {
            await tx`UPDATE sessions SET ended_at = now() WHERE family = ${family} AND ended_at IS NULL`;
            return 'reused' as const;
        }
        if (expired) return 'unknown' as const;
        await tx`UPDATE sessions SET ended_at = now() WHERE hash = ${oldHash}`;
        await tx`
            INSERT INTO sessions (hash, family, account, created_at, expires_at, ended_at)
            VALUES (${newHash}, ${family}, ${account}, now(), ${expiresAt}, NULL)`;
        return { account: String(account), family: String(family) };
    });

/** The family of a refresh token, when the token is live. */
export const liveFamily = async (hash: string): Promise<string | null> => {
    const rows = await db()`
        SELECT family FROM sessions WHERE hash = ${hash} AND ended_at IS NULL AND expires_at > now()`;
    return rows.length === 0 ? null : String(rows[0]['family']);
};

export const endFamily = async (family: string): Promise<void> => {
    await db()`UPDATE sessions SET ended_at = now() WHERE family = ${family} AND ended_at IS NULL`;
};

/** R15-27: every session of the account, but the one kept. */
export const endAccountSessions = async (account: string, keepFamily: string | null): Promise<void> => {
    await db()`
        UPDATE sessions SET ended_at = now()
        WHERE account = ${account} AND ended_at IS NULL AND family IS DISTINCT FROM ${keepFamily}`;
};

/** Whether the family of an access token is alive, and whether its account is confirmed. */
export const tokenState = async (family: string, account: string): Promise<{ alive: boolean; confirmed: boolean }> => {
    const rows = await db()`
        SELECT
            EXISTS (SELECT 1 FROM sessions WHERE family = ${family} AND ended_at IS NULL AND expires_at > now()) AS alive,
            EXISTS (SELECT 1 FROM sign_in_accounts WHERE account = ${account} AND confirmed_at IS NOT NULL) AS confirmed`;
    return { alive: rows[0]['alive'] === true, confirmed: rows[0]['confirmed'] === true };
};

// ---- reset and confirmation tokens ------------------------------------

export type Purpose = 'reset' | 'confirm';

export const storeToken = async (hash: string, account: string, purpose: Purpose, expiresAt: Date): Promise<void> => {
    await db()`
        INSERT INTO sign_in_tokens (hash, account, purpose, expires_at, used_at)
        VALUES (${hash}, ${account}, ${purpose}, ${expiresAt}, NULL)`;
};

/** R15-26: the account of a live token of this purpose, which is used up by it; null otherwise. */
export const useToken = async (hash: string, purpose: Purpose): Promise<string | null> => {
    const rows = await db()`
        UPDATE sign_in_tokens SET used_at = now()
        WHERE hash = ${hash} AND purpose = ${purpose} AND used_at IS NULL AND expires_at > now()
        RETURNING account`;
    return rows.length === 0 ? null : String(rows[0]['account']);
};

// ---- failures ---------------------------------------------------------

/** The milliseconds left to wait for any of the keys; 0 when none waits. */
export const waitLeft = async (keys: string[]): Promise<number> => {
    const rows = await db()`
        SELECT coalesce(max(extract(epoch FROM (wait_until - now())) * 1000), 0) AS left
        FROM sign_in_failures WHERE key IN ${db()(keys)} AND wait_until > now()`;
    return Math.max(0, Math.ceil(Number(rows[0]['left'])));
};

/** One more failure under the key; from the fifth in the window on, the key waits, the wait doubling (R15-23). */
export const recordFailure = async (key: string): Promise<void> => {
    const window = `${SIGN_IN_WINDOW_MS} milliseconds`;
    const rows = await db()`
        INSERT INTO sign_in_failures AS f (key, count, window_start, wait_until) VALUES (${key}, 1, now(), NULL)
        ON CONFLICT (key) DO UPDATE SET
            count = CASE WHEN f.window_start < now() - ${window}::interval
                         AND (f.wait_until IS NULL OR f.wait_until < now()) THEN 1 ELSE f.count + 1 END,
            window_start = CASE WHEN f.window_start < now() - ${window}::interval
                         AND (f.wait_until IS NULL OR f.wait_until < now()) THEN now() ELSE f.window_start END
        RETURNING count`;
    const count = Number(rows[0]['count']);
    if (count < SIGN_IN_MAX_FAILURES) return;
    const wait = Math.min(SIGN_IN_WAIT_MS * 2 ** (count - SIGN_IN_MAX_FAILURES), SIGN_IN_MAX_WAIT_MS);
    await db()`UPDATE sign_in_failures SET wait_until = now() + ${`${wait} milliseconds`}::interval WHERE key = ${key}`;
};

export const clearFailures = async (key: string): Promise<void> => {
    await db()`DELETE FROM sign_in_failures WHERE key = ${key}`;
};
