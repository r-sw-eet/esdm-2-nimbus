// The runner's own credentials of the 0.5 step keys: the proof of work, TOTP codes, the software passkey
// authenticator, ES256 tokens of the runner's issuer and logout tokens (step-keys-0.5 sections 5, 6, 7, 9, 12, 14).

import { createHash, createHmac } from 'node:crypto';
import type { Captures, Json } from './conformanceRules.ts';

const enc = new TextEncoder();

export const b64url = (bytes: Uint8Array): string => {
    let text = '';
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const fromB64url = (text: string): Uint8Array<ArrayBuffer> => {
    const plain = atob(text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
    return Uint8Array.from(plain, (c) => c.charCodeAt(0));
};

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
};

const sha256 = (bytes: Uint8Array | string): Uint8Array<ArrayBuffer> =>
    new Uint8Array(createHash('sha256').update(bytes).digest());

// ---- the proof of work (section 5, ALTCHA) ---------------------------------------------------------------

export interface AltchaChallenge {
    algorithm: string;
    challenge: string;
    maxnumber: number;
    salt: string;
    signature: string;
}

/** The number whose SHA-256 of `salt` + number (decimal) is `challenge`, tried from 0 up to `maxnumber`. */
export const solveChallenge = (c: AltchaChallenge): number => {
    if (String(c.algorithm).toUpperCase() !== 'SHA-256') throw new Error(`challenge algorithm ${c.algorithm}`);
    const max = Number(c.maxnumber);
    for (let n = 0; n <= max; n++) {
        if (createHash('sha256').update(c.salt + n).digest('hex') === c.challenge) return n;
    }
    throw new Error(`no number up to ${max} solves the challenge`);
};

/** The `X-Challenge` value: base64 of the JSON `{algorithm, challenge, number, salt, signature}`. */
export const challengeHeader = (c: AltchaChallenge, number: number): string =>
    btoa(JSON.stringify({
        algorithm: c.algorithm,
        challenge: c.challenge,
        number,
        salt: c.salt,
        signature: c.signature,
    }));

// ---- TOTP (section 6, RFC 6238) --------------------------------------------------------------------------

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const base32Decode = (text: string): Uint8Array<ArrayBuffer> => {
    const clean = text.replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
    const out: number[] = [];
    let bits = 0;
    let value = 0;
    for (const ch of clean) {
        const index = BASE32.indexOf(ch);
        if (index < 0) throw new Error(`not base32: ${ch}`);
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return new Uint8Array(out);
};

export interface TotpParams {
    secret: Uint8Array;
    algorithm: 'sha1' | 'sha256' | 'sha512';
    digits: number;
    period: number;
}

/** The parameters of an `otpauth://totp/...` URI; algorithm, digits and period default to SHA1, 6, 30. */
export const parseOtpauth = (uri: string): TotpParams => {
    const url = new URL(uri);
    if (url.protocol !== 'otpauth:' || url.hostname !== 'totp') throw new Error(`not an otpauth totp URI: ${uri}`);
    const secret = url.searchParams.get('secret');
    if (secret === null || secret === '') throw new Error('the otpauth URI has no secret');
    const algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
    if (algorithm !== 'sha1' && algorithm !== 'sha256' && algorithm !== 'sha512') {
        throw new Error(`otpauth algorithm ${algorithm}`);
    }
    return {
        secret: base32Decode(secret),
        algorithm,
        digits: Number(url.searchParams.get('digits') ?? 6),
        period: Number(url.searchParams.get('period') ?? 30),
    };
};

/** RFC 4226: the code of one counter value. */
export const hotp = (secret: Uint8Array, counter: number, algorithm = 'sha1', digits = 6): string => {
    const msg = new Uint8Array(8);
    new DataView(msg.buffer).setBigUint64(0, BigInt(counter));
    const mac = new Uint8Array(createHmac(algorithm, secret).update(msg).digest());
    const offset = mac[mac.length - 1] & 0x0f;
    const bin = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
    return String(bin % 10 ** digits).padStart(digits, '0');
};

/** RFC 6238: the code at `nowMs`. */
export const totpAt = (p: TotpParams, nowMs: number): string =>
    hotp(p.secret, Math.floor(nowMs / 1000 / p.period), p.algorithm, p.digits);

const TOTP_REF = /\$totp:([A-Za-z0-9_]+)/g;

/** `$totp:NAME` in any string of a value: the current code of the otpauth URI captured as NAME, at `nowMs`. */
export const resolveTotp = (value: Json, captures: Captures, nowMs: number): Json => {
    if (typeof value === 'string') {
        return value.replace(TOTP_REF, (_, name: string) => {
            const uri = captures[name];
            if (uri === undefined) throw new Error(`$totp:${name}: no capture ${name}`);
            return totpAt(parseOtpauth(uri), nowMs);
        });
    }
    if (Array.isArray(value)) return value.map((v) => resolveTotp(v, captures, nowMs));
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveTotp(v, captures, nowMs)]));
    }
    return value;
};

// ---- times of tokens (section 12) ------------------------------------------------------------------------

const UNIT_S: Record<string, number> = { s: 1, m: 60, h: 3600 };

/** A claim time: a number of Unix seconds, `now`, `now+<n>s` or `now-<n>s` (also `m`, `h`), or null (left out). */
export const claimTime = (value: Json, nowS: number): number | null => {
    if (value === null) return null;
    if (typeof value === 'number') return value;
    const match = /^now(?:\s*([+-])\s*(\d+)\s*([smh]))?$/.exec(String(value).trim());
    if (match === null) throw new Error(`not a token time: ${JSON.stringify(value)}`);
    if (match[1] === undefined) return nowS;
    const delta = Number(match[2]) * UNIT_S[match[3]];
    return match[1] === '+' ? nowS + delta : nowS - delta;
};

export const TOKEN_LIFETIME_S = 3600;

/** `iat` and `exp` as section 12 reads them: given ones kept (relative ones read at `nowS`), absent ones added. */
export const withTimes = (claims: Json, nowS: number, lifetimeS = TOKEN_LIFETIME_S): Json => {
    const out = { ...claims };
    const iat = 'iat' in claims ? claimTime(claims.iat, nowS) : nowS;
    if (iat === null) delete out.iat;
    else out.iat = iat;
    const exp = 'exp' in claims ? claimTime(claims.exp, nowS) : (iat ?? nowS) + lifetimeS;
    if (exp === null) delete out.exp;
    else out.exp = exp;
    return out;
};

// ---- the runner's issuer (section 14) and logout tokens (section 9) --------------------------------------

export interface IssuerKey {
    privateKey: CryptoKey;
    kid: string;
    jwks: { keys: Json[] };
}

/** A fresh ES256 key with its key set (public half only, with `kid`, `alg` and `use`). */
export const issuerKey = async (): Promise<IssuerKey> => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const kid = b64url(sha256(`${x}.${y}`).slice(0, 12));
    return { privateKey: pair.privateKey, kid, jwks: { keys: [{ kty, crv, x, y, kid, alg: 'ES256', use: 'sig' }] } };
};

/** An ES256 JWT (raw r||s signature, as JWS wants it) with the key's `kid`. */
export const signEs256 = async (claims: Json, key: IssuerKey): Promise<string> => {
    const part = (value: unknown) => b64url(enc.encode(JSON.stringify(value)));
    const input = `${part({ alg: 'ES256', typ: 'JWT', kid: key.kid })}.${part(claims)}`;
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, enc.encode(input));
    return `${input}.${b64url(new Uint8Array(sig))}`;
};

export const BACKCHANNEL_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
export const LOGOUT_LIFETIME_S = 120;

/**
 * The claims of a `logout-token:` step: `iss` the issuer, `aud` the client id, `iat` now, `exp` now plus 120 s, the
 * back-channel event and a fresh `jti`; a given field replaces its default, `null` leaves the claim out.
 */
export const logoutClaims = (spec: Json, issuer: string, clientId: string, nowS: number): Json => {
    const base: Json = {
        iss: issuer,
        aud: clientId,
        iat: 'now',
        exp: `now+${LOGOUT_LIFETIME_S}s`,
        events: { [BACKCHANNEL_EVENT]: {} },
        jti: crypto.randomUUID(),
    };
    const merged: Json = { ...base, ...(spec ?? {}) };
    for (const time of ['iat', 'exp']) {
        if (merged[time] !== null) merged[time] = claimTime(merged[time], nowS);
    }
    return Object.fromEntries(Object.entries<Json>(merged).filter(([, v]) => v !== null));
};

/** A small HTTP service in its own container: discovery (`issuer`, `jwks_uri`) and the key set. Args: JSON, port. */
export const ISSUER_SOURCE = `const { issuer, jwks } = JSON.parse(Deno.args[0]);
Deno.serve({ hostname: '0.0.0.0', port: Number(Deno.args[1]) }, (req) => {
    const path = new URL(req.url).pathname.replace(/\\/+$/, '');
    if (path === '/.well-known/openid-configuration') return Response.json({ issuer, jwks_uri: issuer + '/jwks' });
    if (path === '/jwks') return Response.json(jwks, { headers: { 'cache-control': 'max-age=300' } });
    return Response.json({}, { status: 404 });
});
`;

// ---- the software authenticator (section 7) --------------------------------------------------------------

/** CBOR (RFC 8949) of the few kinds WebAuthn needs: integers, byte and text strings, arrays and maps. */
export const cbor = (value: unknown): Uint8Array<ArrayBuffer> => {
    const head = (major: number, n: number): Uint8Array => {
        if (n < 24) return new Uint8Array([(major << 5) | n]);
        if (n < 0x100) return new Uint8Array([(major << 5) | 24, n]);
        if (n < 0x10000) return new Uint8Array([(major << 5) | 25, n >> 8, n & 0xff]);
        const out = new Uint8Array(5);
        out[0] = (major << 5) | 26;
        new DataView(out.buffer).setUint32(1, n);
        return out;
    };
    if (typeof value === 'number') {
        if (!Number.isInteger(value)) throw new Error('cbor: only integers');
        return value >= 0 ? concat(head(0, value)) : concat(head(1, -1 - value));
    }
    if (value instanceof Uint8Array) return concat(head(2, value.length), value);
    if (typeof value === 'string') {
        const bytes = enc.encode(value);
        return concat(head(3, bytes.length), bytes);
    }
    if (Array.isArray(value)) return concat(head(4, value.length), ...value.map(cbor));
    if (value instanceof Map) {
        return concat(head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
    }
    if (value !== null && typeof value === 'object') return cbor(new Map(Object.entries(value)));
    throw new Error(`cbor: cannot encode ${typeof value}`);
};

/** A raw P-256 signature (r||s) as the ASN.1 DER sequence WebAuthn carries. */
export const derSignature = (raw: Uint8Array): Uint8Array<ArrayBuffer> => {
    const int = (half: Uint8Array): Uint8Array => {
        let i = 0;
        while (i < half.length - 1 && half[i] === 0) i++;
        const trimmed = half.slice(i);
        const body = trimmed[0] & 0x80 ? concat(new Uint8Array([0]), trimmed) : trimmed;
        return concat(new Uint8Array([0x02, body.length]), body);
    };
    const r = int(raw.slice(0, raw.length / 2));
    const s = int(raw.slice(raw.length / 2));
    return concat(new Uint8Array([0x30, r.length + s.length]), r, s);
};

/** The WebAuthn options of an answer: the answer itself, or its `publicKey` or `options` field. */
export const passkeyOptions = (answer: Json): Json => answer?.publicKey ?? answer?.options ?? answer;

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

interface Credential {
    id: Uint8Array;
    privateKey: CryptoKey;
    userHandle: string | null;
    rpId: string;
    counter: number;
}

/** A software authenticator: ES256, attestation `none`, UP and UV set, resident keys, one counter per key. */
export class Authenticator {
    readonly credentials: Credential[] = [];

    private authData(rpId: string, flags: number, counter: number, attested: Uint8Array = new Uint8Array()) {
        const count = new Uint8Array(4);
        new DataView(count.buffer).setUint32(0, counter);
        return concat(sha256(rpId), new Uint8Array([flags]), count, attested);
    }

    private clientData(type: string, challenge: string, origin: string): Uint8Array<ArrayBuffer> {
        return enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
    }

    /**
     * The answer of `navigator.credentials.create()` as its Level 3 JSON, for the given creation options; `keep`
     * adds the new credential to the ones held (call it once the app accepted the registration).
     */
    async register(options: Json, origin: string): Promise<{ json: Json; keep: () => void }> {
        const rpId = String(options?.rp?.id ?? new URL(origin).hostname);
        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const id = crypto.getRandomValues(new Uint8Array(32));
        const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
        const cose = cbor(
            new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, fromB64url(jwk.x!)], [-3, fromB64url(jwk.y!)]]),
        );
        const idLength = new Uint8Array([id.length >> 8, id.length & 0xff]);
        const attested = concat(new Uint8Array(16), idLength, id, cose);
        const authData = this.authData(rpId, FLAG_UP | FLAG_UV | FLAG_AT, 0, attested);
        const attestationObject = cbor(
            new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], [
                'authData',
                authData,
            ]]),
        );
        const clientDataJSON = this.clientData('webauthn.create', String(options?.challenge), origin);
        const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
        const credential: Credential = {
            id,
            privateKey: pair.privateKey,
            userHandle: typeof options?.user?.id === 'string' ? options.user.id : null,
            rpId,
            counter: 0,
        };
        const json = {
            id: b64url(id),
            rawId: b64url(id),
            type: 'public-key',
            response: {
                clientDataJSON: b64url(clientDataJSON),
                attestationObject: b64url(attestationObject),
                authenticatorData: b64url(authData),
                publicKey: b64url(spki),
                publicKeyAlgorithm: -7,
                transports: ['internal'],
            },
            authenticatorAttachment: 'platform',
            clientExtensionResults: {},
        };
        return { json, keep: () => void this.credentials.push(credential) };
    }

    /** The answer of `navigator.credentials.get()` with the first credential held, for the given request options. */
    async sign(options: Json, origin: string): Promise<Json> {
        const allowed = Array.isArray(options?.allowCredentials)
            ? new Set(options.allowCredentials.map((c: Json) => String(c.id)))
            : null;
        const cred = this.credentials.find((c) => allowed === null || allowed.size === 0 || allowed.has(b64url(c.id)));
        if (cred === undefined) throw new Error('passkey: the authenticator holds no credential');
        cred.counter += 1;
        const rpId = String(options?.rpId ?? cred.rpId);
        const authData = this.authData(rpId, FLAG_UP | FLAG_UV, cred.counter);
        const clientDataJSON = this.clientData('webauthn.get', String(options?.challenge), origin);
        const raw = new Uint8Array(
            await crypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' },
                cred.privateKey,
                concat(authData, sha256(clientDataJSON)),
            ),
        );
        return {
            id: b64url(cred.id),
            rawId: b64url(cred.id),
            type: 'public-key',
            response: {
                clientDataJSON: b64url(clientDataJSON),
                authenticatorData: b64url(authData),
                signature: b64url(derSignature(raw)),
                ...(cred.userHandle === null ? {} : { userHandle: cred.userHandle }),
            },
            authenticatorAttachment: 'platform',
            clientExtensionResults: {},
        };
    }
}

/** What a `passkey:` step asks for, from its short or map form. */
export interface PasskeyStep {
    ceremony: 'register' | 'sign-in';
    origin: string | null;
    resend: string | null;
    optionsOnly: boolean;
    answer: string | null;
}

export const passkeyStep = (value: Json): PasskeyStep => {
    const spec = typeof value === 'string' ? { ceremony: value } : value ?? {};
    if (spec.ceremony !== 'register' && spec.ceremony !== 'sign-in') {
        throw new Error(`passkey: ceremony is register or sign-in, not ${JSON.stringify(spec.ceremony)}`);
    }
    return {
        ceremony: spec.ceremony,
        origin: typeof spec.origin === 'string' ? spec.origin : null,
        resend: typeof spec.resend === 'string' ? spec.resend : null,
        optionsOnly: spec['options-only'] === true,
        answer: typeof spec.answer === 'string' ? spec.answer : null,
    };
};

/** The doors of a ceremony. */
export const passkeyPaths = (ceremony: 'register' | 'sign-in'): { options: string; finish: string } =>
    ceremony === 'register'
        ? { options: 'auth/passkey/register-options', finish: 'auth/passkey/register' }
        : { options: 'auth/passkey/sign-in-options', finish: 'auth/passkey/sign-in' };
