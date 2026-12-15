// Rate limits, framing and the challenge in a running app (R16-1, R16-7 to R16-14, R16-17, R16-19), on real stores.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { live } from './live.ts';
import { type Answer, bearer, call, claims, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { limitsApp, solve } from './v05LimitsKit.ts';

const key = await signer('EdDSA');
const SECRET = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
// The live kit fills every compose variable with a dummy value; these take their real defaults.
const ENV = {
    RATE_LIMITS_FILE: '',
    RATE_LIMIT_STORE: 'memory',
    FRAME_ANCESTORS: '',
    AUTH_PUBLIC_KEY: key.publicPem,
    DEV_CONSOLE: 'true',
    CHALLENGE_HMAC_SECRET: SECRET,
    CHALLENGE_COST: '50',
};
const apps = {
    'nimbus-esdb': await limitsApp('nimbus-esdb'),
    'nimbus-postgres': await limitsApp('nimbus-postgres'),
};
const options = (target: keyof typeof apps) => ({ targets: [target], files: replaceWith(apps[target]), env: ENV });
const both = (name: string, test: Parameters<typeof live>[2]) => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) live(name, options(target), test);
};

const support = await key.sign(claims({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] }));
const adminA = await key.sign(claims({ sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] }));
const adminA2 = await key.sign(claims({ sub: 'u-al', tenant: 'c-a', roles: ['company-admin'] }));
const adminB = await key.sign(claims({ sub: 'u-bob', tenant: 'c-b', roles: ['company-admin'] }));

const headersOf = (answer: Answer, ...names: string[]) => names.map((name) => answer.headers.get(name));
const inquiry = (url: string, id: string, headers: Record<string, string> = {}) =>
    postJson(url + '/inquiries/send-inquiry', { id, companyId: 'c-a', message: 'Hello ' + id }, headers);
const advance = (url: string, seconds: number) => postJson(url + '/_dev/advance-clock', { seconds });

// blueprint-test: R16-1.order-of-refusals
// blueprint-test: R16-11.rate-limited
// blueprint-test: R16-7.anonymous-by-address
// blueprint-test: R16-12.no-key-in-log
both('the third request of 2/1m is 429 with its headers; refusals before the rate check take no token', async (app) => {
    const api = await serve(app);
    try {
        const big = JSON.stringify({ id: 'i-9', companyId: 'c-a', message: 'x'.repeat(1_048_577) });
        for (let i = 0; i < 3; i++) {
            const tooLarge = await call(api.url + '/inquiries/send-inquiry', {
                method: 'POST',
                body: big,
                headers: { 'content-type': 'application/json' },
            });
            assertEquals(tooLarge.status, 413);
            assertEquals(tooLarge.headers.get('RateLimit'), null);
        }
        const ask1 = await inquiry(api.url, 'i-1');
        assertEquals([ask1.status, ...headersOf(ask1, 'RateLimit-Policy', 'RateLimit')], [
            200,
            '"send-inquiry";q=2;w=60',
            '"send-inquiry";r=1;t=30',
        ]);
        const ask2 = await inquiry(api.url, 'i-2');
        assertEquals([ask2.status, ask2.headers.get('RateLimit')], [200, '"send-inquiry";r=0;t=30']);
        const ask3 = await inquiry(api.url, 'i-3');
        assertEquals([ask3.status, ...headersOf(ask3, 'Retry-After', 'RateLimit-Policy', 'RateLimit')], [
            429,
            '30',
            '"send-inquiry";q=2;w=60',
            '"send-inquiry";r=0;t=30',
        ]);
        assertEquals(ask3.body, {
            error: 'TOO_MANY_REQUESTS',
            message: 'send-inquiry: too many requests, retry in 30 s',
            details: { errorCode: 'RATE_LIMITED', door: 'send-inquiry', retryAfter: 30 },
        });
        // Without TRUSTED_PROXIES a forged X-Forwarded-For changes nothing.
        const forged = await inquiry(api.url, 'i-3', { 'x-forwarded-for': '203.0.113.7' });
        assertEquals([forged.status, forged.body.details.errorCode], [429, 'RATE_LIMITED']);
        assertEquals((await advance(api.url, 30)).status, 200);
        assertEquals((await inquiry(api.url, 'i-3')).status, 200);
        assertEquals((await inquiry(api.url, 'i-4')).status, 429);

        // A gated door: no token is 401 before the limit, then the limit comes before the actor list.
        const door = api.url + '/companies/change-company-profile';
        for (let i = 0; i < 3; i++) assertEquals((await postJson(door, { id: 'c-a', name: 'A' })).status, 401);
        const wrong = await key.sign(claims({ sub: 'u-ann', tenant: 'c-a', roles: ['nobody'] }));
        assertEquals((await postJson(door, { id: 'c-a' }, bearer(wrong))).body.details.errorCode, 'FORBIDDEN');
        assertEquals((await postJson(door, { id: 'c-a' }, bearer(wrong))).body.details.errorCode, 'FORBIDDEN');
        const third = await postJson(door, { id: 'c-a' }, bearer(wrong));
        assertEquals([third.status, third.body.details.errorCode], [429, 'RATE_LIMITED']);

        const lines = api.output().split('\n').filter((line) => line.includes('rate limited'));
        assert(lines.some((line) => line.includes('send-inquiry: rate limited, key address')), api.output());
        assert(lines.some((line) => line.includes('change-company-profile: rate limited, key caller, tenant')));
        for (const line of lines) {
            for (const value of ['127.0.0.1', '203.0.113.7', 'u-ann', 'c-a', '|address|', '|caller|']) {
                assert(!line.includes(value), `a key value in the log: ${line}`);
            }
        }
    } finally {
        await api.stop();
    }
});

// blueprint-test: R16-7.several-keys
// blueprint-test: R16-9.settings-file
// blueprint-test: R16-10.never-limited
both('tenant buckets are shared, the settings raise a door and a tenant, and nothing else is limited', async (app) => {
    const api = await serve(app);
    try {
        for (const id of ['c-a', 'c-b', 'c-c']) {
            const listed = await postJson(api.url + '/companies/list-company', { id, name: id }, bearer(support));
            assertEquals([listed.status, listed.headers.get('RateLimit')], [200, null]);
        }
        const companies = api.url + '/companies/list-companies';
        const first = await call(companies);
        assertEquals([first.status, ...headersOf(first, 'RateLimit-Policy', 'RateLimit')], [
            200,
            '"list-companies";q=3;w=60',
            '"list-companies";r=2;t=20',
        ]);
        assertEquals([(await call(companies)).status, (await call(companies)).status], [200, 200]);
        assertEquals((await call(companies)).status, 429);

        const profile = api.url + '/companies/change-company-profile';
        assertEquals((await postJson(profile, { id: 'c-a', name: 'A1' }, bearer(adminA))).status, 200);
        assertEquals((await postJson(profile, { id: 'c-a', name: 'A2' }, bearer(adminA))).status, 200);
        const shared = await postJson(profile, { id: 'c-a', name: 'A3' }, bearer(adminA2));
        assertEquals([shared.status, shared.body.details.errorCode], [429, 'RATE_LIMITED']);
        const bob1 = await postJson(profile, { id: 'c-b', name: 'B1' }, bearer(adminB));
        assertEquals([bob1.status, ...headersOf(bob1, 'RateLimit-Policy', 'RateLimit')], [
            200,
            '"change-company-profile";q=4;w=60',
            '"change-company-profile";r=3;t=15',
        ]);
        for (const n of [2, 3, 4]) {
            assertEquals((await postJson(profile, { id: 'c-b', name: 'B' + n }, bearer(adminB))).status, 200);
        }
        assertEquals((await postJson(profile, { id: 'c-b', name: 'B5' }, bearer(adminB))).status, 429);

        // The policy sends acknowledge-inquiry (1/1m at the door) for each inquiry; a reaction is never limited.
        for (const id of ['i-1', 'i-2']) assertEquals((await inquiry(api.url, id)).status, 200);
        let acknowledged: string[] = [];
        for (let i = 0; i < 100 && acknowledged.length < 2; i++) {
            const events: unknown[] = (await call(api.url + '/_dev/events')).body;
            acknowledged = events.map((e) => JSON.stringify(e)).filter((e) => e.includes('acknowledged'))
                .flatMap((e) => [...e.matchAll(/"id":"(i-\d)"/g)].map((m) => m[1])).sort();
            if (acknowledged.length < 2) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assertEquals(acknowledged, ['i-1', 'i-2']);

        for (const path of ['/health', '/openapi.json']) {
            const answers = await Promise.all(Array.from({ length: 130 }, () => call(api.url + path)));
            assertEquals(answers.filter((a) => a.status !== 200).length, 0, path);
            assertEquals(answers[0].headers.get('RateLimit'), null);
        }
    } finally {
        await api.stop();
    }
});

// blueprint-test: R16-8.one-process-one-count
live('with four HTTP isolates 2/1m lets exactly two requests pass', options('nimbus-postgres'), async (app) => {
    const api = await serve(app, { HTTP_WORKERS: '4' });
    try {
        // A connection of its own per request, so the requests reach different isolates.
        const answers = await Promise.all(Array.from({ length: 16 }, async (_, i) => {
            const client = Deno.createHttpClient({});
            try {
                const answer = await fetch(api.url + '/inquiries/send-inquiry', {
                    method: 'POST',
                    body: JSON.stringify({ id: `w-${i}`, companyId: 'c-a', message: 'Hello' }),
                    headers: { 'content-type': 'application/json' },
                    client,
                });
                await answer.body?.cancel();
                return answer.status;
            } finally {
                client.close();
            }
        }));
        assertEquals([answers.filter((s) => s === 200).length, answers.filter((s) => s === 429).length], [2, 14]);
    } finally {
        await api.stop();
    }
});

// blueprint-test: R16-8.store-setting
// blueprint-test: R16-9.settings-file
// blueprint-test: R16-19.challenge-settings
live('a shared store, an unknown door, no secret, a cheap cost in production, a bad frame list exit 78', {
    ...options('nimbus-postgres'),
}, async (app) => {
    await Deno.writeTextFile(
        `${app.dir}/bad-limits.yaml`,
        'rate-limits:\n  doors:\n    no-such-door: { limit: 5/1m }\n',
    );
    const cases: [Record<string, string>, string][] = [
        [{ RATE_LIMIT_STORE: 'postgres' }, 'RATE_LIMIT_STORE'],
        [{ RATE_LIMITS_FILE: 'bad-limits.yaml' }, 'rate-limits.doors.no-such-door'],
        [{ CHALLENGE_HMAC_SECRET: '' }, 'CHALLENGE_HMAC_SECRET'],
        [{ CHALLENGE_HMAC_SECRET: 'c2hvcnQ=' }, 'CHALLENGE_HMAC_SECRET'],
        [{ CHALLENGE_COST: '1', DEV_CONSOLE: 'false' }, 'CHALLENGE_COST'],
        [{ FRAME_ANCESTORS: '*' }, 'FRAME_ANCESTORS'],
    ];
    for (const [env, text] of cases) {
        const started = app.start('api', { HTTP_PORT: '0', ...env });
        const timer = setTimeout(() => started.stop(), 60_000);
        const code = await started.exit;
        clearTimeout(timer);
        assertEquals(code, 78, `${JSON.stringify(env)}: ${started.output()}`);
        assertStringIncludes(started.output(), text);
    }
});

// blueprint-test: R16-17.challenge-required
// blueprint-test: R16-17.challenge-replay
both('a challenge door needs a solved challenge for itself, once and before it expires', async (app) => {
    const api = await serve(app);
    try {
        const fetchChallenge = (door: string) => call(`${api.url}/challenge?door=${door}`);
        const shape = await fetchChallenge('register');
        assertEquals([shape.status, shape.headers.get('Cache-Control'), shape.body.algorithm, shape.body.maxnumber], [
            200,
            'no-store',
            'SHA-256',
            50,
        ]);
        const none = await fetchChallenge('send-inquiry');
        assertEquals([none.status, none.body.details], [400, { errorCode: 'INVALID_PARAMETER', parameter: 'door' }]);
        const solved = async (door: string) => await solve((await fetchChallenge(door)).body);
        const register = (id: string, header: string | null) =>
            postJson(api.url + '/newsletter/register', { id }, header === null ? {} : { 'x-challenge': header });

        const missing = await register('s-1', null);
        assertEquals([missing.status, missing.body.details], [428, {
            errorCode: 'CHALLENGE_REQUIRED',
            door: 'register',
        }]);
        assertEquals((await register('s-1', 'not base64 at all %%')).status, 428);
        const p1 = await solved('register');
        assertEquals((await register('s-1', p1)).status, 200);
        const replay = await register('s-2', p1);
        assertEquals([replay.status, replay.body.details], [403, { errorCode: 'CHALLENGE_FAILED', door: 'register' }]);
        assertEquals((await register('s-2', await solved('unsubscribe'))).status, 403);

        const unsubscribe = (header: string | null) =>
            postJson(
                api.url + '/newsletter/unsubscribe',
                { id: 's-1' },
                header === null ? {} : { 'x-challenge': header },
            );
        assertEquals((await unsubscribe(null)).body.details, { errorCode: 'CHALLENGE_REQUIRED', door: 'unsubscribe' });
        assertEquals((await unsubscribe(await solved('unsubscribe'))).status, 200);

        const p2 = await solved('register');
        assertEquals((await advance(api.url, 360)).status, 200);
        const expired = await register('s-3', p2);
        assertEquals([expired.status, expired.body.details.errorCode], [403, 'CHALLENGE_FAILED']);
    } finally {
        await api.stop();
    }
});

// blueprint-test: R16-13.frame-deny
// blueprint-test: R16-14.frame-ancestors-list
both('every answer denies framing unless FRAME_ANCESTORS names the origins; /_dev always denies', async (app) => {
    const DENY = "default-src 'none'; frame-ancestors 'none'";
    const LIST = 'https://portal.example.test https://*.shop.example.test http://localhost:5173';
    const probes = (url: string) =>
        Promise.all([
            call(url + '/companies/list-companies'),
            postJson(url + '/inquiries/send-inquiry', {}),
            call(url + '/files/f-1'),
            call(url + '/health'),
            call(url + '/_dev/events'),
        ]);
    const denying = await serve(app);
    try {
        const answers = await probes(denying.url);
        assertEquals(answers.map((a) => a.status), [200, 400, 404, 200, 200]);
        assertEquals(answers.map((a) => headersOf(a, 'X-Frame-Options', 'Content-Security-Policy')), [
            ['DENY', DENY],
            ['DENY', DENY],
            ['DENY', DENY + '; sandbox'],
            ['DENY', DENY],
            ['DENY', DENY],
        ]);
    } finally {
        await denying.stop();
    }
    const allowing = await serve(app, { FRAME_ANCESTORS: LIST });
    try {
        const answers = await probes(allowing.url);
        const csp = `default-src 'none'; frame-ancestors ${LIST}`;
        assertEquals(answers.map((a) => headersOf(a, 'X-Frame-Options', 'Content-Security-Policy')), [
            [null, csp],
            [null, csp],
            [null, csp + '; sandbox'],
            [null, csp],
            ['DENY', DENY],
        ]);
    } finally {
        await allowing.stop();
    }
});
