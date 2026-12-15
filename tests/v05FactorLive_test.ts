// The second factor and the lock doors in a running app on real stores, both targets (R16-35 to R16-45): TOTP,
// the two-step sign-in, recovery codes, `amr`, the factor gate and the account lock.

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import postgres from 'postgres';
import { totpCode, totpStep, unbase32 } from '../src/adapter/nimbus/runtime/factor.ts';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import {
    type Answer,
    bearer,
    call,
    claims,
    deliveryServer,
    postJson,
    replaceWith,
    serve,
    signer,
} from './v04DoorsKit.ts';
import { directoryApp, notesApp } from './v05FactorKit.ts';

const own = await signer('EdDSA');
const KEY = '07'.repeat(32);
const HEADER = 'Bearer error="insufficient_user_authentication", error_description="A second factor is required"';
const TARGETS: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'];

const FORGET = `---
apiVersion: schema.esdm.io/core/v1
kind: event
name: forgotten
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: forget-account
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/forget: "true"
    esdm-extensions.io/actors: writer
    esdm-extensions.io/access: state.id = caller.subject
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
publishes: [forgotten]
`;

/** One test per target on its own stores; the EventSourcingDB target gets a PostgreSQL of its own for PG_URL. */
const both = (name: string, app: (t: TargetName) => Promise<Map<string, string>>, test: (a: App) => Promise<void>) => {
    for (const target of TARGETS) {
        Deno.test(`${target}: ${name}`, async () => {
            const files = await app(target);
            const pg: Record<string, string> = target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {};
            const env = {
                AUTH_PRIVATE_KEY: own.privatePem,
                AUTH_PUBLIC_KEY: own.publicPem,
                DEV_CONSOLE: 'true',
                SECRETS_KEY: KEY,
                ...pg,
            };
            await withApp(target, { files: replaceWith(files), env }, test);
        });
    }
};

/** The doors of a running notes app, its clock offset, and a TOTP code at the app's clock. */
const notes = async (app: App, test: (d: Awaited<ReturnType<typeof doorsOf>>) => Promise<void>) => {
    const delivery = deliveryServer();
    const api = await serve(app, { SIGN_IN_DELIVERY_URL: delivery.url });
    try {
        await test(doorsOf(api.url, delivery, api.output));
    } catch (error) {
        throw new Error(`${(error as Error).message}\n--- app output ---\n${api.output().slice(-4000)}`);
    } finally {
        await api.stop();
        await delivery.close();
    }
};

const doorsOf = (url: string, delivery: ReturnType<typeof deliveryServer>, output: () => string) => {
    let ahead = 0;
    const post = (path: string, body: unknown, token?: string) =>
        postJson(url + path, body, token === undefined ? {} : bearer(token));
    const d = {
        url,
        output,
        post,
        register: async (id: string, email: string, team = 't-1', password = 'long enough 1') => {
            assertEquals((await post('/accounts/register', { id, email, password, team })).status, 200);
        },
        confirm: async (account: string) => {
            const deadline = Date.now() + 10_000;
            for (;;) {
                const found = delivery.got.find((g) => g.account === account && g.purpose === 'confirm');
                if (found !== undefined) {
                    assertEquals((await post('/auth/confirm', { token: found.token })).status, 200);
                    return;
                }
                if (Date.now() > deadline) throw new Error('no confirm token');
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        },
        signIn: (name: string, password = 'long enough 1') => post('/auth/sign-in', { name, password }),
        advance: async (seconds: number) => {
            assertEquals((await post('/_dev/advance-clock', { seconds })).status, 200);
            ahead += seconds * 1000;
        },
        code: async (uri: string, stepsAhead = 0) =>
            await totpCode(
                unbase32(new URL(uri).searchParams.get('secret')!)!,
                totpStep(Date.now() + ahead) + stepsAhead,
            ),
    };
    return d;
};

const amrOf = (token: string): unknown =>
    JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))['amr'];

const sqlOf = (app: App) => postgres(app.env.PG_URL ?? app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });

const expectCode = (answer: Answer, status: number, code: string) =>
    assertEquals([answer.status, answer.body?.details?.errorCode], [status, code], answer.text);

// blueprint-test: R16-35.factor-required
// blueprint-test: R16-37.totp-enroll
// blueprint-test: R16-37.confirm-ends-other-sessions
// blueprint-test: R16-39.two-step-sign-in
// blueprint-test: R16-41.amr-kept-on-refresh
// blueprint-test: R16-42.enrollment-needs-mfa
both('TOTP enrollment, the two-step sign-in and the factor door with own tokens', notesApp, async (app) => {
    await notes(app, async (d) => {
        await d.register('a-1', 'ann@example.test');
        await d.confirm('a-1');
        const first = await d.signIn('ann@example.test');
        assertEquals(amrOf(first.body.accessToken), ['pwd']);
        const A1 = first.body.accessToken;
        const other = (await d.signIn('ann@example.test')).body.refreshToken;
        assertEquals((await d.post('/notebook/write-note', { id: 'n-1', owner: 'a-1', text: 'hi' }, A1)).status, 200);

        const needs = await d.post('/notebook/delete-note', { id: 'n-1' }, A1);
        expectCode(needs, 401, 'FACTOR_REQUIRED');
        assertEquals([needs.headers.get('WWW-Authenticate'), needs.body.details.door], [HEADER, 'delete-note']);

        expectCode(await d.post('/auth/factor/totp/confirm', { code: '123456' }, A1), 409, 'FACTOR_OFF');
        expectCode(await d.post('/auth/factor/totp/remove', { code: '123456' }, A1), 409, 'FACTOR_OFF');
        const start = await d.post('/auth/factor/totp/start', undefined, A1);
        assertEquals(start.status, 200, start.text);
        const uri: string = start.body.uri;
        assert(
            /^otpauth:\/\/totp\/notes:ann%40example\.test\?secret=[A-Z2-7]{32}&issuer=notes&algorithm=SHA1&digits=6&period=30$/
                .test(uri),
            uri,
        );
        const wrong = await d.post('/auth/factor/totp/confirm', { code: '000000' }, A1);
        assertEquals([wrong.status, wrong.body.details.issues], [400, [{ path: ['code'], rule: 'code' }]]);
        const confirmed = await d.post('/auth/factor/totp/confirm', { code: await d.code(uri) }, A1);
        assertEquals(confirmed.status, 200, confirmed.text);
        assertEquals(confirmed.body.recoveryCodes.length, 10);
        // The other device's family ended; the confirming one lives.
        assertEquals((await d.post('/auth/refresh', { refreshToken: other })).status, 401);
        assertEquals((await call(d.url + '/notebook/my-notes', { headers: bearer(A1) })).status, 200);

        // With a factor on the account, a token without mfa enrolls nothing; the factor check comes before 409.
        const renew = await d.post('/auth/factor/recovery/renew', { code: '123456' }, A1);
        expectCode(renew, 401, 'FACTOR_REQUIRED');
        assertEquals(renew.headers.get('WWW-Authenticate'), HEADER);
        expectCode(await d.post('/auth/factor/totp/start', undefined, A1), 401, 'FACTOR_REQUIRED');

        await d.advance(30);
        const step1 = await d.signIn('ann@example.test');
        expectCode(step1, 401, 'FACTOR_REQUIRED');
        assertEquals(step1.body.details.methods, ['totp', 'recovery']);
        assertEquals(step1.body.details.challenge.length, 43);
        const done = await d.post('/auth/sign-in/factor', {
            challenge: step1.body.details.challenge,
            code: await d.code(uri),
        });
        assertEquals(done.status, 200, done.text);
        assertEquals(amrOf(done.body.accessToken), ['pwd', 'otp', 'mfa']);
        assertEquals((await d.post('/notebook/delete-note', { id: 'n-1' }, done.body.accessToken)).status, 200);
        const refreshed = await d.post('/auth/refresh', { refreshToken: done.body.refreshToken });
        assertEquals(amrOf(refreshed.body.accessToken), ['pwd', 'otp', 'mfa']);
        expectCode(await d.post('/auth/factor/totp/start', undefined, done.body.accessToken), 409, 'FACTOR_ON');

        // A wrong code ends the challenge: the right code on it fails too.
        const step2 = (await d.signIn('ann@example.test')).body.details.challenge;
        expectCode(await d.post('/auth/sign-in/factor', { challenge: step2, code: '000000' }), 401, 'SIGN_IN_FAILED');
        await d.advance(30);
        expectCode(
            await d.post('/auth/sign-in/factor', { challenge: step2, code: await d.code(uri) }),
            401,
            'SIGN_IN_FAILED',
        );

        // Remove with a current code ends the other families; then a password alone signs in.
        const step3 = (await d.signIn('ann@example.test')).body.details.challenge;
        const A3 = (await d.post('/auth/sign-in/factor', { challenge: step3, code: await d.code(uri) })).body;
        const otherRefresh =
            (await d.post('/auth/refresh', { refreshToken: refreshed.body.refreshToken })).body.refreshToken;
        await d.advance(30);
        assertEquals(
            (await d.post('/auth/factor/totp/remove', { code: await d.code(uri) }, A3.accessToken)).status,
            200,
        );
        assertEquals((await d.post('/auth/refresh', { refreshToken: otherRefresh })).status, 401);
        const alone = await d.signIn('ann@example.test');
        assertEquals([alone.status, amrOf(alone.body.accessToken)], [200, ['pwd']]);

        const sql = sqlOf(app);
        try {
            const [row] = await sql`SELECT totp_step FROM sign_in_accounts WHERE account = 'a-1'`;
            assertEquals(row.totp_step, null);
            assertEquals((await sql`SELECT key FROM secrets WHERE key LIKE 'account/a-1/totp%'`).length, 0);
            const amr = await sql`SELECT DISTINCT amr FROM sessions WHERE account = 'a-1' AND amr IS NOT NULL`;
            assertEquals(amr.map((r) => JSON.stringify(r.amr)).sort(), ['["pwd","otp","mfa"]', '["pwd"]']);
        } finally {
            await sql.end();
        }
        // No factor door wrote an event, and no code or secret reached the log.
        const events = (await call(d.url + '/_dev/events')).body as { event: string }[];
        assertEquals(events.map((e) => e.event.split('.').pop()).sort(), ['deleted', 'registered', 'written']);
        for (const secret of [new URL(uri).searchParams.get('secret')!, confirmed.body.recoveryCodes[0], step2]) {
            assert(!d.output().includes(secret));
        }
    });
});

// blueprint-test: R16-38.code-once
// blueprint-test: R16-40.recovery-codes
both(
    'a code passes once, also in parallel; a recovery code signs in once; a renewed set voids the old',
    notesApp,
    async (app) => {
        await notes(app, async (d) => {
            await d.register('a-1', 'ann@example.test');
            const A1 = (await d.signIn('ann@example.test')).body.accessToken;
            const uri = (await d.post('/auth/factor/totp/start', undefined, A1)).body.uri;
            const codes: string[] = (await d.post('/auth/factor/totp/confirm', { code: await d.code(uri) }, A1)).body
                .recoveryCodes;
            assert(codes.every((code) => /^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/.test(code)));
            // The confirming code's step is taken: the same code does not sign in.
            const ch0 = (await d.signIn('ann@example.test')).body.details.challenge;
            expectCode(
                await d.post('/auth/sign-in/factor', { challenge: ch0, code: await d.code(uri) }),
                401,
                'SIGN_IN_FAILED',
            );
            await d.advance(30);
            const [ch1, ch2] = [
                (await d.signIn('ann@example.test')).body.details.challenge,
                (await d.signIn('ann@example.test')).body.details.challenge,
            ];
            const code = await d.code(uri);
            const parallel = await Promise.all(
                [ch1, ch2].map((challenge) => d.post('/auth/sign-in/factor', { challenge, code })),
            );
            assertEquals(parallel.map((a) => a.status).sort(), [200, 401]);

            const ch3 = (await d.signIn('ann@example.test')).body.details.challenge;
            const byCode = await d.post('/auth/sign-in/factor', {
                challenge: ch3,
                recoveryCode: codes[0].toUpperCase().replaceAll('-', ' '),
            });
            assertEquals([byCode.status, amrOf(byCode.body.accessToken)], [200, ['pwd', 'mfa']], byCode.text);
            const ch4 = (await d.signIn('ann@example.test')).body.details.challenge;
            expectCode(
                await d.post('/auth/sign-in/factor', { challenge: ch4, recoveryCode: codes[0] }),
                401,
                'SIGN_IN_FAILED',
            );

            await d.advance(30);
            const renewed = await d.post(
                '/auth/factor/recovery/renew',
                { code: await d.code(uri) },
                byCode.body.accessToken,
            );
            assertEquals(renewed.status, 200, renewed.text);
            const ch5 = (await d.signIn('ann@example.test')).body.details.challenge;
            expectCode(
                await d.post('/auth/sign-in/factor', { challenge: ch5, recoveryCode: codes[1] }),
                401,
                'SIGN_IN_FAILED',
            );
            const ch6 = (await d.signIn('ann@example.test')).body.details.challenge;
            const fresh = await d.post('/auth/sign-in/factor', {
                challenge: ch6,
                recoveryCode: renewed.body.recoveryCodes[0],
            });
            assertEquals(fresh.status, 200, fresh.text);
            const sql = sqlOf(app);
            try {
                const [{ n }] = await sql`
                SELECT count(*)::int AS n FROM sign_in_tokens WHERE account = 'a-1' AND purpose = 'recovery'`;
                assertEquals(n, 10);
                const [{ expires }] = await sql`
                SELECT bool_and(expires_at = 'infinity') AS expires FROM sign_in_tokens WHERE purpose = 'recovery'`;
                assert(expires);
            } finally {
                await sql.end();
            }
        });
    },
);

both(
    'wrong codes count per name: confirm, remove and the factor step; five slow the sign-in down',
    notesApp,
    async (app) => {
        await notes(app, async (d) => {
            await d.register('a-1', 'ann@example.test');
            const A1 = (await d.signIn('ann@example.test')).body.accessToken;
            const uri = (await d.post('/auth/factor/totp/start', undefined, A1)).body.uri;
            expectCode(await d.post('/auth/factor/totp/confirm', { code: '000000' }, A1), 400, 'INVALID_INPUT');
            await d.post('/auth/factor/totp/confirm', { code: await d.code(uri) }, A1);
            expectCode(await d.post('/auth/factor/totp/remove', { code: '000000' }, A1), 400, 'INVALID_INPUT');
            for (let i = 0; i < 3; i++) {
                const challenge = (await d.signIn('ann@example.test')).body.details.challenge;
                assert(challenge !== undefined, 'the right password is no failure');
                expectCode(await d.post('/auth/sign-in/factor', { challenge, code: '000000' }), 401, 'SIGN_IN_FAILED');
            }
            const slowed = await d.signIn('ann@example.test');
            assertEquals([slowed.status, slowed.headers.get('Retry-After') !== null], [429, true]);
            // An unknown challenge counts under the address only, and answers as a used one.
            const unknown = await d.post('/auth/sign-in/factor', { challenge: 'A'.repeat(43), code: '000000' });
            assertNotEquals(unknown.status, 200);
        });
    },
);

// blueprint-test: R16-44.forget-factor-data
both(
    'forget deletes the TOTP secrets, the step and the factor and recovery tokens',
    (t) =>
        notesApp(t, [{
            file: 'model/notes.esdm.yaml',
            from: '---\napiVersion: schema.esdm.io/core/v1\nkind: bounded-context\nname: notebook\n',
            to: FORGET + '---\napiVersion: schema.esdm.io/core/v1\nkind: bounded-context\nname: notebook\n',
        }]),
    async (app) => {
        await notes(app, async (d) => {
            await d.register('a-1', 'ann@example.test');
            const A1 = (await d.signIn('ann@example.test')).body.accessToken;
            const uri = (await d.post('/auth/factor/totp/start', undefined, A1)).body.uri;
            assertEquals((await d.post('/auth/factor/totp/confirm', { code: await d.code(uri) }, A1)).status, 200);
            await d.advance(30);
            assertEquals((await d.post('/auth/factor/totp/start', undefined, A1)).status, 401);
            const challenge = (await d.signIn('ann@example.test')).body.details.challenge;
            const mfa = (await d.post('/auth/sign-in/factor', { challenge, code: await d.code(uri) })).body.accessToken;
            const sql = sqlOf(app);
            try {
                const left = async () =>
                    (await sql`
                        SELECT (SELECT count(*) FROM secrets WHERE split_part(key, '/', 2) = 'a-1')::int AS secrets,
                               (SELECT count(*) FROM sign_in_tokens WHERE account = 'a-1')::int AS tokens,
                               (SELECT count(*) FROM sign_in_accounts WHERE account = 'a-1' AND totp_step IS NOT NULL)::int AS step`)[
                        0
                    ];
                const before = await left();
                assert(before.secrets >= 2 && before.tokens >= 11 && before.step === 1, JSON.stringify(before));
                const forgot = await d.post('/accounts/forget-account', { id: 'a-1' }, mfa);
                assertEquals(forgot.status, 200, forgot.text);
                assertEquals({ ...(await left()) }, { secrets: 0, tokens: 0, step: 0 });
            } finally {
                await sql.end();
            }
        });
    },
);

// blueprint-test: R16-45.lock-door
both(
    'lock-account ends a live token and refuses sign-in; unlock restores it; another team is 403',
    notesApp,
    async (app) => {
        await notes(app, async (d) => {
            await d.register('a-1', 'ann@example.test', 't-1', 'long enough 1');
            await d.register('a-2', 'bo@example.test', 't-1', 'long enough 2');
            await d.register('a-3', 'cy@example.test', 't-2', 'long enough 3');
            const ANN = (await d.signIn('ann@example.test')).body.accessToken;
            const bo = (await d.signIn('bo@example.test', 'long enough 2')).body;
            const CY = (await d.signIn('cy@example.test', 'long enough 3')).body.accessToken;
            const reads = (token: string) => call(d.url + '/notebook/my-notes', { headers: bearer(token) });
            assertEquals((await reads(bo.accessToken)).status, 200);
            const foreign = await d.post('/access/lock-account', { account: 'a-2', reason: 'not mine' }, CY);
            expectCode(foreign, 403, 'ACCESS_DENIED');
            assertEquals(foreign.body.details.door, 'lock-account');
            const unknown = await d.post('/access/lock-account', { account: 'a-404', reason: 'not mine' }, CY);
            assertEquals(unknown.text, foreign.text);
            const empty = await d.post('/access/lock-account', { account: 'a-2', reason: '' }, ANN);
            assertEquals([empty.status, empty.body.details.issues], [400, [{
                path: ['data', 'reason'],
                rule: 'minLength',
                limit: 1,
            }]]);
            assertEquals((await d.post('/access/lock-account', { account: 'a-2', reason: 'x' })).status, 401);

            assertEquals(
                (await d.post('/access/lock-account', { account: 'a-2', reason: 'left the team' }, ANN)).status,
                200,
            );
            assertEquals((await reads(bo.accessToken)).status, 401);
            assertEquals((await d.post('/auth/refresh', { refreshToken: bo.refreshToken })).status, 401);
            assertEquals((await d.signIn('bo@example.test', 'long enough 2')).status, 401);
            const foreignUnlock = await d.post('/access/unlock-account', { account: 'a-2', reason: 'not mine' }, CY);
            assertEquals([foreignUnlock.status, foreignUnlock.body.details.door], [403, 'unlock-account']);
            assertEquals(
                (await d.post('/access/unlock-account', { account: 'a-2', reason: 'back again' }, ANN)).status,
                200,
            );
            assertEquals((await reads(bo.accessToken)).status, 401);
            const again = await d.signIn('bo@example.test', 'long enough 2');
            assertEquals(again.status, 200);
            assertEquals((await reads(again.body.accessToken)).status, 200);

            const events = (await call(d.url + '/_dev/events')).body as { event: string; payload: unknown }[];
            const lock = events.filter((e) => /account-(un)?locked$/.test(e.event)).map((
                e,
            ) => [e.event.split('.').pop(), e.payload]);
            assertEquals(lock.reverse(), [
                ['account-locked', { account: 'a-2', reason: 'left the team' }],
                ['account-unlocked', { account: 'a-2', reason: 'back again' }],
            ]);
        });
    },
);

// ---- runner tokens in key mode ----------------------------------------

const keyBoth = (name: string, factor: string, test: (url: string) => Promise<void>) => {
    for (const target of TARGETS) {
        Deno.test(`${target}: ${name}`, async () => {
            const files = await directoryApp(target, factor);
            await withApp(target, {
                files: replaceWith(files),
                env: { AUTH_PUBLIC_KEY: own.publicPem, DEV_CONSOLE: 'true' },
            }, async (app) => {
                const api = await serve(app);
                try {
                    await test(api.url);
                } catch (error) {
                    throw new Error(`${(error as Error).message}\n--- app output ---\n${api.output().slice(-3000)}`);
                } finally {
                    await api.stop();
                }
            });
        });
    }
};

const token = (over: Record<string, unknown>) => own.sign(claims(over));
const delist = async (id: string, over: Record<string, unknown>) =>
    postJson(KEY_URL.url + '/companies/delist-company', { id }, bearer(await token(over)));
const KEY_URL = { url: '' };

// blueprint-test: R16-35.factor-required
// blueprint-test: R16-1.order-of-refusals
keyBoth(
    'a token without mfa is 401 with the header, before the actor list; mfa passes',
    '{ amr: [mfa] }',
    async (url) => {
        KEY_URL.url = url;
        const support = await token({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] });
        assertEquals(
            (await postJson(url + '/companies/list-company', { id: 'c-a', name: 'Alpha' }, bearer(support))).status,
            200,
        );
        const pwd = await delist('c-a', { sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'], amr: ['pwd'] });
        expectCode(pwd, 401, 'FACTOR_REQUIRED');
        assertEquals([pwd.headers.get('WWW-Authenticate'), pwd.body.details.door], [HEADER, 'delist-company']);
        expectCode(
            await delist('c-a', { sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] }),
            401,
            'FACTOR_REQUIRED',
        );
        expectCode(
            await delist('c-a', { sub: 'u-eve', tenant: 'c-a', roles: [], amr: ['pwd'] }),
            401,
            'FACTOR_REQUIRED',
        );
        assertEquals((await delist('c-a', { sub: 'u-eve', tenant: 'c-a', roles: [], amr: ['mfa'] })).status, 403);
        const passed = await delist('c-a', {
            sub: 'u-ann',
            tenant: 'c-a',
            roles: ['company-admin'],
            amr: ['pwd', 'mfa'],
        });
        assertEquals(passed.status, 200, passed.text);
    },
);

// blueprint-test: R16-35.acr-values
keyBoth(
    'with an acr rule the header names acr_values; a matching acr passes',
    '{ acr: ["urn:example:loa:2", "urn:example:loa:3"] }',
    async (url) => {
        KEY_URL.url = url;
        const support = await token({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] });
        assertEquals(
            (await postJson(url + '/companies/list-company', { id: 'c-b', name: 'Beta' }, bearer(support))).status,
            200,
        );
        const low = await delist('c-b', {
            sub: 'u-bob',
            tenant: 'c-b',
            roles: ['company-admin'],
            acr: 'urn:example:loa:1',
        });
        expectCode(low, 401, 'FACTOR_REQUIRED');
        assertEquals(
            low.headers.get('WWW-Authenticate'),
            HEADER + ', acr_values="urn:example:loa:2 urn:example:loa:3"',
        );
        expectCode(
            await delist('c-b', { sub: 'u-bob', tenant: 'c-b', roles: ['company-admin'], amr: ['mfa'] }),
            401,
            'FACTOR_REQUIRED',
        );
        assertEquals(
            (await delist('c-b', { sub: 'u-bob', tenant: 'c-b', roles: ['company-admin'], acr: 'urn:example:loa:2' }))
                .status,
            200,
        );
    },
);
