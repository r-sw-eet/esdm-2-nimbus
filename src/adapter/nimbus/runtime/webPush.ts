// Web Push of 0020 (R17-40): one message per subscription, encrypted as one aes128gcm record (RFC 8291) and signed
// for the push service with a VAPID token (RFC 8292). The keys are the app's PUSH_VAPID_PRIVATE_KEY and the
// subscription's p256dh and auth.

import { Buffer } from 'node:buffer';
import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';

export const NOTIFY_PUSH_TTL_S = 86_400;
export const NOTIFY_PUSH_TEXT_MAX = 200;
export const VAPID_TOKEN_S = 43_200;
/** RFC 8188: the record size the header names; one record carries the whole payload. */
export const PUSH_RECORD_SIZE = 4096;

export const VAPID_KEY_ENV = 'PUSH_VAPID_PRIVATE_KEY';
export const VAPID_SUBJECT_ENV = 'PUSH_VAPID_SUBJECT';

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const fromB64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64url'));
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A text that is base64url and decodes to exactly `length` bytes; null otherwise. */
export const b64Bytes = (text: unknown, length: number): Uint8Array | null => {
    if (typeof text !== 'string' || !BASE64URL.test(text)) return null;
    const bytes = fromB64(text);
    return bytes.length === length ? bytes : null;
};

/** An uncompressed P-256 point (65 bytes, 0x04 first) that lies on the curve. */
export const p256Point = (text: unknown): Uint8Array | null => {
    const bytes = b64Bytes(text, 65);
    if (bytes === null || bytes[0] !== 4) return null;
    try {
        // Deriving a secret with the point checks that it is on the curve.
        const probe = createECDH('prime256v1');
        probe.generateKeys();
        probe.computeSecret(Buffer.from(bytes));
        return bytes;
    } catch {
        return null;
    }
};

/** The app's VAPID key pair: the private scalar and the uncompressed public point. */
export interface VapidKeys {
    privateKey: Uint8Array;
    publicKey: Uint8Array;
    subject: string;
}

/** The key pair of a raw 32-byte P-256 private key; throws for a scalar that is no key. */
export const keysOf = (privateKey: Uint8Array): { privateKey: Uint8Array; publicKey: Uint8Array } => {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(privateKey));
    return { privateKey, publicKey: new Uint8Array(ecdh.getPublicKey()) };
};

/** R17-40: the VAPID settings read from their two texts, or the problem with them. */
export const readVapid = (raw: string, subject: string): VapidKeys | string => {
    if (raw === '') return `${VAPID_KEY_ENV} must be set: the model has a push channel`;
    const scalar = b64Bytes(raw, 32);
    if (scalar === null) return `${VAPID_KEY_ENV} is no base64url text of 32 bytes`;
    let pair: { privateKey: Uint8Array; publicKey: Uint8Array };
    try {
        pair = keysOf(scalar);
    } catch {
        return `${VAPID_KEY_ENV} is no P-256 private key`;
    }
    if (!/^(mailto:\S+|https:\/\/\S+)$/.test(subject) || !URL.canParse(subject)) {
        return `${VAPID_SUBJECT_ENV} must be a mailto: or https: URL`;
    }
    return { ...pair, subject };
};

/** The public point as `GET /notifications/push-key` answers it, base64url. */
export const publicKeyText = (keys: VapidKeys): string => b64(keys.publicKey);

/** RFC 8292: `vapid t=<ES256 JWT for the endpoint's origin>, k=<public key>`; `nowS` in seconds. */
export const vapidAuthorization = (endpoint: string, nowS: number, keys: VapidKeys): string => {
    const header = b64(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = b64(new TextEncoder().encode(JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(nowS) + VAPID_TOKEN_S,
        sub: keys.subject,
    })));
    const key = createPrivateKey({
        key: {
            kty: 'EC',
            crv: 'P-256',
            d: b64(keys.privateKey),
            x: b64(keys.publicKey.subarray(1, 33)),
            y: b64(keys.publicKey.subarray(33)),
        },
        format: 'jwk',
    });
    const signed = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
    return `vapid t=${header}.${claims}.${b64(signed)}, k=${b64(keys.publicKey)}`;
};

const hmac = (key: Uint8Array, ...parts: Uint8Array[]): Uint8Array => {
    const mac = createHmac('sha256', Buffer.from(key));
    for (const part of parts) mac.update(Buffer.from(part));
    return new Uint8Array(mac.digest());
};

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const join = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(parts.flatMap((part) => [...part]));

/** The fixed inputs a test gives; the app draws a fresh key pair and salt for every message. */
export interface Ephemeral {
    privateKey: Uint8Array;
    salt: Uint8Array;
}

/**
 * RFC 8291: the body of one push message. The shared secret of an ephemeral key and the subscription's key, mixed
 * with its auth secret, gives the content key and nonce (RFC 8188); the payload and the delimiter 0x02 make one record.
 */
export const encryptPush = (
    payload: Uint8Array,
    subscriber: { p256dh: Uint8Array; auth: Uint8Array },
    fixed: Ephemeral | null = null,
): Uint8Array => {
    const ecdh = createECDH('prime256v1');
    if (fixed === null) ecdh.generateKeys();
    else ecdh.setPrivateKey(Buffer.from(fixed.privateKey));
    const asPublic = new Uint8Array(ecdh.getPublicKey());
    const salt = fixed?.salt ?? new Uint8Array(randomBytes(16));
    const shared = new Uint8Array(ecdh.computeSecret(Buffer.from(subscriber.p256dh)));
    const prkKey = hmac(subscriber.auth, shared);
    const keyInfo = join(text('WebPush: info'), new Uint8Array([0]), subscriber.p256dh, asPublic);
    const ikm = hmac(prkKey, keyInfo, new Uint8Array([1]));
    const prk = hmac(salt, ikm);
    const cek = hmac(prk, text('Content-Encoding: aes128gcm'), new Uint8Array([0, 1])).subarray(0, 16);
    const nonce = hmac(prk, text('Content-Encoding: nonce'), new Uint8Array([0, 1])).subarray(0, 12);
    const cipher = createCipheriv('aes-128-gcm', Buffer.from(cek), Buffer.from(nonce));
    const sealed = join(
        new Uint8Array(cipher.update(Buffer.from(join(payload, new Uint8Array([2]))))),
        new Uint8Array(cipher.final()),
        new Uint8Array(cipher.getAuthTag()),
    );
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, PUSH_RECORD_SIZE);
    return join(salt, size, new Uint8Array([asPublic.length]), asPublic, sealed);
};

/** R17-40: the payload `{id, title, body, url}`, the body cut to NOTIFY_PUSH_TEXT_MAX code points. */
export const pushPayload = (item: { id: string; title: string; text: string; link: string | null }): string =>
    JSON.stringify({
        id: item.id,
        title: item.title,
        body: [...item.text].slice(0, NOTIFY_PUSH_TEXT_MAX).join(''),
        url: item.link,
    });

/** The headers of one push message beside the encrypted body. */
export const pushHeaders = (
    endpoint: string,
    key: string,
    nowS: number,
    keys: VapidKeys,
): Record<string, string> => ({
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    TTL: String(NOTIFY_PUSH_TTL_S),
    Urgency: 'normal',
    Authorization: vapidAuthorization(endpoint, nowS, keys),
    'Idempotency-Key': key,
});
