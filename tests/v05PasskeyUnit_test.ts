// Passkeys without stores (R16-43): the WebAuthn checks against vectors computed with an independent tool
// (tests/v05/webauthn.json), the origin rule of auth.yaml, and what the generator emits.

import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import {
    challengeOf,
    decodeCbor,
    derToRaw,
    fromBase64url,
    originIssue,
    PasskeyError,
    verifyAssertion,
    verifyRegistration,
} from '../src/adapter/nimbus/runtime/webauthn.ts';
import { notesApp } from './v05FactorKit.ts';

const vectors = JSON.parse(await Deno.readTextFile(new URL('./v05/webauthn.json', import.meta.url)));
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

// blueprint-test: R16-43.passkey-ceremony
Deno.test('registrations of webauthn.json: ES256 and RS256 pass, a wrong origin, challenge, rpId, UV or format fail', async () => {
    for (const v of vectors.registrations) {
        if (v.expect !== undefined) {
            assertEquals(await verifyRegistration(v.credential, vectors.ceremonyRegister), v.expect, v.name);
            assertEquals(challengeOf(v.credential, 'webauthn.create'), vectors.ceremonyRegister.challenge);
            assertEquals(challengeOf(v.credential, 'webauthn.get'), null);
        } else {
            const error = await assertRejects(() => verifyRegistration(v.credential, vectors.ceremonyRegister));
            assert(error instanceof PasskeyError, `${v.name}: ${error}`);
            assertStringIncludes(error.message, v.refused, v.name);
        }
    }
});

// blueprint-test: R16-43.passkey-ceremony
Deno.test('assertions of webauthn.json: signature, origin, rpId hash, UV and a counter that rises', async () => {
    for (const v of vectors.assertions) {
        if (v.expect !== undefined) {
            assertEquals(await verifyAssertion(v.credential, vectors.ceremonySignIn, v.stored), v.expect, v.name);
        } else {
            const error = await assertRejects(() => verifyAssertion(v.credential, vectors.ceremonySignIn, v.stored));
            assert(error instanceof PasskeyError, `${v.name}: ${error}`);
            assertStringIncludes(error.message, v.refused, v.name);
        }
    }
    // A flipped signature byte and another challenge fail too.
    const good = structuredClone(vectors.assertions[0].credential);
    const sig = fromBase64url(good.response.signature)!;
    sig[sig.length - 1] ^= 1;
    good.response.signature = btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_')
        .replace(/=+$/, '');
    await assertRejects(() => verifyAssertion(good, vectors.ceremonySignIn, vectors.assertions[0].stored));
    await assertRejects(
        () =>
            verifyAssertion(
                vectors.assertions[0].credential,
                { ...vectors.ceremonySignIn, challenge: vectors.ceremonyRegister.challenge },
                vectors.assertions[0].stored,
            ),
        PasskeyError,
        'challenge',
    );
});

Deno.test('DER signatures of webauthn.json map to r||s; malformed DER is refused', () => {
    for (const v of vectors.der) {
        const der = new Uint8Array((v.der.match(/../g) as string[]).map((h) => parseInt(h, 16)));
        assertEquals(hex(derToRaw(der)!), v.raw);
    }
    assertEquals(derToRaw(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01])), null);
    assertEquals(derToRaw(new Uint8Array([0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01])), null);
    assertEquals(derToRaw(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01])), null);
});

Deno.test('CBOR: definite items decode; indefinite lengths, tags and bytes beyond the input are refused', () => {
    const map = decodeCbor(new Uint8Array([0xa2, 0x01, 0x02, 0x20, 0x43, 1, 2, 3])).value as Map<unknown, unknown>;
    assertEquals(map.get(1), 2);
    assertEquals([...(map.get(-1) as Uint8Array)], [1, 2, 3]);
    for (const bad of [[0x5f], [0xc0, 0x01], [0x43, 1], [0xa2, 0x01, 0x01, 0x01, 0x02]]) {
        let refused = false;
        try {
            decodeCbor(new Uint8Array(bad));
        } catch (error) {
            refused = error instanceof PasskeyError;
        }
        assert(refused, JSON.stringify(bad));
    }
    assertEquals(fromBase64url('AA=='), null);
    assertEquals(fromBase64url('AB'), null);
});

// blueprint-test: R16-43.passkey-ceremony
Deno.test('passkey origins: https only, http://localhost in dev mode only (0004-E17 at boot)', () => {
    assertEquals(originIssue('https://notes.example.test', false), null);
    assertEquals(originIssue('https://notes.example.test:8443', false), null);
    assertEquals(originIssue('http://localhost', true), null);
    assertEquals(originIssue('http://localhost:3000', true), null);
    assert(originIssue('http://localhost', false) !== null);
    assert(originIssue('http://notes.example.test', true) !== null);
    assert(originIssue('https://notes.example.test/', false) !== null);
    assert(originIssue('notes.example.test', true) !== null);
});

Deno.test('the user handle is the base64url SHA-256 of the account id', async () => {
    const digest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(vectors.userHandle.account)),
    );
    const text = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assertEquals(text, vectors.userHandle.handle);
});

const PASSKEYS = '    passkeys:\n      rpId: localhost\n      origins: ["http://localhost"]\n';

Deno.test('the passkey doors, table and boot check come only with issue.passkeys', async () => {
    const without = await notesApp('nimbus-postgres');
    assertEquals(without.has('src/shared/passkeys.ts'), false);
    assert(!(without.get('src/http.ts') ?? '').includes('passkey'));
    const files = await notesApp('nimbus-postgres', [{
        file: 'wiring/auth.yaml',
        from: '    refreshDays: 30\n',
        to: '    refreshDays: 30\n' + PASSKEYS,
    }]);
    assert(files.has('src/shared/passkeys.ts') && files.has('src/shared/webauthn.ts'));
    assertStringIncludes(files.get('src/http.ts')!, "app.route('/', passkeyRouter());");
    assertStringIncludes(files.get('src/hooks.ts')!, "import './shared/passkeys.ts';");
    assertStringIncludes(files.get('src/main.ts')!, "atBoot('passkeys'");
    assertStringIncludes(files.get('src/shared/signInStore.ts')!, 'CREATE TABLE IF NOT EXISTS sign_in_passkeys');
    assertStringIncludes(files.get('src/shared/signInStore.ts')!, 'DELETE FROM sign_in_passkeys WHERE account');
    assertStringIncludes(files.get('README.md')!, '## Passkeys');
});
