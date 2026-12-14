// Own sign-in under abuse (R15-69 to R15-73, R15-79, R15-80): the register race, atomic failure counts, the client
// address behind a proxy, mail limits, the Argon2id cap, the issuer and the previous key, and what ends a token early.

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import postgres from 'postgres';
import { askApp } from './family.ts';
import { type App, live } from './live.ts';
import { type Answer, bearer, call, deliveryServer, postJson, serve, signer, v04App } from './v04DoorsKit.ts';

const own = await signer('EdDSA');
const signInFiles = await v04App('v04-sign-in', 'nimbus-postgres');

const withSignIn = (files: Map<string, string>): void => {
    files.clear();
    for (const [path, text] of signInFiles) files.set(path, text);
};

const BASE = {
    targets: ['nimbus-postgres' as const],
    files: withSignIn,
    env: { AUTH_PRIVATE_KEY: own.privatePem, DEV_CONSOLE: 'true' },
};

const PASSWORD = 'correct horse battery';

type Doors = {
    url: string;
    delivery: ReturnType<typeof deliveryServer>;
    register: (id: string, email: string, headers?: Record<string, string>) => Promise<Answer>;
    signIn: (name: string, password?: string, headers?: Record<string, string>) => Promise<Answer>;
    refresh: (refreshToken: string) => Promise<Answer>;
    notes: (access: string) => Promise<Answer>;
    sql: ReturnType<typeof postgres>;
};

/** A running sign-in app with a delivery stub and its doors. */
const running = async (app: App, env: Record<string, string>, test: (doors: Doors) => Promise<void>) => {
    const delivery = deliveryServer();
    const api = await serve(app, { SIGN_IN_DELIVERY_URL: delivery.url, ...env });
    const url = api.url;
    const sql = postgres(app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });
    try {
        await test({
            url,
            delivery,
            register: (id, email, headers = {}) =>
                postJson(url + '/accounts/register', { id, email, password: PASSWORD }, headers),
            signIn: (name, password = PASSWORD, headers = {}) =>
                postJson(url + '/auth/sign-in', { name, password }, headers),
            refresh: (refreshToken) => postJson(url + '/auth/refresh', { refreshToken }),
            notes: (access) => call(url + '/notebook/my-notes', { headers: bearer(access) }),
            sql,
        });
    } catch (error) {
        throw new Error(`${(error as Error).message}\n--- app output ---\n${api.output().slice(-4000)}`);
    } finally {
        await sql.end();
        await api.stop();
        await delivery.close();
    }
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 1_000));
const statusCounts = (answers: Answer[]) =>
    answers.reduce<Record<number, number>>((counts, a) => ({ ...counts, [a.status]: (counts[a.status] ?? 0) + 1 }), {});

// blueprint-test: R15-69.register-race
live('parallel registers of one id leave one account, and the winner can sign in', BASE, async (app) => {
    await running(app, {}, async (doors) => {
        // The moment of the race: another request holds the reservation of the id and has not sent its command yet.
        await doors.sql`
            INSERT INTO sign_in_accounts (name, account, tenant, actors, confirmed_at, created_at)
            VALUES ('other@example.org', 'cy', NULL, '["writer"]'::jsonb, NULL, now())`;
        const late = await doors.register('cy', 'cy@example.org');
        assertEquals([late.status, late.body?.details?.errorCode], [409, 'SUBJECT_NOT_PRISTINE'], late.text);

        const answers = await Promise.all(
            Array.from({ length: 80 }, (_, i) => doors.register('bob', `bob${i}@example.org`)),
        );
        const counts = statusCounts(answers);
        assertEquals(counts, { 200: 1, 409: 79 }, JSON.stringify(counts));
        const winner = `bob${answers.findIndex((a) => a.status === 200)}@example.org`;
        const rows = await doors.sql`SELECT name FROM sign_in_accounts WHERE account = 'bob'`;
        assertEquals(rows.map((r) => r.name), [winner]);
        assertEquals((await doors.signIn(winner)).status, 200);
        await settle();
        assertEquals(doors.delivery.got.filter((d) => d.purpose === 'confirm').length, 1);
    });
});

// blueprint-test: R15-69.prepared-at-boot
live('the first register after a start with HTTP isolates answers 200, not 500', BASE, async (app) => {
    await running(app, { APP_CPUS: '2' }, async (doors) => {
        const first = await doors.register('a-1', 'ada@example.org');
        assertEquals(first.status, 200, first.text);
    });
});

// blueprint-test: R15-70.atomic-count
live('a burst of wrong passwords runs at most five hashes and waits at most a minute', BASE, async (app) => {
    await running(app, {}, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        const answers = await Promise.all(
            Array.from({ length: 20 }, () => doors.signIn('ada@example.org', 'wrong password!')),
        );
        const counts = statusCounts(answers);
        assertEquals(counts, { 401: 5, 429: 15 }, JSON.stringify(counts));
        const waits = await doors.sql`
            SELECT key, extract(epoch FROM (wait_until - now())) AS left FROM sign_in_failures ORDER BY key`;
        const name = waits.find((w) => w.key === 'name:ada@example.org')!;
        assert(Number(name.left) > 0 && Number(name.left) <= 60, `the name waits ${name.left} s`);
        for (const answer of answers.filter((a) => a.status === 429)) {
            assert(Number(answer.headers.get('retry-after')) <= 60, answer.headers.get('retry-after') ?? '');
        }
    });
});

// blueprint-test: R15-70.address-locks-name-does-not
live('the name wait ends for the real user; another address counts on its own', BASE, async (app) => {
    await running(app, { TRUSTED_PROXIES: '127.0.0.1/32' }, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        const stranger = { 'x-forwarded-for': '203.0.113.66' };
        for (let i = 0; i < 5; i++) await doors.signIn('ada@example.org', 'wrong password!', stranger);
        const person = { 'x-forwarded-for': '198.51.100.7' };
        const locked = await doors.signIn('ada@example.org', PASSWORD, person);
        assertEquals(locked.status, 429);
        // The test clock: the name's wait is over.
        await doors.sql`UPDATE sign_in_failures SET wait_until = now() WHERE key = 'name:ada@example.org'`;
        assertEquals((await doors.signIn('ada@example.org', PASSWORD, person)).status, 200);
        const counts = await doors.sql`SELECT key, count FROM sign_in_failures ORDER BY key`;
        assertEquals(counts.map((r) => [r.key, r.count]), [
            ['address:198.51.100.7', 0],
            ['address:203.0.113.66', 5],
        ]);
    });
});

// blueprint-test: R15-71.client-address
Deno.test('the client address: the peer, or the rightmost untrusted X-Forwarded-For hop; IPv6 by /64', async () => {
    const answer = await askApp(
        signInFiles,
        `
import { clientAddress, trustedProxies } from './src/shared/gate.ts';
const at = (peer, forwarded, proxies) => {
    Deno.env.set('TRUSTED_PROXIES', proxies);
    const c = { env: { remoteAddr: { hostname: peer } }, req: { header: () => forwarded } };
    return clientAddress(c);
};
let bad = 'accepted';
try { trustedProxies('10.0.0.0/33'); } catch (e) { bad = e.name; }
return [
    at('127.0.0.1', '203.0.113.9', ''),
    at('127.0.0.1', '203.0.113.9', '127.0.0.1/32'),
    at('127.0.0.1', '1.2.3.4, 203.0.113.9, 10.1.2.3', '127.0.0.1, 10.0.0.0/8'),
    at('127.0.0.1', 'garbage, 198.51.100.7', '127.0.0.1/32'),
    at('198.51.100.1', '203.0.113.9', '127.0.0.1/32'),
    at('2001:db8:1:2:3:4:5:6', undefined, ''),
    at('2001:db8:1:2:ffff::1', undefined, ''),
    at('::ffff:192.0.2.1', undefined, ''),
    at('::1', '2001:db8:aa:bb::7', '::1/128'),
    bad,
];`,
    );
    assertEquals(answer, [
        '127.0.0.1',
        '203.0.113.9',
        '203.0.113.9',
        '198.51.100.7',
        '198.51.100.1',
        '2001:db8:1:2::/64',
        '2001:db8:1:2::/64',
        '192.0.2.1',
        '2001:db8:aa:bb::/64',
        'Misconfigured',
    ]);
});

// blueprint-test: R15-71.proxy-keys
live(
    'behind a trusted proxy two clients count apart; a forged header without one changes nothing',
    BASE,
    async (app) => {
        await running(app, { TRUSTED_PROXIES: '127.0.0.1/32' }, async (doors) => {
            await doors.signIn('x@example.org', 'wrong password!', { 'x-forwarded-for': '203.0.113.1' });
            await doors.signIn('y@example.org', 'wrong password!', { 'x-forwarded-for': '203.0.113.2' });
            const keys = await doors.sql`SELECT key FROM sign_in_failures WHERE key LIKE 'address:%' ORDER BY key`;
            assertEquals(keys.map((k) => k.key), ['address:203.0.113.1', 'address:203.0.113.2']);
        });
    },
);

live('without TRUSTED_PROXIES a forged X-Forwarded-For does not change the address', BASE, async (app) => {
    await running(app, {}, async (doors) => {
        await doors.signIn('x@example.org', 'wrong password!', { 'x-forwarded-for': '203.0.113.1' });
        const keys = await doors.sql`SELECT key FROM sign_in_failures WHERE key LIKE 'address:%'`;
        assertEquals(keys.map((k) => k.key), ['address:127.0.0.1']);
    });
});

// blueprint-test: R15-72.reset-mail-limit
live(
    'a name gets three mails an hour: six reset requests after a register send two, each answered the same',
    BASE,
    async (app) => {
        await running(app, {}, async (doors) => {
            await doors.register('a-1', 'ada@example.org');
            const answers = [];
            for (let i = 0; i < 6; i++) {
                answers.push(await postJson(doors.url + '/auth/reset-request', { name: 'ada@example.org' }));
            }
            assertEquals(new Set(answers.map((a) => `${a.status} ${a.text}`)).size, 1);
            assertEquals(answers[0].status, 202);
            await settle();
            // The confirmation mail of the register counts on the name too.
            assertEquals(doors.delivery.got.map((d) => d.purpose).sort(), ['confirm', 'reset', 'reset']);
        });
    },
);

// blueprint-test: R15-72.reset-confirms
live('a reset proves the mailbox: an account never confirmed is confirmed after a reset', BASE, async (app) => {
    await running(app, {}, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        await postJson(doors.url + '/auth/reset-request', { name: 'ada@example.org' });
        await settle();
        const mail = doors.delivery.got.find((d) => d.purpose === 'reset');
        assert(mail !== undefined, 'a reset token was delivered');
        const confirmed = async () =>
            (await doors
                .sql`SELECT confirmed_at IS NOT NULL AS c FROM sign_in_accounts WHERE account = ${mail.account}`)[0].c;
        assertEquals(await confirmed(), false);
        const answer = await postJson(doors.url + '/auth/reset', { token: mail.token, newPassword: PASSWORD + ' 2' });
        assertEquals(answer.status, 204);
        assertEquals(await confirmed(), true);
    });
});

// blueprint-test: R15-72.register-mail-limit
live('twelve registers from one address send ten confirmation mails; every register answers 200', BASE, async (app) => {
    await running(app, {}, async (doors) => {
        const answers = [];
        for (let i = 0; i < 12; i++) answers.push(await doors.register(`a-${i}`, `p${i}@example.org`));
        assertEquals(answers.map((a) => a.status), Array(12).fill(200));
        await settle();
        assertEquals(doors.delivery.got.filter((d) => d.purpose === 'confirm').length, 10);
    });
});

// blueprint-test: R15-73.argon-cap
live('a flood of open-door hashes answers 503 BUSY with Retry-After beyond the cap, never 500', BASE, async (app) => {
    await running(app, { TRUSTED_PROXIES: '127.0.0.1/32' }, async (doors) => {
        const registers = await Promise.all(
            Array.from({ length: 200 }, (_, i) => doors.register(`r-${i}`, `r${i}@example.org`)),
        );
        const signIns = await Promise.all(
            Array.from(
                { length: 200 },
                (_, i) => doors.signIn(`n${i}@example.org`, 'wrong password!', { 'x-forwarded-for': `10.9.${i}.1` }),
            ),
        );
        const counts = { registers: statusCounts(registers), signIns: statusCounts(signIns) };
        // The register hashes in the write path, one at a time; it may pass the cap, but never answers 500.
        assert(Object.keys(counts.registers).every((code) => ['200', '503'].includes(code)), JSON.stringify(counts));
        assertEquals(Object.keys(counts.signIns).sort(), ['401', '503'], JSON.stringify(counts));
        for (const busy of signIns.filter((a) => a.status === 503)) {
            assertEquals([busy.body.details.errorCode, busy.headers.get('retry-after')], ['BUSY', '1']);
        }
        assertEquals((await call(doors.url + '/health/ready')).status, 200);
    });
});

// blueprint-test: R15-79.issuer-and-old-key
Deno.test('own tokens: a wrong iss is refused; the previous key verifies one access lifetime only', async () => {
    const next = await signer('EdDSA');
    const old = await signer('EdDSA');
    const stranger = await signer('EdDSA');
    const answer = await askApp(
        signInFiles,
        `
import { importSigningKey, KeySource, readAuthSettings, signJwt } from './src/shared/token.ts';
const vars = { KEY: input.next, AUTH_ISSUE_KEY_OLD: input.old, APP_BASE_URL: 'https://notes.example.org/' };
const settings = readAuthSettings('auth:\\n  issue:\\n    privateKey: \${KEY}\\n  audience: notes\\n', (n) => vars[n]);
const keys = new KeySource(settings);
await keys.loadFixed();
const now = Math.floor(Date.now() / 1000);
const claims = { sub: 'a-1', aud: 'notes', iat: now, exp: now + 600, jti: 'f.x', iss: 'https://notes.example.org' };
const sign = async (pem, more = {}) => signJwt({ ...claims, ...more }, await importSigningKey(pem));
const run = async (token) => keys.verify(await token).then(() => 'passes', (e) => e.reason);
const served = keys.ownKeys().length;
const out = [
    await run(sign(input.next, { iss: 'https://other.example.org' })),
    await run(sign(input.next)),
    await run(sign(input.old)),
    await run(sign(input.stranger)),
    served,
];
keys.previousUntil = Date.now() - 1;
out.push(await run(sign(input.old)), keys.ownKeys().length);
return out;`,
        { next: next.privatePem, old: old.privatePem, stranger: stranger.privatePem },
    );
    assertEquals(answer, [
        'the issuer differs',
        'passes',
        'passes',
        (answer as string[])[3],
        2,
        (answer as string[])[5],
        1,
    ]);
    assert(String((answer as string[])[3]).startsWith('no key of type EdDSA'), String((answer as string[])[3]));
    assert(String((answer as string[])[5]).startsWith('no key of type EdDSA'), String((answer as string[])[5]));
});

// blueprint-test: R15-80.lock-actors-session-max
live('a lock, a changed actor list and the session limit end a live token at its next request', BASE, async (app) => {
    await running(app, {}, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        await doors.register('b-1', 'bea@example.org');
        const pair = (await doors.signIn('ada@example.org')).body;
        assertEquals((await doors.notes(pair.accessToken)).status, 200);

        await doors.sql`UPDATE sign_in_accounts SET actors = '[]'::jsonb WHERE account = 'a-1'`;
        assertEquals((await doors.notes(pair.accessToken)).status, 403);
        await doors.sql`UPDATE sign_in_accounts SET actors = '["writer"]'::jsonb WHERE account = 'a-1'`;
        assertEquals((await doors.notes(pair.accessToken)).status, 200);

        // Another account's subject in a live family of a-1.
        const forged = await app.ask(
            `
import { importSigningKey, signJwt } from './src/shared/token.ts';
const [, body] = input.token.split('.');
const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0))));
return await signJwt({ ...payload, sub: 'b-1' }, await importSigningKey(Deno.env.get('AUTH_PRIVATE_KEY')));`,
            { token: pair.accessToken },
        ) as string;
        assertEquals((await doors.notes(forged)).status, 401);

        await doors.sql`UPDATE sign_in_accounts SET locked_at = now() WHERE account = 'a-1'`;
        assertEquals((await doors.notes(pair.accessToken)).status, 401);
        assertEquals((await doors.refresh(pair.refreshToken)).status, 401);
        assertEquals((await doors.signIn('ada@example.org')).status, 401);
        await doors.sql`UPDATE sign_in_accounts SET locked_at = NULL WHERE account = 'a-1'`;

        const later = (await doors.signIn('ada@example.org')).body;
        const rotated = (await doors.refresh(later.refreshToken)).body;
        assertNotEquals(rotated.refreshToken, undefined);
        // The test clock: the family began 31 days ago, however often it was refreshed since.
        await doors.sql`
            UPDATE sessions SET family_started_at = now() - interval '31 days', created_at = now() - interval '31 days'
            WHERE account = 'a-1'`;
        assertEquals((await doors.notes(rotated.accessToken)).status, 401);
        assertEquals((await doors.refresh(rotated.refreshToken)).status, 401);
        assertEquals((await doors.signIn('ada@example.org')).status, 200);
    });
});

// blueprint-test: R15-80.ops-lock-account
live(
    'ops lock-account ends the tokens of an account at once; unlock-account lets a new sign-in pass',
    BASE,
    async (app) => {
        await running(app, {}, async (doors) => {
            await doors.register('a-1', 'ada@example.org');
            const pair = (await doors.signIn('ada@example.org')).body;
            assertEquals((await doors.notes(pair.accessToken)).status, 200);
            assertEquals(await app.ops('lock-account', 'ADA@example.org'), { code: 0, answer: { locked: 'a-1' } });
            assertEquals((await doors.notes(pair.accessToken)).status, 401);
            assertEquals((await doors.refresh(pair.refreshToken)).status, 401);
            assertEquals((await doors.signIn('ada@example.org')).status, 401);
            assertEquals((await app.ops('lock-account', 'nobody@example.org')).code, 2);
            assertEquals(await app.ops('unlock-account', 'ada@example.org'), { code: 0, answer: { unlocked: 'a-1' } });
            const next = (await doors.signIn('ada@example.org')).body;
            assertEquals((await doors.notes(next.accessToken)).status, 200);
        });
    },
);

// blueprint-test: R15-68.runtime-claim-paths
Deno.test('a claim path edited into auth.yaml after generation cannot walk into Object.prototype', async () => {
    const answer = await askApp(
        signInFiles,
        `
import { claimAt, readAuthSettings } from './src/shared/token.ts';
const vars = { KEY: input.key, APP_BASE_URL: 'https://notes.example.org/' };
const read = (path) => {
    try {
        readAuthSettings(\`auth:\\n  issue:\\n    privateKey: \\\${KEY}\\n  audience: notes\\n  claims:\\n    subject: \${path}\\n\`, (n) => vars[n]);
        return 'accepted';
    } catch (error) {
        return 'refused';
    }
};
return [read('constructor.name'), read('a.__proto__'), read('user.id'), typeof claimAt({}, 'constructor'), claimAt({ user: { id: 'u-1' } }, 'user.id')];`,
        { key: own.privatePem },
    );
    assertEquals(answer, ['refused', 'refused', 'accepted', 'undefined', 'u-1']);
});
