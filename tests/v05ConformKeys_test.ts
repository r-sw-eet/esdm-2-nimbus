import { assert, assertEquals, assertMatch, assertThrows } from '@std/assert';
import { parse } from '@std/yaml';
import { createHash, createHmac, createPublicKey, verify } from 'node:crypto';
import { createSocket } from 'node:dgram';
import {
    Authenticator,
    b64url,
    BACKCHANNEL_EVENT,
    base32Decode,
    cbor,
    challengeHeader,
    claimTime,
    derSignature,
    fromB64url,
    hotp,
    ISSUER_SOURCE,
    issuerKey,
    logoutClaims,
    parseOtpauth,
    passkeyOptions,
    passkeyStep,
    resolveTotp,
    signEs256,
    solveChallenge,
    totpAt,
    withTimes,
} from '../scripts/conformanceAuth.ts';
import {
    capture,
    captureFields,
    durationMs,
    EICAR,
    expandValue,
    expectationMisses,
    isSequential,
    jwtPayload,
    multipartParts,
    pathValue,
    tokenClaims,
    usesV05Keys,
} from '../scripts/conformanceRules.ts';
import {
    bootCompose,
    clamdConf,
    isPersonalTable,
    lastJsonLine,
    logMisses,
    openValue,
    opsArgs,
    ownerEnvOf,
    portOf,
    prodEnv,
    quicProbe,
    requiredVars,
    restoreList,
    storeProbe,
    storeService,
    tcpOpen,
    udpOpen,
    withClamd,
} from '../scripts/conformanceStores.ts';
import { ISSUER_URL, tokenKey, withIssuer, withOpsFolder } from '../scripts/conformanceParts.ts';
import { exec, type Run, runSteps, testRun, useScenario } from '../scripts/conformance.ts';
import type { Json } from '../scripts/conformanceRules.ts';

// The 0.5 step keys of the C4 runner (step-keys-0.5): unit tests, and fake HTTP servers where a key talks to the app.
// Vectors below were computed with Python (hashlib, hmac), never with the code under test.

const serve = (handler: (req: Request) => Response | Promise<Response>) =>
    Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, handler);

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256Hex = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

// ---- section 5: the proof of work --------------------------------------------------------------------

const CHALLENGE_SECRET = 'c4-test-challenge-secret-32-bytes!!';
const FIXED = {
    algorithm: 'SHA-256',
    challenge: 'e47d6853f5b262eaa9d1b79b807a44591d919d50750fb95a034467addc91187a',
    maxnumber: 50_000,
    salt: '0a1b2c3d4e5f60718293a4b5?door=register&expires=1765000000',
    signature: 'abba7347767c2b0f7c5da21e302c1c7562212713264e99812624cfb7eb5ac917',
};

Deno.test('challenge: the solver finds the number of a fixed ALTCHA challenge', () => {
    assertEquals(solveChallenge(FIXED), 31337);
    const header = JSON.parse(atob(challengeHeader(FIXED, 31337)));
    assertEquals(header, {
        ...Object.fromEntries(Object.entries(FIXED).filter(([k]) => k !== 'maxnumber')),
        number: 31337,
    });
    assertThrows(() => solveChallenge({ ...FIXED, maxnumber: 30_000 }), Error, 'no number up to 30000');
    assertThrows(() => solveChallenge({ ...FIXED, algorithm: 'SHA-512' }), Error, 'algorithm');
});

/** A fake app with the challenge route of R16-16 and a door that checks X-Challenge as R16-17 does. */
const challengeApp = () => {
    const used = new Set<string>();
    let posts = 0;
    const server = serve(async (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/challenge') {
            const door = url.searchParams.get('door')!;
            const salt = `${hex(crypto.getRandomValues(new Uint8Array(12)))}?door=${door}&expires=9999999999`;
            const number = Math.floor(Math.random() * 2000);
            const challenge = sha256Hex(salt + number);
            const signature = createHmac('sha256', CHALLENGE_SECRET).update(challenge).digest('hex');
            return Response.json({ algorithm: 'SHA-256', challenge, maxnumber: 2000, salt, signature }, {
                headers: { 'Cache-Control': 'no-store' },
            });
        }
        posts++;
        await req.text();
        const raw = req.headers.get('x-challenge');
        let p: Json;
        try {
            p = JSON.parse(atob(raw ?? ''));
        } catch {
            return Response.json({ details: { errorCode: 'CHALLENGE_REQUIRED' } }, { status: 428 });
        }
        const door = url.pathname.split('/').pop();
        const ok = createHmac('sha256', CHALLENGE_SECRET).update(p.challenge).digest('hex') === p.signature &&
            sha256Hex(p.salt + p.number) === p.challenge &&
            new URLSearchParams(p.salt.split('?')[1]).get('door') === door &&
            !used.has(p.challenge);
        if (!ok) return Response.json({ details: { errorCode: 'CHALLENGE_FAILED' } }, { status: 403 });
        used.add(p.challenge);
        return Response.json({ ok: true });
    });
    return { server, posts: () => posts };
};

Deno.test('challenge, capture-challenge, x-challenge: solve, keep, resend, the other door, fetch only', async () => {
    const app = challengeApp();
    try {
        const run = testRun(app.server.addr.port);
        const steps = [
            {
                name: 'solved',
                post: 'newsletter/register',
                challenge: 'register',
                'capture-challenge': 'P1',
                body: { id: 's-1' },
                expect: 200,
            },
            {
                name: 'replayed',
                post: 'newsletter/register',
                'x-challenge': '$P1',
                body: { id: 's-2' },
                expect: { status: 403, code: 'CHALLENGE_FAILED' },
            },
            {
                name: 'other-door',
                post: 'newsletter/register',
                challenge: 'unsubscribe',
                body: { id: 's-2' },
                expect: 403,
            },
            { name: 'garbage', post: 'newsletter/register', headers: { 'X-Challenge': 'not base64 %%' }, expect: 428 },
            { name: 'keep', challenge: 'register', 'capture-challenge': 'P2' },
            {
                name: 'kept-passes',
                post: 'newsletter/register',
                'x-challenge': '$P2',
                body: { id: 's-3' },
                expect: 200,
            },
        ];
        await runSteps(run, steps);
        assertEquals(run.misses, []);
        assertEquals(app.posts(), 5, 'the fetch-only step posts nothing');
        assert(run.captures.P1 !== run.captures.P2);
        assertEquals(JSON.parse(atob(run.captures.P2)).salt.includes('door=register'), true);
    } finally {
        await app.server.shutdown();
    }
});

// ---- section 6: TOTP ---------------------------------------------------------------------------------

const RFC_KEYS = {
    sha1: new TextEncoder().encode('12345678901234567890'),
    sha256: new TextEncoder().encode('12345678901234567890123456789012'),
    sha512: new TextEncoder().encode('1234567890'.repeat(6) + '1234'),
};
// RFC 6238 appendix B, recomputed with Python.
const RFC_VECTORS: [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
];

Deno.test('$totp: RFC 6238 vectors for SHA1, SHA256 and SHA512', () => {
    for (const [t, sha1, sha256, sha512] of RFC_VECTORS) {
        assertEquals(hotp(RFC_KEYS.sha1, Math.floor(t / 30), 'sha1', 8), sha1, `sha1 at ${t}`);
        assertEquals(hotp(RFC_KEYS.sha256, Math.floor(t / 30), 'sha256', 8), sha256, `sha256 at ${t}`);
        assertEquals(hotp(RFC_KEYS.sha512, Math.floor(t / 30), 'sha512', 8), sha512, `sha512 at ${t}`);
    }
});

const URI =
    'otpauth://totp/notes:ann%40example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=notes&algorithm=SHA1&digits=6&period=30';

Deno.test('$totp: the otpauth URI gives secret, algorithm, digits and period; $totp:NAME resolves in any string', () => {
    const p = parseOtpauth(URI);
    assertEquals(p.secret, RFC_KEYS.sha1);
    assertEquals([p.algorithm, p.digits, p.period], ['sha1', 6, 30]);
    assertEquals(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), RFC_KEYS.sha1);
    assertEquals(totpAt(p, 1765000000 * 1000), '100489');
    const resolved = resolveTotp(
        { body: { challenge: '$CH', code: '$totp:T' }, list: ['x $totp:T y'] },
        { T: URI },
        1765000000 * 1000,
    );
    assertEquals(resolved, { body: { challenge: '$CH', code: '100489' }, list: ['x 100489 y'] });
    assertThrows(() => resolveTotp('$totp:NOPE', {}, 0), Error, 'no capture NOPE');
    assertThrows(() => parseOtpauth('otpauth://hotp/x?secret=AA'), Error, 'not an otpauth totp URI');
});

Deno.test('$totp: the code follows the runner clock, which adds every advance-clock it sent (seconds too)', async () => {
    let ahead = 0;
    const server = serve(async (req) => {
        const path = new URL(req.url).pathname;
        const body = await req.json().catch(() => ({}));
        if (path === '/_dev/advance-clock') {
            ahead += (body.seconds ?? 0) * 1000 + (body.minutes ?? 0) * 60_000 + (body.days ?? 0) * 86_400_000;
            return Response.json({ ok: true });
        }
        if (path === '/auth/factor/totp/start') return Response.json({ uri: URI });
        const step = Math.floor((Date.now() + ahead) / 30_000);
        const ok = [step - 1, step, step + 1].some((s) => hotp(RFC_KEYS.sha1, s) === body.code);
        return Response.json({ ok }, { status: ok ? 200 : 400 });
    });
    try {
        useScenario({ steps: [{ repeat: 1 }] });
        const run = testRun(server.addr.port);
        await runSteps(run, [
            { name: 'start', post: 'auth/factor/totp/start', capture: { T: 'uri' }, expect: 200 },
            { name: 'ahead-90s', dev: 'advance-clock', seconds: 90 },
            { name: 'ahead-2m', dev: 'advance-clock', minutes: 2 },
            { name: 'confirm', post: 'auth/factor/totp/confirm', body: { code: '$totp:T' }, expect: 200 },
        ]);
        assertEquals(run.misses, []);
        assertEquals(run.clockAheadMs, 210_000);
    } finally {
        await server.shutdown();
    }
});

// ---- section 7: the software authenticator -----------------------------------------------------------

Deno.test('passkey: CBOR of the WebAuthn shapes and the DER form of a signature', async () => {
    // RFC 8949 appendix A and the attestation of `none`.
    assertEquals(hex(cbor(0)), '00');
    assertEquals(hex(cbor(-7)), '26');
    assertEquals(hex(cbor(500)), '1901f4');
    assertEquals(hex(cbor({ fmt: 'none' })), 'a163666d74646e6f6e65');
    assertEquals(hex(cbor(new Map<number, unknown>([[1, 2], [3, -7]]))), 'a201020326');
    assertEquals(hex(cbor(new Uint8Array([1, 2]))), '420102');
    // A signature in DER verifies with an independent ECDSA implementation.
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const data = new TextEncoder().encode('signed');
    for (let i = 0; i < 8; i++) {
        const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data));
        const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
        const key = createPublicKey({ key: spki as never, format: 'der', type: 'spki' });
        assert(verify('sha256', data, { key, dsaEncoding: 'der' }, derSignature(raw)));
    }
});

/** A fake app with the four passkey doors: it checks what R16-43 checks, with node:crypto as the verifier. */
const passkeyApp = () => {
    const challenges = new Set<string>();
    const creds = new Map<string, { spki: Uint8Array; counter: number }>();
    const rpHash = createHash('sha256').update('localhost').digest('hex');
    const client = (r: Json) => JSON.parse(new TextDecoder().decode(fromB64url(r.response.clientDataJSON)));
    const server = serve(async (req) => {
        const path = new URL(req.url).pathname;
        const body = await req.json().catch(() => ({}));
        const fresh = () => {
            const c = b64url(crypto.getRandomValues(new Uint8Array(32)));
            challenges.add(c);
            return c;
        };
        if (path.endsWith('/register-options')) {
            if (req.headers.get('authorization') !== 'Bearer A1') return Response.json({}, { status: 401 });
            return Response.json({
                challenge: fresh(),
                rp: { id: 'localhost', name: 'notes' },
                user: { id: b64url(new TextEncoder().encode('a-1')), name: 'ann' },
            });
        }
        if (path.endsWith('/sign-in-options')) {
            return Response.json({ publicKey: { challenge: fresh(), rpId: 'localhost' } });
        }
        const data = client(body);
        const authData = fromB64url(body.response.authenticatorData);
        const okClient = challenges.delete(data.challenge) && data.origin === 'http://localhost';
        const okAuth = hex(authData.slice(0, 32)) === rpHash && (authData[32] & 0x05) === 0x05;
        const counter = new DataView(authData.buffer).getUint32(33);
        if (path.endsWith('/register')) {
            const att = fromB64url(body.response.attestationObject);
            const ok = okClient && okAuth && data.type === 'webauthn.create' && (authData[32] & 0x40) !== 0 &&
                hex(att).includes(hex(new TextEncoder().encode('none')));
            if (!ok) return Response.json({ details: { issues: [{ rule: 'passkey' }] } }, { status: 400 });
            creds.set(body.id, { spki: fromB64url(body.response.publicKey), counter });
            return Response.json({ ok: true });
        }
        const cred = creds.get(body.id);
        const signed = new Uint8Array([
            ...authData,
            ...createHash('sha256').update(fromB64url(body.response.clientDataJSON)).digest(),
        ]);
        const ok = okClient && okAuth && cred !== undefined && data.type === 'webauthn.get' && counter > cred.counter &&
            body.response.userHandle === b64url(new TextEncoder().encode('a-1')) &&
            verify('sha256', signed, {
                key: createPublicKey({ key: cred.spki as never, format: 'der', type: 'spki' }),
                dsaEncoding: 'der',
            }, fromB64url(body.response.signature));
        if (!ok) return Response.json({ details: { errorCode: 'SIGN_IN_FAILED' } }, { status: 401 });
        cred.counter = counter;
        return Response.json({ accessToken: 'swk-token' });
    });
    return { server, creds };
};

Deno.test('passkey: register, sign in, a replayed answer, a wrong origin, kept options signed later', async () => {
    const app = passkeyApp();
    try {
        const run = testRun(app.server.addr.port, { passkeyOrigin: 'http://localhost' });
        await runSteps(run, [
            {
                name: 'wrong-origin',
                passkey: { ceremony: 'register', origin: 'https://evil.example.test' },
                bearer: 'A1',
                expect: { status: 400, rule: 'passkey' },
            },
            { name: 'register', passkey: 'register', bearer: 'A1', expect: 200 },
            {
                name: 'sign-in',
                passkey: 'sign-in',
                'capture-passkey': 'S1',
                capture: { A2: 'accessToken' },
                expect: 200,
            },
            {
                name: 'replayed',
                passkey: { ceremony: 'sign-in', resend: 'S1' },
                expect: { status: 401, code: 'SIGN_IN_FAILED' },
            },
            { name: 'evil', passkey: { ceremony: 'sign-in', origin: 'https://evil.example.test' }, expect: 401 },
            { name: 'options', passkey: { ceremony: 'sign-in', 'options-only': true }, 'capture-passkey': 'S2' },
            { name: 'answer-later', passkey: { ceremony: 'sign-in', answer: 'S2' }, expect: 200 },
            { name: 'answer-again', passkey: { ceremony: 'sign-in', answer: 'S2' }, expect: 401 },
        ]);
        assertEquals(run.misses, []);
        assertEquals(run.captures.A2, 'swk-token');
        assertEquals(app.creds.size, 1, 'the refused registration is not held');
        assertEquals(run.authenticator.credentials.length, 1);
    } finally {
        await app.server.shutdown();
    }
});

Deno.test('passkey: the short and the map form, the options of an answer', () => {
    assertEquals(passkeyStep('sign-in'), {
        ceremony: 'sign-in',
        origin: null,
        resend: null,
        optionsOnly: false,
        answer: null,
    });
    assertEquals(passkeyStep({ ceremony: 'register', origin: 'https://x', 'options-only': true }).optionsOnly, true);
    assertThrows(() => passkeyStep('login'), Error, 'ceremony');
    assertEquals(passkeyOptions({ publicKey: { a: 1 } }), { a: 1 });
    assertEquals(passkeyOptions({ options: { a: 2 } }), { a: 2 });
    assertEquals(passkeyOptions({ a: 3 }), { a: 3 });
});

Deno.test('passkey: the registration answer carries a COSE ES256 key and attestation none', async () => {
    const auth = new Authenticator();
    const { json } = await auth.register(
        { challenge: 'Y2g', rp: { id: 'localhost' }, user: { id: 'dQ' } },
        'http://localhost',
    );
    const att = hex(fromB64url(json.response.attestationObject));
    // {fmt: "none", attStmt: {}, authData: <164 bytes>}
    assert(att.startsWith('a363666d74646e6f6e656761747453746d74a068617574684461746158a4'), att.slice(0, 80));
    const authData = fromB64url(json.response.authenticatorData);
    assertEquals(hex(authData.slice(0, 32)), '49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763');
    assertEquals(authData[32], 0x45);
    // aaguid zero, credential id length 32, then the COSE key {1: 2, 3: -7, -1: 1, -2: x, -3: y}
    assertEquals(hex(authData.slice(37, 53)), '0'.repeat(32));
    assertEquals(hex(authData.slice(53, 55)), '0020');
    assertEquals(hex(authData.slice(87, 97)), 'a50102032620012158' + '20');
    const data = JSON.parse(new TextDecoder().decode(fromB64url(json.response.clientDataJSON)));
    assertEquals(data, { type: 'webauthn.create', challenge: 'Y2g', origin: 'http://localhost', crossOrigin: false });
});

// ---- section 9: logout tokens, section 14: the runner's issuer ---------------------------------------

Deno.test('logout-token: defaults, a given field replaces one, null leaves it out, nonce and sid only when given', () => {
    const claims = logoutClaims({ sub: 'p-2', jti: 'j-1' }, 'http://c4issuer:9002', 'people-app', 1000);
    assertEquals(claims, {
        iss: 'http://c4issuer:9002',
        aud: 'people-app',
        iat: 1000,
        exp: 1120,
        events: { [BACKCHANNEL_EVENT]: {} },
        jti: 'j-1',
        sub: 'p-2',
    });
    const fresh = logoutClaims({}, 'i', 'c', 1000);
    assertMatch(fresh.jti, /^[0-9a-f-]{36}$/);
    assert(!('sub' in fresh) && !('nonce' in fresh) && !('sid' in fresh));
    const odd = logoutClaims(
        { sub: null, sid: 's-1', nonce: 'n-1', events: {}, aud: 'another-app', exp: 'now-600s', iat: null },
        'i',
        'c',
        1000,
    );
    assertEquals(odd.sid, 's-1');
    assertEquals(odd.nonce, 'n-1');
    assertEquals(odd.events, {});
    assertEquals(odd.aud, 'another-app');
    assertEquals(odd.exp, 400);
    assert(!('sub' in odd) && !('iat' in odd));
});

Deno.test('issuer: runner serves discovery and an ES256 key set that verifies the tokens it signs', async () => {
    const key = await issuerKey();
    const port = (() => {
        const l = Deno.listen({ hostname: '127.0.0.1', port: 0 });
        const p = (l.addr as Deno.NetAddr).port;
        l.close();
        return p;
    })();
    const dir = await Deno.makeTempDir();
    await Deno.writeTextFile(`${dir}/c4issuer.ts`, ISSUER_SOURCE);
    const child = new Deno.Command(Deno.execPath(), {
        args: [
            'run',
            '-A',
            `${dir}/c4issuer.ts`,
            JSON.stringify({ issuer: `http://127.0.0.1:${port}`, jwks: key.jwks }),
            String(port),
        ],
        stdout: 'null',
        stderr: 'null',
    }).spawn();
    try {
        let doc: Json = null;
        for (let i = 0; i < 50 && doc === null; i++) {
            doc = await fetch(`http://127.0.0.1:${port}/.well-known/openid-configuration`).then((r) => r.json()).catch(
                () => null,
            );
            if (doc === null) await new Promise((r) => setTimeout(r, 100));
        }
        assertEquals(doc, { issuer: `http://127.0.0.1:${port}`, jwks_uri: `http://127.0.0.1:${port}/jwks` });
        const jwks = await fetch(doc.jwks_uri).then((r) => r.json());
        assertEquals(jwks.keys.length, 1);
        assertEquals(jwks.keys[0].d, undefined, 'the key set holds the public half only');
        const token = await signEs256({ iss: ISSUER_URL, sub: 'p-1' }, key);
        const [h, p, s] = token.split('.');
        assertEquals(JSON.parse(new TextDecoder().decode(fromB64url(h))), {
            alg: 'ES256',
            typ: 'JWT',
            kid: jwks.keys[0].kid,
        });
        const pub = await crypto.subtle.importKey('jwk', jwks.keys[0], { name: 'ECDSA', namedCurve: 'P-256' }, false, [
            'verify',
        ]);
        assert(
            await crypto.subtle.verify(
                { name: 'ECDSA', hash: 'SHA-256' },
                pub,
                fromB64url(s),
                new TextEncoder().encode(`${h}.${p}`),
            ),
        );
    } finally {
        child.kill();
        await child.status;
        await Deno.remove(dir, { recursive: true });
    }
});

Deno.test('logout-token and issuer tokens: the step posts the form body, `as:` tokens carry iss and kid', async () => {
    const seen: Json[] = [];
    const server = serve(async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/auth/backchannel-logout') {
            assertEquals(req.headers.get('content-type'), 'application/x-www-form-urlencoded');
            const form = new URLSearchParams(await req.text());
            const claims = jwtPayload(form.get('logout_token'));
            seen.push(claims);
            if (claims.nonce !== undefined) {
                return Response.json({ details: { errorCode: 'LOGOUT_TOKEN_INVALID' } }, { status: 400 });
            }
            return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
        }
        return Response.json({ token: (req.headers.get('authorization') ?? '').slice('Bearer '.length) });
    });
    try {
        useScenario({ issuer: 'runner', tokens: { 'ann-old': { sub: 'p-1', roles: ['member'], iat: 'now-60s' } } });
        const run = testRun(server.addr.port, { issuer: await issuerKey(), logoutClientId: 'people-app' });
        await runSteps(run, [
            {
                name: 'logout',
                'logout-token': { sub: 'p-2', jti: 'j-1' },
                expect: { status: 200, headers: { 'Cache-Control': 'no-store' }, 'empty-body': true },
            },
            {
                name: 'nonce',
                'logout-token': { sub: 'p-2', jti: 'j-2', nonce: 'n-1' },
                expect: { status: 400, code: 'LOGOUT_TOKEN_INVALID' },
            },
            { name: 'token', get: 'echo', as: 'ann-old', capture: { TOK: 'token' }, expect: 200 },
        ]);
        assertEquals(run.misses, []);
        assertEquals(seen[0].aud, 'people-app');
        assertEquals(seen[0].iss, ISSUER_URL);
        assertEquals(seen[0].exp - seen[0].iat, 120);
        const claims = jwtPayload(run.captures.TOK);
        assertEquals([claims.iss, claims.sub, claims.aud], [ISSUER_URL, 'p-1', 'c4']);
        assert(Math.abs(claims.iat - (Math.floor(Date.now() / 1000) - 60)) <= 2);
        assertEquals(claims.exp - claims.iat, 3600);
    } finally {
        await server.shutdown();
    }
});

// ---- section 12: token times -------------------------------------------------------------------------

Deno.test('tokens: iat and exp as numbers, now plus or minus a span, or null; added only when absent', () => {
    assertEquals(claimTime('now', 1000), 1000);
    assertEquals(claimTime('now-60s', 1000), 940);
    assertEquals(claimTime('now+2m', 1000), 1120);
    assertEquals(claimTime('now - 1h', 10000), 6400);
    assertEquals(claimTime(5, 1000), 5);
    assertEquals(claimTime(null, 1000), null);
    assertThrows(() => claimTime('yesterday', 1000), Error, 'not a token time');
    assertEquals(withTimes({ sub: 'a' }, 1000), { sub: 'a', iat: 1000, exp: 4600 });
    assertEquals(withTimes({ iat: 'now-60s' }, 1000), { iat: 940, exp: 4540 });
    assertEquals(withTimes({ iat: null }, 1000), { exp: 4600 });
    assertEquals(withTimes({ exp: null, iat: 7 }, 1000), { iat: 7 });
    const tokens = {
        old: { sub: 'p-1', iat: 'now-60s' },
        none: { sub: 'p-3', iat: null },
        fixed: { sub: 'p-4', iat: 10, exp: 20 },
    };
    assertEquals(tokenClaims(tokens, 'old', 'people', 1000), { aud: 'people', sub: 'p-1', iat: 940, exp: 4540 });
    assertEquals(tokenClaims(tokens, 'none', 'people', 1000), { aud: 'people', sub: 'p-3', exp: 4600 });
    assertEquals(tokenClaims(tokens, 'fixed', 'people', 1000), { aud: 'people', sub: 'p-4', iat: 10, exp: 20 });
});

Deno.test('tokens: a token is signed when its step is sent, on the runner copy of the app clock', async () => {
    const server = serve((req) => Response.json({ token: (req.headers.get('authorization') ?? '').slice(7) }));
    try {
        useScenario({
            tokens: { mid: { sub: 'p-3', iat: 'now-5s' }, bare: { sub: 'p-3', iat: null } },
            steps: [{ repeat: 1 }],
        });
        const key = await tokenKey();
        const run = testRun(server.addr.port, { key: key.privateKey, clockAheadMs: 10_000 });
        await runSteps(run, [
            { name: 'mid', get: 'x', as: 'mid', capture: { M: 'token' } },
            { name: 'bare', get: 'x', as: 'bare', capture: { B: 'token' } },
        ]);
        const mid = jwtPayload(run.captures.M);
        assert(Math.abs(mid.iat - (Math.floor(Date.now() / 1000) + 5)) <= 2, `iat ${mid.iat}`);
        assertEquals('iat' in jwtPayload(run.captures.B), false);
    } finally {
        await server.shutdown();
    }
});

// ---- section 18: expectation keys -------------------------------------------------------------------

const answer = (over: Partial<Json> = {}) => ({
    status: 200,
    body: { items: [{ type: 'a', changes: [1, 2], caller: { subject: 'u', tenant: 't' } }, { type: 'b' }], total: 2 },
    headers: { 'ratelimit': '"x";r=1;t=30', 'cache-control': 'no-store' },
    raw: '{"same":1}',
    ...over,
});

Deno.test('expect: headers and no-headers, names without case, values byte for byte', () => {
    assertEquals(
        expectationMisses(
            { expect: { headers: { RateLimit: '"x";r=1;t=30', 'Cache-Control': 'no-store' } } },
            answer(),
        ),
        [],
    );
    assertEquals(expectationMisses({ expect: { headers: { RateLimit: '"x";r=0;t=30' } } }, answer()).length, 1);
    assertEquals(expectationMisses({ expect: { headers: { 'X-Frame-Options': 'DENY' } } }, answer()).length, 1);
    assertEquals(
        expectationMisses({ expect: { 'no-headers': ['X-Frame-Options', 'content-disposition'] } }, answer()),
        [],
    );
    assertEquals(expectationMisses({ expect: { 'no-headers': ['Cache-Control'] } }, answer()).length, 1);
});

Deno.test('expect: body is a subset (maps nested, lists exact), items entry by entry with the same count', () => {
    assertEquals(expectationMisses({ expect: { body: { total: 2 } } }, answer()), []);
    assertEquals(
        expectationMisses({ expect: { body: { items: [{ type: 'a' }] } } }, answer()).length,
        1,
        'lists exactly',
    );
    assertEquals(expectationMisses({ expect: { body: { details: { door: 'x' } } } }, answer()).length, 1);
    assertEquals(
        expectationMisses({ expect: { items: [{ type: 'a', caller: { subject: 'u' } }, { type: 'b' }] } }, answer()),
        [],
    );
    assertEquals(expectationMisses({ expect: { items: [{ type: 'a' }] } }, answer()).length, 1, 'as many entries');
    assertEquals(
        expectationMisses({ expect: { items: [{ type: 'b' }, { type: 'a' }] } }, answer()).length,
        1,
        'by position',
    );
    assertEquals(
        expectationMisses({ expect: { items: [{ changes: [1] }, {}] } }, answer()).length,
        1,
        'a list is exact',
    );
});

Deno.test('expect: claims, same-as, empty-body, exit and output-contains', () => {
    const token = `${b64url(new TextEncoder().encode('{"alg":"none"}'))}.${
        b64url(new TextEncoder().encode('{"amr":["pwd","mfa"],"acr":"x"}'))
    }.sig`;
    const signed = answer({ body: { accessToken: token } });
    assertEquals(
        expectationMisses({ expect: { claims: { accessToken: { amr: ['pwd', 'mfa'], acr: 'x' } } } }, signed),
        [],
    );
    assertEquals(expectationMisses({ expect: { claims: { accessToken: { amr: ['pwd'] } } } }, signed).length, 1);
    assertEquals(expectationMisses({ expect: { claims: { refreshToken: { amr: ['pwd'] } } } }, signed).length, 1);
    const earlier = (n: string) => (n === 'first' ? '{"same":1}' : n === 'other' ? '{"same":2}' : undefined);
    assertEquals(expectationMisses({ expect: { 'same-as': 'first' } }, answer(), true, earlier), []);
    assertEquals(expectationMisses({ expect: { 'same-as': 'other' } }, answer(), true, earlier).length, 1);
    assertEquals(expectationMisses({ expect: { 'same-as': 'nobody' } }, answer(), true, earlier).length, 1);
    assertEquals(expectationMisses({ expect: { 'empty-body': true } }, answer({ raw: '' })), []);
    assertEquals(expectationMisses({ expect: { 'empty-body': true } }, answer()).length, 1);
    const ops = {
        status: 200,
        body: { verb: 'rekey', left: {} },
        exit: 0,
        output: '{"verb":"rekey"}\nBAD_FORGET_LIST x',
    };
    assertEquals(
        expectationMisses({ expect: { exit: 0, verb: 'rekey', left: {}, 'output-contains': 'BAD_FORGET_LIST' } }, ops),
        [],
    );
    assertEquals(expectationMisses({ expect: { exit: 1 } }, ops).length, 1);
    assertEquals(expectationMisses({ expect: { 'output-contains': 'missing' } }, ops).length, 1);
    // On _dev/events the new keys are no event names.
    assertEquals(
        expectationMisses({ get: '_dev/events', expect: { headers: {}, body: [] } }, { status: 200, body: [] }),
        [],
    );
});

Deno.test('expect: rule alone reads an issue of any field; log-contains is case-insensitive', () => {
    const refused = { status: 400, body: { details: { issues: [{ path: ['data', 'x'], rule: 'passkey' }] } } };
    assertEquals(expectationMisses({ expect: { status: 400, rule: 'passkey' } }, refused), []);
    assertEquals(expectationMisses({ expect: { rule: 'code' } }, refused).length, 1);
    const logs = { status: 200, body: 'WARN scan failed, the brochure was stored' };
    assertEquals(expectationMisses({ dev: 'logs', 'log-contains': ['warn', 'Scan', 'brochure'] }, logs), []);
    assertEquals(expectationMisses({ dev: 'logs', 'log-contains': 'eicar' }, logs).length, 1);
});

// ---- section 19: captures ----------------------------------------------------------------------------

Deno.test('capture: dotted paths, list indexes, error answers; a waited-for row gives its field', () => {
    const body = { details: { challenge: 'c-1' }, recoveryCodes: ['r-0', 'r-1'], accessToken: 'a' };
    assertEquals(
        captureFields({}, {
            capture: { CH1: 'details.challenge', RC1: 'recoveryCodes.0', RC2: 'recoveryCodes.1', A: 'accessToken' },
        }, body),
        {
            CH1: 'c-1',
            RC1: 'r-0',
            RC2: 'r-1',
            A: 'a',
        },
    );
    assertEquals(pathValue(body, 'recoveryCodes.9'), undefined);
    assertEquals(pathValue(null, 'a.b'), undefined);
    const rows = { items: [{ id: 'com-1', logo: 'L1', brochure: 'P1' }, { id: 'com-2', brochure: 'P2' }] };
    const step = {
        get: 'listing/list-companies',
        poll: true,
        row_has: { id: 'com-2' },
        capture: 'TXT',
        capture_field: 'brochure',
    };
    assertEquals(capture({}, step, rows), { TXT: 'P2' });
    assertEquals(capture({}, { ...step, row_has: { id: 'com-1' }, capture: 'PDF' }, rows), { PDF: 'P1' });
    assertEquals(capture({}, { ...step, row_has: undefined, capture: 'ANY' }, rows), { ANY: 'P1' });
});

// ---- requests: headers, $NAME in paths and headers, full URLs, repeat, within, bodies ------------------

Deno.test('requests: $NAME in paths and headers, headers replace the runner own, full URLs, redirects kept', async () => {
    const other = serve((req) => Response.json({ other: new URL(req.url).pathname }));
    const server = serve(async (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/redirect') {
            return new Response(null, { status: 308, headers: { Location: 'https://localhost/x' } });
        }
        return Response.json({
            path: url.pathname,
            forwarded: req.headers.get('x-forwarded-for'),
            type: req.headers.get('content-type'),
            length: (await req.text()).length,
        });
    });
    try {
        useScenario({ steps: [{ repeat: 1 }] }, { expandBodies: true });
        const run = testRun(server.addr.port, { captures: { LOGO: 'file_1', IP: '203.0.113.7' } });
        await runSteps(run, [
            { name: 'path', get: 'files/$LOGO', expect: { body: { path: '/files/file_1' } } },
            { name: 'post-path', post: 'files/$LOGO/x', body: {}, expect: { body: { path: '/files/file_1/x' } } },
            {
                name: 'header',
                get: 'x',
                headers: { 'X-Forwarded-For': '$IP' },
                expect: { body: { forwarded: '203.0.113.7' } },
            },
            {
                name: 'own-type',
                post: 'x',
                headers: { 'content-type': 'text/plain' },
                body: 'a',
                expect: { body: { type: 'text/plain' } },
            },
            {
                name: 'full-url',
                get: `http://127.0.0.1:${other.addr.port}/elsewhere`,
                expect: { body: { other: '/elsewhere' } },
            },
            {
                name: 'redirect',
                get: 'redirect',
                expect: { status: 308, headers: { Location: 'https://localhost/x' } },
            },
            {
                name: 'long',
                post: 'x',
                body: { message: { repeat: 'x', times: 1000 } },
                expect: { body: { length: 1014 } },
            },
        ]);
        assertEquals(run.misses, []);
    } finally {
        await server.shutdown();
        await other.shutdown();
    }
});

Deno.test('repeat: sends the request n times and checks each answer; within: re-reads until the expectation holds', async () => {
    let count = 0;
    const from = Date.now();
    const server = serve((req) => {
        const path = new URL(req.url).pathname;
        if (path === '/health') return Response.json({ n: ++count }, { status: count <= 5 ? 200 : 429 });
        if (path === '/later') {
            return Response.json({ status: { uploads: Date.now() - from < 1500 ? 'degraded' : 'ok' } });
        }
        return Response.json({}, { status: 503 });
    });
    try {
        useScenario({ steps: [{ repeat: 1 }] });
        const run = testRun(server.addr.port);
        await runSteps(run, [{ name: 'five', get: 'health', repeat: 5, expect: 200 }]);
        assertEquals([count, run.misses], [5, []]);
        await runSteps(run, [{ name: 'two-more', get: 'health', repeat: 2, expect: 200 }]);
        assertEquals(count, 7);
        assertEquals(run.misses, ['two-more: status 429 instead of 200', 'two-more: status 429 instead of 200']);
        run.misses.length = 0;
        await runSteps(run, [{ name: 'healthy', get: 'later', within: '10s', expect: 200, absent: ['degraded'] }]);
        assertEquals(run.misses, []);
        const started = Date.now();
        await runSteps(run, [{ name: 'never', get: 'down', within: '2s', expect: 200 }]);
        assert(Date.now() - started >= 2000);
        assertEquals(run.misses, ['never: status 503 instead of 200']);
    } finally {
        await server.shutdown();
    }
    assertEquals(durationMs('30s'), 30_000);
    assertEquals(durationMs('2m'), 120_000);
    assertThrows(() => durationMs('soon'));
});

Deno.test('values: { repeat, times } anywhere in a body; the eicar file kind is the 68-byte test string', () => {
    assertEquals(expandValue({ id: 'i-9', message: { repeat: 'x', times: 3 }, list: [{ repeat: 'ab', times: 2 }] }), {
        id: 'i-9',
        message: 'xxx',
        list: ['abab'],
    });
    assertEquals(EICAR.length, 68);
    assertEquals(sha256Hex(EICAR), '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f');
    const [id, part] = multipartParts({ id: 'com-1', brochure: { file: 'readme.txt', kind: 'eicar' } });
    assertEquals(id, { name: 'id', text: '"com-1"' });
    assert('bytes' in part);
    assertEquals([part.filename, part.type, new TextDecoder().decode(part.bytes)], ['readme.txt', 'text/plain', EICAR]);
});

// ---- the 0.5 scenarios run their checkpoints once ----------------------------------------------------

Deno.test('scenarios: the 0.5 keys are found, the 0.4 ones keep the 0.4 runner; 0.5 keys run in order', async () => {
    const dir = new URL('../../esdm-extensions/conformance/scenarios/', import.meta.url).pathname;
    let publicCount = 0;
    for await (const entry of Deno.readDir(dir)) {
        if (!entry.name.endsWith('.yaml')) continue;
        publicCount++;
        assertEquals(usesV05Keys(parse(await Deno.readTextFile(dir + entry.name))), false, entry.name);
    }
    assertEquals(publicCount, 18);
    const extra = Deno.env.get('C4_EXTRA_DIR');
    if (extra !== undefined) {
        for (
            const n of [
                'rate-limits',
                'framing',
                'challenge',
                'key-ring',
                'forget-after-restore',
                'audit-log',
                'second-factor',
                'factor-claims',
                'passkeys',
                'account-lock',
                'early-token-end',
                'safe-downloads',
                'upload-scan',
                'production-setup',
            ]
        ) {
            assertEquals(usesV05Keys(parse(await Deno.readTextFile(`${extra}/scenarios/${n}.yaml`))), true, n);
        }
    }
    for (
        const key of [
            'boot',
            'ops',
            'snapshot',
            'restore',
            'service',
            'port-open',
            'store-open',
            'ops-service',
            'passkey',
            'logout-token',
            'challenge',
            'repeat',
            'within',
        ]
    ) {
        assert(isSequential({ [key]: 'x' }), key);
    }
    assert(!isSequential({ get: 'x' }));
});

Deno.test('exec: an advance-clock answer that fails adds nothing to the runner clock', async () => {
    const server = serve(() => Response.json({ error: 'no' }, { status: 400 }));
    try {
        const run: Run = testRun(server.addr.port);
        await exec(run, { name: 'x', dev: 'advance-clock', seconds: 30 });
        assertEquals(run.clockAheadMs, 0);
    } finally {
        await server.shutdown();
    }
});

// ---- the docker side, pure parts ---------------------------------------------------------------------

const TOC = `;
; Archive created at 2026-12-15
3401; 0 16390 TABLE DATA public personal_events owner
3402; 0 16391 TABLE DATA public secrets owner
3403; 0 16392 TABLE DATA public sign_in_accounts owner
3404; 0 16393 TABLE DATA public eventstore owner
3405; 0 16394 TABLE DATA public sessions owner
3406; 0 0 SEQUENCE SET public personal_events_seq_seq owner
3407; 0 0 SEQUENCE SET public eventstore_seq_seq owner
2601; 2606 16400 CONSTRAINT public personal_events personal_events_pkey owner
`;

Deno.test('restore: personal is the tables of 0003 and 0004, with their sequences, nothing else', () => {
    for (
        const t of [
            'personal_events',
            'personal_newest',
            'personal_lookup',
            'secrets',
            'forgotten',
            'sign_in_accounts',
            'sign_in_tokens',
            'sessions',
        ]
    ) {
        assert(isPersonalTable(t), t);
    }
    for (const t of ['eventstore', 'subscriptions', 'audit_index', 'token_not_before']) assert(!isPersonalTable(t), t);
    const { list, tables } = restoreList(TOC, isPersonalTable);
    assertEquals(tables, ['public.personal_events', 'public.secrets', 'public.sessions', 'public.sign_in_accounts']);
    assertEquals(list.trim().split('\n').map((l) => l.split(';')[0]), ['3401', '3402', '3403', '3405', '3406']);
});

Deno.test('boot: env on top of both roles, null removes, files mounted into the app folder, no restart when an exit is expected', () => {
    const base = {
        services: {
            api: { environment: { A: '1', B: '2' }, restart: 'unless-stopped' },
            worker: { environment: { A: '1' }, volumes: [{ type: 'volume', source: 'f', target: '/app/files' }] },
            eventstore: { environment: { X: '1' } },
        },
    };
    const out = bootCompose(base, { A: '9', B: null, C: '3' }, { 'auth.yaml': '/h/auth.yaml' }, true);
    assertEquals(out.services.api.environment, { A: '9', C: '3' });
    assertEquals(out.services.worker.environment, { A: '9', C: '3' });
    assertEquals(out.services.eventstore, base.services.eventstore);
    assertEquals(out.services.api.restart, 'no');
    assertEquals(out.services.worker.volumes[1], {
        type: 'bind',
        source: '/h/auth.yaml',
        target: '/app/auth.yaml',
        read_only: true,
    });
    assertEquals(bootCompose(base, {}, {}, false).services.api, base.services.api);
    assertEquals(logMisses('Boot failed: RATE_LIMIT_STORE is not memory', 'rate_limit_store', ['secret']), []);
    assertEquals(logMisses('key 0101', ['nope'], ['0101']).length, 2);
});

Deno.test('ops: arguments, the last JSON line, the owner credentials of the migrate service', () => {
    assertEquals(opsArgs('rekey'), ['rekey']);
    assertEquals(opsArgs(['forgotten-export', '/c4-ops/f.json']), ['forgotten-export', '/c4-ops/f.json']);
    assertEquals(lastJsonLine('starting\n{"verb":"rekey","left":{}}\n\n'), { verb: 'rekey', left: {} });
    assertEquals(lastJsonLine('{"a":1}\nnot json'), { a: 1 });
    assertEquals(lastJsonLine('nothing'), null);
    const file = {
        services: {
            migrate: {
                environment: {
                    POSTGRES_URL: 'postgres://owner:x@eventstore/app',
                    APP_DB_ROLE: 'app',
                    LOG_LEVEL: 'info',
                },
            },
        },
    };
    assertEquals(ownerEnvOf(file), { POSTGRES_URL: 'postgres://owner:x@eventstore/app', APP_DB_ROLE: 'app' });
    assertEquals(ownerEnvOf({ services: {} }), {});
});

const STACK = {
    services: {
        api: { image: 'p-app' },
        personal: { image: 'postgres:16-alpine' },
        eventstore: { image: 'thenativeweb/eventsourcingdb:1.3.0' },
        readstore: { image: 'mongo:7' },
        proxy: { image: 'caddy:2.10@sha256:abc' },
    },
};

Deno.test('port-open and store-open: store names mean the service and its container port', () => {
    assertEquals(portOf(STACK, 443), { port: 443, proto: 'tcp' });
    assertEquals(portOf(STACK, { port: 443, proto: 'udp' }), { port: 443, proto: 'udp' });
    assertEquals(portOf(STACK, 'api'), { port: 3100, proto: 'tcp' });
    assertEquals(portOf(STACK, 'postgres'), { port: 5432, proto: 'tcp' });
    assertEquals(portOf(STACK, 'mongo'), { port: 27017, proto: 'tcp' });
    assertEquals(portOf(STACK, 'eventstore'), { port: 3000, proto: 'tcp' });
    const pg = { services: { eventstore: { image: 'postgres:16-alpine' }, readstore: { image: 'mongo:7' } } };
    assertEquals(portOf(pg, 'eventstore'), { port: 5432, proto: 'tcp' });
    assertEquals(storeService(STACK, 'postgres'), { service: 'personal', kind: 'postgres' });
    assertThrows(() => storeService(STACK, 'redis'), Error, 'unknown store');
    assertEquals(storeProbe('postgres', 'personal', 'postgres:16-alpine').slice(-6), [
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-c',
        'select 1',
    ]);
    assert(storeProbe('mongo', 'readstore', 'mongo:7').join(' ').includes('listDatabases'));
    assert(storeProbe('esdb', 'eventstore', 'x').join(' ').includes('read-events'));
    assertEquals([openValue({ local: true, outward: true }), openValue({ local: false, outward: false })], [
        true,
        false,
    ]);
    assertEquals([openValue({ local: true, outward: false }), openValue({ local: true, outward: null })], [
        'mixed',
        true,
    ]);
});

Deno.test('port-open: a TCP connect and a QUIC probe that gets an answer', async () => {
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const port = (listener.addr as Deno.NetAddr).port;
    assertEquals(await tcpOpen('127.0.0.1', port), true);
    listener.close();
    assertEquals(await tcpOpen('127.0.0.1', port), false);
    const probe = quicProbe();
    assertEquals([probe.length, hex(probe.slice(0, 5))], [1200, 'c01a2a3a4a']);
    const udp = createSocket('udp4');
    await new Promise<void>((r) => udp.bind(0, '127.0.0.1', () => r()));
    udp.on('message', (msg, from) => {
        if (msg.length === 1200) udp.send(new Uint8Array([0x80, 0, 0, 0, 0]), from.port, from.address);
    });
    try {
        assertEquals(await udpOpen('127.0.0.1', udp.address().port), true);
    } finally {
        udp.close();
    }
    assertEquals(await udpOpen('127.0.0.1', port, 500), false);
});

Deno.test('compose prod: every required variable gets a throwaway value, APP_DOMAIN and the restic folder', () => {
    const text =
        'x: ${PG_PASSWORD:?set it}\ny: ${RESTIC_PASSWORD?}\nz: ${MONGO_PASSWORD:?}\nw: ${OPTIONAL:-a}\nv: ${PG_PASSWORD:?again}';
    assertEquals(requiredVars(text), ['MONGO_PASSWORD', 'PG_PASSWORD', 'RESTIC_PASSWORD']);
    const env = prodEnv(text, '/tmp/restic');
    assertEquals(Object.keys(env).sort(), [
        'APP_DOMAIN',
        'MONGO_PASSWORD',
        'PG_PASSWORD',
        'RESTIC_PASSWORD',
        'RESTIC_REPOSITORY',
    ]);
    assertMatch(env.PG_PASSWORD, /^[0-9a-f]{64}$/);
    assert(env.PG_PASSWORD !== env.MONGO_PASSWORD);
    assertEquals([env.APP_DOMAIN, env.RESTIC_REPOSITORY], ['localhost', '/tmp/restic']);
});

Deno.test('scanner: clamd on the app network, never published, its stream limit above the largest upload', () => {
    assert(clamdConf(10_000_000).includes('StreamMaxLength 11M'));
    assert(clamdConf(5_500_000).includes('StreamMaxLength 7M'));
    assert(clamdConf(0).includes('TCPSocket 3310'));
    const out = withClamd({ services: { api: {} } }, '/h/clamd.conf');
    assertMatch(out.services.clamd.image, /^clamav\/clamav@sha256:[0-9a-f]{64}$/);
    assertEquals(out.services.clamd.ports, undefined);
    assertEquals(out.services.clamd.volumes[0].target, '/etc/clamav/clamd.conf');
});

Deno.test('issuer: runner and ops: the issuer container, both roles in test mode, the ops folder in both roles', () => {
    const base = {
        services: {
            api: { environment: { A: '1' }, depends_on: { eventstore: { condition: 'service_healthy' } } },
            worker: { environment: {} },
        },
    };
    const out = withIssuer(base, '/h/c4issuer.ts', { keys: [] }, 18118);
    assertEquals(out.services.c4issuer.ports, ['127.0.0.1:18118:9002']);
    for (const role of ['api', 'worker']) {
        const env = out.services[role].environment;
        assertEquals([env.AUTH_ISSUER, env.AUTH_ISSUER_INSECURE, env.DEV_CONSOLE], [ISSUER_URL, 'true', 'true']);
        assertEquals(out.services[role].depends_on.c4issuer, { condition: 'service_started' });
    }
    assertEquals(out.services.api.depends_on.eventstore, { condition: 'service_healthy' });
    const ops = withOpsFolder(base, '/h/ops');
    assertEquals(ops.services.api.volumes, [{ type: 'bind', source: '/h/ops', target: '/c4-ops' }]);
    assertEquals(ops.services.worker.volumes, [{ type: 'bind', source: '/h/ops', target: '/c4-ops' }]);
});
