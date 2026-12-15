// Web Push in the runner (`push-subscribe:`, `push-received:`): a browser's subscription keys, the decryption of
// an `aes128gcm` message (RFC 8291) and the check of its VAPID token (RFC 8292).

import { b64url, fromB64url } from './conformanceAuth.ts';
import type { Json } from './conformanceRules.ts';

const enc = new TextEncoder();
const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
};

/** The VAPID settings of an app with a push channel: a fresh P-256 private key (base64url of its 32 bytes). */
export const vapidSettings = async (): Promise<Record<string, string>> => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    return { PUSH_VAPID_PRIVATE_KEY: String(jwk.d), PUSH_VAPID_SUBJECT: 'mailto:c4@example.test' };
};

/** What a browser keeps of one subscription: its ECDH key pair and auth secret. */
export interface PushKeys {
    privateJwk: JsonWebKey;
    publicRaw: Uint8Array<ArrayBuffer>;
    auth: Uint8Array<ArrayBuffer>;
}

/** A P-256 private key from its raw 32 bytes and its public point (65 bytes, uncompressed). */
const privateFromRaw = (d: Uint8Array, publicRaw: Uint8Array): JsonWebKey => ({
    kty: 'EC',
    crv: 'P-256',
    d: b64url(d),
    x: b64url(publicRaw.slice(1, 33)),
    y: b64url(publicRaw.slice(33, 65)),
    ext: true,
});

/** Keys from known values (the RFC example); a fresh pair when none are given. */
export const pushKeys = async (
    given?: { privateRaw: Uint8Array; publicRaw: Uint8Array; auth: Uint8Array },
): Promise<PushKeys> => {
    if (given !== undefined) {
        return {
            privateJwk: privateFromRaw(given.privateRaw, given.publicRaw),
            publicRaw: new Uint8Array(given.publicRaw),
            auth: new Uint8Array(given.auth),
        };
    }
    const pair = await crypto.subtle.generateKey(P256, true, ['deriveBits']) as CryptoKeyPair;
    return {
        privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
        publicRaw: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
        auth: crypto.getRandomValues(new Uint8Array(16)),
    };
};

/** The body of `POST /notifications/push-subscriptions` for a receiver URL. */
export const subscriptionBody = (endpoint: string, keys: PushKeys): Json => ({
    endpoint,
    keys: { p256dh: b64url(keys.publicRaw), auth: b64url(keys.auth) },
});

const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> => {
    const key = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource },
        key,
        bytes * 8,
    );
    return new Uint8Array(bits);
};

/** The content key and nonce of RFC 8291 section 3.4 from the ECDH secret. */
const contentKeys = async (
    secret: Uint8Array,
    auth: Uint8Array,
    uaPublic: Uint8Array,
    asPublic: Uint8Array,
    salt: Uint8Array,
): Promise<{ cek: Uint8Array; nonce: Uint8Array }> => {
    const ikm = await hkdf(auth, secret, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
    return {
        cek: await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16),
        nonce: await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12),
    };
};

const ecdh = async (privateJwk: JsonWebKey, peerRaw: Uint8Array): Promise<Uint8Array> => {
    const priv = await crypto.subtle.importKey('jwk', privateJwk, P256, false, ['deriveBits']);
    const peer = await crypto.subtle.importKey('raw', peerRaw as BufferSource, P256, false, []);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256));
};

/** Decrypts one `aes128gcm` message (RFC 8188 header, RFC 8291 keys) with the subscription's keys. */
export const decryptPush = async (body: Uint8Array, keys: PushKeys): Promise<Uint8Array> => {
    if (body.length < 21) throw new Error('push: the body is shorter than its header');
    const salt = body.slice(0, 16);
    const idLength = body[20];
    const asPublic = body.slice(21, 21 + idLength);
    const ciphertext = body.slice(21 + idLength);
    const secret = await ecdh(keys.privateJwk, asPublic);
    const { cek, nonce } = await contentKeys(secret, keys.auth, keys.publicRaw, asPublic, salt);
    const key = await crypto.subtle.importKey('raw', cek as BufferSource, 'AES-GCM', false, ['decrypt']);
    const plain = new Uint8Array(
        await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce as BufferSource }, key, ciphertext),
    );
    // One record: the padding delimiter 2, then zeros (RFC 8188 section 2).
    let end = plain.length - 1;
    while (end >= 0 && plain[end] === 0) end--;
    if (plain[end] !== 2) throw new Error('push: the record has no last-record delimiter');
    return plain.slice(0, end);
};

/** Encrypts one message as an application server does (tests: the RFC example in the other direction). */
export const encryptPush = async (
    plain: Uint8Array,
    to: { publicRaw: Uint8Array; auth: Uint8Array },
    from: { privateRaw: Uint8Array; publicRaw: Uint8Array },
    salt: Uint8Array,
    recordSize = 4096,
): Promise<Uint8Array<ArrayBuffer>> => {
    const secret = await ecdh(privateFromRaw(from.privateRaw, from.publicRaw), to.publicRaw);
    const { cek, nonce } = await contentKeys(secret, to.auth, to.publicRaw, from.publicRaw, salt);
    const key = await crypto.subtle.importKey('raw', cek as BufferSource, 'AES-GCM', false, ['encrypt']);
    const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: nonce as BufferSource },
            key,
            concat(plain, Uint8Array.of(2)),
        ),
    );
    const rs = new Uint8Array(4);
    new DataView(rs.buffer).setUint32(0, recordSize);
    return concat(salt, rs, Uint8Array.of(from.publicRaw.length), from.publicRaw, sealed);
};

/**
 * Whether an `Authorization: vapid t=<jwt>, k=<key>` header holds an ES256 token that verifies under the app's
 * push key, whose `aud` is the endpoint's origin and which has not expired at `nowS`.
 */
export const vapidValid = async (
    header: string | undefined,
    appKey: string,
    endpoint: string,
    nowS: number,
): Promise<boolean> => {
    const t = /(?:^|[\s,])t=([^,\s]+)/.exec(header ?? '')?.[1];
    const k = /(?:^|[\s,])k=([^,\s]+)/.exec(header ?? '')?.[1];
    if (!/^vapid\s/i.test(header ?? '') || t === undefined || k !== appKey) return false;
    const [head, payload, sig] = t.split('.');
    if (sig === undefined) return false;
    try {
        if (JSON.parse(new TextDecoder().decode(fromB64url(head))).alg !== 'ES256') return false;
        const claims = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
        const key = await crypto.subtle.importKey(
            'raw',
            fromB64url(appKey),
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify'],
        );
        const ok = await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            key,
            fromB64url(sig),
            enc.encode(`${head}.${payload}`),
        );
        return ok && claims.aud === new URL(endpoint).origin && typeof claims.exp === 'number' && claims.exp > nowS;
    } catch {
        return false;
    }
};

/** Whether the model sends push messages (a notification with a `push` channel), so the app needs VAPID settings. */
export const hasPushChannel = (docs: Json[]): boolean =>
    docs.some((d) => d?.kind === 'notification' && d?.channels?.push !== undefined);
