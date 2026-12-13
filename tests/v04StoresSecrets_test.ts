import { assert, assertEquals } from '@std/assert';
import { REGISTERED, storesLive, WITH_ENCRYPT } from './v04StoresKit.ts';

// R15-34: a `hash` secret is Argon2id and only checked; an `encrypt` one is AES-256-GCM under SECRETS_KEY, read back.

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const OTHER_KEY = '0'.repeat(63) + '1';

// blueprint-test: R15-34.secret-kinds
storesLive('hash verifies, encrypt round-trips with a fresh nonce; no SECRETS_KEY exits 78', {
    model: WITH_ENCRYPT,
    targets: ['nimbus-postgres'],
    env: { SECRETS_KEY: KEY },
}, async (app) => {
    const got = await app.ask(
        `import * as secrets from './src/eventstore/secrets.ts';
import * as store from './src/eventstore/store.ts';
const hashed = await secrets.seal({ key: 'customer/c1/password', kind: 'hash', value: 'correct horse' });
const sealed = [
    await secrets.seal({ key: 'customer/c1/apiKey', kind: 'encrypt', value: 'k-123' }),
    await secrets.seal({ key: 'customer/c1/apiKey', kind: 'encrypt', value: 'k-123' }),
];
const moved = await secrets.open({ ...sealed[0], key: 'customer/c2/apiKey' }).then(() => 'opened', () => 'refused');
Deno.env.set('SECRETS_KEY', input.other);
secrets.forgetKey();
const otherKey = await secrets.open(sealed[0]).then(() => 'opened', () => 'refused');
Deno.env.set('SECRETS_KEY', input.key);
secrets.forgetKey();
// Through the store: the event holds the keys, the table the sealed values.
await boot();
const id = unique('cu');
await store.append([event('${REGISTERED}', id, { id, name: 'Ann', email: 'a@example.test', password: 'pw', apiKey: 'k-456' })]);
const stored = JSON.stringify(await store.recent(1));
const missing = (() => { try { Deno.env.delete('SECRETS_KEY'); secrets.keyBytes(); return 'passed'; } catch (e) { return e.name; } })();
Deno.env.set('SECRETS_KEY', input.key);
return {
    hash: [hashed.value.startsWith('$argon2id$v=19$m=19456,t=2,p=1$'), hashed.nonce,
        await secrets.matches(hashed, 'correct horse'), await secrets.matches(hashed, 'wrong'),
        await secrets.open(hashed)],
    encrypt: [sealed[0].value !== sealed[1].value, sealed[0].nonce !== sealed[1].nonce, sealed[0].value.includes('k-123'),
        await secrets.open(sealed[0]), await secrets.open(sealed[1]), await secrets.matches(sealed[0], 'k-123'),
        await secrets.matches(sealed[0], 'k-124')],
    moved, otherKey, missing,
    viaStore: [await store.verifySecret('customer/' + id + '/password', 'pw'), await store.verifySecret('customer/' + id + '/password', 'pX'),
        await store.secret('customer/' + id + '/apiKey'), await store.secret('customer/' + id + '/password'),
        stored.includes('k-456'), stored.includes('customer/' + id + '/apiKey')],
};`,
        { key: KEY, other: OTHER_KEY },
    );
    assertEquals(got.hash, [true, null, true, false, null]);
    assertEquals(got.encrypt, [true, true, false, 'k-123', 'k-123', true, false]);
    assertEquals([got.moved, got.otherKey, got.missing], ['refused', 'refused', 'Misconfigured']);
    assertEquals(got.viaStore, [true, false, 'k-456', null, false, true]);
    // The app does not start without the key of its `encrypt` secrets.
    const { code, output } = await app.run('api', { SECRETS_KEY: '' });
    assertEquals(code, 78, output);
    assert(output.includes('SECRETS_KEY'), output);
});
