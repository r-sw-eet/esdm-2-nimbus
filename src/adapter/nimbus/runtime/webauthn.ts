// The WebAuthn Level 3 checks of a passkey (R16-43): attestation `none`, user verification required, ES256 and RS256.
// Pure functions over the JSON a browser sends; the doors and the stored rows live in passkeys.ts.

/** COSE algorithm ids the app accepts: ES256 and RS256. */
export const PASSKEY_ALGORITHMS = [-7, -257] as const;

/** A credential id longer than this is refused (WebAuthn Level 3, section 5.8.3). */
export const CREDENTIAL_ID_MAX = 1023;

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

/** Why a ceremony was refused; it goes to the log only, never into the answer. */
export class PasskeyError extends Error {}

const fail = (reason: string): never => {
    throw new PasskeyError(reason);
};

/**
 * 0004-E17: why an origin of `issue.passkeys` may not be used, or null. Only bare `https` origins, and
 * `http://localhost` (any port) in dev mode.
 */
export const originIssue = (origin: string, devConsole: boolean): string | null => {
    let url: URL;
    try {
        url = new URL(origin);
    } catch {
        return 'is no URL';
    }
    if (url.origin !== origin) return 'is no bare origin';
    if (url.protocol === 'https:') return null;
    if (url.protocol === 'http:' && url.hostname === 'localhost') {
        return devConsole ? null : 'is http://localhost, which needs DEV_CONSOLE=true';
    }
    return 'is not https';
};

// ---- base64url --------------------------------------------------------

export const toBase64url = (bytes: Uint8Array): string => {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Strict base64url without padding; null for anything else. */
export const fromBase64url = (text: unknown): Uint8Array<ArrayBuffer> | null => {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return toBase64url(bytes) === text ? bytes : null;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

// ---- CBOR (RFC 8949), the definite kinds WebAuthn uses -----------------

export type Cbor = number | bigint | string | boolean | null | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

const CBOR_DEPTH_MAX = 16;

/** Decodes one CBOR item at `at`; answers the item and the offset after it. Indefinite lengths and tags are refused. */
export const decodeCbor = (bytes: Uint8Array, at = 0, depth = 0): { value: Cbor; end: number } => {
    if (depth > CBOR_DEPTH_MAX) fail('cbor: nested too deep');
    if (at >= bytes.length) fail('cbor: ends early');
    const first = bytes[at];
    const major = first >> 5;
    const info = first & 0x1f;
    let pos = at + 1;
    const take = (n: number): number => {
        if (pos + n > bytes.length) fail('cbor: ends early');
        let value = 0;
        for (let i = 0; i < n; i++) value = value * 256 + bytes[pos + i];
        pos += n;
        if (!Number.isSafeInteger(value)) fail('cbor: number too large');
        return value;
    };
    if (major === 7) {
        if (info === 20) return { value: false, end: pos };
        if (info === 21) return { value: true, end: pos };
        if (info === 22) return { value: null, end: pos };
        return fail('cbor: unsupported simple value');
    }
    let n: number;
    if (info < 24) n = info;
    else if (info === 24) n = take(1);
    else if (info === 25) n = take(2);
    else if (info === 26) n = take(4);
    else if (info === 27) n = take(8);
    else return fail('cbor: indefinite or reserved length');
    switch (major) {
        case 0:
            return { value: n, end: pos };
        case 1:
            return { value: -1 - n, end: pos };
        case 2:
        case 3: {
            if (pos + n > bytes.length) fail('cbor: ends early');
            const slice = bytes.slice(pos, pos + n);
            const value = major === 2 ? slice : new TextDecoder('utf-8', { fatal: true }).decode(slice);
            return { value, end: pos + n };
        }
        case 4: {
            const list: Cbor[] = [];
            for (let i = 0; i < n; i++) {
                const item = decodeCbor(bytes, pos, depth + 1);
                list.push(item.value);
                pos = item.end;
            }
            return { value: list, end: pos };
        }
        case 5: {
            const map = new Map<Cbor, Cbor>();
            for (let i = 0; i < n; i++) {
                const key = decodeCbor(bytes, pos, depth + 1);
                const value = decodeCbor(bytes, key.end, depth + 1);
                if (typeof key.value !== 'number' && typeof key.value !== 'string') fail('cbor: map key kind');
                if (map.has(key.value)) fail('cbor: duplicate map key');
                map.set(key.value, value.value);
                pos = value.end;
            }
            return { value: map, end: pos };
        }
        default:
            return fail('cbor: tags are not used by WebAuthn');
    }
};

/** One whole CBOR item; bytes after it are refused. */
const cborWhole = (bytes: Uint8Array): Cbor => {
    const { value, end } = decodeCbor(bytes);
    if (end !== bytes.length) fail('cbor: bytes after the item');
    return value;
};

// ---- authenticator data -----------------------------------------------

export interface AuthData {
    rpIdHash: Uint8Array;
    flags: number;
    counter: number;
    credentialId: Uint8Array | null;
    /** The COSE public key as it came, when the data holds an attested credential. */
    publicKey: Uint8Array | null;
}

export const parseAuthData = (bytes: Uint8Array): AuthData => {
    if (bytes.length < 37) fail('authenticator data too short');
    const flags = bytes[32];
    const counter = new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0);
    let pos = 37;
    let credentialId: Uint8Array | null = null;
    let publicKey: Uint8Array | null = null;
    if (flags & FLAG_AT) {
        if (bytes.length < pos + 18) fail('attested credential data too short');
        const length = (bytes[pos + 16] << 8) | bytes[pos + 17];
        pos += 18;
        if (length === 0 || length > CREDENTIAL_ID_MAX || pos + length > bytes.length) fail('credential id length');
        credentialId = bytes.slice(pos, pos + length);
        pos += length;
        const key = decodeCbor(bytes, pos);
        publicKey = bytes.slice(pos, key.end);
        pos = key.end;
    }
    if (flags & FLAG_ED) pos = decodeCbor(bytes, pos).end;
    if (pos !== bytes.length) fail('bytes after the authenticator data');
    return { rpIdHash: bytes.slice(0, 32), flags, counter, credentialId, publicKey };
};

// ---- COSE keys and signatures -----------------------------------------

/** The algorithm and the WebCrypto key of a COSE public key; only ES256 (P-256) and RS256 are taken. */
export const coseKey = async (cose: Uint8Array): Promise<{ alg: number; key: CryptoKey }> => {
    const map = cborWhole(cose);
    if (!(map instanceof Map)) return fail('cose: not a map');
    const kty = map.get(1);
    const alg = map.get(3);
    if (kty === 2 && alg === -7) {
        const [crv, x, y] = [map.get(-1), map.get(-2), map.get(-3)];
        if (
            crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32
        ) {
            fail('cose: not a P-256 key');
        }
        const jwk = { kty: 'EC', crv: 'P-256', x: toBase64url(x as Uint8Array), y: toBase64url(y as Uint8Array) };
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
            'verify',
        ]).catch(() => fail('cose: the point is not on the curve'));
        return { alg, key };
    }
    if (kty === 3 && alg === -257) {
        const [n, e] = [map.get(-1), map.get(-2)];
        if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length < 256) {
            fail('cose: RSA key below 2048 bits');
        }
        const jwk = { kty: 'RSA', n: toBase64url(n as Uint8Array), e: toBase64url(e as Uint8Array) };
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
            'verify',
        ]).catch(() => fail('cose: not an RSA key'));
        return { alg, key };
    }
    return fail('cose: only ES256 and RS256');
};

/** An ASN.1 DER ECDSA signature as the r||s pair WebCrypto takes; null when it is not one. */
export const derToRaw = (der: Uint8Array): Uint8Array<ArrayBuffer> | null => {
    if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
    const out = new Uint8Array(64);
    let pos = 2;
    for (const half of [0, 32]) {
        if (der[pos] !== 0x02) return null;
        const length = der[pos + 1];
        let value = der.slice(pos + 2, pos + 2 + length);
        if (length === 0 || value.length !== length || value[0] & 0x80) return null;
        // DER: a leading zero only where the next byte has its high bit set.
        if (value[0] === 0 && value.length > 1) {
            if (!(value[1] & 0x80)) return null;
            value = value.slice(1);
        }
        if (value.length > 32) return null;
        out.set(value, half + 32 - value.length);
        pos += 2 + length;
    }
    return pos === der.length ? out : null;
};

/** The signature of an assertion over `authenticatorData || SHA-256(clientDataJSON)`. */
export const verifySignature = async (
    cose: Uint8Array,
    authData: Uint8Array<ArrayBuffer>,
    clientDataJSON: Uint8Array<ArrayBuffer>,
    signature: Uint8Array,
): Promise<boolean> => {
    const { alg, key } = await coseKey(cose);
    const signed = new Uint8Array(authData.length + 32);
    signed.set(authData);
    signed.set(await sha256(clientDataJSON), authData.length);
    if (alg === -7) {
        const raw = derToRaw(signature);
        return raw !== null &&
            await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, signed).catch(() => false);
    }
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, new Uint8Array(signature), signed).catch(() => false);
};

// ---- the ceremonies ---------------------------------------------------

/** What the app issued and expects back. */
export interface Ceremony {
    challenge: string;
    rpId: string;
    origins: readonly string[];
}

interface ClientData {
    type: string;
    challenge: string;
    origin: string;
    crossOrigin?: unknown;
}

type Rec = Record<string, unknown>;

const record = (value: unknown, what: string): Rec =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Rec : fail(`${what} is no object`);

const bytesOf = (value: unknown, what: string): Uint8Array<ArrayBuffer> => fromBase64url(value) ?? fail(`${what}`);

/** The parts every Level 3 credential JSON has: `id`, `rawId` (the same bytes), `type` and `response`. */
const credentialParts = (credential: unknown): { id: string; rawId: Uint8Array; response: Rec } => {
    const body = record(credential, 'the credential');
    if (body['type'] !== 'public-key') fail('type is not public-key');
    const rawId = bytesOf(body['rawId'], 'rawId');
    if (body['id'] !== body['rawId'] || rawId.length === 0 || rawId.length > CREDENTIAL_ID_MAX) fail('id and rawId');
    return { id: body['id'] as string, rawId, response: record(body['response'], 'response') };
};

const clientDataOf = (response: Rec): { json: Uint8Array<ArrayBuffer>; data: ClientData } => {
    const json = bytesOf(response['clientDataJSON'], 'clientDataJSON');
    let data: Rec;
    try {
        data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json)), 'clientData');
    } catch (error) {
        if (error instanceof PasskeyError) throw error;
        return fail('clientDataJSON is no JSON');
    }
    if (
        typeof data['type'] !== 'string' || typeof data['challenge'] !== 'string' || typeof data['origin'] !== 'string'
    ) {
        fail('clientData fields');
    }
    return { json, data: data as unknown as ClientData };
};

/** The challenge a credential answers, read before any other check so the app can find and use it up. */
export const challengeOf = (credential: unknown, type: 'webauthn.create' | 'webauthn.get'): string | null => {
    try {
        const { data } = clientDataOf(credentialParts(credential).response);
        return data.type === type ? data.challenge : null;
    } catch {
        return null;
    }
};

const checkClientData = (data: ClientData, type: string, ceremony: Ceremony): void => {
    if (data.type !== type) fail(`clientData type ${data.type}`);
    if (data.challenge !== ceremony.challenge) fail('challenge');
    if (!ceremony.origins.includes(data.origin)) fail(`origin ${data.origin}`);
    if (data.crossOrigin === true) fail('cross-origin');
};

const checkAuthData = async (auth: AuthData, ceremony: Ceremony): Promise<void> => {
    const expected = await sha256(new TextEncoder().encode(ceremony.rpId));
    if (!equalBytes(auth.rpIdHash, expected)) fail('rpId hash');
    if (!(auth.flags & FLAG_UP)) fail('user not present');
    if (!(auth.flags & FLAG_UV)) fail('user not verified');
};

/** A new passkey: the row the app keeps of it. */
export interface Registration {
    credentialId: string;
    /** The COSE public key, base64url. */
    publicKey: string;
    alg: number;
    counter: number;
    transports: string[];
}

const TRANSPORTS_MAX = 8;

/** The registration ceremony (Level 3 section 7.1) with attestation `none`. */
export const verifyRegistration = async (credential: unknown, ceremony: Ceremony): Promise<Registration> => {
    const { id, rawId, response } = credentialParts(credential);
    const { data } = clientDataOf(response);
    checkClientData(data, 'webauthn.create', ceremony);
    const attestation = cborWhole(bytesOf(response['attestationObject'], 'attestationObject'));
    if (!(attestation instanceof Map)) return fail('attestationObject is no map');
    if (attestation.get('fmt') !== 'none') fail('attestation is not none');
    const statement = attestation.get('attStmt');
    if (!(statement instanceof Map) || statement.size !== 0) fail('attStmt of none is not empty');
    const authBytes = attestation.get('authData');
    if (!(authBytes instanceof Uint8Array)) return fail('authData');
    const auth = parseAuthData(authBytes);
    await checkAuthData(auth, ceremony);
    if (auth.credentialId === null || auth.publicKey === null) return fail('no attested credential');
    if (!equalBytes(auth.credentialId, rawId)) fail('credential id differs from rawId');
    const { alg } = await coseKey(auth.publicKey);
    const given = response['transports'];
    const transports = Array.isArray(given)
        ? given.filter((t): t is string => typeof t === 'string' && /^[a-z-]{1,32}$/.test(t)).slice(0, TRANSPORTS_MAX)
        : [];
    return { credentialId: id, publicKey: toBase64url(auth.publicKey), alg, counter: auth.counter, transports };
};

/** The parts of an assertion the app needs before it can check it: the credential and its user handle. */
export const assertionIds = (credential: unknown): { credentialId: string; userHandle: string | null } | null => {
    try {
        const { id, response } = credentialParts(credential);
        const handle = response['userHandle'];
        return { credentialId: id, userHandle: typeof handle === 'string' && handle !== '' ? handle : null };
    } catch {
        return null;
    }
};

/** A stored passkey as the sign-in reads it. */
export interface StoredPasskey {
    publicKey: string;
    counter: number;
}

/**
 * The authentication ceremony (Level 3 section 7.2): origin, `rpId` hash, UP and UV, the signature, and a counter that
 * rose (or stays 0 on both sides). Answers the new counter.
 */
export const verifyAssertion = async (
    credential: unknown,
    ceremony: Ceremony,
    stored: StoredPasskey,
): Promise<number> => {
    const { response } = credentialParts(credential);
    const { json, data } = clientDataOf(response);
    checkClientData(data, 'webauthn.get', ceremony);
    const authBytes = bytesOf(response['authenticatorData'], 'authenticatorData');
    const auth = parseAuthData(authBytes);
    await checkAuthData(auth, ceremony);
    const signature = bytesOf(response['signature'], 'signature');
    const cose = fromBase64url(stored.publicKey) ?? fail('stored key');
    if (!await verifySignature(cose, authBytes, json, signature)) fail('signature');
    if (!(auth.counter > stored.counter || (auth.counter === 0 && stored.counter === 0))) fail('counter did not rise');
    return auth.counter;
};
