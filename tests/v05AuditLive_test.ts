// The audit log in a running app on real stores, both targets (R16-3, R16-28 to R16-34).

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { auditApp, WITHOUT_CLASSES } from './v05AuditKit.ts';

const key = await signer('EdDSA');
const SECRETS_KEY = '01'.repeat(32);
const TARGETS: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'];

const token = (over: Record<string, unknown>) => key.sign(claims(over));
const support = await token({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] });
const adminA = await token({ sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] });
const adminB = await token({ sub: 'u-bob', tenant: 'c-b', roles: ['company-admin'] });
const auditorA = await token({ sub: 'u-aud', tenant: 'c-a', roles: ['auditor'] });
const auditorB = await token({ sub: 'u-bea', tenant: 'c-b', roles: ['auditor'] });
const acting = await token({ sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'], act: { sub: 'u-sup' } });

/** One app per target with stores of its own; on EventSourcingDB the index gets a PostgreSQL of its own too. */
const auditLive = (name: string, test: (app: App) => Promise<void>, model?: string, targets = TARGETS): void => {
    for (const target of targets) {
        Deno.test(`${target}: ${name}`, async () => {
            const generated = await auditApp(target, model);
            const pg = target === 'nimbus-esdb' ? await freshDatabase() : null;
            try {
                await withApp(target, {
                    files: replaceWith(generated),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        SECRETS_KEY,
                        SECRETS_KEYS_OLD: '',
                        ...(pg === null ? {} : { PG_URL: pg }),
                    },
                }, test);
            } finally {
                if (pg !== null) await dropPg(pg);
            }
        });
    }
};

const dropPg = async (url: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(Deno.env.get('ESDM_IT_POSTGRES_URL')!, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

const get = (url: string, path: string, as: string | null) =>
    call(url + path, { headers: as === null ? {} : bearer(as) });

/** The scenario's writes: two companies, a change by the admin, one by support acting for her, an office. */
const write = async (url: string): Promise<void> => {
    const steps: [string, unknown, string][] = [
        ['companies/list-company', { id: 'c-a', name: 'Alpha', phone: '+4955501' }, support],
        ['companies/list-company', { id: 'c-b', name: 'Beta', phone: '+4955509' }, support],
        [
            'companies/change-company-profile',
            { id: 'c-a', name: 'Alpha 2', phone: '+4955502', iban: 'DE02120300000000202051' },
            adminA,
        ],
        ['access/start-acting', { subject: 'u-ann', tenant: 'c-a', reason: 'ticket 42' }, support],
        [
            'companies/change-company-profile',
            { id: 'c-a', name: 'Alpha 3', phone: '+4955503', iban: 'DE89370400440532013000' },
            acting,
        ],
        ['access/end-acting', { subject: 'u-ann' }, support],
        ['companies/open-office', { id: 'o-1', companyId: 'c-a', city: 'Musterstadt', phone: '+4955528' }, adminA],
    ];
    for (const [path, body, as] of steps) {
        const answer = await postJson(`${url}/${path}`, body, bearer(as));
        assertEquals(answer.status, 200, `${path}: ${answer.text}`);
    }
};

/** The caller door once the subscription has indexed `count` entries. */
const indexed = async (url: string, path: string, as: string, count: number): Promise<Answer> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
        const answer = await get(url, path, as);
        if (answer.status === 200 && answer.body.total === count) return answer;
        if (Date.now() > deadline) throw new Error(`the index never listed ${count}: ${answer.text}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};

const withoutIds = (items: Record<string, unknown>[]) =>
    items.map(({ event, time, ...rest }) => {
        assert(typeof event === 'string' && event !== '', 'an entry names its store event');
        assert(typeof time === 'string' && !Number.isNaN(Date.parse(time)), 'an entry names its time');
        return rest;
    });

const company = '/audit/companies/company/c-a';
const MASKED = { masked: true };
const SECRET = { secret: true };
const ERASED = { erased: true };
const changes = (name: string, phone: unknown, iban?: unknown) => [
    { field: 'id', value: 'c-a' },
    { field: 'name', value: name },
    { field: 'phone', value: phone },
    ...(iban === undefined ? [] : [{ field: 'iban', value: iban }]),
];

// blueprint-test: R16-28.no-annotation-no-door
// blueprint-test: R16-29.record-entries
// blueprint-test: R16-29.foreign-record-403
// blueprint-test: R16-29.parameters
// blueprint-test: R16-30.values-by-rights
// blueprint-test: R16-31.caller-door
// blueprint-test: R16-34.forget-keeps-entries
auditLive('the record and caller doors answer by the reader rights, before and after forget', async (app) => {
    const api = await serve(app);
    try {
        await write(api.url);
        assertEquals((await get(api.url, '/audit/companies/office/o-1', adminA)).status, 404);

        const admin = await get(api.url, company, adminA);
        assertEquals([admin.status, admin.headers.get('Cache-Control')], [200, 'private, no-store']);
        assertEquals(admin.body.total, 3);
        assertEquals(withoutIds(admin.body.items), [
            {
                type: 'profile-changed',
                version: 1,
                caller: { subject: 'u-ann', tenant: 'c-a', realSubject: 'u-sup' },
                changes: changes('Alpha 3', MASKED, SECRET),
            },
            {
                type: 'profile-changed',
                version: 1,
                caller: { subject: 'u-ann', tenant: 'c-a' },
                changes: changes('Alpha 2', MASKED, SECRET),
            },
            {
                type: 'listed',
                version: 1,
                caller: { subject: 'u-sup', tenant: null },
                changes: changes('Alpha', MASKED),
            },
        ]);
        const auditor = await get(api.url, company, auditorA);
        assertEquals(withoutIds(auditor.body.items).map((item) => item.changes), [
            changes('Alpha 3', '+4955503', SECRET),
            changes('Alpha 2', '+4955502', SECRET),
            changes('Alpha', '+4955501'),
        ]);
        assert(!auditor.text.includes('DE02120300000000202051') && !auditor.text.includes('DE89370400440532013000'));

        const foreign = await get(api.url, company, adminB);
        const unknown = await get(api.url, '/audit/companies/company/c-zz', adminB);
        assertEquals([foreign.status, foreign.body.details], [403, { errorCode: 'ACCESS_DENIED', door: 'audit' }]);
        assertEquals([unknown.status, unknown.text], [403, foreign.text]);
        const wrongActor = await get(api.url, company, support);
        assertEquals([wrongActor.status, wrongActor.text], [403, foreign.text]);
        assertEquals((await get(api.url, company, null)).status, 401);

        const total = async (query: string) => (await get(api.url, company + query, adminA)).body.total;
        assertEquals(await total('?types=profile-changed'), 2);
        assertEquals(await total('?from=2999-01-01T00:00:00Z'), 0);
        assertEquals(await total('?to=2000-01-01T00:00:00Z'), 0);
        assertEquals(await total('?from=2000-01-01T00:00:00Z&to=2999-01-01T00:00:00.000Z'), 3);
        const oldest = await get(api.url, company + '?sort=time&pageSize=1', adminA);
        assertEquals([oldest.body.total, oldest.body.items.map((i: { type: string }) => i.type)], [3, ['listed']]);
        const second = await get(api.url, company + '?sort=time&pageSize=1&page=2', adminA);
        assertEquals(second.body.items[0].caller, { subject: 'u-ann', tenant: 'c-a' });
        for (
            const [query, parameter] of [
                ['?pageSize=201', 'pageSize'],
                ['?types=office-opened', 'types'],
                ['?color=red', 'color'],
                ['?from=yesterday', 'from'],
                ['?sort=-name', 'sort'],
                ['?page=0', 'page'],
            ]
        ) {
            const bad = await get(api.url, company + query, adminA);
            assertEquals([bad.status, bad.body.details], [400, {
                errorCode: 'INVALID_PARAMETER',
                query: 'audit',
                parameter,
            }], query);
        }

        const callers = await indexed(api.url, '/audit/callers/u-ann?sort=time', auditorA, 3);
        assertEquals(withoutIds(callers.body.items), [
            {
                type: 'profile-changed',
                version: 1,
                caller: { subject: 'u-ann', tenant: 'c-a' },
                changes: changes('Alpha 2', '+4955502', SECRET),
                record: { context: 'companies', aggregate: 'company', id: 'c-a' },
            },
            {
                type: 'profile-changed',
                version: 1,
                caller: { subject: 'u-ann', tenant: 'c-a', realSubject: 'u-sup' },
                changes: changes('Alpha 3', '+4955503', SECRET),
                record: { context: 'companies', aggregate: 'company', id: 'c-a' },
            },
            {
                type: 'office-opened',
                version: 1,
                caller: { subject: 'u-ann', tenant: 'c-a' },
                changes: [
                    { field: 'id', value: 'o-1' },
                    { field: 'companyId', value: 'c-a' },
                    { field: 'city', value: 'Musterstadt' },
                    { field: 'phone', value: MASKED },
                ],
                record: { context: 'companies', aggregate: 'office', id: 'o-1' },
            },
        ]);
        assertEquals((await get(api.url, '/audit/callers/u-ann', auditorB)).body.total, 0);
        assertEquals((await get(api.url, '/audit/callers/u-ann', adminA)).body.total, 3);
        const notActor = await get(api.url, '/audit/callers/u-sup', support);
        assertEquals([notActor.status, notActor.body.details.errorCode], [403, 'ACCESS_DENIED']);
        const other = await get(api.url, '/audit/callers/u-aud', adminA);
        assertEquals([other.status, other.body.details], [403, { errorCode: 'ACCESS_DENIED', door: 'audit-callers' }]);
        const actingAnswer = await get(api.url, '/audit/callers/u-ann', acting);
        assertEquals([actingAnswer.status, actingAnswer.body.details], [403, {
            errorCode: 'ACTING_AS_REFUSED',
            door: 'audit-callers',
        }]);
        // u-sup acted within c-a and listed both companies without a tenant: a c-a reader sees the acting change only.
        assertEquals((await get(api.url, '/audit/callers/u-sup', auditorA)).body.total, 1);

        assertEquals(
            (await postJson(api.url + '/companies/forget-company', { id: 'c-a' }, bearer(support))).status,
            200,
        );
        for (const reader of [auditorA, adminA]) {
            const after = await get(api.url, company, reader);
            assertEquals(withoutIds(after.body.items).map((item) => [item.type, item.changes]), [
                ['forgotten', [{ field: 'id', value: 'c-a' }]],
                ['profile-changed', changes('Alpha 3', ERASED, SECRET)],
                ['profile-changed', changes('Alpha 2', ERASED, SECRET)],
                ['listed', changes('Alpha', ERASED)],
            ]);
        }
    } finally {
        await api.stop();
    }
});

const INDEX_ROWS = `import postgres from 'npm:postgres@^3.4.9';
const sql = postgres(Deno.env.get('PG_URL') || Deno.env.get('POSTGRES_URL'), { max: 1, onnotice: () => {} });
const rows = await sql\`SELECT * FROM audit_index ORDER BY position\`;
await sql.end();
return rows.map((row) => ({ ...row, time: row.time.toISOString(), position: Number(row.position) }));`;

const CURSORS = `import { MongoClient } from 'mongodb';
const client = new MongoClient(Deno.env.get('MONGO_URL'));
const cursors = client.db(Deno.env.get('MONGO_DB')).collection('subscriptions');
`;

// blueprint-test: R16-32.index-replay-safe
// blueprint-test: R16-33.rebuild-same-answer
auditLive(
    'a replay of the feed and a rebuild leave one row per event, ids only, and the same caller answer',
    async (app) => {
        const missing = await app.ops('rebuild-audit-index');
        assertEquals([missing.code, (missing.answer as { error: string }).error], [2, 'NO_AUDIT_INDEX']);
        let api = await serve(app);
        try {
            await write(api.url);
            const before = await indexed(api.url, '/audit/callers/u-ann?sort=time', auditorA, 3);
            let rows: Record<string, unknown>[] = [];
            for (const deadline = Date.now() + 30_000; rows.length < 5 && Date.now() < deadline;) {
                rows = await app.ask(INDEX_ROWS) as Record<string, unknown>[];
            }
            assertEquals(rows.length, 5);
            assertEquals(new Set(rows.map((row) => row.event_id)).size, 5);
            const text = JSON.stringify(rows);
            for (const value of ['+4955501', '+4955502', '+4955503', '+4955528', 'Alpha', 'DE0212', 'Musterstadt']) {
                assert(!text.includes(value), `a value in the index: ${value}`);
            }
            assertEquals(rows.map((row) => [row.type, row.record_id, row.caller_subject, row.data_subjects]), [
                ['directory.company.listed', 'c-a', 'u-sup', ['c-a']],
                ['directory.company.listed', 'c-b', 'u-sup', ['c-b']],
                ['directory.company.profile-changed', 'c-a', 'u-ann', ['c-a']],
                ['directory.company.profile-changed', 'c-a', 'u-ann', ['c-a']],
                ['directory.office.office-opened', 'o-1', 'u-ann', ['o-1']],
            ]);

            // A replay of the whole feed: the cursor goes, the subscription starts at the beginning again.
            await api.stop();
            await app.ask(
                `${CURSORS}await cursors.deleteOne({ _id: 'audit-index' });\nawait client.close();\nreturn null;`,
            );
            api = await serve(app);
            const deadline = Date.now() + 30_000;
            for (;;) {
                const cursor = await app.ask(
                    `${CURSORS}const doc = await cursors.findOne({ _id: 'audit-index' });\nawait client.close();\nreturn doc?.position ?? null;`,
                );
                if (
                    typeof cursor === 'number' && cursor >= Math.max(...rows.map((row) => row.position as number))
                ) break;
                if (Date.now() > deadline) throw new Error('the replay did not reach the head');
                await new Promise((resolve) => setTimeout(resolve, 200));
            }
            assertEquals(await app.ask(INDEX_ROWS), rows);
            assertEquals((await get(api.url, '/audit/callers/u-ann?sort=time', auditorA)).text, before.text);

            const rebuilt = await app.ops('rebuild-audit-index');
            assertEquals([rebuilt.code, rebuilt.answer], [0, { rebuilt: 'audit-index', rows: 5 }]);
            assertEquals(await app.ask(INDEX_ROWS), rows);
            assertEquals((await get(api.url, '/audit/callers/u-ann?sort=time', auditorA)).text, before.text);
        } finally {
            await api.stop();
        }
    },
);

// blueprint-test: R16-3.pg-needed
auditLive(
    'an EventSourcingDB app with audit and no personal data exits 78 without PG_URL',
    async (app) => {
        const started = app.start('api', { PG_URL: '' });
        const code = await Promise.race([started.exit, new Promise<number>((r) => setTimeout(() => r(-1), 60_000))]);
        await started.stop();
        assertEquals(code, 78, started.output());
        assert(started.output().includes('PG_URL'), started.output());
    },
    WITHOUT_CLASSES,
    ['nimbus-esdb'],
);
