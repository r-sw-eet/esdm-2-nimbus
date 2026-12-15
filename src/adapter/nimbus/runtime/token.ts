// The token check of 0004 and 0011: `auth.yaml` read at boot, keys from a fixed key, an OIDC issuer or the app's own
// signing key, JWT verification with WebCrypto, and the claim mapping into a caller.

import { parse as parseYaml } from '@std/yaml';
import { clockNow } from './clock.ts'; // @v05
import { Misconfigured } from './errors.ts';

export const CLOCK_SKEW_S = 60;
export const KEYS_CACHE_MS = 3_600_000;
export const KEYS_REFRESH_MIN_MS = 30_000;
/** Where the app reads its token config; `AUTH_FILE` moves it. */
export const AUTH_FILE_DEFAULT = 'auth.yaml';

export type Alg = 'EdDSA' | 'ES256' | 'RS256' | 'HS256';
export const ACCEPTED_ALGS: readonly Alg[] = ['EdDSA', 'ES256', 'RS256'];

export interface AuthSettings {
    mode: 'key' | 'issuer' | 'issue';
    key: string | null;
    issuer: string | null;
    issue: {
        privateKey: string;
        /** AUTH_ISSUE_KEY_OLD: the key before the last change, valid one access lifetime after the start (R15-79). */
        previousKey: string | null;
        /** The `iss` of every own token: the app's base URL (R15-24, R15-79). */
        issuer: string;
        accessMinutes: number;
        refreshDays: number;
    } | null;
    audience: string;
    claims: { subject: string; tenant: string; actors: string };
    // @v05 {
    /** R16-36: `claims.factor`; in issue mode `{amr: [mfa]}` by default. */
    factor?: FactorRule | null;
    /** R16-43: `issue.passkeys`. */
    passkeys?: PasskeySettings | null;
    /** R16-49: `logout`. */
    logout?: LogoutSettings | null;
    // R17-140: `hosts`, the host platforms beside the own source. // @v06
    hosts?: HostSettings[]; // @v06
    // @v05 }
}

// @v05 {
/** R16-36: passes when the token's `amr` holds one of `amr`, or its `acr` is one of `acr`. */
export interface FactorRule {
    amr?: readonly string[];
    acr?: readonly string[];
}

export interface PasskeySettings {
    rpId: string;
    origins: readonly string[];
}

export interface LogoutSettings {
    backChannel: boolean;
    clientId: string | null;
}

// @v05 }
// @v06 {
/** R17-140: one host platform of `auth.yaml` `hosts`; its tokens are checked with its own keys and rules. */
export interface HostSettings {
    name: string;
    /** The issuer; `{tenant}` stands for one path segment, the host organisation. */
    issuer: string;
    discovery: string;
    audience: string;
    tenantClaim: string | null;
    claims: { subject: string; actors: string | null };
    /** R17-145: without `claims.factor` a host token never shows a second factor. */
    factor: FactorRule | null;
    /** Actors every caller of this host gets. */
    actors: string[];
    /** The organisations that may sign in; null: any. */
    organisations: string[] | null;
}

// @v06 }
type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
const MODES = ['key', 'issuer', 'issue'] as const;
const DEFAULT_CLAIMS = { subject: 'sub', tenant: 'tenant', actors: 'roles' };

/** `${NAME}` read from the environment; a literal stays. An unset or empty variable cannot be loaded (R15-5). */
const resolve = (value: unknown, what: string, env: (name: string) => string | undefined): string => {
    const text = String(value ?? '');
    const match = /^\$\{([A-Z][A-Z0-9_]*)\}$/.exec(text);
    if (match === null) return text;
    const found = env(match[1]);
    if (found === undefined || found.trim() === '') {
        throw new Misconfigured(`${what}: the variable ${match[1]} is not set`);
    }
    return found;
};

/** The settings of an `auth.yaml` text; anything that breaks 0004 E5 or 0011 E1 throws Misconfigured (exit 78). */
export const readAuthSettings = (
    text: string,
    env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): AuthSettings => {
    let raw: Rec;
    try {
        raw = rec(parseYaml(text));
    } catch (error) {
        throw new Misconfigured(`auth.yaml is no YAML: ${(error as Error).message}`);
    }
    const auth = rec(raw['auth']);
    const modes = MODES.filter((m) => auth[m] != null);
    if (modes.length !== 1) {
        throw new Misconfigured(
            `auth.yaml holds ${modes.length === 0 ? 'none' : modes.join(' and ')} of key, issuer, issue; one`,
        );
    }
    if (typeof auth['audience'] !== 'string' || auth['audience'].trim() === '') {
        throw new Misconfigured('auth.yaml has no audience');
    }
    const claims = { ...DEFAULT_CLAIMS };
    for (const [name, value] of Object.entries(rec(auth['claims']))) {
        if (name === 'factor') continue; // @v05
        const path = String(value ?? '');
        if (
            !(name in claims) || path.split('.').some((s) => !CLAIM_SEGMENT.test(s) || UNSAFE_KEYS.has(s)) ||
            path.split('.')[0] === 'act'
        ) {
            throw new Misconfigured(`auth.yaml: the claim ${name} "${path}" cannot be read`);
        }
        claims[name as keyof typeof claims] = path;
    }
    // R15-63: plain HTTP to an issuer is for tests only; the dev mode of an app is its 1003 console.
    if (env('AUTH_ISSUER_INSECURE') === 'true' && env('DEV_CONSOLE') !== 'true') {
        throw new Misconfigured('AUTH_ISSUER_INSECURE is for tests only: it needs DEV_CONSOLE=true');
    }
    const mode = modes[0];
    const audience = resolve(auth['audience'], 'audience', env);
    // @v05only {
    // const extra = readV05Auth(auth, mode, env); // @v05
    // @v05only }
    const extra = { ...readV05Auth(auth, mode, env), hosts: readHosts(auth, env) }; // @v06
    if (mode === 'issuer') {
        const issuer = resolve(auth['issuer'], 'issuer', env).replace(/\/+$/, '');
        let https = false;
        try {
            https = new URL(issuer).protocol === 'https:' || env('AUTH_ISSUER_INSECURE') === 'true';
        } catch { /* not a URL */ }
        if (!https) throw new Misconfigured(`the issuer "${issuer}" is not an absolute HTTPS URL`);
        // @v05 {
        return { mode, key: null, issuer, issue: null, audience, claims, ...extra };
        // @v05 }
        // @v04 {
        // return { mode, key: null, issuer, issue: null, audience, claims };
        // @v04 }
    }
    if (mode === 'issue') {
        const issue = rec(auth['issue']);
        const whole = (k: string, fallback: number) => {
            const v = issue[k] ?? fallback;
            if (!Number.isInteger(v) || Number(v) <= 0) {
                throw new Misconfigured(`issue.${k} is not a whole number above 0`);
            }
            return Number(v);
        };
        const previous = env('AUTH_ISSUE_KEY_OLD');
        return {
            mode,
            key: null,
            issuer: null,
            issue: {
                privateKey: resolve(issue['privateKey'], 'issue.privateKey', env),
                previousKey: previous === undefined || previous.trim() === '' ? null : previous,
                issuer: ownIssuer(env),
                accessMinutes: whole('accessMinutes', 15),
                refreshDays: whole('refreshDays', 30),
            },
            audience,
            claims,
            ...extra, // @v05
        };
    }
    // @v05 {
    return { mode, key: resolve(auth['key'], 'key', env), issuer: null, issue: null, audience, claims, ...extra };
    // @v05 }
    // @v04 {
    // return { mode, key: resolve(auth['key'], 'key', env), issuer: null, issue: null, audience, claims };
    // @v04 }
};
// @v05 {

const textList = (value: unknown, what: string): string[] => {
    if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string' || v === '')) {
        throw new Misconfigured(`auth.yaml: ${what} is not a list of texts`);
    }
    return value as string[];
};

/** The keys of auth.yaml that 0.5 adds: `claims.factor`, `issue.passkeys` and `logout`. */
const readV05Auth = (
    auth: Rec,
    mode: AuthSettings['mode'],
    env: (name: string) => string | undefined,
): { factor: FactorRule | null; passkeys: PasskeySettings | null; logout: LogoutSettings | null } => {
    const rawFactor = rec(auth['claims'])['factor'];
    let factor: FactorRule | null = mode === 'issue' ? { amr: ['mfa'] } : null;
    if (rawFactor !== undefined) {
        const rule = rec(rawFactor);
        const keys = Object.keys(rule);
        if (keys.length !== 1 || (keys[0] !== 'amr' && keys[0] !== 'acr')) {
            throw new Misconfigured('auth.yaml: claims.factor is {amr: [...]} or {acr: [...]}, one of them');
        }
        factor = { [keys[0]]: textList(rule[keys[0]], `claims.factor.${keys[0]}`) };
    }
    const rawPasskeys = rec(auth['issue'])['passkeys'];
    let passkeys: PasskeySettings | null = null;
    if (mode === 'issue' && rawPasskeys !== undefined) {
        const rpId = rec(rawPasskeys)['rpId'];
        if (typeof rpId !== 'string' || rpId === '') throw new Misconfigured('auth.yaml: issue.passkeys has no rpId');
        passkeys = { rpId, origins: textList(rec(rawPasskeys)['origins'], 'issue.passkeys.origins') };
    }
    let logout: LogoutSettings | null = null;
    if (auth['logout'] !== undefined) {
        const raw = rec(auth['logout']);
        if (raw['backChannel'] !== undefined && typeof raw['backChannel'] !== 'boolean') {
            throw new Misconfigured('auth.yaml: logout.backChannel is true or false');
        }
        logout = {
            backChannel: raw['backChannel'] === true,
            clientId: raw['clientId'] == null ? null : resolve(raw['clientId'], 'logout.clientId', env),
        };
    }
    return { factor, passkeys, logout };
};
// @v05 }
// @v06 {

/** A claim path of auth.yaml as 0004 section 2 reads it; `act` is never one. */
const claimPath = (value: unknown, what: string): string => {
    const path = String(value ?? '');
    if (path.split('.').some((s) => !CLAIM_SEGMENT.test(s) || UNSAFE_KEYS.has(s)) || path.split('.')[0] === 'act') {
        throw new Misconfigured(`auth.yaml: ${what} "${path}" cannot be read`);
    }
    return path;
};

/** A host URL: an absolute HTTPS URL (plain HTTP only with AUTH_ISSUER_INSECURE, R15-63). */
const hostUrl = (value: unknown, what: string, env: (name: string) => string | undefined): string => {
    const text = resolve(value, what, env).replace(/\/+$/, '');
    let https = false;
    try {
        https = new URL(text).protocol === 'https:' || env('AUTH_ISSUER_INSECURE') === 'true';
    } catch { /* not a URL */ }
    if (!https) throw new Misconfigured(`${what}: "${text}" is not an absolute HTTPS URL`);
    return text;
};

/** `organisations`: a list, a comma text, or `${NAME}` whose empty or unset value means no list. */
const organisationList = (value: unknown, env: (name: string) => string | undefined): string[] | null => {
    if (value == null) return null;
    const variable = /^\$\{([A-Z][A-Z0-9_]*)\}$/.exec(String(value));
    const text = Array.isArray(value)
        ? value.map(String).join(',')
        : variable === null
        ? String(value)
        : env(variable[1]);
    const list = (text ?? '').split(',').map((org) => org.trim()).filter((org) => org !== '');
    return list.length === 0 ? null : list;
};

/** R17-140: the `hosts` of auth.yaml; a host that cannot be used stops the boot naming it (exit 78). */
export const readHosts = (auth: Rec, env: (name: string) => string | undefined): HostSettings[] => {
    const raw = auth['hosts'];
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new Misconfigured('auth.yaml: hosts is not a list');
    return raw.map((entry, index) => {
        const host = rec(entry);
        const name = String(host['name'] ?? '');
        if (!/^[a-z0-9]+$/.test(name)) throw new Misconfigured(`auth.yaml: hosts[${index}] has no lower-case name`);
        const issuer = hostUrl(host['issuer'], `host ${name}: issuer`, env);
        if (issuer.split('{tenant}').length > 2) {
            throw new Misconfigured(`host ${name}: the issuer holds {tenant} more than once`);
        }
        const discovery = host['discovery'] == null
            ? `${issuer}/.well-known/openid-configuration`
            : hostUrl(host['discovery'], `host ${name}: discovery`, env);
        if (issuer.includes('{tenant}') && host['discovery'] == null) {
            throw new Misconfigured(`host ${name}: an issuer with {tenant} needs discovery`);
        }
        const audience = resolve(host['audience'], `host ${name}: audience`, env);
        if (audience.trim() === '') throw new Misconfigured(`host ${name}: no audience`);
        const claims = rec(host['claims']);
        if (claims['subject'] == null) throw new Misconfigured(`host ${name}: no claims.subject`);
        const tenantClaim = host['tenant-claim'] == null
            ? null
            : claimPath(host['tenant-claim'], `host ${name}: tenant-claim`);
        if (issuer.includes('{tenant}') && tenantClaim === null) {
            throw new Misconfigured(`host ${name}: an issuer with {tenant} needs tenant-claim`);
        }
        let factor: FactorRule | null = null;
        if (claims['factor'] !== undefined) {
            const rule = rec(claims['factor']);
            const keys = Object.keys(rule);
            if (keys.length !== 1 || (keys[0] !== 'amr' && keys[0] !== 'acr')) {
                throw new Misconfigured(`host ${name}: claims.factor is {amr: [...]} or {acr: [...]}, one of them`);
            }
            factor = { [keys[0]]: textList(rule[keys[0]], `host ${name}: claims.factor.${keys[0]}`) };
        }
        const actors = host['actors'] == null ? [] : textList(host['actors'], `host ${name}: actors`);
        return {
            name,
            issuer,
            discovery,
            audience,
            tenantClaim,
            claims: {
                subject: claimPath(claims['subject'], `host ${name}: claims.subject`),
                actors: claims['actors'] == null ? null : claimPath(claims['actors'], `host ${name}: claims.actors`),
            },
            factor,
            actors,
            organisations: organisationList(host['organisations'], env),
        };
    });
};
// @v06 }

/** The base URL of this app, the `iss` of its own tokens. */
export const ownIssuer = (env: (name: string) => string | undefined = (name) => Deno.env.get(name)): string =>
    (env('APP_BASE_URL') ?? `http://localhost:${env('HTTP_PORT') ?? '3100'}`).replace(/\/+$/, '');

// ---- keys -------------------------------------------------------------

export interface VerifyKey {
    kid: string | null;
    alg: Alg;
    key: CryptoKey;
}

const PARAMS: Record<
    Exclude<Alg, 'HS256'>,
    {
        import: AlgorithmIdentifier | EcKeyImportParams | RsaHashedImportParams;
        verify: AlgorithmIdentifier | EcdsaParams;
    }
> = {
    EdDSA: { import: { name: 'Ed25519' }, verify: { name: 'Ed25519' } },
    ES256: { import: { name: 'ECDSA', namedCurve: 'P-256' }, verify: { name: 'ECDSA', hash: 'SHA-256' } },
    RS256: { import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
};

const pemBody = (pem: string, label: string): Uint8Array<ArrayBuffer> | null => {
    const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem);
    return match === null ? null : fromBase64(match[1].replace(/\s+/g, ''));
};

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
};

export const base64url = (bytes: Uint8Array): string => {
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const fromBase64url = (text: string): Uint8Array<ArrayBuffer> => {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
    return fromBase64(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
};

/** A key of a JWK set, or null for a key type no accepted algorithm uses. */
export const importJwk = async (jwk: Rec): Promise<VerifyKey | null> => {
    const alg: Alg | null = jwk['kty'] === 'OKP' && jwk['crv'] === 'Ed25519'
        ? 'EdDSA'
        : jwk['kty'] === 'EC' && jwk['crv'] === 'P-256'
        ? 'ES256'
        : jwk['kty'] === 'RSA'
        ? 'RS256'
        : null;
    if (alg === null || (jwk['use'] !== undefined && jwk['use'] !== 'sig')) return null;
    const { d: _d, p: _p, q: _q, dp: _dp, dq: _dq, qi: _qi, key_ops: _ops, alg: _alg, ...publicPart } = jwk;
    try {
        const key = await crypto.subtle.importKey('jwk', publicPart as JsonWebKey, PARAMS[alg].import, false, [
            'verify',
        ]);
        return { kid: typeof jwk['kid'] === 'string' ? jwk['kid'] : null, alg, key };
    } catch {
        return null;
    }
};

/** The fixed `key` of `auth.yaml`: a PEM public key, one JWK, or else a shared secret for HS256 (R15-6). */
export const importFixedKey = async (text: string): Promise<VerifyKey> => {
    const spki = pemBody(text, 'PUBLIC KEY');
    if (spki !== null) {
        for (const alg of ['EdDSA', 'ES256', 'RS256'] as const) {
            try {
                const key = await crypto.subtle.importKey('spki', spki, PARAMS[alg].import, false, ['verify']);
                return { kid: null, alg, key };
            } catch { /* another key type */ }
        }
        throw new Misconfigured('the key is a public key of no accepted type (Ed25519, P-256, RSA)');
    }
    if (text.trim().startsWith('{')) {
        let jwk: Rec;
        try {
            jwk = rec(JSON.parse(text));
        } catch {
            throw new Misconfigured('the key is no JSON Web Key');
        }
        const key = await importJwk(jwk);
        if (key === null) throw new Misconfigured('the key is a JSON Web Key of no accepted type');
        return { ...key, kid: null };
    }
    const secret = new TextEncoder().encode(text);
    // RFC 7518 3.2: a key at least as long as the hash.
    if (secret.length < 32) throw new Misconfigured('the shared secret has fewer than 32 bytes');
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return { kid: null, alg: 'HS256', key };
};

/** The app's own signing key (own sign-in): an Ed25519 private key in PKCS #8 PEM. */
export interface SigningKey {
    kid: string;
    privateKey: CryptoKey;
    publicJwk: Rec;
    verify: VerifyKey;
}

export const importSigningKey = async (pem: string, what = 'issue.privateKey'): Promise<SigningKey> => {
    const der = pemBody(pem, 'PRIVATE KEY');
    if (der === null) throw new Misconfigured(`${what} is no PKCS #8 PEM private key`);
    let privateKey: CryptoKey;
    try {
        privateKey = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, true, ['sign']);
    } catch {
        throw new Misconfigured(`${what} is no Ed25519 private key`);
    }
    const jwk = await crypto.subtle.exportKey('jwk', privateKey);
    // RFC 7638 thumbprint: the members in lexical order.
    const thumb = new Uint8Array(
        await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwk.x })),
        ),
    );
    const kid = base64url(thumb);
    const publicJwk = { kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid, alg: 'EdDSA', use: 'sig' };
    const verify = await importJwk(publicJwk);
    privateKey = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
    return { kid, privateKey, publicJwk, verify: verify! };
};

// ---- JWT --------------------------------------------------------------

/** Why a token failed; the reason goes to the log, never to the caller (R15-3). */
export class TokenError extends Error {
    constructor(readonly reason: string, readonly kid: string | null = null) {
        super(reason);
        this.name = 'TokenError';
    }
}

export interface Decoded {
    header: Rec;
    payload: Rec;
    signingInput: Uint8Array<ArrayBuffer>;
    signature: Uint8Array<ArrayBuffer>;
}

export const decodeJwt = (token: string): Decoded => {
    const parts = token.split('.');
    if (parts.length !== 3) throw new TokenError('not a signed JWT (three parts)');
    const json = (part: string, what: string): Rec => {
        try {
            const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64url(part)));
            if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
            return value as Rec;
        } catch {
            throw new TokenError(`the ${what} is no JSON object`);
        }
    };
    const header = json(parts[0], 'header');
    const payload = json(parts[1], 'payload');
    let signature: Uint8Array<ArrayBuffer>;
    try {
        signature = fromBase64url(parts[2]);
    } catch {
        throw new TokenError('the signature is no base64url', typeof header['kid'] === 'string' ? header['kid'] : null);
    }
    return { header, payload, signingInput: new TextEncoder().encode(`${parts[0]}.${parts[1]}`), signature };
};

export interface VerifyOptions {
    audience: string;
    // @v06 {
    /** R17-177: one more audience the token may carry, such as `<APP_BASE_URL>/mcp`. */
    alsoAudience?: string | null;
    // @v06 }
    /** The `iss` a token must carry; null without an issuer. */
    issuer: string | null;
    /** HS256 only with a fixed shared secret (R15-6). */
    allowHmac: boolean;
    nowS?: number;
}

/** The verified claims, or a TokenError. `keys` answers the candidates for a `kid` (null when the token has none). */
export const verifyJwt = async (
    token: string,
    keys: (kid: string | null) => Promise<VerifyKey[]>,
    options: VerifyOptions,
): Promise<Rec> => {
    const { header, payload, signingInput, signature } = decodeJwt(token);
    const kid = typeof header['kid'] === 'string' ? header['kid'] : null;
    const alg = header['alg'];
    if (alg === 'HS256' ? !options.allowHmac : !(ACCEPTED_ALGS as readonly unknown[]).includes(alg)) {
        throw new TokenError(`the algorithm ${JSON.stringify(alg)} is not accepted`, kid);
    }
    if (header['crit'] !== undefined) throw new TokenError('the header has crit', kid);
    const candidates = (await keys(kid)).filter((k) => k.alg === alg);
    if (candidates.length === 0) throw new TokenError(`no key of type ${alg} for kid ${kid}`, kid);
    let valid = false;
    for (const candidate of candidates) {
        const params = candidate.alg === 'HS256' ? { name: 'HMAC' } : PARAMS[candidate.alg].verify;
        if (await crypto.subtle.verify(params, candidate.key, signature, signingInput)) {
            valid = true;
            break;
        }
    }
    if (!valid) throw new TokenError('the signature does not verify', kid);
    // @v05 {
    // While DEV_CONSOLE=true the token times follow the app clock that advance-clock moves.
    const now = options.nowS ?? Math.floor(clockNow() / 1000);
    // @v05 }
    // @v04 {
    // const now = options.nowS ?? Math.floor(Date.now() / 1000);
    // @v04 }
    const exp = payload['exp'];
    if (typeof exp !== 'number') throw new TokenError('the token has no exp', kid);
    if (now > exp + CLOCK_SKEW_S) throw new TokenError('the token expired', kid);
    const nbf = payload['nbf'];
    if (nbf !== undefined && (typeof nbf !== 'number' || now < nbf - CLOCK_SKEW_S)) {
        throw new TokenError('the token is not valid yet', kid);
    }
    if (options.issuer !== null && payload['iss'] !== options.issuer) throw new TokenError('the issuer differs', kid);
    const aud = payload['aud'];
    // @v06 {
    const holds = (audience: string) => aud === audience || Array.isArray(aud) && aud.includes(audience);
    if (!holds(options.audience) && !(options.alsoAudience != null && holds(options.alsoAudience))) {
        throw new TokenError('the audience differs', kid);
    }
    // @v06 }
    // @v05only {
    // if (!(aud === options.audience || Array.isArray(aud) && aud.includes(options.audience))) {
    //     throw new TokenError('the audience differs', kid);
    // }
    // @v05only }
    return payload;
};

/** A signed EdDSA token of the app's own key. */
export const signJwt = async (payload: Rec, key: SigningKey): Promise<string> => {
    const enc = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
    const input = `${enc({ alg: 'EdDSA', typ: 'JWT', kid: key.kid })}.${enc(payload)}`;
    const signature = await crypto.subtle.sign({ name: 'Ed25519' }, key.privateKey, new TextEncoder().encode(input));
    return `${input}.${base64url(new Uint8Array(signature))}`;
};

// ---- claims -----------------------------------------------------------

/** A claim by its dotted path (`realm_access.roles`). */
// auth.yaml is read again at boot, and a deployment may edit it after the generator's name gate (R15-68).
const CLAIM_SEGMENT = /^[A-Za-z0-9_:/-]+$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const claimAt = (payload: Rec, path: string): unknown =>
    path.split('.').reduce<unknown>(
        (at, key) => (at !== null && typeof at === 'object' && Object.hasOwn(at, key) ? (at as Rec)[key] : undefined),
        payload,
    );

/** R15-8: the subject, the tenant and the actors a token names; roles that name no actor of the domain are dropped. */
export const mapClaims = (
    payload: Rec,
    claims: AuthSettings['claims'],
    knownActors: readonly string[],
): { subject: string | null; tenant: string | null; actors: string[] } => {
    const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null);
    const roles = claimAt(payload, claims.actors);
    const list = typeof roles === 'string'
        ? roles.split(/[\s,]+/).filter((r) => r !== '')
        : Array.isArray(roles) && roles.every((r) => typeof r === 'string')
        ? roles as string[]
        : [];
    return {
        subject: text(claimAt(payload, claims.subject)),
        tenant: text(claimAt(payload, claims.tenant)),
        actors: [...new Set(list.filter((r) => knownActors.includes(r)))],
    };
};

// ---- the key source of the running app ---------------------------------

/** Where the keys of a token come from: fixed, an issuer that rotates them, or the app's own. */
export class KeySource {
    private keys: VerifyKey[] = [];
    private loaded = false;
    private expiresAt = 0;
    private lastRefresh = 0;
    private refreshing: Promise<void> | null = null;
    /** A refresh failed while running; the old keys stay (R15-10). */
    degraded = false;
    signing: SigningKey | null = null;
    /** The key before the last change (R15-79), and until when it still verifies. */
    previous: SigningKey | null = null;
    previousUntil = 0;

    constructor(readonly settings: AuthSettings, private readonly fetcher: typeof fetch = fetch) {}

    /** Key and own sign-in load at once; an issuer loads in {@linkcode loadIssuer}. */
    async loadFixed(): Promise<void> {
        if (this.settings.mode === 'key') this.keys = [await importFixedKey(this.settings.key!)];
        if (this.settings.mode === 'issue') {
            const issue = this.settings.issue!;
            this.signing = await importSigningKey(issue.privateKey);
            this.keys = [this.signing.verify];
            if (issue.previousKey !== null) {
                this.previous = await importSigningKey(issue.previousKey, 'AUTH_ISSUE_KEY_OLD');
                // A token of the old key was issued before this start, so it ends within one access lifetime.
                this.previousUntil = Date.now() + issue.accessMinutes * 60_000 + CLOCK_SKEW_S * 1000;
            }
        }
        if (this.settings.mode !== 'issuer') this.loaded = true;
    }

    /** Whether the first key set is there (R15-11). */
    get ready(): boolean {
        return this.loaded;
    }

    /** Discovery and key set (0011 section 2); throws on any failure. */
    async loadIssuer(): Promise<void> {
        const issuer = this.settings.issuer!;
        const discovery = await this.fetcher(`${issuer}/.well-known/openid-configuration`);
        if (!discovery.ok) throw new Error(`the discovery document answered ${discovery.status}`);
        const doc = rec(await discovery.json());
        if (String(doc['issuer'] ?? '').replace(/\/+$/, '') !== issuer) {
            throw new Error(`the discovery document names the issuer ${JSON.stringify(doc['issuer'])}`);
        }
        const uri = doc['jwks_uri'];
        if (typeof uri !== 'string') throw new Error('the discovery document has no jwks_uri');
        const answer = await this.fetcher(uri);
        if (!answer.ok) throw new Error(`the key set answered ${answer.status}`);
        const maxAge = /max-age=(\d+)/.exec(answer.headers.get('cache-control') ?? '');
        const set = rec(await answer.json());
        const keys = (await Promise.all((Array.isArray(set['keys']) ? set['keys'] : []).map((k) => importJwk(rec(k)))))
            .filter((k): k is VerifyKey => k !== null);
        if (keys.length === 0) throw new Error('the key set holds no key of an accepted type');
        this.keys = keys;
        this.lastRefresh = Date.now();
        this.expiresAt = this.lastRefresh + (maxAge === null ? KEYS_CACHE_MS : Number(maxAge[1]) * 1000);
        this.loaded = true;
        this.degraded = false;
    }

    private refresh(): Promise<void> {
        this.refreshing ??= this.loadIssuer().catch((error) => {
            this.lastRefresh = Date.now();
            // An issuer that is away is asked again after the shortest pause, not on every request.
            this.expiresAt = this.lastRefresh + KEYS_REFRESH_MIN_MS;
            this.degraded = true;
            console.warn(`auth: the key set refresh failed, the old keys stay: ${(error as Error).message}`);
        }).finally(() => {
            this.refreshing = null;
        });
        return this.refreshing;
    }

    /** The keys for a `kid`; an unknown one refreshes the set at most once per KEYS_REFRESH_MIN_MS. */
    async keysFor(kid: string | null): Promise<VerifyKey[]> {
        if (this.settings.mode === 'issue') return this.ownKeys().filter((k) => k.kid === kid).map((k) => k.verify);
        if (this.settings.mode !== 'issuer') return this.keys;
        if (Date.now() >= this.expiresAt) await this.refresh();
        const known = () => this.keys.filter((k) => kid === null ? this.keys.length === 1 : k.kid === kid);
        if (known().length === 0 && Date.now() - this.lastRefresh >= KEYS_REFRESH_MIN_MS) await this.refresh();
        return known();
    }

    /** The health line of 0011 section 4. */
    get health(): 'key' | 'issuer' | 'issue' | 'degraded' | 'starting' {
        return !this.loaded ? 'starting' : this.degraded ? 'degraded' : this.settings.mode;
    }

    /** The own keys that verify now: the signing key, and the previous one within its time (R15-79). */
    ownKeys(): SigningKey[] {
        const previous = this.previous !== null && Date.now() < this.previousUntil ? [this.previous] : [];
        return this.signing === null ? [] : [this.signing, ...previous];
    }

    // @v06 {
    /** R17-177: `alsoAudience` is one more audience the token may carry on this door. */
    verify(token: string, alsoAudience: string | null = null): Promise<Rec> {
        return verifyJwt(token, (kid) => this.keysFor(kid), {
            audience: this.settings.audience,
            alsoAudience,
            issuer: this.settings.mode === 'issue' ? this.settings.issue!.issuer : this.settings.issuer,
            allowHmac: this.settings.mode === 'key' && this.keys[0]?.alg === 'HS256',
        });
    }
    // @v06 }
    // @v05only {
    // verify(token: string): Promise<Rec> {
    //     return verifyJwt(token, (kid) => this.keysFor(kid), {
    //         audience: this.settings.audience,
    //         issuer: this.settings.mode === 'issue' ? this.settings.issue!.issuer : this.settings.issuer,
    //         allowHmac: this.settings.mode === 'key' && this.keys[0]?.alg === 'HS256',
    //     });
    // }
    // @v05only }
}
