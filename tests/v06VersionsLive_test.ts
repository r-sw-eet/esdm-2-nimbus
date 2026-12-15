// Model versioning (0018) in a running app on real stores: the hash chain across an upgrade and the envelope vector
// on PostgreSQL (R17-92), and the `was` names a subscription, a boundary and the audit doors read (R17-96).

import { assert, assertEquals } from '@std/assert';
import { askIn, familyApp, modelApp, type TargetName, writeFiles } from './family.ts';
import { type App, BOTH, live, withApp } from './live.ts';
import { removeApp } from './removeApp.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { auditApp, MODEL as AUDIT_MODEL } from './v05AuditKit.ts';
import { DATA_CLASSES, storesLive } from './v04StoresKit.ts';

const USERS = '0007-dynamic-consistency-boundary';

/** `registered` is version 2: it was stored as `signed-up`, with `fullName` where it now has `name`. */
const USER_VERSIONS = `apiVersion: schema.esdm.io/versions/v1
kind: versions
name: registered-versions
scope:
  domain: accounts
  boundedContext: identity
  aggregate: user
event: registered
current: 2
steps:
  2:
    - was: { type: signed-up }
    - rename: { from: fullName, to: name }
`;

const VERSIONED = [{ file: 'model/users.versions.yaml', from: null, to: USER_VERSIONS }];

// blueprint-test: R17-96.was-names
live('a boundary and a subscription find events stored under the was name', {
    example: USERS,
    edits: VERSIONED,
}, async (app) => {
    const got = await app.ask(`import { recent } from './src/eventstore/store.ts';
import { subscriptions } from './src/wiring.ts';
await boot();
await started();
await append('accounts.user.signed-up', '/user/o1', { id: 'o1', email: 'old@x', fullName: 'Old', status: 'active' });
const taken = await post('/identity/register-user', { email: 'old@x', name: 'N' });
const free = await post('/identity/register-user', { email: 'new@x', name: 'N' });
const projection = subscriptions.find((s) => s.id.startsWith('users'));
await feed(projection.id);
const row = await until(async () => (await coll('rm_users')).findOne({ id: 'o1' }));
const versions = (await recent(10)).map((r) => [r.event, r.metadata?.version ?? null]).sort();
return {
    types: projection.types,
    taken: [taken.status, taken.body.details],
    free: free.status,
    row: row && { email: row.email, name: row.name },
    versions,
};`);
    assertEquals(got, {
        types: ['accounts.user.registered', 'accounts.user.removed'],
        taken: [409, {
            errorCode: 'INVARIANT_VIOLATION',
            command: 'register-user',
            invariant: 'at-most-one-user',
            boundary: 'one-user-per-email',
        }],
        free: 200,
        row: { email: 'old@x', name: 'Old' },
        // R17-92: the new event carries its version; the one stored before stays without one.
        versions: [['accounts.user.registered', 2], ['accounts.user.signed-up', null]],
    });
});

// ---- the audit doors (R17-96 with R16-29 to R16-31) ----

const key = await signer('EdDSA');
const support = await key.sign(claims({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] }));
const adminA = await key.sign(claims({ sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] }));
const auditorA = await key.sign(claims({ sub: 'u-aud', tenant: 'c-a', roles: ['auditor'] }));

/** `profile-changed` is version 2, stored as `profile-edited` before. */
const AUDIT_VERSIONS = `${AUDIT_MODEL}---
apiVersion: schema.esdm.io/versions/v1
kind: versions
name: profile-changed-versions
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
event: profile-changed
current: 2
steps:
  2:
    - was: { type: profile-edited }
`;

const pgOf = async (url: string) => {
    const { default: postgres } = await import('postgres');
    return postgres(url, { max: 1, onnotice: () => {}, fetch_types: false });
};

const dropPg = async (url: string): Promise<void> => {
    const sql = await pgOf(Deno.env.get('ESDM_IT_POSTGRES_URL')!);
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

const auditGet = (url: string, path: string, as: string): Promise<Answer> => call(url + path, { headers: bearer(as) });

const indexed = async (url: string, path: string, as: string, count: number): Promise<Answer> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
        const answer = await auditGet(url, path, as);
        if (answer.status === 200 && answer.body.total === count) return answer;
        if (Date.now() > deadline) throw new Error(`the index never listed ${count}: ${answer.text}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};

const kinds = (answer: Answer) => answer.body.items.map((i: { type: string; version: number }) => [i.type, i.version]);

for (const target of BOTH) {
    // blueprint-test: R17-96.was-names
    Deno.test(`${target}: the audit doors show the stored version and filter by every stored name`, async () => {
        const generated = await auditApp(target, AUDIT_VERSIONS);
        const index = target === 'nimbus-esdb' ? await freshDatabase() : null;
        try {
            await withApp(target, {
                files: replaceWith(generated),
                env: {
                    AUTH_PUBLIC_KEY: key.publicPem,
                    SECRETS_KEY: '01'.repeat(32),
                    SECRETS_KEYS_OLD: '',
                    ...(index === null ? {} : { PG_URL: index }),
                },
            }, async (app: App) => {
                const api = await serve(app);
                try {
                    const writes: [string, unknown, string][] = [
                        ['companies/list-company', { id: 'c-a', name: 'Alpha', phone: '+4955501' }, support],
                        [
                            'companies/change-company-profile',
                            { id: 'c-a', name: 'Alpha 2', phone: '+4955502', iban: 'DE02120300000000202051' },
                            adminA,
                        ],
                    ];
                    for (const [path, body, as] of writes) {
                        const answer = await postJson(`${api.url}/${path}`, body, bearer(as));
                        assertEquals(answer.status, 200, `${path}: ${answer.text}`);
                    }
                    const record = await auditGet(api.url, '/audit/companies/company/c-a', adminA);
                    assertEquals(kinds(record), [['profile-changed', 2], ['listed', 1]]);

                    await indexed(api.url, '/audit/callers/u-ann', auditorA, 1);
                    // The row an older release indexed under the name it stored the event with.
                    const sql = await pgOf(index ?? app.env.POSTGRES_URL);
                    const moved = await sql.unsafe(
                        "UPDATE audit_index SET type = 'directory.company.profile-edited' " +
                            "WHERE type = 'directory.company.profile-changed'",
                    );
                    await sql.end();
                    assertEquals(moved.count, 1);
                    const callers = await auditGet(api.url, '/audit/callers/u-ann?types=profile-changed', auditorA);
                    assertEquals([callers.status, callers.body.total, kinds(callers)], [200, 1, [[
                        'profile-changed',
                        2,
                    ]]]);
                } finally {
                    await api.stop();
                }
            });
        } finally {
            if (index !== null) await dropPg(index);
        }
    });
}

// ---- a boundary over a personal field (R17-96 with R15-59) ----

const ONE_PER_EMAIL = DATA_CLASSES + `---
apiVersion: schema.esdm.io/core/v1
kind: dynamic-consistency-boundary
name: one-customer-per-email
metadata:
  annotations:
    esdm-extensions.io/lang: feel
scope:
  domain: crm
  boundedContext: customers
identifiedBy:
  - name: email
    source: command-payload
    field: email
consults:
  - boundedContext: customers
    aggregate: customer
    event: registered
    criteria: event.email = email
invariants:
  - name: one-customer
    rule: count(events) <= 1
`;

/** The release before named the event `signed-up`; its personal values are looked up under that name. */
const SIGNED_UP = ONE_PER_EMAIL.replaceAll('registered', 'signed-up');

const RENAMED = ONE_PER_EMAIL + `---
apiVersion: schema.esdm.io/versions/v1
kind: versions
name: registered-versions
scope:
  domain: crm
  boundedContext: customers
  aggregate: customer
event: registered
current: 2
steps:
  2:
    - was: { type: signed-up }
`;

const SECRETS_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

// blueprint-test: R17-96.was-names
storesLive('a boundary over a personal field finds the value stored under the was name', {
    model: RENAMED,
    env: { SECRETS_KEY },
}, async (app) => {
    // EventSourcingDB is shared between runs: the records and the address are new each time.
    const run = { id: crypto.randomUUID().slice(0, 8) };
    const before = await writeFiles(await modelApp(SIGNED_UP, app.target), KIT);
    let first;
    try {
        first = await askIn(
            before,
            `import { boot, started, post } from './kit.ts';
await boot();
await started();
return (await post('/customers/register-customer', { id: 'cu-1-' + input.id, name: 'Ann', email: input.id + '@x', password: 'pw' })).status;`,
            run,
            app.env,
        );
    } finally {
        await removeApp(before);
    }
    const got = await app.ask(
        `await boot();
await started();
const register = async (id, email) => {
    const { status, body } = await post('/customers/register-customer', { id, name: 'Ann', email, password: 'pw' });
    return [status, body.details?.errorCode ?? null];
};
const scopes = async () => (await personalDb\`SELECT scope FROM personal_lookup ORDER BY scope\`).map((r) => r.scope);
return {
    taken: await register('cu-2-' + input.id, input.id + '@x'),
    other: await register('cu-3-' + input.id, 'bob-' + input.id + '@x'),
    scopes: await scopes(),
};`,
        run,
    );
    assertEquals(first, 200);
    assertEquals(got, {
        taken: [409, 'INVARIANT_VIOLATION'],
        other: [200, null],
        scopes: ['crm.customer.registered/email', 'crm.customer.signed-up/email'],
    });
});

// ---- the hash chain across an upgrade (R17-92) ----

const VECTOR = JSON.parse(await Deno.readTextFile(new URL('./v06/envelope-v3.json', import.meta.url)));
const KIT = {
    'kit.ts': await Deno.readTextFile(new URL('./kit.ts', import.meta.url)),
    'proxy.ts': await Deno.readTextFile(new URL('./proxy.ts', import.meta.url)),
    'telemetry.ts': await Deno.readTextFile(new URL('./telemetry.ts', import.meta.url)),
};

const ROWS = `const rows = async (sql, version) => (await sql.unsafe(
    'SELECT id, event, payload::text AS payload, hash' + (version ? ', event_version' : '') + ' FROM eventstore ORDER BY id',
)).map((r) => ({ ...r, id: Number(r.id) }));
`;

const POSTGRES: TargetName = 'nimbus-postgres';

// blueprint-test: R17-92.hash-chain-unchanged
// blueprint-test: R17-92.envelope-vector
Deno.test(`${POSTGRES}: events of version 1 keep bytes and hashes across the upgrade to versions`, async () => {
    await withApp(POSTGRES, { example: USERS, edits: VERSIONED }, async (app) => {
        // The release before: the same model without its versions document, as 0.5 generated it.
        const before = await writeFiles(await familyApp(USERS, POSTGRES), KIT);
        let written;
        try {
            written = await askIn(
                before,
                `import { boot, append, ops } from './kit.ts';
import postgres from 'postgres';
${ROWS}
await boot();
const meta = (n) => ({ causationid: 'cause-' + n, caller: { subject: 'u' + n, tenant: 't' } });
await append('accounts.user.registered', '/user/u1', { id: 'u1', email: 'a@x', name: 'A', status: 'active' }, meta(1));
await append('accounts.user.registered', '/user/u2', { id: 'u2', email: 'b@x', name: 'B', status: 'active' }, meta(2));
await append('accounts.user.removed', '/user/u1', { id: 'u1', email: 'a@x', status: 'removed' }, meta(3));
const sql = postgres(Deno.env.get('POSTGRES_URL'), { max: 1, onnotice: () => {} });
const columns = (await sql.unsafe("SELECT column_name FROM information_schema.columns WHERE table_name = 'eventstore'")).map((r) => r.column_name);
const out = { rows: await rows(sql, false), versionColumn: columns.includes('event_version'), verify: (await ops('verify')).answer };
await sql.end();
return out;`,
                null,
                app.env,
            );
        } finally {
            await removeApp(before);
        }
        assertEquals(written.versionColumn, false, 'the release before has no version column');
        assertEquals(written.verify.intact, true);

        const got = await app.ask(
            `import postgres from 'postgres';
${ROWS}
await boot();
const sql = postgres(Deno.env.get('POSTGRES_URL'), { max: 1, onnotice: () => {} });
const kept = await rows(sql, true);
const verifiedBefore = (await ops('verify')).answer;
await append('accounts.user.registered', '/user/u3', { id: 'u3', email: 'c@x', name: 'C', status: 'active' }, { causationid: 'cause-4', caller: { subject: 'u4', tenant: 't' } });
const all = await rows(sql, true);
const verifiedAfter = (await ops('verify')).answer;
const vector = [];
for (const c of input.cases) {
    const f = input.fixed;
    const [row] = await sql.unsafe(
        'SELECT d.data, event_hash_v2($6, $7, $8, $9, $10, $11, $12, $13, $14, $15, d.data) AS hash ' +
            'FROM (SELECT eventstore_data_v3($1::text::jsonb, $2, $3, $4::text::jsonb, $5) AS data) d',
        [
            JSON.stringify(c.input.payload), c.input.correlation, c.input.causation,
            c.input.caller === null ? null : JSON.stringify(c.input.caller), c.input.version,
            f.specversion, f.id, f.predecessorhash, f.time, f.source, f.subject, f.type, f.datacontenttype,
            f.traceparent, f.tracestate,
        ],
    );
    vector.push({ name: c.name, data: row.data, hash: row.hash });
}
await sql.end();
return { kept, verifiedBefore, added: all.slice(kept.length), verifiedAfter, vector };`,
            VECTOR,
        );

        // Every row written before keeps its payload bytes and its hash, and reads as version 1 (no version).
        assertEquals(
            got.kept,
            written.rows.map((r: Record<string, unknown>) => ({ ...r, event_version: null })),
        );
        assertEquals(got.verifiedBefore, { intact: true, brokenAt: null, checked: 3, unchecked: 0 });
        assertEquals(got.added.length, 1);
        assertEquals([got.added[0].event, got.added[0].event_version], ['accounts.user.registered', 2]);
        assertEquals(got.verifiedAfter, { intact: true, brokenAt: null, checked: 4, unchecked: 0 });
        for (const [i, c] of VECTOR.cases.entries()) {
            assertEquals(got.vector[i], { name: c.name, data: c.data, hash: c.hash });
        }
        assert(VECTOR.cases.length >= 4);
    });
});
