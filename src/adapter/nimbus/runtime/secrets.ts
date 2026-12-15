// 0003 section 5: how a secret is kept. `hash` is Argon2id and only ever checked; `encrypt` is AES-256-GCM under
// SECRETS_KEY with a fresh nonce per write, and can be read back. Neither value ever enters the event store.

import process from 'node:process';
import { Buffer } from 'node:buffer';
import { argonHash, argonVerify } from '../shared/argon.ts';
import { Misconfigured } from '../shared/errors.ts';

export type SecretKind = 'hash' | 'encrypt';
/** A secret as a command gives it: the key the event carries, and the value that never reaches it. */
export type PlainSecret = { key: string; kind: SecretKind; value: string };
// @v04 {
// /** A secret as the `secrets` table keeps it. */
// export type SealedSecret = { key: string; kind: SecretKind; value: string; nonce: string | null };
// @v04 }
// @v05 {
/** A secret as the `secrets` table keeps it; `keyId` names the ring key of an `encrypt` one, null in the 0.4 format. */
export type SealedSecret = {
    key: string;
    kind: SecretKind;
    value: string;
    nonce: string | null;
    keyId?: string | null;
};
// @v05 }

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

// @v05 {
// ---- the key ring (R16-20, R16-21): SECRETS_KEY writes, SECRETS_KEYS_OLD only reads; a message names a setting ----

export const SECRETS_KEYS_OLD = 'SECRETS_KEYS_OLD';
export const KEY_ID_BYTES = 8;
/** The HKDF labels of R16-21 and the label of the 0.4 lookup key. */
export const AEAD_INFO = 'esdm/aead/v1';
export const LOOKUP_INFO = 'esdm/lookup/v1';
export const KEY_ID_INFO = 'esdm/key-id/v1';
export const LEGACY_LOOKUP_LABEL = 'personal-lookup';
/** How `ops rekey` and the boot check name rows of the 0.4 format, which carry no key id. */
export const LEGACY = 'legacy';

const HEX = /^[0-9a-fA-F]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const base64Bytes = (text: string): Uint8Array | null => {
    if (!BASE64.test(text)) return null;
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    // Unused bits of the last character must be zero, so one key has one spelling.
    const again = btoa(String.fromCharCode(...bytes));
    return again === text ? bytes : null;
};

/** One root key: 64 hex digits or strict base64 of 32 bytes; `where` names the setting in the message. */
export const decodeKey = (where: string, text: string): Uint8Array => {
    const value = text.trim();
    const bytes = HEX.test(value)
        ? Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16))
        : base64Bytes(value);
    if (bytes === null || bytes.length !== KEY_BYTES) {
        throw new Misconfigured(`${where} must hold ${KEY_BYTES} bytes, as 64 hex digits or as base64`);
    }
    return bytes;
};

/** The root keys of the ring, the current one first; a bad entry or a key given twice is a configuration error. */
export const ringRoots = (
    current: string | undefined = process.env[SECRETS_KEY],
    old: string | undefined = process.env[SECRETS_KEYS_OLD],
): Uint8Array[] => {
    if (current === undefined || current.trim() === '') {
        throw new Misconfigured(
            `${SECRETS_KEY} must be set: the model keeps a secret with x-secret: encrypt or a boundary over a personal field`,
        );
    }
    const roots = [decodeKey(SECRETS_KEY, current)];
    const names = [SECRETS_KEY];
    if (old !== undefined && old.trim() !== '') {
        old.split(',').forEach((entry, i) => {
            const name = `${SECRETS_KEYS_OLD} entry ${i + 1}`;
            if (entry.trim() === '') throw new Misconfigured(`${name} is empty`);
            roots.push(decodeKey(name, entry));
            names.push(name);
        });
    }
    roots.forEach((root, i) => {
        const twin = roots.findIndex((other) => other.every((byte, j) => byte === root[j]));
        if (twin !== i) throw new Misconfigured(`the key ring holds one key twice: ${names[twin]} and ${names[i]}`);
    });
    return roots;
};

const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer | Uint8Array): string =>
    [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** HKDF-SHA256 (RFC 5869) with an empty salt. */
export const hkdf = async (root: Uint8Array, info: string, length: number): Promise<Uint8Array> => {
    const ikm = await crypto.subtle.importKey('raw', root as BufferSource, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(info) },
        ikm,
        length * 8,
    );
    return new Uint8Array(bits);
};

const aesKey = (bytes: Uint8Array): Promise<CryptoKey> =>
    crypto.subtle.importKey('raw', bytes as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);

const hmacKey = (bytes: Uint8Array | ArrayBuffer): Promise<CryptoKey> =>
    crypto.subtle.importKey('raw', bytes as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

/** One key of the ring: its subkeys, and the keys of the 0.4 format, which only read. */
export type RingKey = {
    id: string;
    aead: CryptoKey;
    lookup: CryptoKey;
    legacyAead: CryptoKey;
    legacyLookup: CryptoKey;
};

export type Ring = { current: RingKey; keys: RingKey[] };

/** The key id of a root key: 8 bytes of HKDF, as 16 lower case hex. */
export const keyIdOf = async (root: Uint8Array): Promise<string> => hex(await hkdf(root, KEY_ID_INFO, KEY_ID_BYTES));

export const ringKey = async (root: Uint8Array): Promise<RingKey> => ({
    id: await keyIdOf(root),
    aead: await aesKey(await hkdf(root, AEAD_INFO, KEY_BYTES)),
    lookup: await hmacKey(await hkdf(root, LOOKUP_INFO, KEY_BYTES)),
    legacyAead: await aesKey(root),
    legacyLookup: await hmacKey(
        await crypto.subtle.sign('HMAC', await hmacKey(root), encoder.encode(LEGACY_LOOKUP_LABEL)),
    ),
});

let ringOnce: Promise<Ring> | null = null;

/** The ring of the environment, read once; a bad setting throws before any key is used. */
export const ring = (): Promise<Ring> => {
    if (ringOnce === null) {
        const roots = ringRoots();
        ringOnce = Promise.all(roots.map(ringKey)).then((keys) => ({ current: keys[0], keys }));
    }
    return ringOnce;
};

/** Reads the ring again, for a test or a verb that changes the environment. */
export const forgetRing = (): void => {
    ringOnce = null;
};

/** The ring key of a key id; null when no key of the ring has it. */
export const keyOf = async (id: string): Promise<RingKey | null> =>
    (await ring()).keys.find((k) => k.id === id) ?? null;

/** HMAC-SHA256 of a text under a key, as hex. */
export const mac = async (key: CryptoKey, text: string): Promise<string> =>
    hex(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));

/** Every (key id, hash) pair the ring gives for a text: each key's subkey hash, then its 0.4 hash (key id null). */
export const ringHashes = async (text: string): Promise<{ keyId: string | null; hash: string }[]> => {
    const pairs: { keyId: string | null; hash: string }[] = [];
    for (const key of (await ring()).keys) {
        pairs.push({ keyId: key.id, hash: await mac(key.lookup, text) });
        pairs.push({ keyId: null, hash: await mac(key.legacyLookup, text) });
    }
    return pairs;
};

// @v05 }
// @v04 {
// let key: Promise<CryptoKey> | null = null;
//
// const cryptoKey = (): Promise<CryptoKey> =>
//     key ??= crypto.subtle.importKey('raw', keyBytes() as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
//
// let lookupKey: Promise<CryptoKey> | null = null;
//
// const hmacKey = (bytes: BufferSource): Promise<CryptoKey> =>
//     crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
//
// // A key of its own, derived from SECRETS_KEY, so the AES key never signs.
// const lookupCryptoKey = (): Promise<CryptoKey> => {
//     if (lookupKey === null) {
//         const bytes = keyBytes();
//         lookupKey = hmacKey(bytes as BufferSource)
//             .then((root) => crypto.subtle.sign('HMAC', root, new TextEncoder().encode('personal-lookup')))
//             .then(hmacKey);
//     }
//     return lookupKey;
// };
//
// /** HMAC-SHA256 of a text under the lookup key, as hex: what `personal_lookup` keeps of a value. */
// export const keyedHash = async (text: string): Promise<string> => {
//     const mac = await crypto.subtle.sign('HMAC', await lookupCryptoKey(), new TextEncoder().encode(text));
//     return Buffer.from(mac).toString('hex');
// };
//
// /** Reads the key again, for a test that changes the environment. */
// export const forgetKey = (): void => {
//     key = null;
//     lookupKey = null;
// };
//
// /** At boot: a model with an `encrypt` secret does not start without its key. */
// export const checkSecretsKey = (needed: boolean): void => {
//     if (needed) keyBytes();
// };
//
// export const seal = async (secret: PlainSecret): Promise<SealedSecret> => {
//     if (secret.kind === 'hash') {
//         return { key: secret.key, kind: 'hash', value: await argonHash(secret.value), nonce: null };
//     }
//     const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
//     const sealed = await crypto.subtle.encrypt(
//         // The key binds the value to its place: a value copied to another key does not open.
//         { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(secret.key) },
//         await cryptoKey(),
//         new TextEncoder().encode(secret.value),
//     );
//     return {
//         key: secret.key,
//         kind: 'encrypt',
//         value: Buffer.from(sealed).toString('base64'),
//         nonce: Buffer.from(nonce).toString('base64'),
//     };
// };
//
// /** The value of an `encrypt` secret; null for a `hash` one, which is never read back. */
// export const open = async (sealed: SealedSecret): Promise<string | null> => {
//     if (sealed.kind !== 'encrypt' || sealed.nonce === null) return null;
//     const plain = await crypto.subtle.decrypt(
//         {
//             name: 'AES-GCM',
//             iv: new Uint8Array(Buffer.from(sealed.nonce, 'base64')),
//             additionalData: new TextEncoder().encode(sealed.key),
//         },
//         await cryptoKey(),
//         new Uint8Array(Buffer.from(sealed.value, 'base64')),
//     );
//     return new TextDecoder().decode(plain);
// };
// @v04 }
// @v05 {
/** HMAC-SHA256 of a text under the lookup subkey of the current ring key, as hex (R16-21). */
export const keyedHash = async (text: string): Promise<string> => await mac((await ring()).current.lookup, text);

/** The key id new `encrypt` and lookup rows carry (R16-22). */
export const currentKeyId = async (): Promise<string> => (await ring()).current.id;

/** Reads the ring again, for a test that changes the environment. */
export const forgetKey = (): void => forgetRing();

/** At boot: a model with an `encrypt` secret or a lookup does not start without a ring that decodes (R16-20). */
export const checkSecretsKey = (needed: boolean): void => {
    if (needed) ringRoots();
};

export const seal = async (secret: PlainSecret): Promise<SealedSecret> => {
    if (secret.kind === 'hash') {
        return { key: secret.key, kind: 'hash', value: await argonHash(secret.value), nonce: null, keyId: null };
    }
    const current = (await ring()).current;
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const sealed = await crypto.subtle.encrypt(
        // The key binds the value to its place: a value copied to another key does not open.
        { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(secret.key) },
        current.aead,
        new TextEncoder().encode(secret.value),
    );
    return {
        key: secret.key,
        kind: 'encrypt',
        value: Buffer.from(sealed).toString('base64'),
        nonce: Buffer.from(nonce).toString('base64'),
        keyId: current.id,
    };
};

/** The AES keys that may open a row: the one of its key id, or for the 0.4 format each root, the current first. */
const openingKeys = async (sealed: SealedSecret): Promise<CryptoKey[]> => {
    const id = sealed.keyId ?? null;
    if (id === null) return (await ring()).keys.map((k) => k.legacyAead);
    const key = await keyOf(id);
    if (key === null) throw new Error(`no key of the ring has the key id ${id}`);
    return [key.aead];
};

/** The value of an `encrypt` secret; null for a `hash` one, which is never read back. */
export const open = async (sealed: SealedSecret): Promise<string | null> => {
    if (sealed.kind !== 'encrypt' || sealed.nonce === null) return null;
    const params = {
        name: 'AES-GCM',
        iv: new Uint8Array(Buffer.from(sealed.nonce, 'base64')),
        additionalData: new TextEncoder().encode(sealed.key),
    };
    const data = new Uint8Array(Buffer.from(sealed.value, 'base64'));
    let failure: unknown = null;
    for (const key of await openingKeys(sealed)) {
        try {
            return new TextDecoder().decode(await crypto.subtle.decrypt(params, key, data));
        } catch (error) {
            failure ??= error;
        }
    }
    throw failure;
};
// @v05 }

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
