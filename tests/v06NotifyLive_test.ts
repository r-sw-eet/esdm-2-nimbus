// Notifications (0020) in a running app on real stores, both targets: the directory from requests, the acting
// token on the doors, one row per key when an event is handled twice, the inbox through a read model rebuild, and
// PostgreSQL as a must on EventSourcingDB.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, nowS, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { privateTest } from './v06Kit.ts';
import { MODEL_FILE, notifyApp, until, withoutHost } from './v06NotifyKit.ts';

const key = await signer('EdDSA');
const HOUR_S = 3_600;
/** The push channel needs its VAPID key (R17-40) and SECRETS_KEY for the sealed endpoints (R17-46). */
const PUSH_ENV = {
    PUSH_VAPID_PRIVATE_KEY: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    PUSH_VAPID_SUBJECT: 'mailto:push@localhost.test',
    SECRETS_KEY: '01'.repeat(32),
};

const generatorTarget = (target: TargetName) => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres';

/** The example with a1 allowed to act for others (0004 section 7), so an acting token exists. */
const withActing = {
    ...withoutHost,
    [MODEL_FILE]: (text: string) =>
        withoutHost[MODEL_FILE]!(text).replace(
            'esdm-extensions.io/role-admins: company-admin',
            'esdm-extensions.io/role-admins: company-admin\n    esdm-extensions.io/acting-as: company-admin',
        ),
};

const dropPg = async (url: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(Deno.env.get('ESDM_IT_POSTGRES_URL')!, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

/** Rows of PostgreSQL of the app, read by the test itself. */
const pgRows = async (url: string, text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
        return [...await sql.unsafe(text, params as never)];
    } finally {
        await sql.end();
    }
};

const notifyLive = (name: string, test: (app: App, pgUrl: string) => Promise<void>): void => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        privateTest(`${target}: ${name}`, async () => {
            const generated = await notifyApp(generatorTarget(target), withActing);
            assertEquals(generated.code, 0, generated.log.join('\n'));
            const pg = target === 'nimbus-esdb' ? await freshDatabase() : null;
            try {
                await withApp(target, {
                    files: replaceWith(generated.files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        APP_BASE_URL: 'https://app.example',
                        ...PUSH_ENV,
                        ...(pg === null ? {} : { PG_URL: pg }),
                    },
                }, (app) => test(app, pg ?? app.env.POSTGRES_URL));
            } finally {
                if (pg !== null) await dropPg(pg);
            }
        });
    }
};

const ok = (answer: Answer, what: string): Answer => {
    assertEquals(answer.status, 200, `${what}: ${answer.text}`);
    return answer;
};

const put = (url: string, body: unknown, as: string): Promise<Answer> =>
    call(url, {
        method: 'PUT',
        headers: { ...bearer(as), 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });

// blueprint-test: R17-26.directory-from-requests
// blueprint-test: R17-37.acting
// blueprint-test: R17-28.unique-keys
// blueprint-test: R17-33.not-a-read-model
notifyLive(
    'the directory from requests, the acting token, one row per key, and the inbox through a rebuild',
    async (app, pg) => {
        const api = await serve(app);
        try {
            const url = api.url;
            let ahead = 0;
            const token = (sub: string, tenant: string | null, roles: string[], more: Record<string, unknown> = {}) =>
                key.sign(claims({
                    sub,
                    ...(tenant === null ? {} : { tenant }),
                    roles,
                    aud: 'directory-test',
                    iat: nowS() + ahead - 5,
                    exp: nowS() + ahead + 600,
                    ...more,
                }));
            const directory = async () =>
                (await pgRows(
                    pg,
                    'SELECT subject, tenant, actors, seen_at FROM notification_directory ORDER BY subject, tenant',
                )).map((row) => ({
                    subject: String(row.subject),
                    tenant: String(row.tenant),
                    actors: row.actors,
                    seen_at: new Date(String(row.seen_at)).getTime(),
                }));
            const inbox = (as: string) => call(`${url}/notifications`, { headers: bearer(as) });

            // R17-26: one request writes the row after the answer; a second inside the window leaves it alone.
            ok(await inbox(await token('a1', 't-7', ['company-admin'])), 'a1 inbox');
            const first = await until(async () => {
                const rows = await directory();
                return rows.length === 1 ? rows : undefined;
            });
            assertEquals(first.map(({ subject, tenant, actors }) => ({ subject, tenant, actors })), [
                { subject: 'a1', tenant: 't-7', actors: ['company-admin'] },
            ]);
            ok(await postJson(`${url}/_dev/advance-clock`, { seconds: 60 }), 'advance');
            ahead += 60;
            ok(await inbox(await token('a1', 't-7', ['company-admin'])), 'a1 again');
            await new Promise((resolve) => setTimeout(resolve, 500));
            assertEquals((await directory())[0].seen_at, first[0].seen_at);
            // After the refresh window the next request writes it again, from another isolate too.
            ok(await postJson(`${url}/_dev/advance-clock`, { seconds: HOUR_S }), 'advance an hour');
            ahead += HOUR_S;
            ok(await inbox(await token('a1', 't-7', ['company-admin'])), 'a1 an hour later');
            await until(async () => (await directory())[0].seen_at > first[0].seen_at ? true : undefined);

            // R17-37: a1 acts for a2; the acting token reads a2's inbox, and writes no directory row.
            const support = await token('a1', 't-7', ['company-admin']);
            ok(
                await postJson(`${url}/access/start-acting`, { subject: 'a2', reason: 'ticket 7' }, bearer(support)),
                'start',
            );
            const acting = await token('a2', 't-7', ['company-admin'], { act: { sub: 'a1' } });
            const read = ok(await inbox(acting), 'acting inbox');
            assertEquals([read.body.total, read.headers.get('cache-control')], [0, 'private, no-store']);
            const refused = [
                await postJson(`${url}/notifications/read`, { all: true }, bearer(acting)),
                await call(`${url}/notifications/preferences`, { headers: bearer(acting) }),
                await put(`${url}/notifications/preferences`, { locale: 'en' }, acting),
            ];
            assertEquals(refused.map((r) => [r.status, r.body.details.errorCode]), [
                [403, 'ACTING_AS_REFUSED'],
                [403, 'ACTING_AS_REFUSED'],
                [403, 'ACTING_AS_REFUSED'],
            ]);
            await new Promise((resolve) => setTimeout(resolve, 500));
            assertEquals((await directory()).map((row) => row.subject), ['a1']);

            // a2 calls itself; m1 sends an inquiry to t-7.
            ok(await inbox(await token('a2', 't-7', ['company-admin'])), 'a2 inbox');
            await until(async () => (await directory()).length === 2 ? true : undefined);
            const m1 = await token('m1', null, ['member']);
            ok(
                await postJson(`${url}/inquiries/send-inquiry`, {
                    id: 'q1',
                    companyId: 't-7',
                    senderId: 'm1',
                    senderName: 'Mara Muster',
                    subject: 'Preisanfrage',
                }, bearer(m1)),
                'send-inquiry',
            );
            const a1 = await token('a1', 't-7', ['company-admin']);
            const items = await until(async () => {
                const answer = await inbox(a1);
                return answer.body?.total === 1 ? answer.body.items : undefined;
            }).catch((error) => {
                throw new Error(
                    `${error}: no item\n${
                        api.output().split('\n').filter((l) => !l.includes('"category":"API"')).join('\n').slice(-8000)
                    }`,
                );
            });
            assertEquals(items.length, 1, JSON.stringify(items));
            assertEquals(items[0].title, 'Neue Anfrage von Mara Muster');
            assertEquals(items[0].link, 'https://app.example/inquiries/q1');

            // R17-28: handling the event once more writes nothing new: each key holds one row.
            const counts = async () => ({
                inbox: (await pgRows(pg, 'SELECT id FROM notification_inbox')).length,
                deliveries: (await pgRows(pg, 'SELECT key FROM notification_deliveries')).length,
            });
            const before = await counts();
            assertEquals(before.inbox, 2);
            assert(before.deliveries >= 2, JSON.stringify(before));
            const [row] = await pgRows(pg, 'SELECT event_id, subject FROM notification_inbox LIMIT 1');
            const again = await app.ask(
                `await boot();
const { NOTIFICATIONS } = await import('./src/notifyModel.ts');
const feed = await import('./src/eventstore/notifyFeed.ts');
const fed = await feed.eventOf(input.subject, input.id);
const runs = [await feed.notify(NOTIFICATIONS[0], fed!), await feed.notify(NOTIFICATIONS[0], fed!)];
return runs;`,
                { subject: row.subject, id: row.event_id },
            );
            assertEquals(again, [{ inbox: 0, deliveries: 0 }, { inbox: 0, deliveries: 0 }]);
            assertEquals(await counts(), before);
            const keys = (await pgRows(pg, 'SELECT key FROM notification_deliveries ORDER BY key')).map((r) => r.key);
            assertEquals(keys, [...new Set(keys)]);

            // R17-33: a rebuild of the read models leaves the inbox and the read marks as they were.
            ok(await postJson(`${url}/notifications/read`, { ids: [items[0].id] }, bearer(a1)), 'read');
            ok(await postJson(`${url}/_dev/rebuild-read-models`, {}), 'rebuild');
            const after = ok(await inbox(a1), 'a1 after rebuild');
            assertEquals([after.body.total, after.body.unread, after.body.items[0].id], [1, 0, items[0].id]);
            assertEquals((await counts()).inbox, 2);
        } finally {
            await api.stop();
        }
    },
);

// blueprint-test: R17-46.pg-needed
privateTest('nimbus-esdb: an app with a notification and no PG_URL exits 78', async () => {
    // Without personal data nothing else of the app needs PostgreSQL.
    const generated = await notifyApp('nimbus-eventsourcingdb', {
        ...withoutHost,
        [MODEL_FILE]: (text) =>
            withoutHost[MODEL_FILE]!(text).replace(
                /x-data-class: personal(, x-data-subject: \w+)?/g,
                'x-data-class: none',
            )
                .replace(/\n {4}esdm-extensions\.io\/forget: "true"/, ''),
    });
    assertEquals(generated.code, 0, generated.log.join('\n'));
    await withApp('nimbus-esdb', {
        files: replaceWith(generated.files),
        env: { AUTH_PUBLIC_KEY: key.publicPem, PG_URL: '', POSTGRES_URL: '' },
    }, async (app) => {
        const started = app.start('worker');
        const code = await Promise.race([
            started.exit,
            new Promise<number>((resolve) => setTimeout(() => resolve(-1), 60_000)),
        ]);
        if (code === -1) await started.stop();
        assertEquals(code, 78, started.output());
        assert(started.output().includes('PG_URL'), started.output());
    });
});
