// The token rules, the claim mapping, the field checks of 0017 and the issued tokens, run in a generated app with
// its real packages (0004, 0011, 0017).

import { assert, assertEquals } from '@std/assert';
import { askApp } from './family.ts';
import { claims, hmacToken, noneToken, nowS, signer, v04App } from './v04DoorsKit.ts';

const actors = await v04App('v04-actors', 'nimbus-esdb');
const sites = await v04App('v04-field-types', 'nimbus-esdb');
const signIn = await v04App('v04-sign-in', 'nimbus-postgres');

// blueprint-test: R15-6.algorithm-rules
Deno.test('none, HS256 with an issuer and RS256 against an Ed25519 key are refused', async () => {
    const ed = await signer('EdDSA');
    const rsa = await signer('RS256');
    const secret = 'a shared secret of more than thirty-two bytes';
    const answer = await askApp(
        actors,
        `
import { importFixedKey, verifyJwt } from './src/shared/token.ts';
const ed = await importFixedKey(input.edPem);
const hmac = await importFixedKey(input.secret);
const opts = (issuer, allowHmac) => ({ audience: 'directory-test', issuer, allowHmac });
const run = (token, keys, o) => verifyJwt(token, async () => keys, o).then(() => 'passes', (e) => e.reason);
return [
    await run(input.none, [ed], opts(null, false)),
    await run(input.hs, [hmac], opts('https://id.example.org', false)),
    await run(input.rs, [ed], opts(null, false)),
    await run(input.ok, [ed], opts(null, false)),
    await run(input.hsKey, [hmac], opts(null, true)),
];`,
        {
            edPem: ed.publicPem,
            secret,
            none: noneToken(claims()),
            hs: await hmacToken(secret, claims({ iss: 'https://id.example.org' })),
            rs: await rsa.sign(claims()),
            ok: await ed.sign(claims()),
            hsKey: await hmacToken(secret, claims()),
        },
    );
    assertEquals(answer, [
        'the algorithm "none" is not accepted',
        'the algorithm "HS256" is not accepted',
        'no key of type RS256 for kid null',
        'passes',
        'passes',
    ]);
});

// blueprint-test: R15-7.clock-skew
Deno.test('exp 59 s ago passes, 61 s ago fails, no exp fails; nbf has the same skew', async () => {
    const ed = await signer('EdDSA');
    const now = nowS();
    const tokens = [
        await ed.sign(claims({ exp: now - 59 })),
        await ed.sign(claims({ exp: now - 61 })),
        await ed.sign(claims({ exp: undefined })),
        await ed.sign(claims({ nbf: now + 59 })),
        await ed.sign(claims({ nbf: now + 61 })),
    ];
    const answer = await askApp(
        actors,
        `
import { importFixedKey, verifyJwt } from './src/shared/token.ts';
const key = await importFixedKey(input.pem);
const out = [];
for (const token of input.tokens) {
    out.push(await verifyJwt(token, async () => [key], { audience: 'directory-test', issuer: null, allowHmac: false, nowS: input.now })
        .then(() => 'passes', (e) => e.reason));
}
return out;`,
        { pem: ed.publicPem, tokens, now },
    );
    assertEquals(answer, [
        'passes',
        'the token expired',
        'the token has no exp',
        'passes',
        'the token is not valid yet',
    ]);
});

// blueprint-test: R15-8.claim-mapping
Deno.test('claims follow dotted paths, roles are a string or a list, unknown roles are dropped', async () => {
    const cases = [
        {
            payload: { sub: 'u', org: { id: 't' }, realm_access: { roles: ['a', 'x'] } },
            claims: ['sub', 'org.id', 'realm_access.roles'],
        },
        { payload: { sub: 'u', tenant: 't', roles: 'a b' }, claims: ['sub', 'tenant', 'roles'] },
        { payload: { sub: 'u', roles: 'a,b,x' }, claims: ['sub', 'tenant', 'roles'] },
        { payload: { sub: 'u', roles: { a: true } }, claims: ['sub', 'tenant', 'roles'] },
        { payload: { sub: 'u', roles: ['a', 1] }, claims: ['sub', 'tenant', 'roles'] },
        { payload: { sub: 7, tenant: 3 }, claims: ['sub', 'tenant', 'roles'] },
    ];
    const answer = await askApp(
        actors,
        `
import { mapClaims } from './src/shared/token.ts';
return input.map(({ payload, claims: [subject, tenant, actors] }) => mapClaims(payload, { subject, tenant, actors }, ['a', 'b']));`,
        cases,
    );
    assertEquals(answer, [
        { subject: 'u', tenant: 't', actors: ['a'] },
        { subject: 'u', tenant: 't', actors: ['a', 'b'] },
        { subject: 'u', tenant: null, actors: ['a', 'b'] },
        { subject: 'u', tenant: null, actors: [] },
        { subject: 'u', tenant: null, actors: [] },
        { subject: '7', tenant: '3', actors: [] },
    ]);
});

// blueprint-test: R15-21.password-length
Deno.test('passwords of 9 and 129 code points are refused, 10 and 128 taken, NFC first', async () => {
    const decomposed = 'é'.repeat(5);
    const answer = await askApp(
        signIn,
        `
import { passwordIssue } from './src/shared/signIn.ts';
return input.map((p) => passwordIssue(p, ['newPassword']));`,
        [
            'x'.repeat(9),
            'x'.repeat(10),
            '\u{1F600}'.repeat(128),
            'x'.repeat(129),
            decomposed,
            decomposed + 'abcde',
        ],
    );
    assertEquals(answer, [
        { path: ['newPassword'], rule: 'minLength', limit: 10 },
        null,
        null,
        { path: ['newPassword'], rule: 'maxLength', limit: 128 },
        { path: ['newPassword'], rule: 'minLength', limit: 10 },
        null,
    ]);
});

// blueprint-test: R15-24.access-token-claims
Deno.test('an issued access token holds exactly the claims of R15-24 and verifies with the served key', async () => {
    const own = await signer('EdDSA');
    const answer = await askApp(
        signIn,
        `
import { prepareAuth, keySource } from './src/shared/gate.ts';
import { accessToken } from './src/shared/signIn.ts';
import { importJwk, verifyJwt, decodeJwt } from './src/shared/token.ts';
import { signInRouter } from './src/shared/signIn.ts';
await prepareAuth({ actors: ['writer'], actingAs: [] });
const { token, seconds } = await accessToken({ account: 'acc-1', hash: '', tenant: null, actors: ['writer'], confirmed: false }, 'fam-1');
const jwks = await (await signInRouter().request('/.well-known/jwks.json')).json();
const served = await importJwk(jwks.keys[0]);
const payload = await verifyJwt(token, async () => [served], { audience: 'notes', issuer: null, allowHmac: false });
const { header } = decodeJwt(token);
return { seconds, header, keys: Object.keys(payload).sort(), payload, kid: jwks.keys[0].kid };`,
        null,
        {
            AUTH_PRIVATE_KEY: own.privatePem,
            APP_BASE_URL: 'https://notes.example.org',
        },
    );
    assertEquals(answer.seconds, 900);
    assertEquals(answer.header, { alg: 'EdDSA', typ: 'JWT', kid: answer.kid });
    assertEquals(
        answer.keys,
        ['actors', 'aud', 'exp', 'iat', 'iss', 'jti', 'sub', 'tenant'].map((k) => k === 'actors' ? 'roles' : k).sort(),
    );
    assertEquals([answer.payload.sub, answer.payload.tenant, answer.payload.roles], ['acc-1', null, ['writer']]);
    assertEquals([answer.payload.aud, answer.payload.iss], ['notes', 'https://notes.example.org']);
    assertEquals(answer.payload.exp - answer.payload.iat, 900);
    assert(String(answer.payload.jti).startsWith('fam-1.'));
});

const siteIssues = (bodies: unknown[]) =>
    askApp(
        sites,
        `
import { Hono } from 'hono';
import { toHttp } from './src/shared/errors.ts';
import router from './src/write/registry/site/shell/http.ts';
const web = new Hono();
web.onError((error, c) => c.json(toHttp(error).body, toHttp(error).status as 400));
web.route('/', router);
const out = [];
// The door takes a file (logo), so its body is multipart: one JSON value per field.
for (const body of input) {
    const form = new FormData();
    for (const [name, value] of Object.entries(body)) form.append(name, JSON.stringify(value));
    const r = await web.request('/register-site', { method: 'POST', body: form });
    out.push([r.status, (await r.json()).details]);
}
return out;`,
        bodies,
    );

// blueprint-test: R15-39.issue-order
Deno.test('the field issues come in schema order, one per field, with rule and limit', async () => {
    const answer = await siteIssues([
        {
            id: 's1',
            where: { lat: 91, lng: 0 },
            tier: 'bronze',
            stars: 7,
            seats: 600,
            zip: '123',
            title: 'one\ntwo',
            price: 1.234,
            slot: 90,
            tags: ['cnc', 'cnc'],
            founded: '2999-01-01',
        },
        { id: 's2', title: 'x'.repeat(81), seats: 0, contact: 'no-at-sign', web: 'ftp://example.org' },
        { id: 's3' },
    ]);
    assertEquals(answer[0], [400, {
        errorCode: 'INVALID_INPUT',
        issues: [
            { path: ['data', 'title'], rule: 'text' },
            {
                path: ['data', 'zip'],
                rule: 'pattern',
                limit: '^[0-9]{5}$',
                type: 'postal-code-de',
                message: 'Five digits, e.g. 12345',
            },
            { path: ['data', 'seats'], rule: 'check' },
            { path: ['data', 'price'], rule: 'decimals', limit: 2 },
            { path: ['data', 'stars'], rule: 'max', limit: 5 },
            { path: ['data', 'founded'], rule: 'maximum', limit: 'today' },
            { path: ['data', 'slot'], rule: 'precision', limit: 'minute' },
            { path: ['data', 'tier'], rule: 'options' },
            { path: ['data', 'tags'], rule: 'uniqueItems' },
            { path: ['data', 'where'], rule: 'location' },
        ],
    }]);
    assertEquals(answer[1][1].issues, [
        { path: ['data', 'title'], rule: 'maxLength', limit: 80 },
        { path: ['data', 'contact'], rule: 'email' },
        { path: ['data', 'web'], rule: 'url', limit: ['https', 'http'] },
        { path: ['data', 'seats'], rule: 'minimum', limit: 1 },
    ]);
    assertEquals(answer[2][1].issues, [{ path: ['data', 'title'], rule: 'required' }]);
});

// blueprint-test: R15-46.normalised-values
Deno.test('phone to E.164 with the field region, e-mail with a lower-case domain, datetime in UTC', async () => {
    const answer = await askApp(
        sites,
        `
import { checkTyped } from './src/shared/fields.ts';
const t = (base, options = {}) => ({ base, named: null, message: null, options, checks: [] });
return [
    checkTyped(t('phone', { region: 'DE' }), '05552 / 12 34 5'),
    checkTyped(t('phone', { region: 'DE' }), '+44 20 7946 0958'),
    checkTyped(t('phone', { region: 'DE' }), '12'),
    checkTyped(t('email'), 'Ada.Lovelace@Example.ORG'),
    checkTyped(t('datetime'), '2026-12-13T10:15:30.5+01:00'),
    checkTyped(t('datetime', { precision: 'minute' }), '2026-12-13T10:15:30+01:00'),
    checkTyped(t('datetime'), '2026-12-13T10:15:30'),
];`,
    );
    assertEquals(answer, [
        { failure: null, value: '+49555212345' },
        { failure: null, value: '+442079460958' },
        { failure: { rule: 'phone' }, value: '12' },
        { failure: null, value: 'Ada.Lovelace@example.org' },
        { failure: null, value: '2026-12-13T09:15:30.000Z' },
        { failure: null, value: '2026-12-13T09:15:00.000Z' },
        { failure: { rule: 'datetime' }, value: '2026-12-13T10:15:30' },
    ]);
});

// blueprint-test: R15-45.pattern-guard
Deno.test('a pattern that is not linear is refused at generate time; a linear one runs under the limit', async () => {
    const { gateFindings } = await import('../src/model/gates.ts');
    const { loadDirectory } = await import('../src/model/documentLoader.ts');
    const { createModel } = await import('../src/model/modelFactory.ts');
    const dir = await Deno.makeTempDir({ prefix: 'esdm-pattern-' });
    try {
        const model = await Deno.readTextFile(
            new URL('../examples/v04-field-types/model/sites.esdm.yaml', import.meta.url),
        );
        const types = await Deno.readTextFile(
            new URL('../examples/v04-field-types/model/sites.fieldtypes.yaml', import.meta.url),
        );
        await Deno.writeTextFile(`${dir}/sites.esdm.yaml`, model);
        await Deno.writeTextFile(`${dir}/sites.fieldtypes.yaml`, types.replace('"^[0-9]{5}$"', '"(a+)+$"'));
        const errors = gateFindings(createModel(await loadDirectory(dir))).errors;
        assert(errors.some((e) => e.includes('0017-E6') && e.includes('not linear')), errors.join('\n'));
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
    const answer = await askApp(
        sites,
        `
import { checkTyped } from './src/shared/fields.ts';
const spec = { base: 'text', named: null, message: null, options: { maxLength: 1000, pattern: '^[0-9]{5}$' }, checks: [] };
const started = performance.now();
const results = [checkTyped(spec, '5'.repeat(999) + 'x').failure, checkTyped(spec, '12345').failure];
return { results, ms: performance.now() - started };`,
    );
    assertEquals(answer.results, [{ rule: 'pattern', limit: '^[0-9]{5}$' }, null]);
    assert(answer.ms < 50, `${answer.ms} ms`);
});

// blueprint-test: R15-56.named-types
Deno.test('a model field of a named type takes the stricter option, and its issue carries type and message', async () => {
    const answer = await siteIssues([{ id: 's1', title: 'ok', zip: '5850' }, { id: 's2', title: 'ok', zip: '12345' }]);
    assertEquals(answer[0][1].issues, [{
        path: ['data', 'zip'],
        rule: 'pattern',
        limit: '^[0-9]{5}$',
        type: 'postal-code-de',
        message: 'Five digits, e.g. 12345',
    }]);
    // The second body passes the field check and goes on to the router, which no test store answers here.
    assert(answer[1][0] !== 400 || !JSON.stringify(answer[1][1]).includes('zip'), JSON.stringify(answer[1]));
});
