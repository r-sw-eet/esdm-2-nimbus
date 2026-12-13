import { assert, assertEquals } from '@std/assert';
import { EMAIL_CHANGED, FORGOTTEN, REGISTERED, storesLive } from './v04StoresKit.ts';

// 0003 on the store side: the split by data class, the write order on both targets, forget, and the caller.

const REGISTER = `await boot();
const id = unique('cu');
await store.append([event('${REGISTERED}', id, {
    id, name: 'Ann Example', email: 'ann@example.test', password: 'correct horse', customFields: { plate: 'SN-77' },
})], [store.isSubjectPristine('/customer/' + id)]);
`;

/** Everything the event store holds of the app, as text. */
const STORED = `const stored = JSON.stringify(await store.recent(1000));
`;

// blueprint-test: R15-29.split-by-class
storesLive('the event store holds references, the chains and the secrets hold the values', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${REGISTER}${STORED}
const chain = await personalDb\`SELECT subject, data, event_id FROM personal_events ORDER BY subject\`;
const secrets = await personalDb\`SELECT key, kind, value FROM secrets\`;
const loaded = [];
for await (const e of store.load('/customer/' + id)) loaded.push(store.storeEventToNimbusEvent(e).data);
const row = (await store.recent(1)).find((r) => r.aggregate_id === id);
return {
    valuesInStore: ['Ann Example', 'ann@example.test', 'correct horse', 'SN-77'].filter((v) => stored.includes(v)),
    payload: row.payload,
    chain: chain.map((r) => [r.subject.replace(id, 'ID'), r.data, r.event_id !== null]),
    secrets: secrets.map((s) => [s.key.replace(id, 'ID'), s.kind, s.value.startsWith('$argon2id$')]),
    loaded,
};`);
    const ref = (key: string, value: string) => ({ [key]: value.replace('ID', got.loaded[0].id) });
    assertEquals(got.valuesInStore, []);
    assertEquals(got.payload, {
        id: got.loaded[0].id,
        name: ref('$personal', 'ID'),
        email: ref('$personal', 'ID'),
        password: ref('$secret', 'customer/ID/password'),
        customFields: ref('$custom', 'ID'),
    });
    assertEquals(got.chain, [
        ['ID', { name: 'Ann Example', email: 'ann@example.test' }, true],
        ['ID/plate', { value: 'SN-77' }, true],
    ]);
    assertEquals(got.secrets, [['customer/ID/password', 'hash', true]]);
    // The decision reads the real values back; a secret stays a reference.
    assertEquals(got.loaded, [{
        id: got.loaded[0].id,
        name: 'Ann Example',
        email: 'ann@example.test',
        password: ref('$secret', 'customer/ID/password'),
        customFields: { plate: 'SN-77' },
    }]);
});

// blueprint-test: R15-28.no-secrets-anywhere
storesLive('the password is in no event, no chain and no outbox row, only its hash in secrets', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${REGISTER}${STORED}
const tables = {};
for (const table of ['personal_events', 'secrets', 'outbox', 'forgotten']) {
    const [{ present }] = await personalDb\`SELECT to_regclass(\${table}) IS NOT NULL AS present\`;
    tables[table] = present ? JSON.stringify(await personalDb.unsafe('SELECT * FROM ' + table)) : '';
}
const loaded = [];
for await (const e of store.load('/customer/' + id)) loaded.push(JSON.stringify(e));
return {
    inStore: stored.includes('correct horse'),
    inTables: Object.entries(tables).filter(([, text]) => text.includes('correct horse')).map(([t]) => t),
    inLoaded: loaded.some((text) => text.includes('correct horse')),
};`);
    assertEquals(got, { inStore: false, inTables: [], inLoaded: false });
});

// blueprint-test: R15-12.caller-metadata
storesLive('the caller of an event is stored with it and read back', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
const id = unique('cu');
const acting = { subject: 'u-1', tenant: 't-1', realSubject: 'u-0' };
await store.append([event('${EMAIL_CHANGED}', id, { id, email: 'a@example.test' }, { caller: acting })]);
await store.append([event('${EMAIL_CHANGED}', id, { id, email: 'b@example.test' }, { caller: undefined })]);
const read = [];
for await (const e of store.load('/customer/' + id)) read.push([store.calledBy(e), store.storeEventToNimbusEvent(e).caller ?? null]);
const column = pg ? (await personalDb\`SELECT caller FROM eventstore WHERE aggregate_id = \${id} ORDER BY id\`).map((r) => r.caller) : null;
return { read, column };`);
    const acting = { subject: 'u-1', tenant: 't-1', realSubject: 'u-0' };
    assertEquals(got.read, [[acting, acting], [null, null]]);
    assertEquals(got.column, app.target === 'nimbus-postgres' ? [acting, null] : null);
});

// blueprint-test: R15-30.write-order
storesLive('a refused write stores nothing in any table', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${REGISTER}
const counts = async () => {
    const [row] = await personalDb\`SELECT (SELECT count(*) FROM personal_events)::int AS personal,
        (SELECT count(*) FROM secrets)::int AS secrets, to_regclass('outbox') IS NOT NULL AS outbox\`;
    const outbox = row.outbox ? (await personalDb\`SELECT count(*)::int AS n FROM outbox\`)[0].n : 0;
    return { personal: row.personal, secrets: row.secrets, outbox };
};
const before = await counts();
// Lost precondition: the subject has an event already.
const lost = await store.append([event('${REGISTERED}', id, { id, name: 'Other', email: 'o@example.test', password: 'x' })],
    [store.isSubjectPristine('/customer/' + id)]).then(() => 'stored', (e) => e.details?.errorCode ?? e.kind ?? e.name);
const afterLost = await counts();
// A table that refuses its row: nothing of the write stays, the event neither.
await personalDb\`ALTER TABLE personal_events ADD CONSTRAINT it_refuse CHECK (data->>'name' IS DISTINCT FROM 'Refused')\`;
const other = unique('cu');
const refused = await store.append([event('${REGISTERED}', other, { id: other, name: 'Refused', email: 'r@example.test', password: 'y' })],
    [store.isSubjectPristine('/customer/' + other)]).then(() => 'stored', () => 'refused');
let events = 0;
for await (const _ of store.load('/customer/' + other)) events++;
return { before, lost, afterLost, refused, events, afterRefused: await counts() };`);
    assertEquals(got.lost, app.target === 'nimbus-postgres' ? 'SUBJECT_NOT_PRISTINE' : 'conflict');
    assertEquals(got.afterLost, got.before);
    assertEquals([got.refused, got.events, got.afterRefused], ['refused', 0, got.before]);
});

// blueprint-test: R15-31.relay-after-crash
storesLive(
    'a write cut off before EventSourcingDB is stored once by the relay',
    { targets: ['nimbus-esdb'] },
    async (app) => {
        const got = await app.ask(`import * as store from './src/eventstore/store.ts';
import * as raw from './src/eventstore/raw.ts';
await boot();
const url = Deno.env.get('ESDB_URL');
const cut = async (events, preconditions) => {
    Deno.env.set('ESDB_URL', 'http://127.0.0.1:9');
    const answer = await store.append(events, preconditions).then(() => 'stored', (e) => e.kind ?? e.name);
    Deno.env.set('ESDB_URL', url);
    return answer;
};
const outbox = async () => (await personalDb\`SELECT count(*)::int AS n FROM outbox\`)[0].n;
const mine = unique('cu');
const crashed = await cut([event('${REGISTERED}', mine, { id: mine, name: 'Ann', email: 'a@example.test', password: 'p' })],
    [store.isSubjectPristine('/customer/' + mine)]);
const open = await outbox();
// The grace keeps the row from the relay while its command may still be under way.
const early = await store.relayOnce();
const relayed = await store.relayOnce(0);
const again = await store.relayOnce(0);
const stored = [];
for await (const e of store.load('/customer/' + mine)) stored.push(store.storeEventToNimbusEvent(e).data.name);
// Another write came first: the relay finds the conflict, sees the event is not its own, and its rows go.
const lost = unique('cu');
await cut([event('${REGISTERED}', lost, { id: lost, name: 'Bo', email: 'b@example.test', password: 'q' })],
    [store.isSubjectPristine('/customer/' + lost)]);
await raw.append([event('${REGISTERED}', lost, { id: lost })], [raw.isSubjectPristine('/customer/' + lost)]);
await store.relayOnce(0);
const orphans = (await personalDb\`SELECT count(*)::int AS n FROM personal_events WHERE subject = \${lost}\`)[0].n;
let lostEvents = 0;
for await (const _ of raw.load('/customer/' + lost)) lostEvents++;
return { crashed, open, early, relayed, again, stored, left: await outbox(), orphans, lostEvents,
    secrets: (await personalDb\`SELECT key FROM secrets\`).map((r) => r.key.split('/')[1] === mine ? 'mine' : 'other') };`);
        assertEquals(got.crashed, 'unreachable');
        assertEquals([got.open, got.early, got.relayed, got.again], [1, 0, 1, 0]);
        assertEquals(got.stored, ['Ann']);
        assertEquals([got.left, got.orphans, got.lostEvents], [0, 0, 1]);
        assertEquals(got.secrets, ['mine']);
    },
);

// blueprint-test: R15-30.write-order
storesLive(
    'the EventSourcingDB target needs PostgreSQL: boot exits 78 without PG_URL',
    { targets: ['nimbus-esdb'] },
    async (app) => {
        const { code, output } = await app.run('worker', { PG_URL: '' });
        assertEquals(code, 78, output);
        assert(output.includes('PG_URL'), output);
    },
);

// blueprint-test: R15-33.forget-and-restore
storesLive('forget erases the chain and the secrets; a restored chain is erased again at boot', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${REGISTER}
const other = unique('cu');
await store.append([event('${REGISTERED}', other, { id: other, name: 'Bo', email: 'b@example.test', password: 'q' })]);
const backup = await personalDb\`SELECT subject, source, type, data FROM personal_events WHERE subject LIKE \${id + '%'}\`;
await store.append([event('${FORGOTTEN}', id, { id })]);
const left = async () => (await personalDb\`
    SELECT (SELECT count(*) FROM personal_events WHERE subject = \${id} OR subject LIKE \${id + '/%'})::int AS chains,
        (SELECT count(*) FROM personal_events WHERE subject = \${other})::int AS others,
        (SELECT count(*) FROM secrets WHERE key LIKE \${'%/' + id + '/%'})::int AS secrets,
        (SELECT count(*) FROM forgotten WHERE subject = \${id})::int AS forgotten\`)[0];
const afterForget = await left();
const loaded = [];
for await (const e of store.load('/customer/' + id)) loaded.push(store.storeEventToNimbusEvent(e).data);
// A backup from before the forget comes back.
for (const r of backup) await personalDb\`INSERT INTO personal_events (subject, source, type, data) VALUES (\${r.subject}, \${r.source}, \${r.type}, \${personalDb.json(r.data)})\`;
const restored = await left();
await store.prepare();
return { afterForget, loaded, restored, afterBoot: await left() };`);
    assertEquals(got.afterForget, { chains: 0, others: 1, secrets: 0, forgotten: 1 });
    assertEquals(got.loaded[0].name, null);
    assertEquals(got.loaded[0].customFields, {});
    assertEquals(got.loaded[1], { id: got.loaded[0].id });
    assertEquals(got.restored.chains, 2);
    assertEquals(got.afterBoot, { chains: 0, others: 1, secrets: 0, forgotten: 1 });
});

// blueprint-test: R15-35.no-delete-on-eventstore
storesLive(
    'the app role cannot delete from eventstore; it can from personal_events',
    { targets: ['nimbus-postgres'] },
    async (app) => {
        const got = await app.ask(`import postgres from 'postgres';
const admin = personalDb;
const role = unique('it_app').replaceAll('-', '_');
await admin.unsafe(\`CREATE ROLE \${role} LOGIN PASSWORD 'pw' NOSUPERUSER\`);
await admin.unsafe(\`GRANT ALL ON SCHEMA public TO \${role}\`);
const url = new URL(Deno.env.get('POSTGRES_URL'));
url.username = role;
url.password = 'pw';
Deno.env.set('POSTGRES_URL', url.href);
const store = await import('./src/eventstore/store.ts');
store.connect();
await store.prepare();
const id = unique('cu');
await store.append([event('${REGISTERED}', id, { id, name: 'Ann', email: 'a@example.test', password: 'p' })]);
const own = postgres(url.href, { max: 1, onnotice: () => {} });
const tried = async (statement) => await own.unsafe(statement).then(() => 'done', (e) => e.code);
const answer = {
    deleteEvents: await tried('DELETE FROM eventstore'),
    truncate: await tried('TRUNCATE eventstore'),
    deletePersonal: await tried('DELETE FROM personal_events'),
    deleteSecrets: await tried('DELETE FROM secrets'),
};
await own.end();
await store.close();
await admin.unsafe(\`REASSIGN OWNED BY \${role} TO CURRENT_USER\`);
await admin.unsafe(\`DROP OWNED BY \${role}\`);
await admin.unsafe(\`DROP ROLE \${role}\`);
return answer;`);
        assertEquals(got, { deleteEvents: '42501', truncate: '42501', deletePersonal: 'done', deleteSecrets: 'done' });
    },
);

// blueprint-test: R15-29.split-by-class
storesLive(
    'a model without data classes keeps the plain store',
    { model: (await import('./v04StoresKit.ts')).PLAIN },
    async (app) => {
        assertEquals(app.files.has('src/eventstore/raw.ts'), false);
        assertEquals(app.files.has('src/eventstore/personalStore.ts'), false);
        assertEquals(app.files.get('compose.yaml')!.includes('PG_URL'), false);
        const got = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
await store.append([{ source: 'https://it', subject: '/note/' + unique('n'), type: 'plain.note.written', correlationid: 'c', data: { id: 'n', text: 't' } }]);
return (await store.recent(1))[0].payload;`);
        assertEquals(got, { id: 'n', text: 't' });
    },
);
