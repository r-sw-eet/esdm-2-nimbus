// 0003 section 5: how a secret is kept. `hash` is Argon2id and only ever checked; `encrypt` is AES-256-GCM under
// SECRETS_KEY with a fresh nonce per write, and can be read back. Neither value ever enters the event store.

import process from 'node:process';
import { Buffer } from 'node:buffer';
import { argonHash, argonVerify } from '../shared/argon.ts';
import { Misconfigured } from '../shared/errors.ts';

export type SecretKind = 'hash' | 'encrypt';
/** A secret as a command gives it: the key the event carries, and the value that never reaches it. */
export type PlainSecret = { key: string; kind: SecretKind; value: string };
/** A secret as the `secrets` table keeps it. */
export type SealedSecret = { key: string; kind: SecretKind; value: string; nonce: string | null };

export const SECRETS_KEY = 'SECRETS_KEY';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;

/** The 32 bytes of SECRETS_KEY, given as base64 or as hex; anything else is a configuration error (exit 78). */
export const keyBytes = (text: string | undefined = process.env[SECRETS_KEY]): Uint8Array => {
    if (text === undefined || text.trim() === '') {
        throw new Misconfigured(
            `${SECRETS_KEY} must be set: the model keeps a secret with x-secret: encrypt or a boundary over a personal field`,
        );
    }
    const value = text.trim();
    const bytes = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
    if (bytes.length !== KEY_BYTES) {
        throw new Misconfigured(`${SECRETS_KEY} must hold ${KEY_BYTES} bytes, as base64 or hex`);
    }
    return new Uint8Array(bytes);
};

let key: Promise<CryptoKey> | null = null;

const cryptoKey = (): Promise<CryptoKey> =>
    key ??= crypto.subtle.importKey('raw', keyBytes() as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);

let lookupKey: Promise<CryptoKey> | null = null;

const hmacKey = (bytes: BufferSource): Promise<CryptoKey> =>
    crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

// A key of its own, derived from SECRETS_KEY, so the AES key never signs.
const lookupCryptoKey = (): Promise<CryptoKey> => {
    if (lookupKey === null) {
        const bytes = keyBytes();
        lookupKey = hmacKey(bytes as BufferSource)
            .then((root) => crypto.subtle.sign('HMAC', root, new TextEncoder().encode('personal-lookup')))
            .then(hmacKey);
    }
    return lookupKey;
};

/** HMAC-SHA256 of a text under the lookup key, as hex: what `personal_lookup` keeps of a value. */
export const keyedHash = async (text: string): Promise<string> => {
    const mac = await crypto.subtle.sign('HMAC', await lookupCryptoKey(), new TextEncoder().encode(text));
    return Buffer.from(mac).toString('hex');
};

/** Reads the key again, for a test that changes the environment. */
export const forgetKey = (): void => {
    key = null;
    lookupKey = null;
};

/** At boot: a model with an `encrypt` secret does not start without its key. */
export const checkSecretsKey = (needed: boolean): void => {
    if (needed) keyBytes();
};

export const seal = async (secret: PlainSecret): Promise<SealedSecret> => {
    if (secret.kind === 'hash') {
        return { key: secret.key, kind: 'hash', value: await argonHash(secret.value), nonce: null };
    }
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const sealed = await crypto.subtle.encrypt(
        // The key binds the value to its place: a value copied to another key does not open.
        { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(secret.key) },
        await cryptoKey(),
        new TextEncoder().encode(secret.value),
    );
    return {
        key: secret.key,
        kind: 'encrypt',
        value: Buffer.from(sealed).toString('base64'),
        nonce: Buffer.from(nonce).toString('base64'),
    };
};

/** The value of an `encrypt` secret; null for a `hash` one, which is never read back. */
export const open = async (sealed: SealedSecret): Promise<string | null> => {
    if (sealed.kind !== 'encrypt' || sealed.nonce === null) return null;
    const plain = await crypto.subtle.decrypt(
        {
            name: 'AES-GCM',
            iv: new Uint8Array(Buffer.from(sealed.nonce, 'base64')),
            additionalData: new TextEncoder().encode(sealed.key),
        },
        await cryptoKey(),
        new Uint8Array(Buffer.from(sealed.value, 'base64')),
    );
    return new TextDecoder().decode(plain);
};

/** Whether the candidate is the secret: Argon2id for `hash`, the decrypted value for `encrypt`. */
export const matches = async (sealed: SealedSecret, candidate: string): Promise<boolean> => {
    if (sealed.kind === 'hash') return await argonVerify(candidate, sealed.value);
    const value = await open(sealed);
    if (value === null) return false;
    const [a, b] = [new TextEncoder().encode(value), new TextEncoder().encode(candidate)];
    let differs = a.length ^ b.length;
    for (let i = 0; i < Math.max(a.length, b.length); i++) differs |= (a[i] ?? 0) ^ (b[i] ?? 0);
    return differs === 0;
};
