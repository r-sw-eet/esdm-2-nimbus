// Early token end (R16-47 to R16-49): a not-before row per subject ends every token of the subject issued before it.
// Forget, the back-channel logout door and `ops token-end` write it; the gate reads it on every request, uncached.

import process from 'node:process';
import { getLogger } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import {
    appends,
    commands,
    read,
    SCHEMA_LOCK,
    SCHEMA_LOCK_TIMEOUT_MS,
    setupEventStore,
    type Sql,
    WRITE_DEADLINE_MS,
} from './db.ts';
import { clockNow } from '../shared/clock.ts';
import { namedDoor } from '../shared/doorChecks.ts';
import { Misconfigured } from '../shared/errors.ts';
import { keySource } from '../shared/gate.ts';
import { CLOCK_SKEW_S, TokenError, verifyJwt } from '../shared/token.ts';

/** BACKCHANNEL_EVENT of the blueprint constants: the event a logout token must name (R16-49). */
export const BACKCHANNEL_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
/** A logout token is a few hundred bytes; a body above this is refused unread. */
export const LOGOUT_BODY_MAX_BYTES = 16_384;
export const NO_TOKEN_TABLE = 'NO_TOKEN_TABLE';

const UNDEFINED_TABLE = '42P01';

// ---- the connection ------------------------------------------------------

/** On EventSourcingDB without personal data no store module opens PostgreSQL: the rows open it from PG_URL. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    const url = process.env.PG_URL;
    if (url === undefined || url === '') throw new Misconfigured('PG_URL must be set: token_not_before lives in it');
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    setupEventStore(url, 2);
};

const reading = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return read(query);
};

const writing = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return appends().call(query, WRITE_DEADLINE_MS);
};

// ---- the tables ----------------------------------------------------------

// The app never deletes a not-before row (R16-48), so it drops its own right to; logout_jti it sweeps.
const NOT_BEFORE_TABLE = [
    'CREATE TABLE IF NOT EXISTS token_not_before (subject TEXT PRIMARY KEY, not_before TIMESTAMPTZ NOT NULL)',
    'REVOKE DELETE, TRUNCATE ON token_not_before FROM PUBLIC, CURRENT_USER',
];
const JTI_TABLE = [
    'CREATE TABLE IF NOT EXISTS logout_jti (jti_hash TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL)',
];

const present = async (tables: string[]): Promise<string[]> => {
    const [row] = await reading((sql) =>
        sql.unsafe<{ tables: string[] }[]>(
            `SELECT COALESCE(jsonb_agg(t), '[]') AS tables FROM jsonb_array_elements_text($1::jsonb) t
                WHERE to_regclass(quote_ident(current_schema()) || '.' || t) IS NOT NULL`,
            [tables] as never,
        )
    );
    return row.tables;
};

const preparing = new Map<boolean, Promise<void>>();

/** Makes `token_not_before`, and `logout_jti` with the back-channel door; a complete schema is only read. */
export const prepareTokenEnd = (withLogout: boolean): Promise<void> => {
    const known = preparing.get(withLogout);
    if (known !== undefined) return known;
    const done = (async () => {
        const have = await present(['token_not_before', 'logout_jti']);
        const statements = [
            ...(have.includes('token_not_before') ? [] : NOT_BEFORE_TABLE),
            ...(withLogout && !have.includes('logout_jti') ? JTI_TABLE : []),
        ];
        if (statements.length === 0) return;
        await writing((sql) =>
            sql.unsafe([
                `SELECT set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
                `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
                ...statements,
            ].join(';\n'))
        );
    })().catch((error) => {
        preparing.delete(withLogout);
        throw error;
    });
    preparing.set(withLogout, done);
    return done;
};

/** Whether `token_not_before` exists: `ops token-end` exits 2 without it (R16-48). */
export const hasTokenTable = async (): Promise<boolean> =>
    (await present(['token_not_before'])).includes('token_not_before');

// ---- the rows ------------------------------------------------------------

/** R16-48: `now` rounded up to the next whole second, since `iat` has seconds only. */
export const notBeforeOf = (atMs: number): number => Math.floor(atMs / 1000) + 1;

/** Writes the row of a subject, keeping the later time; answers the time the row holds now. */
export const endTokens = async (subject: string, atMs: number = clockNow()): Promise<string> => {
    await prepareTokenEnd(false);
    const [row] = await writing((sql) =>
        sql`INSERT INTO token_not_before (subject, not_before) VALUES (${subject}, to_timestamp(${notBeforeOf(atMs)}))
            ON CONFLICT (subject) DO UPDATE
                SET not_before = GREATEST(token_not_before.not_before, EXCLUDED.not_before)
            RETURNING extract(epoch FROM not_before)::bigint AS at`
    );
    return new Date(Number(row.at) * 1000).toISOString();
};

/**
 * R16-47: the reason a token ended early, or null. One indexed read per request; a missing table holds no row, since
 * only this module writes it and makes it first.
 */
export const notBeforeCheck = async (
    subject: string,
    actSubject: string | null,
    iat: unknown,
): Promise<string | null> => {
    const subjects = actSubject === null || actSubject === subject ? [subject] : [subject, actSubject];
    let at: number | null;
    try {
        const [row] = await reading((sql) =>
            sql`SELECT extract(epoch FROM max(not_before))::bigint AS at FROM token_not_before
                WHERE subject IN ${sql(subjects)}`
        );
        at = row.at === null ? null : Number(row.at);
    } catch (error) {
        if ((error as { code?: string }).code === UNDEFINED_TABLE) return null;
        throw error;
    }
    if (at === null) return null;
    if (typeof iat !== 'number' || !Number.isFinite(iat)) {
        return 'the token has no iat and its subject has a not-before row';
    }
    return iat < at ? "the token was issued before its subject's not-before time" : null;
};

// ---- the back-channel logout door (R16-49) --------------------------------

const answerInvalid = (c: Context, reason: string): Response => {
    getLogger().info({ category: 'Auth', message: `logout token refused: ${reason}` });
    return c.json(
        {
            error: 'INVALID_INPUT',
            message: 'The logout token is not valid',
            details: { errorCode: 'LOGOUT_TOKEN_INVALID' },
        },
        400,
        { 'Cache-Control': 'no-store' },
    );
};

/** The body as text, or null when it is longer than LOGOUT_BODY_MAX_BYTES. */
const boundedText = async (c: Context): Promise<string | null> => {
    const declared = Number(c.req.header('content-length') ?? '0');
    if (declared > LOGOUT_BODY_MAX_BYTES) return null;
    const body = c.req.raw.body;
    if (body === null) return '';
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of body) {
        size += part.byteLength;
        if (size > LOGOUT_BODY_MAX_BYTES) return null;
        parts.push(part);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
        all.set(part, at);
        at += part.byteLength;
    }
    return new TextDecoder().decode(all);
};

/** The single `logout_token` of a form body, or the reason there is none. */
const logoutTokenOf = async (c: Context): Promise<{ token: string } | { reason: string }> => {
    const type = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded') return { reason: 'the body is no form' };
    const text = await boundedText(c);
    if (text === null) return { reason: 'the body is too long' };
    const tokens = new URLSearchParams(text).getAll('logout_token');
    return tokens.length === 1 && tokens[0] !== '' ? { token: tokens[0] } : { reason: 'no single logout_token field' };
};

const sha256Hex = async (text: string): Promise<string> =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
        .map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** The claims of a verified logout token that OIDC Back-Channel Logout 1.0 section 2.6 asks for; the failure or null. */
export const logoutClaimProblem = (payload: Record<string, unknown>): string | null => {
    if (typeof payload['iat'] !== 'number') return 'no iat';
    const events = payload['events'];
    if (
        events === null || typeof events !== 'object' || Array.isArray(events) ||
        !Object.hasOwn(events, BACKCHANNEL_EVENT)
    ) {
        return 'no back-channel logout event';
    }
    if (payload['nonce'] !== undefined) return 'a nonce';
    const sub = payload['sub'];
    if (typeof sub !== 'string' || sub === '') return payload['sid'] !== undefined ? 'a sid without sub' : 'no sub';
    const jti = payload['jti'];
    if (typeof jti !== 'string' || jti === '') return 'no jti';
    return null;
};

/** Records the jti until its `exp` and, only when it is new, writes the not-before row: one statement, so both or none. */
const endOnce = async (subject: string, jti: string, exp: number): Promise<boolean> => {
    await prepareTokenEnd(true);
    const now = clockNow();
    const hash = await sha256Hex(jti);
    await writing((sql) =>
        sql`DELETE FROM logout_jti WHERE expires_at < to_timestamp(${Math.floor(now / 1000) - CLOCK_SKEW_S})`
    );
    const [row] = await writing((sql) =>
        sql`WITH seen AS (
                INSERT INTO logout_jti (jti_hash, expires_at) VALUES (${hash}, to_timestamp(${exp}))
                ON CONFLICT (jti_hash) DO NOTHING RETURNING 1
            ), ended AS (
                INSERT INTO token_not_before (subject, not_before)
                SELECT ${subject}, to_timestamp(${notBeforeOf(now)}) FROM seen
                ON CONFLICT (subject) DO UPDATE
                    SET not_before = GREATEST(token_not_before.not_before, EXCLUDED.not_before)
                RETURNING 1
            )
            SELECT (SELECT count(*) FROM seen)::int AS fresh`
    );
    return row.fresh === 1;
};

/**
 * POST /auth/backchannel-logout: a provider's logout token ends the subject's tokens. Any failure is 400
 * LOGOUT_TOKEN_INVALID with the reason in the log only; an unknown subject is 200 and gets its row (decision 6).
 */
export const backChannelLogout = async (c: Context): Promise<Response> => {
    const form = await logoutTokenOf(c);
    await namedDoor(c, 'auth/backchannel-logout');
    if ('reason' in form) return answerInvalid(c, form.reason);
    const keys = keySource();
    if (keys === null || !keys.ready) {
        c.header('Retry-After', '1');
        return c.json({
            error: 'SERVICE_UNAVAILABLE',
            message: 'The keys of the issuer are not loaded yet',
            details: { errorCode: 'STARTING' },
        }, 503);
    }
    const clientId = keys.settings.logout?.clientId ?? null;
    if (clientId === null || clientId === '') {
        getLogger().error({ category: 'Auth', message: 'auth.yaml: logout.backChannel needs logout.clientId' });
        return answerInvalid(c, 'no logout.clientId is set');
    }
    let payload: Record<string, unknown>;
    try {
        payload = await verifyJwt(form.token, (kid) => keys.keysFor(kid), {
            audience: clientId,
            issuer: keys.settings.issuer,
            allowHmac: false,
        });
    } catch (error) {
        if (error instanceof TokenError) return answerInvalid(c, error.reason);
        throw error;
    }
    const problem = logoutClaimProblem(payload);
    if (problem !== null) return answerInvalid(c, problem);
    const fresh = await endOnce(payload['sub'] as string, payload['jti'] as string, payload['exp'] as number);
    if (!fresh) return answerInvalid(c, 'the jti was used before');
    return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
};
