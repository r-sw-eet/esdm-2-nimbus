import { assert, assertEquals } from '@std/assert';
import { askApp, modelApp, ops, writeFiles } from './family.ts';
import { removeApp } from './removeApp.ts';
import { KEY_RING_MODEL } from './v05KeyRingKit.ts';

// The key ring without stores (R16-20, R16-21) and the forget list that cannot be read (R16-27): the generated
// secrets module and `ops` of an app of the data classes example with an `encrypt` secret and a personal boundary.

type Vector = {
    rootHex: string;
    rootBase64: string;
    aead: string;
    lookup: string;
    keyId: string;
    legacyLookup: string;
    lookupOf: { text: string; hash: string; legacyHash: string };
};

const VECTORS = JSON.parse(await Deno.readTextFile(new URL('./v05/key-ring.json', import.meta.url))) as {
    info: { aead: string; lookup: string; keyId: string };
    keys: Vector[];
};

const files = await modelApp(KEY_RING_MODEL, 'nimbus-postgres');

const K2_HEX = '02'.repeat(32);
const K2_BASE64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(2)));

// blueprint-test: R16-20.ring-decode
Deno.test('a short key, a bad base64 character, an empty entry and a doubled key are refused without the key', async () => {
    const cases: [string, string | undefined, string | undefined][] = [
        ['short current', '0101', undefined],
        ['short old', K2_HEX, '0101'],
        ['bad character', K2_BASE64.slice(0, -2) + '!=', undefined],
        ['no padding', K2_BASE64.slice(0, -1), undefined],
        ['empty entry', K2_HEX, '01'.repeat(32) + ',,' + '03'.repeat(32)],
        ['doubled in two spellings', K2_HEX, K2_BASE64],
        ['doubled in the old list', K2_HEX, '01'.repeat(32) + ',' + '01'.repeat(32)],
        ['missing', '', undefined],
    ];
    const got = await askApp(
        files,
        `import * as secrets from './src/eventstore/secrets.ts';
return input.map(([name, current, old]) => {
    try {
        return [name, secrets.ringRoots(current ?? undefined, old ?? undefined).length];
    } catch (error) {
        return [name, error.name, error.message];
    }
});`,
        cases,
    ) as [string, string, string][];
    const settings: Record<string, string> = {
        'short current': 'SECRETS_KEY must hold 32 bytes',
        'short old': 'SECRETS_KEYS_OLD entry 1 must hold 32 bytes',
        'bad character': 'SECRETS_KEY must hold 32 bytes',
        'no padding': 'SECRETS_KEY must hold 32 bytes',
        'empty entry': 'SECRETS_KEYS_OLD entry 2 is empty',
        'doubled in two spellings': 'the key ring holds one key twice: SECRETS_KEY and SECRETS_KEYS_OLD entry 1',
        'doubled in the old list': 'one key twice: SECRETS_KEYS_OLD entry 1 and SECRETS_KEYS_OLD entry 2',
        'missing': 'SECRETS_KEY must be set',
    };
    for (const [name, kind, message] of got) {
        assertEquals(kind, 'Misconfigured', `${name}: ${message}`);
        assert(message.includes(settings[name]), `${name}: ${message}`);
        for (const key of [K2_HEX, K2_BASE64, '01'.repeat(32), '0101']) assert(!message.includes(key), message);
    }
    // A ring that decodes: hex, base64 and the local key of the compose file.
    const fine = await askApp(
        files,
        `import * as secrets from './src/eventstore/secrets.ts';
return [secrets.ringRoots(input[0], input[1]).length, secrets.ringRoots(input[2], undefined).length];`,
        [K2_HEX, ' ' + '01'.repeat(32) + ' , ' + btoa(String.fromCharCode(...new Uint8Array(32).fill(3))), K2_BASE64],
    );
    assertEquals(fine, [3, 1]);
});

const hexOf = (text: string) => Uint8Array.from(text.match(/../g)!, (pair) => parseInt(pair, 16));

// blueprint-test: R16-21.subkeys
Deno.test('the subkeys and key ids of key-ring.json; the 0.4 lookup key; seals open under the vector AES key', async () => {
    const got = await askApp(
        files,
        `import * as secrets from './src/eventstore/secrets.ts';
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const out = [];
for (const v of input.keys) {
    const root = Uint8Array.from(v.rootHex.match(/../g), (p) => parseInt(p, 16));
    const key = await secrets.ringKey(root);
    Deno.env.set('SECRETS_KEY', v.rootBase64);
    Deno.env.delete('SECRETS_KEYS_OLD');
    secrets.forgetKey();
    const sealed = await secrets.seal({ key: 'customer/c1/bankAccount', kind: 'encrypt', value: 'DE02 1203' });
    out.push({
        keyId: key.id,
        keyIdOf: await secrets.keyIdOf(root),
        aead: hex(await secrets.hkdf(root, input.info.aead, 32)),
        lookup: hex(await secrets.hkdf(root, input.info.lookup, 32)),
        hash: await secrets.mac(key.lookup, v.lookupOf.text),
        legacyHash: await secrets.mac(key.legacyLookup, v.lookupOf.text),
        keyedHash: await secrets.keyedHash(v.lookupOf.text),
        currentKeyId: await secrets.currentKeyId(),
        sealed,
    });
}
return out;`,
        VECTORS,
    ) as Record<string, unknown>[];
    assertEquals(got.length, VECTORS.keys.length);
    for (const [i, v] of VECTORS.keys.entries()) {
        const row = got[i] as Record<string, unknown> & { sealed: { value: string; nonce: string; keyId: string } };
        assertEquals(
            [row.keyId, row.keyIdOf, row.aead, row.lookup, row.currentKeyId, row.sealed.keyId],
            [v.keyId, v.keyId, v.aead, v.lookup, v.keyId, v.keyId],
        );
        assertEquals([row.hash, row.keyedHash, row.legacyHash], [
            v.lookupOf.hash,
            v.lookupOf.hash,
            v.lookupOf.legacyHash,
        ]);
        // The sealed value opens here, outside the app, under the AES key of the vector and the storage key as AAD.
        const aes = await crypto.subtle.importKey('raw', hexOf(v.aead), 'AES-GCM', false, ['decrypt']);
        const plain = await crypto.subtle.decrypt(
            {
                name: 'AES-GCM',
                iv: Uint8Array.from(atob(row.sealed.nonce), (c) => c.charCodeAt(0)),
                additionalData: new TextEncoder().encode('customer/c1/bankAccount'),
            },
            aes,
            Uint8Array.from(atob(row.sealed.value), (c) => c.charCodeAt(0)),
        );
        assertEquals(new TextDecoder().decode(plain), 'DE02 1203');
    }
    // The 0.4 lookup key of the vector is HMAC-SHA256(root, 'personal-lookup'), checked here with Web Crypto.
    for (const v of VECTORS.keys) {
        const root = await crypto.subtle.importKey('raw', hexOf(v.rootHex), { name: 'HMAC', hash: 'SHA-256' }, false, [
            'sign',
        ]);
        const legacy = new Uint8Array(
            await crypto.subtle.sign('HMAC', root, new TextEncoder().encode('personal-lookup')),
        );
        assertEquals([...legacy].map((b) => b.toString(16).padStart(2, '0')).join(''), v.legacyLookup);
    }
});

// blueprint-test: R16-27.bad-list
Deno.test('an unreadable forget list exits 1 with BAD_FORGET_LIST and imports nothing', async () => {
    const dir = await writeFiles(new Map(), {
        'not-json.json': '{"forgotten": [',
        'no-list.json': '{"exportedAt": "2026-12-15T00:00:00.000Z"}',
        'bad-entry.json': '{"forgotten": [{"subject": "cu-1", "at": "2026-12-15T00:00:00.000Z"}, {"subject": 7}]}',
    });
    // No store answers at these addresses: a list that is refused never reaches one.
    const env = {
        POSTGRES_URL: 'postgres://app:app@127.0.0.1:9/app',
        MONGO_URL: 'mongodb://127.0.0.1:9',
        MONGO_DB: 'none',
        SECRETS_KEY: K2_HEX,
    };
    try {
        for (
            const file of [
                `${dir}/missing.json`,
                `${dir}/not-json.json`,
                `${dir}/no-list.json`,
                `${dir}/bad-entry.json`,
            ]
        ) {
            const { code, answer } = await ops(files, ['forgotten-import', file], env);
            assertEquals(code, 1, JSON.stringify(answer));
            assertEquals((answer as { error: string }).error, 'BAD_FORGET_LIST');
        }
        const usage = await ops(files, ['forgotten-import'], env);
        assertEquals(usage.code, 64);
    } finally {
        await removeApp(dir);
    }
});
