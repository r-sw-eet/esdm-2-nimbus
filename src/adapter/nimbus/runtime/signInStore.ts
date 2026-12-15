// The PostgreSQL side of own sign-in (0004 section 10): sessions, single-use tokens, failure counters, and the
// accounts a sign-in name leads to. Tables are made at boot; only hashes of tokens are stored (R15-25, R15-26).

import postgres from 'postgres';
import { Misconfigured } from './errors.ts';
import { touchDirectory } from './notifyHooks.ts'; // @v06
import { count as countMetric } from './telemetry.ts'; // @v06

type Sql = ReturnType<typeof postgres>;

export const SIGN_IN_WINDOW_MS = 900_000;
export const SIGN_IN_MAX_FAILURES = 5;
export const SIGN_IN_WAIT_MS = 1_000;
/** The longest wait of a name: a stranger's failures never keep its person out for long. */
export const SIGN_IN_MAX_WAIT_MS = 60_000;
/** The longest wait of a client address. */
export const SIGN_IN_ADDRESS_MAX_WAIT_MS = 3_600_000;
export const MAIL_PER_NAME = 3;
export const MAIL_PER_ADDRESS = 10;
export const MAIL_WINDOW_MS = 3_600_000;
/** A session family ends this long after its sign-in, however often it was refreshed. */
export const SESSION_MAX_MS = 2_592_000_000;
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
    // The sign-in name (folded) to its account; the password hash lives in `secrets` only (R15-62).
    `CREATE TABLE IF NOT EXISTS sign_in_accounts (
        name text PRIMARY KEY,
        account text NOT NULL UNIQUE,
        tenant text,
        actors jsonb NOT NULL,
        confirmed_at timestamptz,
        created_at timestamptz NOT NULL
    )`,
    // A locked account signs in no more, and its live tokens end at their next request.
    'ALTER TABLE sign_in_accounts ADD COLUMN IF NOT EXISTS locked_at timestamptz',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS family_started_at timestamptz',
    // R16-38: the step of the last accepted TOTP code; null while TOTP is off. // @v05
    'ALTER TABLE sign_in_accounts ADD COLUMN IF NOT EXISTS totp_step bigint', // @v05
    // R16-41: the `amr` of the sign-in that started the family, on its first row. // @v05
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS amr jsonb', // @v05
    // @v05 {
    // R16-43: a passkey is a row, never an event; the public key is COSE as base64url.
    `CREATE TABLE IF NOT EXISTS sign_in_passkeys (
        credential_id text PRIMARY KEY,
        account text NOT NULL,
        public_key text NOT NULL,
        counter bigint NOT NULL,
        transports jsonb NOT NULL,
        created_at timestamptz NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS sign_in_passkeys_account ON sign_in_passkeys (account)',
    // @v05 }
    `CREATE TABLE IF NOT EXISTS sign_in_mails (
        key text PRIMARY KEY,
        count integer NOT NULL,
        window_start timestamptz NOT NULL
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

/**
 * The pool; an isolate that did not prepare it yet does so now, so no door depends on who prepared first (R15-69).
 * Wrapped: a promise of the pool itself does not resolve to the pool.
 */
const db = async (): Promise<{ sql: Sql }> => {
    if (sql === null) await prepareSignInStore();
    return { sql: sql! };
};

export const closeSignInStore = async (): Promise<void> => {
    await sql?.end({ timeout: 1 });
    sql = null;
    preparing = null;
};

/** R15-94: the test clock moves ahead by `ms`, so every stored time of these tables moves back by as much. */
export const ageSignIn = async (ms: number): Promise<void> => {
    const by = `${ms} milliseconds`;
    await (await db()).sql.begin(async (tx) => {
        await tx`
            UPDATE sessions SET created_at = created_at - ${by}::interval, expires_at = expires_at - ${by}::interval,
                ended_at = ended_at - ${by}::interval, family_started_at = family_started_at - ${by}::interval`;
        await tx`
            UPDATE sign_in_tokens SET expires_at = expires_at - ${by}::interval, used_at = used_at - ${by}::interval`;
        await tx`
            UPDATE sign_in_failures SET window_start = window_start - ${by}::interval,
                wait_until = wait_until - ${by}::interval`;
        await tx`UPDATE sign_in_mails SET window_start = window_start - ${by}::interval`;
        await tx`
            UPDATE sign_in_accounts SET created_at = created_at - ${by}::interval,
                confirmed_at = confirmed_at - ${by}::interval, locked_at = locked_at - ${by}::interval`;
    });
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
    tenant: string | null;
    actors: string[];
    confirmed: boolean;
    locked: boolean;
}

/**
 * Reserves the name for the account in one insert: `name` when the name is taken by another account, `account` when
 * the account id holds a name already (R15-69).
 */
export const reserveAccount = async (
    name: string,
    account: Omit<Account, 'confirmed' | 'locked'>,
): Promise<'reserved' | 'name' | 'account'> => {
    const s = (await db()).sql;
    const rows = await s`
        INSERT INTO sign_in_accounts (name, account, tenant, actors, confirmed_at, created_at)
        VALUES (${foldName(name)}, ${account.account}, ${account.tenant}, ${s.json(account.actors)}, NULL, now())
        ON CONFLICT DO NOTHING RETURNING account`;
    if (rows.length === 1) touchDirectory(account.account, account.tenant, account.actors); // @v06
    if (rows.length === 1) return 'reserved';
    return (await s`SELECT 1 FROM sign_in_accounts WHERE account = ${account.account}`).length > 0 ? 'account' : 'name';
};

/** Gives a reserved name back when its register command was refused. */
export const releaseAccount = async (name: string, account: string): Promise<void> => {
    await (await db()).sql`DELETE FROM sign_in_accounts WHERE name = ${foldName(name)} AND account = ${account}`;
};

/** Whether an account of this id is known already. */
export const accountExists = async (account: string): Promise<boolean> =>
    (await (await db()).sql`SELECT 1 FROM sign_in_accounts WHERE account = ${account}`).length > 0;

const toAccount = (row: Record<string, unknown>): Account => ({
    account: String(row['account']),
    tenant: row['tenant'] == null ? null : String(row['tenant']),
    actors: Array.isArray(row['actors']) ? (row['actors'] as unknown[]).map(String) : [],
    confirmed: row['confirmed_at'] != null,
    locked: row['locked_at'] != null,
});

export const accountByName = async (name: string): Promise<Account | null> => {
    const rows = await (await db()).sql`SELECT * FROM sign_in_accounts WHERE name = ${foldName(name)}`;
    return rows.length === 0 ? null : toAccount(rows[0]);
};

export const accountById = async (account: string): Promise<Account | null> => {
    const rows = await (await db()).sql`SELECT * FROM sign_in_accounts WHERE account = ${account}`;
    return rows.length === 0 ? null : toAccount(rows[0]);
};

export const confirmAccount = async (account: string): Promise<void> => {
    await (await db()).sql`
        UPDATE sign_in_accounts SET confirmed_at = coalesce(confirmed_at, now()) WHERE account = ${account}`;
};

/** R15-80: a locked account signs in no more and every session of it ends. */
export const lockAccount = async (account: string): Promise<void> => {
    await (await db()).sql.begin(async (tx) => {
        await tx`UPDATE sign_in_accounts SET locked_at = coalesce(locked_at, now()) WHERE account = ${account}`;
        await tx`UPDATE sessions SET ended_at = now() WHERE account = ${account} AND ended_at IS NULL`;
    });
};

export const unlockAccount = async (account: string): Promise<void> => {
    await (await db()).sql`UPDATE sign_in_accounts SET locked_at = NULL WHERE account = ${account}`;
};

/** Erasure (0003): the name, every session and token of the account; forget erases the password secret. */
export const forgetAccount = async (account: string): Promise<void> => {
    await (await db()).sql.begin(async (tx) => {
        await tx`DELETE FROM sign_in_accounts WHERE account = ${account}`;
        await tx`DELETE FROM sessions WHERE account = ${account}`;
        await tx`DELETE FROM sign_in_tokens WHERE account = ${account}`;
        await tx`DELETE FROM sign_in_passkeys WHERE account = ${account}`; // @v05
    });
};

// ---- sessions (refresh tokens) ----------------------------------------

const sessionMax = `${SESSION_MAX_MS} milliseconds`;

export const startSession = async (hash: string, family: string, account: string, expiresAt: Date): Promise<void> => {
    await (await db()).sql`
        INSERT INTO sessions (hash, family, account, created_at, expires_at, ended_at, family_started_at)
        VALUES (${hash}, ${family}, ${account}, now(), least(${expiresAt}::timestamptz, now() + ${sessionMax}::interval),
                NULL, now())`;
};

export type Rotation = { account: string; family: string } | 'reused' | 'unknown';

/**
 * R15-25: a live refresh token is replaced by the new one; a used one ends its whole family. R15-80: a family ends
 * SESSION_MAX_MS after its sign-in, and the refresh of a locked account is refused.
 */
export const rotateSession = async (oldHash: string, newHash: string, expiresAt: Date): Promise<Rotation> =>
    await (await db()).sql.begin(async (tx) => {
        const rows = await tx`
            SELECT s.family, s.account, s.ended_at,
                   s.expires_at < now()
                       OR coalesce(s.family_started_at, s.created_at) + ${sessionMax}::interval < now()
                       OR a.locked_at IS NOT NULL AS expired,
                   coalesce(s.family_started_at, s.created_at) AS started
            FROM sessions s LEFT JOIN sign_in_accounts a ON a.account = s.account
            WHERE s.hash = ${oldHash}
            FOR UPDATE OF s`;
        if (rows.length === 0) return 'unknown' as const;
        const { family, account, ended_at, expired, started } = rows[0];
        if (ended_at !== null) {
            await tx`UPDATE sessions SET ended_at = now() WHERE family = ${family} AND ended_at IS NULL`;
            return 'reused' as const;
        }
        if (expired) return 'unknown' as const;
        await tx`UPDATE sessions SET ended_at = now() WHERE hash = ${oldHash}`;
        await tx`
            INSERT INTO sessions (hash, family, account, created_at, expires_at, ended_at, family_started_at)
            VALUES (${newHash}, ${family}, ${account}, now(),
                    least(${expiresAt}::timestamptz, ${started}::timestamptz + ${sessionMax}::interval), NULL, ${started})`;
        return { account: String(account), family: String(family) };
    });

/** The family of a refresh token, when the token is live. */
export const liveFamily = async (hash: string): Promise<string | null> => {
    const rows = await (await db()).sql`
        SELECT family FROM sessions WHERE hash = ${hash} AND ended_at IS NULL AND expires_at > now()`;
    return rows.length === 0 ? null : String(rows[0]['family']);
};

export const endFamily = async (family: string): Promise<void> => {
    await (await db()).sql`UPDATE sessions SET ended_at = now() WHERE family = ${family} AND ended_at IS NULL`;
};

/** R15-27: every session of the account, but the one kept. */
export const endAccountSessions = async (account: string, keepFamily: string | null): Promise<void> => {
    await (await db()).sql`
        UPDATE sessions SET ended_at = now()
        WHERE account = ${account} AND ended_at IS NULL AND family IS DISTINCT FROM ${keepFamily}`;
};

export interface TokenState {
    alive: boolean;
    confirmed: boolean;
    /** The account's actors now, not the ones the token was issued with (R15-80). */
    actors: string[];
}

/**
 * Whether the family of an access token is alive for this account, within SESSION_MAX_MS, and the account not locked;
 * with the account's confirmed state and live actors, all in one query (R15-80).
 */
export const tokenState = async (family: string, account: string): Promise<TokenState> => {
    const rows = await (await db()).sql`
        SELECT
            EXISTS (
                SELECT 1 FROM sessions
                WHERE family = ${family} AND account = ${account} AND ended_at IS NULL AND expires_at > now()
                  AND coalesce(family_started_at, created_at) + ${sessionMax}::interval > now()
            ) AND a.account IS NOT NULL AND a.locked_at IS NULL AS alive,
            a.confirmed_at IS NOT NULL AS confirmed,
            a.actors
        FROM (SELECT 1) one LEFT JOIN sign_in_accounts a ON a.account = ${account}`;
    const row = rows[0];
    return {
        alive: row['alive'] === true,
        confirmed: row['confirmed'] === true,
        actors: Array.isArray(row['actors']) ? (row['actors'] as unknown[]).map(String) : [],
    };
};

// ---- reset and confirmation tokens ------------------------------------

// @v04 {
// export type Purpose = 'reset' | 'confirm';
// @v04 }
// @v05 {
/** R16-39, R16-40, R16-43: the factor challenge, the recovery codes and the passkey ceremony are tokens too. */
export type Purpose = 'reset' | 'confirm' | 'factor' | 'recovery' | 'passkey';
// @v05 }

export const storeToken = async (hash: string, account: string, purpose: Purpose, expiresAt: Date): Promise<void> => {
    await (await db()).sql`
        INSERT INTO sign_in_tokens (hash, account, purpose, expires_at, used_at)
        VALUES (${hash}, ${account}, ${purpose}, ${expiresAt}, NULL)`;
};

/** R15-26: the account of a live token of this purpose, which is used up by it; null otherwise. */
export const useToken = async (hash: string, purpose: Purpose): Promise<string | null> => {
    const rows = await (await db()).sql`
        UPDATE sign_in_tokens SET used_at = now()
        WHERE hash = ${hash} AND purpose = ${purpose} AND used_at IS NULL AND expires_at > now()
        RETURNING account`;
    return rows.length === 0 ? null : String(rows[0]['account']);
};

// ---- mails ------------------------------------------------------------

/**
 * R15-72: counts one mail under each key and answers whether it may go out: at most MAIL_PER_NAME for a `name:` key
 * and MAIL_PER_ADDRESS for an `address:` key in MAIL_WINDOW_MS. Each count is one atomic statement.
 */
export const mailAllowed = async (keys: string[]): Promise<boolean> => {
    const s = (await db()).sql;
    const window = `${MAIL_WINDOW_MS} milliseconds`;
    let allowed = true;
    for (const key of keys) {
        const rows = await s`
            INSERT INTO sign_in_mails AS m (key, count, window_start) VALUES (${key}, 1, now())
            ON CONFLICT (key) DO UPDATE SET
                count = CASE WHEN m.window_start < now() - ${window}::interval THEN 1 ELSE m.count + 1 END,
                window_start = CASE WHEN m.window_start < now() - ${window}::interval THEN now() ELSE m.window_start END
            RETURNING count`;
        const limit = key.startsWith('address:') ? MAIL_PER_ADDRESS : MAIL_PER_NAME;
        if (Number(rows[0]['count']) > limit) allowed = false;
    }
    return allowed;
};

// ---- failures ---------------------------------------------------------

const maxWait = (key: string): number => key.startsWith('address:') ? SIGN_IN_ADDRESS_MAX_WAIT_MS : SIGN_IN_MAX_WAIT_MS;

/**
 * R15-70: checks the wait of every key and counts the try under each, under a row lock in one transaction, so
 * parallel tries cannot all pass the check. A try that makes SIGN_IN_MAX_FAILURES or more starts the next wait at
 * once: during a wait no try runs, and after it only one. A success gives its count back ({@linkcode succeeded}).
 * Answers 0 when the try may run (it is counted already), else the milliseconds left to wait.
 */
export const attempt = async (keys: string[]): Promise<number> => {
    const sorted = [...new Set(keys)].sort();
    const window = `${SIGN_IN_WINDOW_MS} milliseconds`;
    return await (await db()).sql.begin(async (tx) => {
        for (const key of sorted) {
            await tx`
                INSERT INTO sign_in_failures (key, count, window_start, wait_until) VALUES (${key}, 0, now(), NULL)
                ON CONFLICT (key) DO NOTHING`;
        }
        const rows = await tx`
            SELECT key, count,
                   window_start < now() - ${window}::interval AND (wait_until IS NULL OR wait_until < now()) AS stale,
                   coalesce(extract(epoch FROM (wait_until - now())) * 1000, 0) AS left
            FROM sign_in_failures WHERE key IN ${tx(sorted)} ORDER BY key FOR UPDATE`;
        const left = Math.max(0, ...rows.map((row) => Math.ceil(Number(row['left']))));
        if (left > 0) return left;
        for (const row of rows) {
            const key = String(row['key']);
            const count = row['stale'] === true ? 1 : Number(row['count']) + 1;
            const wait = count < SIGN_IN_MAX_FAILURES
                ? null
                : Math.min(SIGN_IN_WAIT_MS * 2 ** (count - SIGN_IN_MAX_FAILURES), maxWait(key));
            if (wait !== null) countMetric('esdm_sign_in_wait_total', { key: key.split(':')[0] }); // @v06
            await tx`
                UPDATE sign_in_failures SET
                    count = ${count},
                    window_start = CASE WHEN ${row['stale'] === true}::boolean THEN now() ELSE window_start END,
                    wait_until = CASE WHEN ${wait}::bigint IS NULL THEN wait_until
                                      ELSE now() + (${wait}::bigint * interval '1 millisecond') END
                WHERE key = ${key}`;
        }
        // Counters of names nobody signs in with again would stay for good.
        if (Math.random() < 0.01) {
            await tx`
                DELETE FROM sign_in_failures
                WHERE window_start < now() - ${window}::interval AND (wait_until IS NULL OR wait_until < now())`;
        }
        return 0;
    });
};

/** A success: the name's counter goes, the address gives back the try it counted (R15-23, R15-70). */
export const succeeded = async (nameKey: string, addressKey: string): Promise<void> => {
    const s = (await db()).sql;
    await s`DELETE FROM sign_in_failures WHERE key = ${nameKey}`;
    await s`
        UPDATE sign_in_failures SET
            count = greatest(count - 1, 0),
            wait_until = CASE WHEN count - 1 < ${SIGN_IN_MAX_FAILURES} THEN NULL ELSE wait_until END
        WHERE key = ${addressKey}`;
};

/** The milliseconds left to wait for any of the keys; 0 when none waits. */
export const waitLeft = async (keys: string[]): Promise<number> => {
    const s = (await db()).sql;
    const rows = await s`
        SELECT coalesce(max(extract(epoch FROM (wait_until - now())) * 1000), 0) AS left
        FROM sign_in_failures WHERE key IN ${s(keys)} AND wait_until > now()`;
    return Math.max(0, Math.ceil(Number(rows[0]['left'])));
};

export const clearFailures = async (key: string): Promise<void> => {
    await (await db()).sql`DELETE FROM sign_in_failures WHERE key = ${key}`;
};
// @v05 {

/** The pool of these tables, for the passkey rows of passkeys.ts (R16-43). */
export const signInSql = async (): Promise<Sql> => (await db()).sql;

// ---- the second factor (R16-37 to R16-41) -----------------------------

/** A new session family that keeps the `amr` of its sign-in (R16-41). */
export const startSessionWith = async (
    hash: string,
    family: string,
    account: string,
    expiresAt: Date,
    amr: readonly string[],
): Promise<void> => {
    const s = (await db()).sql;
    await s`
        INSERT INTO sessions (hash, family, account, created_at, expires_at, ended_at, family_started_at, amr)
        VALUES (${hash}, ${family}, ${account}, now(), least(${expiresAt}::timestamptz, now() + ${sessionMax}::interval),
                NULL, now(), ${s.json([...amr])})`;
};

/** The `amr` of a family; a family started before 0.5 counts as a password sign-in. */
export const familyAmr = async (family: string): Promise<string[]> => {
    const rows = await (await db()).sql`
        SELECT amr FROM sessions WHERE family = ${family} AND amr IS NOT NULL ORDER BY created_at LIMIT 1`;
    const amr = rows[0]?.['amr'];
    return Array.isArray(amr) ? amr.map(String) : ['pwd'];
};

/** The folded sign-in name of an account; null when it has none. */
export const accountName = async (account: string): Promise<string | null> => {
    const rows = await (await db()).sql`SELECT name FROM sign_in_accounts WHERE account = ${account}`;
    return rows.length === 0 ? null : String(rows[0]['name']);
};

/** Whether TOTP is on for the account: it has the step of an accepted code. */
export const totpOn = async (account: string): Promise<boolean> =>
    (await (await db()).sql`
        SELECT 1 FROM sign_in_accounts WHERE account = ${account} AND totp_step IS NOT NULL`).length > 0;

/**
 * R16-38: takes the first of the steps (newest first) that lies above the account's `totp_step` and sets it, in one
 * compare-and-set statement, so a code passes once, also in parallel. `confirm` takes a step only while TOTP is off.
 */
export const takeTotpStep = async (account: string, steps: readonly number[], confirm: boolean): Promise<boolean> => {
    const s = (await db()).sql;
    for (const step of steps) {
        const rows = confirm
            ? await s`
                UPDATE sign_in_accounts SET totp_step = ${step}
                WHERE account = ${account} AND totp_step IS NULL RETURNING account`
            : await s`
                UPDATE sign_in_accounts SET totp_step = ${step}
                WHERE account = ${account} AND totp_step < ${step} RETURNING account`;
        if (rows.length === 1) return true;
    }
    return false;
};

/** TOTP off: the step, the recovery codes and the TOTP secrets of the account go (R16-37). */
export const totpOff = async (account: string, secretKeys: readonly string[]): Promise<void> => {
    await (await db()).sql.begin(async (tx) => {
        await tx`UPDATE sign_in_accounts SET totp_step = NULL WHERE account = ${account}`;
        await tx`DELETE FROM sign_in_tokens WHERE account = ${account} AND purpose = 'recovery'`;
        await tx`DELETE FROM secrets WHERE key IN ${tx(secretKeys)}`;
    });
};

/** Deletes secrets of the sign-in (a TOTP secret that is not pending any more). */
export const deleteSecrets = async (keys: readonly string[]): Promise<void> => {
    const s = (await db()).sql;
    await s`DELETE FROM secrets WHERE key IN ${s(keys)}`;
};

/** R16-40: a new set of recovery codes (their hashes) replaces the old one; they never expire. */
export const replaceRecovery = async (account: string, hashes: readonly string[]): Promise<void> => {
    await (await db()).sql.begin(async (tx) => {
        await tx`DELETE FROM sign_in_tokens WHERE account = ${account} AND purpose = 'recovery'`;
        for (const hash of hashes) {
            await tx`
                INSERT INTO sign_in_tokens (hash, account, purpose, expires_at, used_at)
                VALUES (${hash}, ${account}, 'recovery', 'infinity', NULL)`;
        }
    });
};

/** Uses up a live token of this purpose that belongs to the account; false when there is none. */
export const useAccountToken = async (hash: string, purpose: Purpose, account: string): Promise<boolean> =>
    (await (await db()).sql`
        UPDATE sign_in_tokens SET used_at = now()
        WHERE hash = ${hash} AND purpose = ${purpose} AND account = ${account} AND used_at IS NULL
          AND expires_at > now()
        RETURNING account`).length === 1;

/**
 * R16-39: uses a factor challenge up on any try. Answers its account and whether it was live (not used, not expired);
 * null for an unknown challenge.
 */
export const useFactorChallenge = async (hash: string): Promise<{ account: string; live: boolean } | null> => {
    const rows = await (await db()).sql`
        WITH old AS (
            SELECT hash, account, used_at, expires_at FROM sign_in_tokens
            WHERE hash = ${hash} AND purpose = 'factor' FOR UPDATE
        )
        UPDATE sign_in_tokens t SET used_at = coalesce(t.used_at, now()) FROM old WHERE t.hash = old.hash
        RETURNING old.account, old.used_at IS NULL AND old.expires_at > now() AS live`;
    return rows.length === 0 ? null : { account: String(rows[0]['account']), live: rows[0]['live'] === true };
};

/** Gives back the try {@linkcode attempt} counted under each key, without clearing the count (R16-39). */
export const giveBack = async (keys: readonly string[]): Promise<void> => {
    const s = (await db()).sql;
    await s`
        UPDATE sign_in_failures SET
            count = greatest(count - 1, 0),
            wait_until = CASE WHEN count - 1 < ${SIGN_IN_MAX_FAILURES} THEN NULL ELSE wait_until END
        WHERE key IN ${s(keys)}`;
};
// @v05 }
