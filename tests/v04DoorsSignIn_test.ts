// Own sign-in in a running app (0004 section 10, R15-22 to R15-28): register, sign in, refresh, sign out, change and
// reset a password, confirm, and nothing secret anywhere.

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import postgres from 'postgres';
import { type App, live } from './live.ts';
import {
    type Answer,
    bearer,
    call,
    deliveryServer,
    postJson,
    replaceWith,
    serve,
    signer,
    v04App,
} from './v04DoorsKit.ts';

const own = await signer('EdDSA');
const BASE = {
    targets: ['nimbus-postgres' as const],
    files: replaceWith(await v04App('v04-sign-in', 'nimbus-postgres')),
    env: { AUTH_PRIVATE_KEY: own.privatePem, DEV_CONSOLE: 'true' },
};

const PASSWORD = 'correct horse battery';

/** A running sign-in app with a delivery stub, and its doors as functions. */
const signInApp = async (app: App, test: (doors: Awaited<ReturnType<typeof doorsOf>>) => Promise<void>) => {
    const delivery = deliveryServer();
    const api = await serve(app, { SIGN_IN_DELIVERY_URL: delivery.url });
    try {
        await test(await doorsOf(api.url, delivery, api.output));
    } catch (error) {
        throw new Error(`${(error as Error).message}\n--- app output ---\n${api.output().slice(-4000)}`);
    } finally {
        await api.stop();
        await delivery.close();
    }
};

const doorsOf = (url: string, delivery: ReturnType<typeof deliveryServer>, output: () => string) => {
    const answers: Answer[] = [];
    const kept = async (answer: Promise<Answer>) => {
        const a = await answer;
        answers.push(a);
        return a;
    };
    const tokenFor = async (account: string, purpose: string) => {
        const deadline = Date.now() + 10_000;
        for (;;) {
            const found = delivery.got.filter((d) => d.account === account && d.purpose === purpose).at(-1);
            if (found !== undefined) return found.token;
            if (Date.now() > deadline) throw new Error(`no ${purpose} token for ${account}`);
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    };
    return {
        url,
        answers,
        output,
        delivery,
        register: (id: string, email: string, password = PASSWORD) =>
            kept(postJson(url + '/accounts/register', { id, email, password })),
        signIn: (name: string, password = PASSWORD) => kept(postJson(url + '/auth/sign-in', { name, password })),
        refresh: (refreshToken: string) => kept(postJson(url + '/auth/refresh', { refreshToken })),
        signOut: (refreshToken: string) => kept(postJson(url + '/auth/sign-out', { refreshToken })),
        notes: (access: string) => kept(call(url + '/notebook/my-notes', { headers: bearer(access) })),
        tokenFor,
    };
};

const sqlOf = (app: App) => postgres(app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });

// blueprint-test: R15-4.private-cache
live('the sign-in doors answer Cache-Control private, no-store, also when they refuse', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        assertEquals((await doors.register('a-1', 'ada@example.org')).status, 200, doors.answers.at(-1)?.text);
        const passed = await doors.signIn('ada@example.org');
        const refused = await doors.signIn('ada@example.org', 'wrong password!');
        const gated = await doors.notes(passed.body.accessToken);
        assertEquals([passed.status, refused.status, gated.status], [200, 401, 200]);
        for (const answer of [passed, refused, gated]) {
            assertEquals(answer.headers.get('cache-control'), 'private, no-store');
        }
    });
});

// blueprint-test: R15-22.unknown-name-same
live('an unknown name and a wrong password answer the same body, and both verify a hash', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        const timed = async (name: string, password: string) => {
            const started = performance.now();
            const answer = await doors.signIn(name, password);
            return { answer, ms: performance.now() - started };
        };
        const wrong = await timed('ada@example.org', 'wrong password!');
        const unknown = await timed('nobody@example.org', 'wrong password!');
        assertEquals([wrong.answer.status, unknown.answer.status], [401, 401]);
        assertEquals(wrong.answer.text, unknown.answer.text);
        assertEquals(wrong.answer.body.details.errorCode, 'SIGN_IN_FAILED');
        // One Argon2id run at m = 19 MiB takes tens of milliseconds; a lookup alone would not.
        assert(unknown.ms > 20 && wrong.ms > 20, `${unknown.ms} ms and ${wrong.ms} ms`);
        assert(Math.abs(unknown.ms - wrong.ms) < Math.max(unknown.ms, wrong.ms), `${unknown.ms} vs ${wrong.ms}`);
    });
});

// blueprint-test: R15-23.slow-down
live('the sixth failure answers 429 with Retry-After; a success clears the name', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        await doors.register('a-2', 'bob@example.org');
        assertEquals((await doors.signIn('BOB@example.org', 'wrong password!')).status, 401);
        assertEquals((await doors.signIn('bob@example.org')).status, 200);
        const sql = sqlOf(app);
        try {
            const keys = async () => (await sql`SELECT key FROM sign_in_failures ORDER BY key`).map((r) => r.key);
            assertEquals((await keys()).filter((k) => k.startsWith('name:')), []);
            const statuses = [];
            for (let i = 0; i < 4; i++) {
                statuses.push((await doors.signIn('ada@example.org', 'wrong password!')).status);
            }
            const sixth = await doors.signIn('ada@example.org');
            statuses.push(sixth.status);
            assertEquals(statuses, [401, 401, 401, 401, 429]);
            assertEquals(sixth.body.details.errorCode, 'TOO_MANY_ATTEMPTS');
            const after = Number(sixth.headers.get('retry-after'));
            assert(after > 0 && after <= 60, String(after));
        } finally {
            await sql.end();
        }
    });
});

// blueprint-test: R15-25.refresh-reuse
live('a refresh rotates the pair; a reused refresh token ends its whole family', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        const first = (await doors.signIn('ada@example.org')).body;
        const second = await doors.refresh(first.refreshToken);
        assertEquals(second.status, 200);
        assertNotEquals(second.body.refreshToken, first.refreshToken);
        assertEquals((await doors.notes(second.body.accessToken)).status, 200);
        const reused = await doors.refresh(first.refreshToken);
        assertEquals([reused.status, reused.body.details.errorCode], [401, 'TOKEN_INVALID']);
        assertEquals((await doors.refresh(second.body.refreshToken)).status, 401);
        assertEquals((await doors.notes(second.body.accessToken)).status, 401);
        // Sign-out ends a fresh family the same way.
        const third = (await doors.signIn('ada@example.org')).body;
        assertEquals((await doors.signOut(third.refreshToken)).status, 200);
        assertEquals((await doors.notes(third.accessToken)).status, 401);
        assertEquals((await doors.refresh(third.refreshToken)).status, 401);
    });
});

// blueprint-test: R15-26.single-use-tokens
live('a reset token works once and not after 30 minutes; a confirmation token confirms once', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        const requested = await postJson(doors.url + '/auth/reset-request', { name: 'ada@example.org' });
        const unknown = await postJson(doors.url + '/auth/reset-request', { name: 'nobody@example.org' });
        assertEquals([requested.status, unknown.status, requested.text], [202, 202, unknown.text]);
        const token = await doors.tokenFor('a-1', 'reset');
        const reset = (t: string) => postJson(doors.url + '/auth/reset', { token: t, password: 'a new password 1' });
        assertEquals((await reset(token)).status, 200);
        assertEquals((await reset(token)).status, 401);
        assertEquals((await doors.signIn('ada@example.org')).status, 401);
        assertEquals((await doors.signIn('ada@example.org', 'a new password 1')).status, 200);
        await postJson(doors.url + '/auth/reset-request', { name: 'ada@example.org' });
        await new Promise((resolve) => setTimeout(resolve, 300));
        const late = doors.delivery.got.filter((d) => d.purpose === 'reset').at(-1)!.token;
        assertNotEquals(late, token);
        const sql = sqlOf(app);
        try {
            // The clock of the test: the token is 30 minutes old.
            await sql`UPDATE sign_in_tokens SET expires_at = now() - interval '1 second' WHERE purpose = 'reset' AND used_at IS NULL`;
        } finally {
            await sql.end();
        }
        assertEquals((await reset(late)).status, 401);
        const confirm = await doors.tokenFor('a-1', 'confirm');
        const confirmed = (t: string) => postJson(doors.url + '/auth/confirm', { token: t });
        assertEquals([(await confirmed(confirm)).status, (await confirmed(confirm)).status], [200, 401]);
    });
});

// blueprint-test: R15-27.password-change-ends-sessions
live('a password change ends every other session and keeps the calling one', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        const calling = (await doors.signIn('ada@example.org')).body;
        const elsewhere = (await doors.signIn('ada@example.org')).body;
        const change = (access: string | null, body: unknown) =>
            postJson(doors.url + '/auth/change-password', body, access === null ? {} : bearer(access));
        assertEquals((await change(null, { currentPassword: PASSWORD, newPassword: 'another password' })).status, 401);
        const short = await change(calling.accessToken, { currentPassword: PASSWORD, newPassword: 'short' });
        assertEquals([short.status, short.body.details.issues], [400, [{
            path: ['newPassword'],
            rule: 'minLength',
            limit: 10,
        }]]);
        assertEquals(
            (await change(calling.accessToken, { currentPassword: PASSWORD, newPassword: 'another password' })).status,
            200,
        );
        assertEquals((await doors.notes(calling.accessToken)).status, 200);
        assertEquals((await doors.refresh(calling.refreshToken)).status, 200);
        assertEquals((await doors.notes(elsewhere.accessToken)).status, 401);
        assertEquals((await doors.refresh(elsewhere.refreshToken)).status, 401);
        assertEquals((await doors.signIn('ada@example.org', 'another password')).status, 200);
    });
});

// blueprint-test: R15-28.no-secrets-anywhere
// blueprint-test: R15-93.delivery-url
live(
    'no password, token or hash in the log, an answer, an error body, /_dev or the sign-in tables',
    BASE,
    async (app) => {
        await signInApp(app, async (doors) => {
            await doors.register('a-1', 'ada@example.org');
            await doors.signIn('ada@example.org', 'wrong password!');
            const pair = (await doors.signIn('ada@example.org')).body;
            const next = (await doors.refresh(pair.refreshToken)).body;
            await doors.refresh(pair.refreshToken);
            await postJson(doors.url + '/auth/reset-request', { name: 'ada@example.org' });
            const reset = await doors.tokenFor('a-1', 'reset');
            const confirm = await doors.tokenFor('a-1', 'confirm');
            const secrets = [
                PASSWORD,
                'wrong password!',
                pair.refreshToken,
                next.refreshToken,
                reset,
                confirm,
                '$argon2id$',
            ];
            const dev = await call(doors.url + '/_dev/events');
            const sql = sqlOf(app);
            let tables = '';
            try {
                for (const table of ['sessions', 'sign_in_tokens', 'sign_in_failures', 'sign_in_accounts']) {
                    const rows = await sql.unsafe(`SELECT * FROM ${table}`);
                    tables += JSON.stringify(rows);
                }
            } finally {
                await sql.end();
            }
            const bodies = doors.answers.filter((a) => a.status >= 400 || !a.text.includes('accessToken')).map((a) =>
                a.text
            );
            const places: [string, string][] = [
                ['log', doors.output()],
                ['answers', bodies.join('\n')],
                ['dev', dev.text],
                ['tables', tables],
            ];
            const found = places.flatMap(([place, text]) =>
                secrets.filter((s) => text.includes(s)).map((s) => `${place}: ${s.slice(0, 12)}`)
            );
            assertEquals(found, []);
        });
    },
);

// blueprint-test: R15-1.order-of-refusals
live(
    'a door that needs a confirmed account refuses before the field check, and passes after confirm',
    BASE,
    async (app) => {
        await signInApp(app, async (doors) => {
            await doors.register('a-1', 'ada@example.org');
            const access = (await doors.signIn('ada@example.org')).body.accessToken;
            const write = (body: unknown) => postJson(doors.url + '/notebook/write-note', body, bearer(access));
            const refused = await write({ id: 'n-1' });
            assertEquals([refused.status, refused.body.details], [403, {
                errorCode: 'NOT_CONFIRMED',
                door: 'write-note',
            }]);
            assertEquals(
                (await postJson(doors.url + '/auth/confirm', { token: await doors.tokenFor('a-1', 'confirm') })).status,
                200,
            );
            const fields = await write({ id: 'n-1' });
            assertEquals([fields.status, fields.body.error], [400, 'INVALID_INPUT']);
        });
    },
);

// blueprint-test: R15-91.auth-bodies
// blueprint-test: R15-92.auth-ok
live('reset takes { token, password }; the doors that hand nothing back answer 200 { ok: true }', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        const confirmed = await postJson(doors.url + '/auth/confirm', {
            token: await doors.tokenFor('a-1', 'confirm'),
        });
        await postJson(doors.url + '/auth/reset-request', { name: 'ada@example.org' });
        const token = await doors.tokenFor('a-1', 'reset');
        const reset = (body: unknown) => postJson(doors.url + '/auth/reset', body);
        const old = await reset({ token, newPassword: 'a new password 1' });
        const short = await reset({ token, password: 'short' });
        const passed = await reset({ token, password: 'a new password 1' });
        const session = (await doors.signIn('ada@example.org', 'a new password 1')).body;
        const changed = await postJson(
            doors.url + '/auth/change-password',
            { currentPassword: 'a new password 1', newPassword: 'another password' },
            bearer(session.accessToken),
        );
        const out = await doors.signOut(session.refreshToken);
        assertEquals(
            {
                old: [old.status, old.body.details.issues],
                short: [short.status, short.body.details.issues],
                done: [confirmed, passed, changed, out].map((a) => [a.status, a.body]),
            },
            {
                old: [400, [{ path: ['password'], rule: 'required' }]],
                short: [400, [{ path: ['password'], rule: 'minLength', limit: 10 }]],
                done: [[200, { ok: true }], [200, { ok: true }], [200, { ok: true }], [200, { ok: true }]],
            },
        );
    });
});

// blueprint-test: R15-94.clock-ages-sign-in
live('advance-clock ages the sign-in tables: a mail window runs out, and so does a reset token', BASE, async (app) => {
    await signInApp(app, async (doors) => {
        await doors.register('a-1', 'ada@example.org');
        await doors.tokenFor('a-1', 'confirm');
        const request = () => postJson(doors.url + '/auth/reset-request', { name: 'ada@example.org' });
        const resets = async () => {
            await new Promise((resolve) => setTimeout(resolve, 500));
            return doors.delivery.got.filter((d) => d.purpose === 'reset').length;
        };
        // MAIL_PER_NAME is 3 an hour, and the confirmation mail was the first.
        for (let i = 0; i < 3; i++) await request();
        const held = await resets();
        const clock = (minutes: number) => postJson(doors.url + '/_dev/advance-clock', { minutes });
        await clock(61);
        await request();
        const after = await resets();
        const token = doors.delivery.got.filter((d) => d.purpose === 'reset').at(-1)!.token;
        await clock(31);
        const late = await postJson(doors.url + '/auth/reset', { token, password: 'a new password 1' });
        assertEquals([held, after, late.status], [2, 3, 401]);
    });
});
