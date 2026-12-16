// The fixes of 0.6.1 in a running app: an acting token of own sign-in, personal files, open points on a map, personal
// values in a call without a template, a mapped default, and timers on the app clock.

import { assert, assertEquals } from '@std/assert';
import postgres from 'postgres';
import { type App, BOTH, live } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, call, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { eventually, png, postParts } from './v04W3DoorsKit.ts';
import { clubApp } from './v061Kit.ts';

const own = await signer('EdDSA');
const PASSWORD = 'correct horse battery';
const DAY = 86_400_000;

/** A running club with a stand-in for the mail system, and its doors as functions. */
const clubLive = async (app: App, test: (club: ReturnType<typeof doorsOf>) => Promise<void>) => {
    const mails: { to: unknown }[] = [];
    const post = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
        mails.push(await request.json());
        return Response.json({});
    });
    const api = await serve(app, { POST_URL: `http://127.0.0.1:${post.addr.port}` });
    try {
        await test(doorsOf(api.url, mails));
    } catch (error) {
        throw new Error(`${(error as Error).message}\n--- app output ---\n${api.output().slice(-4000)}`);
    } finally {
        await api.stop();
        await post.shutdown();
    }
};

const doorsOf = (url: string, mails: { to: unknown }[]) => {
    const signIn = async (name: string) => {
        const answer = await postJson(url + '/auth/sign-in', { name, password: PASSWORD });
        assertEquals(answer.status, 200, answer.text);
        return answer.body as { accessToken: string; refreshToken: string };
    };
    return {
        url,
        mails,
        signIn,
        join: async (id: string, inMs = 365 * DAY) => {
            const remindAt = new Date(Date.now() + inMs).toISOString();
            const body = { id, email: `${id}@example.test`, password: PASSWORD, remindAt };
            const answer = await postJson(url + '/desk/join', body);
            assertEquals(answer.status, 200, answer.text);
            return (await signIn(body.email)).accessToken;
        },
        stored: async () =>
            (await call(url + '/_dev/events')).body as { event: string; payload: Record<string, unknown> }[],
        me: (token: string) => call(url + '/desk/me', { headers: bearer(token) }),
        act: (token: string, body: Record<string, unknown>) =>
            postJson(url + '/access/start-acting', { reason: 'ticket 42', ...body }, bearer(token)),
    };
};

for (const target of BOTH) {
    const files = replaceWith(await clubApp(target));
    /** The options of one test, with a personal store of its own. */
    const fresh = async () => ({
        targets: [target],
        files,
        env: {
            AUTH_PRIVATE_KEY: own.privatePem,
            DEV_CONSOLE: 'true',
            ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}),
        } as Record<string, string>,
    });
    const sqlOf = (app: App) => postgres(app.env.PG_URL ?? app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });

    live('start-acting answers a token that acts for the user until the session ends', await fresh(), async (app) => {
        await clubLive(app, async (club) => {
            const ann = await club.join('a-ann');
            await club.join('a-sup');
            const sql = sqlOf(app);
            try {
                await sql`UPDATE sign_in_accounts SET actors = '["helper"]'::jsonb WHERE account = 'a-sup'`;
                const session = await club.signIn('a-sup@example.test');
                const support = session.accessToken;

                assertEquals((await club.act(ann, { subject: 'a-sup' })).status, 403, 'a member may not act');
                const unknown = await club.act(support, { subject: 'a-none' });
                assertEquals([unknown.status, unknown.body.details.issues], [400, [{
                    path: ['subject'],
                    rule: 'account',
                }]]);
                assertEquals((await club.act(support, { subject: 'a-ann', tenant: 'other' })).status, 400);

                const started = await club.act(support, { subject: 'a-ann' });
                assertEquals(started.status, 200, started.text);
                assertEquals([started.body.subject, started.body.tokenType, started.body.expiresIn], [
                    'a-ann',
                    'Bearer',
                    900,
                ]);
                const acting = started.body.accessToken as string;
                const claims = JSON.parse(atob(acting.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
                assertEquals([claims.sub, claims.act, claims.exp - claims.iat], ['a-ann', { sub: 'a-sup' }, 900]);

                assert(await eventually(async () => (await club.me(acting)).body?.items?.[0]?.id === 'a-ann', 20_000));
                assertEquals((await club.me(support)).status, 403, 'the own token keeps the own rights');
                assertEquals(
                    (await club.act(acting, { subject: 'a-ann' })).status,
                    403,
                    'no acting from an acting token',
                );

                const end = () => postJson(club.url + '/access/end-acting', { subject: 'a-ann' }, bearer(support));
                assertEquals((await end()).status, 200);
                assertEquals((await club.me(acting)).status, 401, 'an ended session');

                const again = (await club.act(support, { subject: 'a-ann' })).body.accessToken as string;
                assertEquals((await club.me(again)).status, 200);
                await sql`UPDATE sign_in_accounts SET locked_at = now() WHERE account = 'a-ann'`;
                assertEquals((await club.me(again)).status, 401, 'a locked account');
                assertEquals((await club.act(support, { subject: 'a-ann' })).status, 400);
                await sql`UPDATE sign_in_accounts SET locked_at = NULL WHERE account = 'a-ann'`;
                assertEquals((await club.me(again)).status, 200);
                const out = await postJson(club.url + '/auth/sign-out', { refreshToken: session.refreshToken });
                assertEquals(out.status, 200);
                assertEquals((await club.me(again)).status, 401, 'the real person signed out');
            } finally {
                await sql.end();
            }
        });
    });

    live(
        'a personal file is read by the person its row is shown to, and only the newest one',
        await fresh(),
        async (app) => {
            await clubLive(app, async (club) => {
                const [ann, bob] = [await club.join('a-ann'), await club.join('a-bob')];
                const set = async (size: number) => {
                    const body = { id: 'a-ann', photo: png(size) };
                    const answer = await postParts(club.url + '/desk/set-photo', body, bearer(ann));
                    assertEquals(answer.status, 200, answer.text);
                };
                const photo = async () => (await club.me(ann)).body?.items?.[0]?.photo as string | undefined;
                const read = async (id: string, token: string | null) =>
                    (await call(`${club.url}/files/${id}`, { headers: token === null ? {} : bearer(token) })).status;
                await set(64);
                assert(await eventually(async () => typeof await photo() === 'string', 20_000));
                const first = (await photo())!;
                assertEquals([await read(first, ann), await read(first, bob), await read(first, null)], [
                    200,
                    403,
                    403,
                ]);
                await set(128);
                assert(await eventually(async () => await photo() !== first, 20_000));
                assertEquals([await read((await photo())!, ann), await read(first, ann)], [200, 403]);
            });
        },
    );

    live('a row without a point has null, no distance, and comes last', await fresh(), async (app) => {
        await clubLive(app, async (club) => {
            for (
                const place of [{ id: 'p-1', name: 'Open' }, { id: 'p-2', name: 'Zero', lat: 0, lng: 0 }, {
                    id: 'p-3',
                    name: 'Near',
                    lat: 51,
                    lng: 7,
                }]
            ) assertEquals((await postJson(club.url + '/desk/add-place', place)).status, 200);
            const find = () => call(club.url + '/desk/find-places?sort=distance&near=51,7');
            assert(await eventually(async () => (await find()).body?.total === 3, 20_000));
            const { items, hits } = (await find()).body;
            assertEquals(items.map((i: Record<string, unknown>) => [i.id, i.lat, i.lng]), [
                ['p-3', 51, 7],
                ['p-2', 0, 0],
                ['p-1', null, null],
            ]);
            assertEquals(JSON.stringify(hits).match(/"distance":/g)?.length, 2, JSON.stringify(hits));
        });
    });

    live(
        'a call without a template sends the personal value, and a mapping that gives null keeps the default',
        await fresh(),
        async (app) => {
            await clubLive(app, async (club) => {
                await club.join('a-ann');
                await club.join('big');
                assert(await eventually(() => Promise.resolve(club.mails.length === 2), 20_000));
                assertEquals(club.mails.map((m) => m.to).sort(), ['a-ann@example.test', 'big@example.test']);
                const lockers = async () =>
                    (await club.stored()).filter((e) => e.event.endsWith('locker-given'))
                        .map((e) => [e.payload.id, e.payload.big]).sort();
                assert(await eventually(async () => (await lockers()).length === 2, 20_000));
                assertEquals(await lockers(), [['a-ann', false], ['big', true]]);
            });
        },
    );

    live(
        'advance-clock fires a timer of a process manager that is due by the app clock',
        await fresh(),
        async (app) => {
            await clubLive(app, async (club) => {
                await club.join('a-ann', 30 * DAY);
                const types = async () => (await club.stored()).map((e) => e.event.split('.').at(-1));
                assert(await eventually(async () => (await types()).includes('locker-given'), 20_000));
                const clock = (days: number) => postJson(club.url + '/_dev/advance-clock', { days });
                assertEquals((await clock(29)).status, 200);
                await new Promise((resolve) => setTimeout(resolve, 2_000));
                assertEquals((await types()).includes('locker-checked'), false, 'not yet due');
                assertEquals((await clock(2)).status, 200);
                assert(
                    await eventually(async () => (await types()).includes('locker-checked'), 20_000),
                    'the timer fires',
                );
            });
        },
    );
}
