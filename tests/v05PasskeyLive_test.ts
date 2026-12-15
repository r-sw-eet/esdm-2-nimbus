// Passkeys in a running app on real stores, both targets (R16-42 to R16-44): the ceremonies with the C4 runner's
// software authenticator, the refusals of a replay, a wrong origin and a stale challenge, the `mfa` need of an
// enrollment, and the erasure of the passkeys on forget.

import { assert, assertEquals } from '@std/assert';
import postgres from 'postgres';
import { Authenticator } from '../scripts/conformanceAuth.ts';
import { toBase64url } from '../src/adapter/nimbus/runtime/webauthn.ts';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, deliveryServer, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { notesApp } from './v05FactorKit.ts';

const own = await signer('EdDSA');
const KEY = '07'.repeat(32);
const HEADER = 'Bearer error="insufficient_user_authentication", error_description="A second factor is required"';
const TARGETS: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'];
const ORIGIN = 'http://localhost';

const PASSKEYS = {
    file: 'wiring/auth.yaml',
    from: '    refreshDays: 30\n',
    to: `    refreshDays: 30\n    passkeys:\n      rpId: localhost\n      origins: ["${ORIGIN}"]\n`,
};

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
const NOTEBOOK = '---\napiVersion: schema.esdm.io/core/v1\nkind: bounded-context\nname: notebook\n';

const both = (name: string, forget: boolean, test: (d: Doors, app: App) => Promise<void>) => {
    for (const target of TARGETS) {
        Deno.test(`${target}: ${name}`, async () => {
            const files = await notesApp(target, [
                PASSKEYS,
                ...(forget ? [{ file: 'model/notes.esdm.yaml', from: NOTEBOOK, to: FORGET + NOTEBOOK }] : []),
            ]);
            const pg: Record<string, string> = target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {};
            const env = {
                AUTH_PRIVATE_KEY: own.privatePem,
                AUTH_PUBLIC_KEY: own.publicPem,
                DEV_CONSOLE: 'true',
                SECRETS_KEY: KEY,
                ...pg,
            };
            await withApp(target, { files: replaceWith(files), env }, async (app) => {
                const delivery = deliveryServer();
                const api = await serve(app, { SIGN_IN_DELIVERY_URL: delivery.url });
                try {
                    await test(doorsOf(api.url, delivery), app);
                } catch (error) {
                    throw new Error(
                        `${(error as Error).stack}\n--- app output ---\n${
                            api.output().split('\n').filter((l) => !l.includes('"category":"API"')).join('\n').slice(
                                -4000,
                            )
                        }`,
                    );
                } finally {
                    await api.stop();
                    await delivery.close();
                }
            });
        });
    }
};

type Doors = ReturnType<typeof doorsOf>;

const doorsOf = (url: string, delivery: ReturnType<typeof deliveryServer>) => {
    const post = (path: string, body: unknown, token?: string) =>
        postJson(url + path, body, token === undefined ? {} : bearer(token));
    const authenticator = new Authenticator();
    return {
        url,
        post,
        authenticator,
        register: async (id: string, email: string) => {
            const answer = await post('/accounts/register', { id, email, password: 'long enough 1', team: 't-1' });
            assertEquals(answer.status, 200, answer.text);
            const deadline = Date.now() + 10_000;
            for (;;) {
                const found = delivery.got.find((g) => g.account === id && g.purpose === 'confirm');
                if (found !== undefined) {
                    assertEquals((await post('/auth/confirm', { token: found.token })).status, 200);
                    return;
                }
                if (Date.now() > deadline) throw new Error('no confirm token');
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        },
        signIn: async (email: string) => {
            const answer = await post('/auth/sign-in', { name: email, password: 'long enough 1' });
            assertEquals(answer.status, 200, answer.text);
            return answer.body.accessToken as string;
        },
        /** Both register doors; `keep` adds the new credential to the authenticator when the app took it. */
        addPasskey: async (token: string, origin = ORIGIN, auth = authenticator): Promise<Answer> => {
            const options = await post('/auth/passkey/register-options', {}, token);
            if (options.status !== 200) return options;
            const made = await auth.register(options.body, origin);
            const answer = await post('/auth/passkey/register', made.json, token);
            if (answer.status === 200) made.keep();
            return answer;
        },
        signInOptions: async () => {
            const options = await post('/auth/passkey/sign-in-options', {});
            assertEquals(options.status, 200, options.text);
            return options.body;
        },
        passkeySignIn: async (options: unknown, origin = ORIGIN, auth = authenticator) => {
            const json = await auth.sign(options, origin);
            return { json, answer: await post('/auth/passkey/sign-in', json) };
        },
    };
};

const amrOf = (token: string): unknown =>
    JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))['amr'];

const expectCode = (answer: Answer, status: number, code: string) =>
    assertEquals([answer.status, answer.body?.details?.errorCode], [status, code], answer.text);

// blueprint-test: R16-43.passkey-ceremony
// blueprint-test: R16-42.enrollment-needs-mfa
both('register and sign in with a passkey; a replay, a wrong origin and a stale challenge fail', false, async (d) => {
    await d.register('a-1', 'ann@example.test');
    const A1 = await d.signIn('ann@example.test');
    assertEquals((await d.post('/notebook/write-note', { id: 'n-1', owner: 'a-1', text: 'hi' }, A1)).status, 200);

    // The options of a registration.
    const options = await d.post('/auth/passkey/register-options', {}, A1);
    assertEquals(options.status, 200, options.text);
    assertEquals(options.headers.get('cache-control'), 'private, no-store');
    assertEquals(options.body.rp.id, 'localhost');
    assertEquals(options.body.attestation, 'none');
    assertEquals(options.body.authenticatorSelection.userVerification, 'required');
    assertEquals(options.body.pubKeyCredParams.map((p: { alg: number }) => p.alg), [-7, -257]);

    // A wrong origin is 400 rule passkey; its challenge is used up too.
    const evil = await d.authenticator.register(options.body, 'https://evil.example.test');
    const refusedEvil = await d.post('/auth/passkey/register', evil.json, A1);
    assertEquals([refusedEvil.status, refusedEvil.body.details.issues[0].rule], [400, 'passkey'], refusedEvil.text);
    const again = await d.authenticator.register(options.body, ORIGIN);
    const replayed = await d.post('/auth/passkey/register', again.json, A1);
    assertEquals([replayed.status, replayed.body.details.issues[0].rule], [400, 'passkey'], replayed.text);
    // No mfa needed while the account has no factor.
    const added = await d.addPasskey(A1);
    assertEquals(added.status, 200, added.text);
    assertEquals(d.authenticator.credentials.length, 1);

    // Sign in: amr ["swk","mfa"], and the token passes a needs-factor door.
    const signIn = await d.passkeySignIn(await d.signInOptions());
    assertEquals(signIn.answer.status, 200, signIn.answer.text);
    const A2 = signIn.answer.body.accessToken;
    assertEquals(amrOf(A2), ['swk', 'mfa']);
    assertEquals((await d.post('/notebook/delete-note', { id: 'n-1' }, A2)).status, 200);
    // A refresh keeps the passkey amr.
    const refreshed = await d.post('/auth/refresh', { refreshToken: signIn.answer.body.refreshToken });
    assertEquals(amrOf(refreshed.body.accessToken), ['swk', 'mfa']);

    // A replayed assertion: the challenge is used.
    expectCode(await d.post('/auth/passkey/sign-in', signIn.json), 401, 'SIGN_IN_FAILED');
    // A wrong origin.
    expectCode(
        (await d.passkeySignIn(await d.signInOptions(), 'https://evil.example.test')).answer,
        401,
        'SIGN_IN_FAILED',
    );
    // A challenge of a registration is no sign-in challenge.
    const registerOptions = (await d.post('/auth/passkey/register-options', {}, A2)).body;
    expectCode(
        (await d.passkeySignIn({ challenge: registerOptions.challenge, rpId: 'localhost' })).answer,
        401,
        'SIGN_IN_FAILED',
    );
    // A credential the app does not know.
    const stranger = new Authenticator();
    await stranger.register({ rp: { id: 'localhost' }, challenge: 'x' }, ORIGIN).then((m) => m.keep());
    expectCode((await d.passkeySignIn(await d.signInOptions(), ORIGIN, stranger)).answer, 401, 'SIGN_IN_FAILED');

    // A challenge older than FACTOR_CHALLENGE_MS.
    const stale = await d.signInOptions();
    assertEquals((await d.post('/_dev/advance-clock', { seconds: 360 })).status, 200);
    expectCode((await d.passkeySignIn(stale)).answer, 401, 'SIGN_IN_FAILED');

    // Five failures from one address: the next try waits (R15-70), counted per address only; the window ends.
    expectCode((await d.passkeySignIn(await d.signInOptions())).answer, 429, 'TOO_MANY_ATTEMPTS');
    assertEquals((await d.post('/_dev/advance-clock', { seconds: 960 })).status, 200);

    // R16-42: the account has a factor now; a password token cannot enroll, a passkey token can.
    const A3 = await d.signIn('ann@example.test');
    assertEquals(amrOf(A3), ['pwd']);
    const refused = await d.post('/auth/passkey/register-options', {}, A3);
    expectCode(refused, 401, 'FACTOR_REQUIRED');
    assertEquals(refused.headers.get('www-authenticate'), HEADER);
    expectCode(await d.post('/auth/passkey/register', {}, A3), 401, 'FACTOR_REQUIRED');
    expectCode(await d.post('/auth/factor/totp/start', undefined, A3), 401, 'FACTOR_REQUIRED');
    const A4 = (await d.passkeySignIn(await d.signInOptions())).answer.body.accessToken;
    assertEquals((await d.addPasskey(A4)).status, 200);
    assertEquals(d.authenticator.credentials.length, 2);

    // No passkey is an event (R16-44): the stream names no credential.
    const events = await fetch(`${d.url}/_dev/events`);
    const text = await events.text();
    assertEquals(events.status, 200, text);
    for (const credential of d.authenticator.credentials) {
        assert(!text.includes(toBase64url(credential.id)), 'a credential id in an event');
    }
    assert(!text.toLowerCase().includes('passkey'), text.slice(0, 400));
});

// blueprint-test: R16-43.passkey-ceremony
both(
    'another account cannot use a registration challenge, and a counter that does not rise fails',
    false,
    async (d, app) => {
        await d.register('a-1', 'ann@example.test');
        await d.register('a-2', 'bob@example.test');
        const ann = await d.signIn('ann@example.test');
        const bob = await d.signIn('bob@example.test');
        const options = (await d.post('/auth/passkey/register-options', {}, ann)).body;
        const made = await d.authenticator.register(options, ORIGIN);
        const stolen = await d.post('/auth/passkey/register', made.json, bob);
        assertEquals([stolen.status, stolen.body.details.issues[0].rule], [400, 'passkey'], stolen.text);
        assertEquals((await d.addPasskey(ann)).status, 200);
        assertEquals((await d.passkeySignIn(await d.signInOptions())).answer.status, 200);
        // The authenticator's counter goes back: a cloned key.
        d.authenticator.credentials[0].counter = 0;
        expectCode((await d.passkeySignIn(await d.signInOptions())).answer, 401, 'SIGN_IN_FAILED');
        const sql = postgres(app.env.PG_URL ?? app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });
        try {
            const [row] =
                await sql`SELECT counter::int AS counter, transports FROM sign_in_passkeys WHERE account = 'a-1'`;
            assertEquals([row.counter, row.transports], [1, ['internal']]);
        } finally {
            await sql.end();
        }
    },
);

// blueprint-test: R16-44.forget-factor-data
both('forget deletes the passkeys and the passkey tokens of the account', true, async (d, app) => {
    await d.register('a-1', 'ann@example.test');
    const A1 = await d.signIn('ann@example.test');
    assertEquals((await d.addPasskey(A1)).status, 200);
    const mfa = (await d.passkeySignIn(await d.signInOptions())).answer.body.accessToken;
    assertEquals((await d.post('/auth/passkey/register-options', {}, mfa)).status, 200);
    const sql = postgres(app.env.PG_URL ?? app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });
    try {
        const left = async () => ({
            ...(await sql`
                SELECT (SELECT count(*) FROM sign_in_passkeys WHERE account = 'a-1')::int AS passkeys,
                       (SELECT count(*) FROM sign_in_tokens WHERE account = 'a-1' AND purpose = 'passkey')::int AS tokens`)[
                0
            ],
        });
        const before = await left();
        assert(before.passkeys === 1 && before.tokens >= 2, JSON.stringify(before));
        const forgot = await d.post('/accounts/forget-account', { id: 'a-1' }, mfa);
        assertEquals(forgot.status, 200, forgot.text);
        assertEquals(await left(), { passkeys: 0, tokens: 0 });
        expectCode((await d.passkeySignIn(await d.signInOptions())).answer, 401, 'SIGN_IN_FAILED');
    } finally {
        await sql.end();
    }
});
