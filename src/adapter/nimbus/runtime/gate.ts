// The gate of a door (R15-1), after the body and the flag gate (flags.ts): token (401), actor list and custom roles
// (403), acting-as mode (403), confirmed account (403). It answers the caller the command or query carries on.
// In 0.5 the checks of doorChecks.ts run between the token and the actor list (R16-1). // @v05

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
import { afterToken, type RateLimitSpec } from './doorChecks.ts'; // @v05
import { tokenFactor } from './factor.ts'; // @v05
import { delay, describe, sleep } from './failure.ts';
import { sourceOf } from './hostTokens.ts'; // @v06
import { touchDirectory } from './notifyHooks.ts'; // @v06
import { mcpCall } from './mcpScope.ts'; // @v06
import { count } from './telemetry.ts'; // @v06
import { AUTH_FILE_DEFAULT, KeySource, mapClaims, readAuthSettings, TokenError } from './token.ts';

/** Who may pass one door; generated per command and query. */
export interface DoorSpec {
    name: string;
    /** The route `<context>/<name>`: what a custom role names (R15-82). */
    path: string;
    /** Null on a public door. */
    actors: readonly string[] | null;
    refusesActingAs: boolean;
    needsConfirmed: boolean;
    // @v05 {
    /** R16-5: the door's own rate limit; absent: the domain default or the settings file decide. */
    limit?: RateLimitSpec | null;
    /** R16-15: the door takes a challenge. */
    challenge?: boolean;
    /** R16-35: the door needs a second factor. */
    factor?: boolean;
    // @v05 }
    // @v06 {
    /** R17-177: one more audience a token may carry on this door, such as `<APP_BASE_URL>/mcp`. */
    audience?: string | null;
    // @v06 }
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
/** Own sign-in: whether the session of an issued token is alive, whether its account is confirmed, its actors now. */
export type OwnTokenCheck = (
    payload: Record<string, unknown>,
) => Promise<{ alive: boolean; confirmed: boolean; actors: readonly string[] }>;
/** What a person who acts for another user gets: the tenant of that user and the token answer. */
export type ActingTokenIssuer = (
    realToken: string | null,
    subject: string,
) => Promise<{ tenant: string | null; answer: Record<string, unknown> }>;
// @v05 {
/** R16-47: the reason a token ended early (its `iat` before the subject's not-before row), or null. */
export type NotBeforeCheck = (subject: string, actSubject: string | null, iat: unknown) => Promise<string | null>;
// @v05 }

const hooks: {
    actingSession: ActingSessionCheck;
    roles: RoleLookup;
    ownToken: OwnTokenCheck | null;
    actingToken: ActingTokenIssuer | null;
    notBefore: NotBeforeCheck; // @v05
} = {
    // Closed until the acting sessions exist: an acting token never passes unchecked.
    actingSession: () => Promise.resolve(false),
    roles: () => Promise.resolve([]),
    ownToken: null,
    actingToken: null,
    notBefore: () => Promise.resolve(null), // @v05
};

export const setActingSessionCheck = (check: ActingSessionCheck): void => void (hooks.actingSession = check);
export const setRoleLookup = (lookup: RoleLookup): void => void (hooks.roles = lookup);
export const setOwnTokenCheck = (check: OwnTokenCheck): void => void (hooks.ownToken = check);
export const setActingTokenIssuer = (issuer: ActingTokenIssuer): void => void (hooks.actingToken = issuer);
/** Issues the acting tokens of own sign-in (0004 section 10); null where another issuer signs the tokens. */
export const actingTokenIssuer = (): ActingTokenIssuer | null => hooks.actingToken;
export const setNotBeforeCheck = (check: NotBeforeCheck): void => void (hooks.notBefore = check); // @v05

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

// @v06 {
/** R17-84: the label of a refused token by its reason; `ended` is R16-47, `locked` an ended session (R15-80). */
const refusedLabel = (reason: string): string =>
    /not-before/.test(reason) ? 'ended' : /session of the token has ended/.test(reason) ? 'locked' : 'invalid';

// @v06 }
const refuse = (reason: string, kid: string | null): never => {
    // R15-3: the reason and the key id for the log, never the token.
    getLogger().info({ category: 'Auth', message: `token refused: ${reason}`, data: { kid } });
    count('esdm_token_refused_total', { reason: refusedLabel(reason) }); // @v06
    throw tokenInvalid();
};

// @v06 {
/** R17-177: one more audience a token may carry on a door, such as `<APP_BASE_URL>/mcp`. */
type Aud = string | null;

// @v06 }
/** The caller a token names, after every token check; null without a token. */
// @v05only {
// export const callerOfToken = async (token: string | null): Promise<Caller | null> => {
// @v05only }
export const callerOfToken = async (token: string | null, aud: Aud = null): Promise<Caller | null> => { // @v06
    if (token === null) return null;
    // @v06 {
    // R17-141: a token of a host platform has its own source; an own token is checked as in 0.5.
    const host = sourceOf(token);
    if (host !== null) return await host.caller(token);
    // @v06 }
    if (source === null) await preparing?.catch(() => {});
    const keys = source;
    if (keys === null || !keys.ready) return refuse('the keys are not loaded yet', null);
    let payload: Record<string, unknown>;
    try {
        payload = await keys.verify(token, aud); // @v06
        // @v05only {
        // payload = await keys.verify(token);
        // @v05only }
    } catch (error) {
        if (error instanceof TokenError) return refuse(error.reason, error.kid);
        throw error;
    }
    const mapped = mapClaims(payload, keys.settings.claims, model.actors);
    const { subject, tenant } = mapped;
    let actors = mapped.actors;
    if (subject === null) return refuse('the token names no subject', null);
    const act = payload['act'];
    // @v05 {
    const actSub = act !== null && typeof act === 'object' ? (act as Record<string, unknown>)['sub'] : undefined;
    const ended = await hooks.notBefore(subject, typeof actSub === 'string' ? actSub : null, payload['iat']);
    if (ended !== null) return refuse(ended, null);
    // @v05 }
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
        // R15-80: a changed actor list takes effect at the next request, not at the next sign-in.
        actors = [...new Set(own.actors.filter((a) => model.actors.includes(a)))];
    }
    // @v05 {
    return { ...ANONYMOUS, subject, tenant, actors, confirmed, realSubject, factor: tokenFactor(payload) };
    // @v05 }
    // @v04 {
    // return { ...ANONYMOUS, subject, tenant, actors, confirmed, realSubject };
    // @v04 }
};

/** R15-1 from the token up to the field checks. */
export const gate = async (c: Context, door: DoorSpec): Promise<Caller> => {
    const token = bearer(c);
    const found = await callerOfToken(token, door.audience ?? mcpCall()?.audience ?? null); // @v06
    // @v05only {
    // const found = await callerOfToken(token);
    // @v05only }
    if (found === null) {
        // @v06 {
        if (door.actors !== null) {
            count('esdm_token_refused_total', { reason: 'missing' });
            throw tokenMissing();
        }
        // @v06 }
        // @v05only {
        // if (door.actors !== null) throw tokenMissing();
        // @v05only }
        await afterToken(c, door, ANONYMOUS); // @v05
        return ANONYMOUS;
    }
    await afterToken(c, door, found); // @v05
    let caller = found;
    if (door.actors !== null) {
        const roles = caller.tenant === null ? [] : await hooks.roles(caller.subject!, caller.tenant);
        caller = { ...caller, roles: roles.map((r) => r.name) };
        const byActor = caller.actors.some((a) => door.actors!.includes(a));
        if (!byActor && !roles.some((r) => r.doors.includes(door.path))) throw forbidden(door.name, [...door.actors]);
    }
    if (caller.realSubject !== null && door.refusesActingAs) throw actingAsRefused(door.name);
    if (door.needsConfirmed && !caller.confirmed) throw notConfirmed(door.name);
    // @v06 {
    // R17-26: the notification directory notes the caller after the answer, never for an acting token.
    if (caller.subject !== null && caller.realSubject === null) {
        touchDirectory(caller.subject, caller.tenant, caller.actors);
    }
    // @v06 }
    return caller;
};

/** R15-4: answers of a gated query and of the sign-in doors are for this caller only. */
export const privateAnswer = async (c: Context, next: () => Promise<void>): Promise<void> => {
    await next();
    c.res.headers.set('Cache-Control', 'private, no-store');
};

// ---- the client address (R15-71) ---------------------------------------

type Ip = { v6: boolean; value: bigint };

const parseIp = (text: string): Ip | null => {
    const plain = text.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(plain);
    if (v4 !== null) {
        const parts = v4.slice(1).map(Number);
        if (parts.some((p) => p > 255)) return null;
        return { v6: false, value: parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n) };
    }
    if (!plain.includes(':') || !/^[0-9a-fA-F:.]+$/.test(plain)) return null;
    let text6 = plain;
    // An embedded IPv4 tail (::ffff:192.0.2.1) becomes two groups.
    const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text6);
    if (tail !== null) {
        const ip4 = parseIp(tail[2]);
        if (ip4 === null || ip4.v6) return null;
        text6 = `${tail[1]}${(ip4.value >> 16n).toString(16)}:${(ip4.value & 0xffffn).toString(16)}`;
    }
    const halves = text6.split('::');
    if (halves.length > 2) return null;
    const groups = (half: string) => half === '' ? [] : half.split(':');
    const head = groups(halves[0]);
    const rest = halves.length === 2 ? groups(halves[1]) : [];
    const missing = 8 - head.length - rest.length;
    if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
    const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
    if (all.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
    const value = all.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
    // An IPv4-mapped address is the IPv4 address.
    if (value >> 32n === 0xffffn) return { v6: false, value: value & 0xffffffffn };
    return { v6: true, value };
};

type Cidr = { v6: boolean; base: bigint; bits: number };

const parseCidr = (text: string): Cidr | null => {
    const [address, prefix, more] = text.trim().split('/');
    if (more !== undefined) return null;
    const ip = parseIp(address);
    if (ip === null) return null;
    const width = ip.v6 ? 128 : 32;
    const bits = prefix === undefined ? width : /^\d{1,3}$/.test(prefix) ? Number(prefix) : -1;
    if (bits < 0 || bits > width) return null;
    const shift = BigInt(width - bits);
    return { v6: ip.v6, base: (ip.value >> shift) << shift, bits };
};

const inCidr = (ip: Ip, cidr: Cidr): boolean => {
    if (ip.v6 !== cidr.v6) return false;
    const shift = BigInt((ip.v6 ? 128 : 32) - cidr.bits);
    return (ip.value >> shift) << shift === cidr.base;
};

let trusted: { text: string; list: Cidr[] } | null = null;

/** TRUSTED_PROXIES: a comma or space separated CIDR list, empty by default; an entry that is no CIDR is Misconfigured. */
export const trustedProxies = (text = Deno.env.get('TRUSTED_PROXIES') ?? ''): Cidr[] => {
    if (trusted?.text === text) return trusted.list;
    const list = text.split(/[\s,]+/).filter((entry) => entry !== '').map((entry) => {
        const cidr = parseCidr(entry);
        if (cidr === null) throw new Misconfigured(`TRUSTED_PROXIES: "${entry}" is no IP address or CIDR range`);
        return cidr;
    });
    trusted = { text, list };
    return list;
};

/** The key of an address: an IPv4 address as it is, an IPv6 address as its /64. */
const addressKey = (ip: Ip): string => {
    if (!ip.v6) return [24n, 16n, 8n, 0n].map((s) => String((ip.value >> s) & 0xffn)).join('.');
    const groups = [112n, 96n, 80n, 64n].map((s) => ((ip.value >> s) & 0xffffn).toString(16));
    return `${groups.join(':')}::/64`;
};

/**
 * R15-71: the TCP peer; when the peer is in TRUSTED_PROXIES, the rightmost `X-Forwarded-For` entry that is not.
 * An IPv6 address counts as its /64.
 */
export const clientAddress = (c: Context): string => {
    const peerText = (c.env as { remoteAddr?: { hostname?: string } } | undefined)?.remoteAddr?.hostname;
    const peer = peerText === undefined ? null : parseIp(peerText);
    if (peer === null) return peerText ?? 'unknown';
    const list = trustedProxies();
    const isTrusted = (ip: Ip) => list.some((cidr) => inCidr(ip, cidr));
    let client = peer;
    if (isTrusted(peer)) {
        const hops = (c.req.header('x-forwarded-for') ?? '').split(',').map((hop) => hop.trim()).filter((h) => h);
        for (const hop of hops.reverse()) {
            const ip = parseIp(hop);
            // What a trusted proxy hands on is an address; anything else ends the walk at the last good hop.
            if (ip === null) break;
            client = ip;
            if (!isTrusted(ip)) break;
        }
    }
    return addressKey(client);
};
