// The personal data export in a running app on real stores (0019): the sections in order, the tenant scope, the record
// of each export and the shape of an unknown subject, on both targets with the family example.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, BOTH, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { K1 } from './v05KeyRingKit.ts';
import { exampleApp, generateApp } from './v06Kit.ts';

const key = await signer('EdDSA');
const token = (sub: string, tenant: string | null, roles: string[]) =>
    key.sign(claims({ sub, tenant, roles, aud: 'shop-test' }));
const c42 = await token('c-42', 't-1', ['customer']);
const c77 = await token('c-77', 't-1', ['customer']);
// The same person signed in at the other shop: the second event of a record by a caller of another tenant.
const c77At2 = await token('c-77', 't-2', ['customer']);
const officer1 = await token('po-1', 't-1', ['privacy-officer']);
const officer2 = await token('po-2', 't-2', ['privacy-officer']);

const generated = async (target: TargetName, model = (text: string) => text): Promise<Map<string, string>> => {
    const dir = await exampleApp('0019-personal-data-export');
    try {
        const path = `${dir}/model/shop.esdm.yaml`;
        await Deno.writeTextFile(path, model(await Deno.readTextFile(path)));
        const out = await generateApp(dir, target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres');
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** Runs a test beside one process of both roles, or (`onApp`) with the app alone. */
const live = (name: string, test: (app: App, url: string) => Promise<void>): void =>
    onApp(name, async (app) => {
        const api = await serve(app, {}, 'all');
        try {
            await test(app, api.url);
        } finally {
            await api.stop();
        }
    });

const onApp = (
    name: string,
    test: (app: App) => Promise<void>,
    edit: (files: Map<string, string>) => void = () => {},
    model?: (text: string) => string,
): void => {
    for (const target of BOTH) {
        Deno.test({
            name: `${target}: ${name}`,
            fn: async () => {
                const files = await generated(target, model);
                edit(files);
                const pg = target === 'nimbus-esdb' ? await freshDatabase() : null;
                await withApp(target, {
                    files: replaceWith(files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        SECRETS_KEY: K1,
                        SECRETS_KEYS_OLD: '',
                        ...(pg === null ? {} : { PG_URL: pg }),
                    },
                }, test);
            },
        });
    }
};

const post = async (url: string, path: string, as: string, body: unknown): Promise<void> => {
    const answer = await call(`${url}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer(as) },
        body: JSON.stringify(body),
    });
    assertEquals(answer.status, 200, `${path}: ${answer.text}`);
};

const exportOf = (url: string, path: string, as: string, headers: Record<string, string> = {}): Promise<Answer> =>
    call(`${url}/personal-data/${path}`, { headers: { ...bearer(as), ...headers } });

/** The two customers and the inquiry of c-42 that names c-77. */
const seed = async (url: string): Promise<void> => {
    const register = (id: string, as: string, name: string, email: string) =>
        post(url, 'customers/register-customer', as, { id, name, email, password: 'correct horse' });
    await register('c-42', c42, 'Ada Example', 'ada@example.org');
    await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
    await register('c-77', c77, 'Cy Contact', 'cy@example.org');
    await post(url, 'customers/send-inquiry', c42, {
        id: 'q-1',
        customerId: 'c-42',
        message: 'Where is my parcel?',
        contactId: 'c-77',
        contactName: 'Cy Contact',
    });
};

/** The index is written by its own subscription: wait until the document lists `n` events. */
const settled = async (url: string, path: string, as: string, n: number): Promise<Answer> => {
    const deadline = Date.now() + 60_000;
    for (;;) {
        const got = await exportOf(url, path, as);
        if (got.status === 200 && got.body.events.length >= n) return got;
        if (Date.now() > deadline) throw new Error(`the document of ${path} lists ${got.body?.events?.length} events`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};

const KEYS = [
    'subject',
    'exportedAt',
    'forgotten',
    'values',
    'secrets',
    'customFields',
    'files',
    'account',
    'notifications',
    'events',
    'exports',
    'complete',
];

// blueprint-test: R17-123.document-sections
// blueprint-test: R17-124.history-and-source
// blueprint-test: R17-127.export-recorded
live('the own document holds every section in order, both e-mails oldest first, and lists the earlier export', async (
    _app,
    url,
) => {
    await seed(url);
    const first = await settled(url, 'me', c42, 3);
    assertEquals(Object.keys(first.body), KEYS);
    assertEquals(first.headers.get('Cache-Control'), 'private, no-store');
    const doc = first.body;
    assertEquals(doc.subject, 'c-42');
    assertEquals(doc.account, null);
    assertEquals(doc.notifications, null);
    assertEquals(doc.complete, true);
    const emails = doc.values.filter((v: { field: string }) => v.field.endsWith('.email'));
    assertEquals(emails.map((v: { value: string }) => v.value), ['ada@example.org', 'ada@example.net']);
    assert(doc.values.every((v: { source: string }) => v.source === 'self'));
    assertEquals(doc.secrets.map((s: Record<string, unknown>) => [s.key, s.kind, s.exists]), [
        ['customer/c-42/password', 'hash', true],
    ]);
    assert(
        !first.text.includes('correct horse') && !first.text.includes('$argon2') && !first.text.includes('Cy Contact'),
    );
    assertEquals(doc.exports, []);
    const second = await exportOf(url, 'me', c42);
    assertEquals(second.body.exports.length, 1);
    assertEquals(second.body.exports[0].format, 'json');
    assertEquals(second.body.exports[0].caller.subject, 'c-42');
    // The record holds ids, counts and the hash, never a value.
    const events = await call(`${url}/_dev/events`);
    assert(!JSON.stringify(events.body).includes('ada@example'));
    assert(JSON.stringify(events.body).includes('personal-data-exported'));
});

// blueprint-test: R17-128.tenant-scope
// blueprint-test: R17-121.access-rule
live('an officer of the same tenant gets the values, one of another tenant every list empty; a customer is 403', async (
    _app,
    url,
) => {
    await seed(url);
    const same = await settled(url, 'c-42', officer1, 3);
    assert(same.body.values.some((v: { value: string }) => v.value === 'Ada Example'));
    assertEquals(same.body.secrets.length, 1);
    const other = await exportOf(url, 'c-42', officer2);
    assertEquals(other.status, 200, other.text);
    for (const section of ['values', 'secrets', 'customFields', 'files', 'events']) {
        assertEquals(other.body[section], [], section);
    }
    const refused = await exportOf(url, 'c-42', c77);
    assertEquals(refused.status, 403);
    assertEquals(refused.body.details.errorCode, 'ACCESS_DENIED');
    assertEquals(refused.body.details.door, 'personal-data');
    const unknown = await exportOf(url, 'c-zz', officer1);
    assertEquals(Object.keys(unknown.body), KEYS);
    assertEquals(unknown.body.subject, 'c-zz');
    const html = await exportOf(url, 'c-42', officer1, { Accept: 'text/html' });
    assertEquals(html.status, 406);
    assertEquals(html.body.details.errorCode, 'NOT_ACCEPTABLE');
});

// ---- the index behind the store: the worker does not run ----

const register = (url: string, id: string, as: string, name: string) =>
    post(url, 'customers/register-customer', as, {
        id,
        name,
        email: `${name.toLowerCase()}@example.org`,
        password: 'correct horse',
    });

const CURSOR = `const doc = await (await coll('subscriptions')).findOne({ _id: 'audit-index' });
return doc?.position ?? null;`;

/** c-42 registers while the worker runs, the index gets there, the worker ends; then the test runs on an api alone. */
const withoutWorker = async (app: App, test: (url: string) => Promise<void>): Promise<void> => {
    const both = await serve(app, {}, 'all');
    try {
        await register(both.url, 'c-42', c42, 'Ada');
        await settled(both.url, 'me', c42, 1);
        for (const deadline = Date.now() + 30_000; await cursorOf(app) === null;) {
            if (Date.now() > deadline) throw new Error('the subscription never saved its cursor');
        }
    } finally {
        await both.stop();
    }
    const api = await serve(app, {}, 'api');
    try {
        await test(api.url);
    } finally {
        await api.stop();
    }
};

const cursorOf = (app: App) => app.ask(`await boot('api');\n${CURSOR}`);

type Value = { field: string; value: unknown; event: string | null; source: string };
const emailsOf = (answer: Answer): unknown[] =>
    answer.body.values.filter((v: Value) => v.field.endsWith('.email')).map((v: Value) => v.value);

// blueprint-test: R17-126.index-behind
onApp(
    'without a worker the own export right after a write knows its event and is complete',
    (app) =>
        withoutWorker(app, async (url) => {
            const cursor = await cursorOf(app);
            await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
            await post(url, 'customers/send-inquiry', c42, {
                id: 'q-1',
                customerId: 'c-42',
                message: 'Where is my parcel?',
                contactId: 'c-77',
                contactName: 'Cy Contact',
            });
            const own = await exportOf(url, 'me', c42);
            assertEquals(own.status, 200, own.text);
            const last: Value = own.body.values.at(-1);
            assertEquals([last.value, last.source, last.event === null], ['Where is my parcel?', 'self', false]);
            assertEquals(own.body.events.map((e: { type: string }) => e.type), [
                'registered',
                'email-changed',
                'inquiry-sent',
            ]);
            assertEquals(last.event, own.body.events[2].id);
            assertEquals(own.body.complete, true);
            assertEquals(await cursorOf(app), cursor, 'the export moved the cursor of the subscription');
        }),
);

// blueprint-test: R17-126.index-behind
onApp(
    'without a worker an officer of the tenant gets the value of the last write',
    (app) =>
        withoutWorker(app, async (url) => {
            await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
            const officer = await exportOf(url, 'c-42', officer1);
            assertEquals(emailsOf(officer), ['ada@example.org', 'ada@example.net']);
            assertEquals(officer.body.events.length, 2);
            assertEquals(officer.body.complete, true);
        }),
);

// blueprint-test: R17-126.index-behind
onApp(
    'two events of one new record in one pass both belong to the tenant of the first',
    (app) =>
        withoutWorker(app, async (url) => {
            await register(url, 'c-77', c77, 'Cy');
            await post(url, 'customers/change-email', c77At2, { id: 'c-77', email: 'cy@example.net' });
            const officer = await exportOf(url, 'c-77', officer1);
            assertEquals(emailsOf(officer), ['cy@example.org', 'cy@example.net']);
            assertEquals(officer.body.events.length, 2);
            assertEquals(officer.body.complete, true);
            const other = await exportOf(url, 'c-77', officer2);
            assertEquals([other.body.values, other.body.events], [[], []]);
        }),
);

const RECORD_TENANTS = `import postgres from 'npm:postgres@^3.4.9';
const sql = postgres(Deno.env.get('PG_URL') || Deno.env.get('POSTGRES_URL'), { max: 1, onnotice: () => {} });
const rows = await sql\`SELECT record_id, type, record_tenant FROM audit_index ORDER BY position\`;
await sql.end();
return rows.map((row) => [row.record_id, row.type.split('.').at(-1), row.record_tenant]);`;

onApp('a rebuild gives every event of a record the tenant of its first', (app) =>
    withoutWorker(app, async (url) => {
        await register(url, 'c-77', c77, 'Cy');
        await post(url, 'customers/change-email', c77At2, { id: 'c-77', email: 'cy@example.net' });
        assertEquals((await app.ops('rebuild-audit-index')).code, 0);
        assertEquals(await app.ask(RECORD_TENANTS), [
            ['c-42', 'registered', 't-1'],
            ['c-77', 'registered', 't-1'],
            ['c-77', 'email-changed', 't-1'],
        ]);
    }));

/** The feed of the store answers nothing while `globalThis.silentFeed` is set, until its reader gives up. */
const SILENT_FEED = (files: Map<string, string>): void => {
    const path = 'src/eventstore/raw.ts';
    const raw = files.get(path)!;
    const renamed = raw.replace('export async function* observe(', 'async function* observeNow(');
    assert(renamed !== raw, 'the store has no observe');
    files.set(
        path,
        renamed + `
export async function* observe(...args: Parameters<typeof observeNow>): ReturnType<typeof observeNow> {
    if ((globalThis as { silentFeed?: boolean }).silentFeed === true) {
        await new Promise((resolve) => args[2].addEventListener('abort', resolve));
        return;
    }
    yield* observeNow(...args);
}
`,
    );
};

const BUILD = `await boot('api');
const { PERSONAL_EXPORT } = await import('./src/personalExport.ts');
const { buildDocument } = await import('./src/shared/personalExport.ts');
const build = async (limit, reached = null) => {
    const at = Date.now();
    const { document } = await buildDocument(PERSONAL_EXPORT, 'c-42', { own: true, tenant: 't-1' }, at,
        limit === null ? null : at + limit, reached);
    return { complete: document.complete ?? null, ms: Date.now() - at, events: document.events.length };
};
`;

// blueprint-test: R17-126.index-behind
onApp(
    'an export whose time ends before the index reaches the head is not complete; a job has no such limit',
    (app) =>
        withoutWorker(app, async (url) => {
            await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
            const { cut, job } = await app.ask(`${BUILD}
globalThis.silentFeed = true;
const cut = await build(2000);
globalThis.silentFeed = false;
return { cut, job: await build(null) };`) as Record<string, { complete: boolean | null; ms: number; events: number }>;
            assertEquals(cut.complete, null);
            assert(cut.ms >= 1_900 && cut.ms < 10_000, `the export ended after ${cut.ms} ms`);
            assertEquals([job.complete, job.events], [true, 2]);
        }),
    SILENT_FEED,
);

// blueprint-test: R17-126.index-behind
onApp(
    'an event nobody can read leaves the export answering, but not complete',
    (app) =>
        withoutWorker(app, async (url) => {
            await register(url, 'c-77', c77, 'Cy');
            await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
            const built = await app.ask(`${BUILD}
const { AUDIT_INDEX } = await import('./src/auditModel.ts');
const row = AUDIT_INDEX.row;
AUDIT_INDEX.row = (event) => {
    if (event.subject === '/customer/c-77') throw new Error('it cannot be read');
    return row(event);
};
const { indexToHead } = await import('./src/eventstore/opsAudit.ts');
// As the door does it: one pass before the count, the second from where that one ended.
return await build(null, (await indexToHead(null, null)).reached);`) as { complete: boolean | null; events: number };
            assertEquals([built.complete, built.events], [null, 2]);
        }),
);

/** The example without data classes: on EventSourcingDB the index opens the one PostgreSQL connection of the app. */
const WITHOUT_CLASSES = (text: string): string =>
    text.split('\n')
        .filter((line) => !/^\s*(customFields: \{|x-data-class:|esdm-extensions\.io\/(forget|upload))/.test(line))
        .join('\n')
        .replace(/, x-(data-class|secret|data-subject): \w+/g, '');

// blueprint-test: R17-126.index-behind
onApp(
    'an app without personal values indexes the last write too',
    (app) =>
        withoutWorker(app, async (url) => {
            await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
            const own = await exportOf(url, 'me', c42);
            assertEquals(own.body.events.map((e: { type: string }) => e.type), ['registered', 'email-changed']);
            assertEquals(own.body.complete, true);
        }),
    (files) => assert(files.get('src/personalExport.ts')!.includes('personal: false,')),
    WITHOUT_CLASSES,
);

const EMPTY_INDEX = `import postgres from 'npm:postgres@^3.4.9';
const sql = postgres(Deno.env.get('PG_URL') || Deno.env.get('POSTGRES_URL'), { max: 1, onnotice: () => {} });
await sql\`DELETE FROM audit_index\`;
await sql.end();
return null;`;

// blueprint-test: R17-126.index-behind
onApp('an export while a rebuild has emptied the index is not complete', (app) =>
    withoutWorker(app, async (url) => {
        await app.ask(EMPTY_INDEX);
        assertEquals((await exportOf(url, 'me', c42)).body.complete, undefined);
        // The next event of the record brings back its stream, but not the row of its first event.
        await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
        assertEquals((await exportOf(url, 'me', c42)).body.complete, undefined);
        assertEquals((await app.ops('rebuild-audit-index')).code, 0);
        assertEquals((await exportOf(url, 'me', c42)).body.complete, true);
    }));
