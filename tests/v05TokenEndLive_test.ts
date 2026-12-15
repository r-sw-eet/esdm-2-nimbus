// Early token end in a running app (R16-47 to R16-49), on real stores, with tokens of a small OIDC issuer.

import { assert, assertEquals } from '@std/assert';
import { type App, freePort, live, type Started } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, call, issuerServer, postJson, replaceWith, signer } from './v04DoorsKit.ts';
import { CLIENT_ID, peopleApp } from './v05TokenEndKit.ts';

const BACKCHANNEL_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const apps = { 'nimbus-esdb': await peopleApp('nimbus-esdb'), 'nimbus-postgres': await peopleApp('nimbus-postgres') };

/** The api on a port fixed before the test, so `ops` reads the app clock of the same api. */
const startOn = async (app: App, port: number, env: Record<string, string>): Promise<Started & { url: string }> => {
    const url = `http://127.0.0.1:${port}`;
    const started = app.start('all', { ...env, HTTP_PORT: String(port) });
    const deadline = Date.now() + 90_000;
    for (;;) {
        const answer = await fetch(url + '/health/ready').catch(() => null);
        await answer?.body?.cancel();
        if (answer?.ok) return { ...started, url };
        if (Date.now() > deadline) {
            await started.stop();
            throw new Error('the api does not start: ' + started.output());
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
};

for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
    const port = freePort();
    const env = {
        DEV_CONSOLE: 'true',
        HTTP_PORT: String(port),
        AUTH_ISSUER_INSECURE: 'true',
        FRAME_ANCESTORS: '',
        ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}),
    };

    // blueprint-test: R16-47.forget-ends-token
    // blueprint-test: R16-47.acting-both-subjects
    // blueprint-test: R16-48.ops-token-end
    // blueprint-test: R16-49.backchannel
    live(
        'forget, ops token-end and a logout token end the tokens issued before; a later token and other subjects pass',
        { targets: [target], files: replaceWith(apps[target]), env },
        async (app) => {
            const key = await signer('ES256', 'k1');
            const issuer = issuerServer(() => [key.jwk]);
            let api = await startOn(app, port, { AUTH_ISSUER: issuer.url });
            // The app clock: advance-clock moves it, and every token is signed on it.
            let ahead = 0;
            const now = () => Math.floor(Date.now() / 1000) + ahead;
            const token = (sub: string, iat: number | null, more: Record<string, unknown> = {}) =>
                key.sign({
                    iss: issuer.url,
                    aud: 'people',
                    sub,
                    roles: ['member'],
                    exp: now() + 600,
                    ...(iat === null ? {} : { iat }),
                    ...more,
                });
            const read = async (jwt: string) => await call(`${api.url}/profiles/my-profile`, { headers: bearer(jwt) });
            const status = async (jwt: string) => (await read(jwt)).status;
            const advance = async (seconds: number) => {
                assertEquals((await postJson(`${api.url}/_dev/advance-clock`, { seconds })).status, 200);
                ahead += seconds;
            };
            const logout = async (claims: Record<string, unknown>) => {
                const body = new URLSearchParams({
                    logout_token: await key.sign({
                        iss: issuer.url,
                        aud: CLIENT_ID,
                        iat: now(),
                        exp: now() + 120,
                        jti: crypto.randomUUID(),
                        events: { [BACKCHANNEL_EVENT]: {} },
                        ...claims,
                    }),
                });
                return await call(`${api.url}/auth/backchannel-logout`, { method: 'POST', body });
            };
            try {
                const old = Object.fromEntries(
                    await Promise.all(['p-1', 'p-2', 'p-3', 'p-4'].map(async (s) => [s, await token(s, now() - 60)])),
                );
                for (const subject of ['p-1', 'p-2', 'p-3', 'p-4']) {
                    const joined = await postJson(`${api.url}/profiles/create-profile`, {
                        id: subject,
                        email: `${subject}@example.test`,
                    }, bearer(old[subject]));
                    assertEquals(joined.status, 200, joined.text);
                }
                const noIat = await token('p-3', null);
                assertEquals(await status(noIat), 200, 'no row yet: a token without iat passes');

                // R16-47: forget ends the live token with the one body of every token failure (R15-3).
                assertEquals(await status(old['p-1']), 200);
                assertEquals(
                    (await postJson(`${api.url}/profiles/forget-me`, { id: 'p-1' }, bearer(old['p-1']))).status,
                    200,
                );
                const ended = await read(old['p-1']);
                assertEquals([ended.status, ended.body], [401, (await read('not.a.token')).body]);
                assertEquals(ended.body.details.errorCode, 'TOKEN_INVALID');
                await advance(2);
                assertEquals(await status(await token('p-1', now())), 200, 'a token issued after the row passes');

                // R16-48: the verb writes the row; a token without iat ends too.
                const first = await app.ops('token-end', 'p-3');
                assertEquals([first.code, (first.answer as Record<string, unknown>).ended], [0, 'p-3']);
                assertEquals([await status(old['p-3']), await status(noIat)], [401, 401]);
                await advance(10);
                const mid = await token('p-3', now() - 5);
                assertEquals(await status(mid), 200);
                const second = await app.ops('token-end', 'p-3');
                const [at1, at2] = [first, second].map((r) =>
                    Date.parse((r.answer as { notBefore: string }).notBefore)
                );
                assert(at2 >= at1 + 10_000, `the second row is on the app clock: ${at1} then ${at2}`);
                assertEquals(await status(mid), 401);

                // R16-47: a row of the real person ends an acting token; the acted-for person's own token lives.
                const support = await token('u-sup', now() - 120, { roles: ['support-agent'] });
                const acting = await token('p-4', now() - 60, { act: { sub: 'u-sup' } });
                const start = await postJson(
                    `${api.url}/access/start-acting`,
                    { subject: 'p-4', reason: 'ticket 42' },
                    bearer(support),
                );
                assertEquals(start.status, 200, start.text);
                const change = (email: string) =>
                    postJson(`${api.url}/profiles/change-email`, { id: 'p-4', email }, bearer(acting));
                assertEquals((await change('p-4@new.example.test')).status, 200);
                assertEquals((await app.ops('token-end', 'u-sup')).code, 0);
                const refused = await change('p-4@other.example.test');
                assertEquals([refused.status, refused.body.details.errorCode], [401, 'TOKEN_INVALID']);
                assertEquals(await status(old['p-4']), 200);

                // R16-49: a valid logout token ends the subject's tokens; every faulty one is 400 and writes nothing.
                assertEquals(await status(old['p-2']), 200);
                const jti = 'j-1';
                const out = await logout({ sub: 'p-2', jti });
                assertEquals([out.status, out.headers.get('cache-control'), out.text], [200, 'no-store', '']);
                assertEquals(await status(old['p-2']), 401);
                const fresh = await token('p-2', now() + 2);
                for (
                    const claims of [
                        { sub: 'p-2', jti },
                        { sub: 'p-2', nonce: 'n-1' },
                        { sub: undefined, sid: 's-1' },
                        { sub: 'p-2', aud: 'another-app' },
                        { sub: 'p-2', events: {} },
                        { sub: 'p-2', exp: now() - 600 },
                        { sub: 'p-2', iat: undefined },
                    ]
                ) {
                    const bad = await logout(claims);
                    assertEquals(
                        [bad.status, bad.body.details.errorCode],
                        [400, 'LOGOUT_TOKEN_INVALID'],
                        JSON.stringify(claims),
                    );
                }
                const form = await call(`${api.url}/auth/backchannel-logout`, {
                    method: 'POST',
                    body: JSON.stringify({ logout_token: 'x' }),
                    headers: { 'content-type': 'application/json' },
                });
                assertEquals([form.status, form.body.details.errorCode], [400, 'LOGOUT_TOKEN_INVALID']);
                await advance(3);
                assertEquals(await status(fresh), 200, 'a refused logout token wrote no row');
                // Decision 6: an unknown subject is 200 too, so the answer tells nothing about who exists.
                assertEquals((await logout({ sub: 'nobody' })).status, 200);

                // R16-48: a write keeps the later time; without the api the verb is on the system clock, 15 s behind.
                await api.stop();
                const third = await app.ops('token-end', 'p-3');
                assertEquals([third.code, (third.answer as { notBefore: string }).notBefore], [
                    0,
                    (second.answer as { notBefore: string }).notBefore,
                ]);
                api = await startOn(app, port, { AUTH_ISSUER: issuer.url });
                ahead = 0;
                assertEquals(await status(await token('p-3', now() - 5)), 401, 'the row outlives a restart');
            } finally {
                await api.stop();
                await issuer.close();
            }
        },
    );
}
