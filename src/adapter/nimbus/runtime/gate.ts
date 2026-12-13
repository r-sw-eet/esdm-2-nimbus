// The gate of a door (R15-1), after the body and the flag gate (flags.ts): token (401), actor list and custom roles
// (403), acting-as mode (403), confirmed account (403). It answers the caller the command or query carries on.

import { getLogger } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import { ANONYMOUS, type Caller } from './caller.ts';
import {
    actingAsRefused,
    actingSessionClosed,
    forbidden,
    Misconfigured,
    notConfirmed,
    tokenInvalid,
    tokenMissing,
} from './errors.ts';
import { delay, describe, sleep } from './failure.ts';
import { AUTH_FILE_DEFAULT, KeySource, mapClaims, readAuthSettings, TokenError } from './token.ts';

/** Who may pass one door; generated per command and query. */
export interface DoorSpec {
    name: string;
    /** Null on a public door. */
    actors: readonly string[] | null;
    refusesActingAs: boolean;
    needsConfirmed: boolean;
}

/** What the gate needs of the model: every actor of the domain, the actors that may act as another user. */
export interface AuthModel {
    actors: readonly string[];
    actingAs: readonly string[];
}

// ---- hooks the later parts fill ---------------------------------------

/** R15-19: whether an acting session of the pair is open. */
export type ActingSessionCheck = (realSubject: string, subject: string) => Promise<boolean>;
/** 0004 section 6: the custom roles of a caller of a tenant, with the doors each opens. */
export type RoleLookup = (subject: string, tenant: string) => Promise<{ name: string; doors: readonly string[] }[]>;
/** Own sign-in: whether the session of an issued token is alive, and whether its account is confirmed. */
export type OwnTokenCheck = (payload: Record<string, unknown>) => Promise<{ alive: boolean; confirmed: boolean }>;

const hooks: {
    actingSession: ActingSessionCheck;
    roles: RoleLookup;
    ownToken: OwnTokenCheck | null;
} = {
    // Closed until the acting sessions exist: an acting token never passes unchecked.
    actingSession: () => Promise.resolve(false),
    roles: () => Promise.resolve([]),
    ownToken: null,
};

export const setActingSessionCheck = (check: ActingSessionCheck): void => void (hooks.actingSession = check);
export const setRoleLookup = (lookup: RoleLookup): void => void (hooks.roles = lookup);
export const setOwnTokenCheck = (check: OwnTokenCheck): void => void (hooks.ownToken = check);

// ---- the token config of this isolate ---------------------------------

let source: KeySource | null = null;
let model: AuthModel = { actors: [], actingAs: [] };

/** The key source; null before {@linkcode prepareAuth}. */
export const keySource = (): KeySource | null => source;

/**
 * Reads `auth.yaml` (or `AUTH_FILE`) and loads the keys. A missing or broken file, or a key that cannot be loaded,
 * throws Misconfigured, so boot exits 78 (R15-5); an issuer loads in the background until it answers (R15-11).
 */
export const prepareAuth = (authModel: AuthModel): Promise<void> => {
    preparing ??= load(authModel).catch((error) => {
        preparing = null;
        throw error;
    });
    return preparing;
};

let preparing: Promise<void> | null = null;

const load = async (authModel: AuthModel): Promise<void> => {
    model = authModel;
    const path = Deno.env.get('AUTH_FILE') ?? AUTH_FILE_DEFAULT;
    let text: string;
    try {
        text = await Deno.readTextFile(path);
    } catch (error) {
        throw new Misconfigured(`the token config ${path} cannot be read: ${describe(error)}`);
    }
    const keys = new KeySource(readAuthSettings(text));
    await keys.loadFixed();
    source = keys;
    if (keys.settings.mode === 'issuer') void loadIssuer(keys);
};

const loadIssuer = async (keys: KeySource): Promise<void> => {
    for (let attempt = 1;; attempt++) {
        try {
            await keys.loadIssuer();
            return;
        } catch (error) {
            getLogger().warn({
                category: 'Auth',
                message: `the issuer gave no key set (${attempt}): ${describe(error)}`,
            });
            await sleep(delay(attempt));
        }
    }
};

/** Whether the first key set is loaded (R15-11). */
export const authReady = (): boolean => source?.ready ?? false;

/** The `auth` line of /health (0011 section 4). */
export const authHealth = (): string => source?.health ?? 'starting';

// ---- per request -------------------------------------------------------

/** R15-2: only `Authorization: Bearer`; another scheme, a query string or a cookie is no token. */
export const bearer = (c: Context): string | null => {
    const match = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]+)[ \t]*$/i.exec(c.req.header('authorization') ?? '');
    return match === null ? null : match[1];
};

const refuse = (reason: string, kid: string | null): never => {
    // R15-3: the reason and the key id for the log, never the token.
    getLogger().info({ category: 'Auth', message: `token refused: ${reason}`, data: { kid } });
    throw tokenInvalid();
};

/** The caller a token names, after every token check; null without a token. */
export const callerOfToken = async (token: string | null): Promise<Caller | null> => {
    if (token === null) return null;
    if (source === null) await preparing?.catch(() => {});
    const keys = source;
    if (keys === null || !keys.ready) return refuse('the keys are not loaded yet', null);
    let payload: Record<string, unknown>;
    try {
        payload = await keys.verify(token);
    } catch (error) {
        if (error instanceof TokenError) return refuse(error.reason, error.kid);
        throw error;
    }
    const { subject, tenant, actors } = mapClaims(payload, keys.settings.claims, model.actors);
    if (subject === null) return refuse('the token names no subject', null);
    const act = payload['act'];
    let realSubject: string | null = null;
    if (act !== undefined) {
        const real = act !== null && typeof act === 'object' ? (act as Record<string, unknown>)['sub'] : undefined;
        if (typeof real !== 'string' || real === '' || model.actingAs.length === 0) {
            return refuse('an acting token where no actor may act', null);
        }
        if (!await hooks.actingSession(real, subject)) throw actingSessionClosed();
        realSubject = real;
    }
    let confirmed = payload['email_verified'] === true;
    if (keys.settings.mode === 'issue' && hooks.ownToken !== null) {
        const own = await hooks.ownToken(payload);
        if (!own.alive) return refuse('the session of the token has ended', null);
        confirmed = own.confirmed;
    }
    return { ...ANONYMOUS, subject, tenant, actors, confirmed, realSubject };
};

/** R15-1 from the token up to the field checks. */
export const gate = async (c: Context, door: DoorSpec): Promise<Caller> => {
    const token = bearer(c);
    const found = await callerOfToken(token);
    if (found === null) {
        if (door.actors !== null) throw tokenMissing();
        return ANONYMOUS;
    }
    let caller = found;
    if (door.actors !== null) {
        const roles = caller.tenant === null ? [] : await hooks.roles(caller.subject!, caller.tenant);
        caller = { ...caller, roles: roles.map((r) => r.name) };
        const byActor = caller.actors.some((a) => door.actors!.includes(a));
        if (!byActor && !roles.some((r) => r.doors.includes(door.name))) throw forbidden(door.name, [...door.actors]);
    }
    if (caller.realSubject !== null && door.refusesActingAs) throw actingAsRefused(door.name);
    if (door.needsConfirmed && !caller.confirmed) throw notConfirmed(door.name);
    return caller;
};

/** R15-4: answers of a gated query and of the sign-in doors are for this caller only. */
export const privateAnswer = async (c: Context, next: () => Promise<void>): Promise<void> => {
    await next();
    c.res.headers.set('Cache-Control', 'private, no-store');
};
