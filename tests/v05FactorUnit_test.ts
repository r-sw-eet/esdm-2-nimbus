// The second factor without stores (R16-35, R16-36, R16-38, R16-40, R16-41): the TOTP vectors of RFC 6238, the
// factor rule and its header, the config checks of auth.yaml, and what the generator emits.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import {
    base32,
    foldRecoveryCode,
    matchingSteps,
    newRecoveryCode,
    otpauthUri,
    totpCode,
    unbase32,
} from '../src/adapter/nimbus/runtime/factor.ts';
import { factorHeader, factorPasses } from '../src/adapter/nimbus/runtime/factor.ts';
import { askApp, writeFiles } from './family.ts';
import { removeApp } from './removeApp.ts';
import { directoryApp, notesApp } from './v05FactorKit.ts';

const vectors = JSON.parse(await Deno.readTextFile(new URL('./v05/totp.json', import.meta.url)));
const secret = unbase32(vectors.secretBase32)!;

// blueprint-test: R16-38.totp-vectors
Deno.test('the RFC 6238 SHA-1 vectors and the drift window of totp.json', async () => {
    assertEquals(new TextDecoder().decode(secret), vectors.secretAscii);
    for (const v of vectors.rfc6238) {
        assertEquals(await totpCode(secret, v.step, 8), v.code8, `8 digits at ${v.unixTime}`);
        assertEquals(await totpCode(secret, v.step), v.code, `6 digits at ${v.unixTime}`);
        assertEquals(await matchingSteps(vectors.secretBase32, v.code, v.unixTime * 1000), [v.step]);
    }
    const at = vectors.drift.unixTime * 1000;
    for (const w of vectors.drift.window) {
        assertEquals(await totpCode(secret, w.step), w.code);
        assertEquals(
            (await matchingSteps(vectors.secretBase32, w.code, at)).includes(w.step),
            w.accepted,
            `step ${w.step}`,
        );
    }
    for (const b of vectors.base32) {
        const bytes = new Uint8Array((b.hex.match(/../g) ?? []).map((h: string) => parseInt(h, 16)));
        assertEquals(base32(bytes), b.text);
        assertEquals([...unbase32(b.text)!], [...bytes]);
    }
    assertEquals(await matchingSteps(vectors.secretBase32, '12345', at), []);
    assertEquals(unbase32('A1'), null);
});

// blueprint-test: R16-40.recovery-codes
Deno.test('a recovery code is 16 lower case base32 characters in four groups; folding drops dashes, spaces and case', async () => {
    const codes = new Set(Array.from({ length: 50 }, newRecoveryCode));
    assertEquals(codes.size, 50);
    for (const code of codes) assert(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/.test(code), code);
    assertEquals(foldRecoveryCode(vectors.recovery.code), vectors.recovery.folded);
    const hex = [
        ...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(vectors.recovery.folded))),
    ]
        .map((b) => b.toString(16).padStart(2, '0')).join('');
    assertEquals(hex, vectors.recovery.sha256);
});

Deno.test('the otpauth URI names the audience and the sign-in name', () => {
    assertEquals(
        otpauthUri('notes', 'ann@example.test', 'ABC'),
        'otpauth://totp/notes:ann%40example.test?secret=ABC&issuer=notes&algorithm=SHA1&digits=6&period=30',
    );
});

// blueprint-test: R16-35.acr-values
Deno.test('the factor rule: amr holds a value, or acr is one; the header names acr_values only for an acr rule', () => {
    const amr = { amr: ['mfa'] };
    const acr = { acr: ['urn:example:loa:2', 'urn:example:loa:3'] };
    assert(factorPasses(amr, { amr: ['pwd', 'mfa'], acr: null }));
    assert(!factorPasses(amr, { amr: ['pwd'], acr: null }));
    assert(!factorPasses(amr, { amr: null, acr: null }));
    assert(!factorPasses(amr, undefined));
    assert(!factorPasses(null, { amr: ['mfa'], acr: null }));
    assert(factorPasses(acr, { amr: null, acr: 'urn:example:loa:2' }));
    assert(!factorPasses(acr, { amr: ['mfa'], acr: 'urn:example:loa:1' }));
    assertEquals(
        factorHeader(amr),
        'Bearer error="insufficient_user_authentication", error_description="A second factor is required"',
    );
    assertEquals(
        factorHeader(acr),
        'Bearer error="insufficient_user_authentication", error_description="A second factor is required", ' +
            'acr_values="urn:example:loa:2 urn:example:loa:3"',
    );
});

// blueprint-test: R16-36.factor-config
Deno.test('claims.factor with both keys, an empty list or a value that is no text is refused; issue mode defaults', async () => {
    const answer = await askApp(
        await directoryApp('nimbus-esdb'),
        `
import { readAuthSettings } from './src/shared/token.ts';
const env = (name) => (name === 'K' ? 'k' : undefined);
const keyAuth = (factor) => 'auth:\\n  key: k\\n  audience: a\\n  claims: { subject: sub, factor: ' + factor + ' }\\n';
const read = (text) => { try { return readAuthSettings(text, env).factor; } catch (e) { return e.message; } };
return {
    bad: ['{ amr: [mfa], acr: [x] }', '{ amr: [] }', '{ amr: [2] }', '{ other: [x] }', '[mfa]'].map((f) => read(keyAuth(f))),
    acr: read(keyAuth('{ acr: [x] }')),
    keyNone: read('auth:\\n  key: k\\n  audience: a\\n'),
    issue: read('auth:\\n  issue: { privateKey: "\\\${K}", accessMinutes: 15, refreshDays: 30 }\\n  audience: a\\n'),
};`,
    ) as { bad: string[]; acr: unknown; keyNone: unknown; issue: unknown };
    for (const message of answer.bad) assertStringIncludes(String(message), 'claims.factor');
    assertEquals([answer.acr, answer.keyNone, answer.issue], [{ acr: ['x'] }, null, { amr: ['mfa'] }]);
});

// blueprint-test: R16-41.amr-kept-on-refresh
Deno.test('each sign-in kind issues its amr; a refresh issues the family amr', async () => {
    const signIn = (await notesApp('nimbus-postgres')).get('src/shared/signIn.ts')!;
    assertStringIncludes(signIn, "byCode ? ['pwd', 'otp', 'mfa'] : ['pwd', 'mfa']");
    assertStringIncludes(
        signIn,
        "export const newSession = async (account: store.Account, amr: readonly string[] = ['pwd'])",
    );
    assertStringIncludes(
        signIn,
        'store.startSessionWith(await store.tokenHash(refresh), family, account.account, expires, amr)',
    );
    assertStringIncludes(signIn, 'await pair(account, rotated.family, next, await store.familyAmr(rotated.family))');
});

Deno.test('the factor doors, the lock doors and SECRETS_KEY land in an app with own sign-in', async () => {
    const files = await notesApp('nimbus-esdb');
    assertStringIncludes(files.get('src/shared/factor.ts')!, 'export const matchingSteps');
    assertStringIncludes(files.get('src/system/http.ts')!, "mount(httpSystemRouter, 'access', LOCK_DOORS, true);");
    assert(files.has('src/system/accountLock.ts'));
    assertStringIncludes(files.get('compose.yaml')!, 'SECRETS_KEY: "${SECRETS_KEY:-}"');
    assertStringIncludes(files.get('src/main.ts')!, "await atBoot('secretsKey', () => checkSecretsKey(true));");
    assertStringIncludes(files.get('src/hooks.ts')!, 'setFactorCheck(factorCheck(');
    assertStringIncludes(
        files.get('src/notebook/commands/deleteNote.ts') ?? [...files.entries()]
            .find(([path, text]) =>
                path.includes('notebook') && text.includes("'delete-note'") && text.includes('DOOR')
            )?.[1] ??
            '',
        'factor: true',
    );
});

Deno.test('a key mode app with a factor door gets the check, but no TOTP and no lock doors', async () => {
    const files = await directoryApp('nimbus-postgres');
    assert(!files.has('src/shared/signIn.ts'));
    assert(!files.has('src/system/accountLock.ts'));
    assertStringIncludes(files.get('src/hooks.ts')!, 'setFactorCheck(factorCheck(');
});

const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

for (
    const [name, app] of [
        ['notes on esdb', () => notesApp('nimbus-esdb')],
        ['notes on postgres', () => notesApp('nimbus-postgres')],
        ['directory on postgres', () => directoryApp('nimbus-postgres')],
    ] as const
) {
    Deno.test(`${name}: the app with the second factor type-checks`, async () => {
        const dir = await writeFiles(await app());
        try {
            const out = await new Deno.Command(Deno.execPath(), {
                args: ['check', 'src/main.ts', 'src/worker.ts', 'src/ops.ts'],
                cwd: dir,
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            assert(out.success, new TextDecoder().decode(out.stderr).replace(ANSI, ''));
        } finally {
            await removeApp(dir);
        }
    });
}
