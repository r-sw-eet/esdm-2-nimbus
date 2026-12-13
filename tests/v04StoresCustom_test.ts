import { assertEquals } from '@std/assert';
import { EMAIL_CHANGED, REGISTERED, storesLive } from './v04StoresKit.ts';

// Custom fields of 0003 section 8 on the store side: one chain per record and field, erased with their index rows by
// hand, by time and by an end event.

/** A record with three custom fields, and the index table of its read model as the reads feed it. */
const RECORD = `await boot();
const id = unique('cu');
const register = (fields) => store.append([event('${REGISTERED}', id, {
    id, name: 'Ann', email: 'a@example.test', password: 'p', customFields: fields,
})]);
await register({ plate: 'SN-77', note: 'call first', vip: true });
await personalDb\`CREATE TABLE IF NOT EXISTS cf_customers (record text NOT NULL, field text NOT NULL, text_value text,
    number_value double precision, date_value timestamptz, bool_value boolean, list_value text[], PRIMARY KEY (record, field))\`;
await personalDb\`INSERT INTO cf_customers (record, field, text_value, bool_value) VALUES
    (\${id}, 'plate', 'SN-77', NULL), (\${id}, 'note', 'call first', NULL), (\${id}, 'vip', NULL, true)\`;
const chains = async () => Object.fromEntries((await personalDb\`
    SELECT substr(subject, length(\${id}) + 2) AS field, count(*)::int AS n FROM personal_events
    WHERE subject LIKE \${id + '/%'} GROUP BY subject ORDER BY subject\`).map((r) => [r.field, r.n]));
const index = async () => (await personalDb\`SELECT field FROM cf_customers WHERE record = \${id} ORDER BY field\`).map((r) => r.field);
const erased = [];
const unindexed = [];
`;

// blueprint-test: R15-40.index-fed-from-chains
storesLive('each custom field value is a chain of its own; an update appends to it', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${RECORD}
await register({ plate: 'SN-78' });
const rows = await personalDb\`SELECT subject, data, predecessorhash, hash FROM personal_events
    WHERE subject = \${id + '/plate'} ORDER BY id\`;
const loaded = [];
for await (const e of store.load('/customer/' + id)) loaded.push(store.storeEventToNimbusEvent(e).data.customFields);
const stored = JSON.stringify(await store.recent(10));
return { chains: await chains(), plate: rows.map((r) => r.data), linked: rows[1].predecessorhash === rows[0].hash,
    loaded, inStore: ['SN-77', 'SN-78', 'call first'].filter((v) => stored.includes(v)) };`);
    assertEquals(got.chains, { note: 1, plate: 2, vip: 1 });
    assertEquals(got.plate, [{ value: 'SN-77' }, { value: 'SN-78' }]);
    assertEquals(got.linked, true);
    assertEquals(got.loaded, [{ plate: 'SN-77', note: 'call first', vip: true }, { plate: 'SN-78' }]);
    assertEquals(got.inStore, []);
});

// blueprint-test: R15-41.erase-everywhere
storesLive(
    'an erasure deletes the chain and its index row in one transaction, then the words elsewhere',
    {},
    async (app) => {
        const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${RECORD}
let failures = 1;
store.setCustomFieldHooks({
    unindex: async (aggregate, record, field) => {
        if (failures-- > 0) throw new Error('read store away');
        unindexed.push([aggregate, record === id, field]);
    },
    erased: async (aggregate, record, field, reason) => erased.push([aggregate, record === id, field, reason]),
});
// An index that refuses the delete keeps the chain as well.
await personalDb.unsafe(\`CREATE FUNCTION it_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF OLD.field = 'vip' THEN RAISE EXCEPTION 'refused'; END IF; RETURN OLD; END $$\`);
await personalDb.unsafe('CREATE TRIGGER it_refuse BEFORE DELETE ON cf_customers FOR EACH ROW EXECUTE FUNCTION it_refuse()');
const refused = await store.eraseCustomField('customer', id, 'vip').then(() => 'erased', () => 'refused');
const afterRefused = [await chains(), await index()];
await personalDb.unsafe('DROP TRIGGER it_refuse ON cf_customers');
await store.eraseCustomField('customer', id, 'plate');
const loaded = [];
for await (const e of store.load('/customer/' + id)) loaded.push(store.storeEventToNimbusEvent(e).data.customFields);
return { refused, afterRefused, chains: await chains(), index: await index(), loaded, unindexed, erased };`);
        assertEquals(got.refused, 'refused');
        assertEquals(got.afterRefused, [{ note: 1, plate: 1, vip: 1 }, ['note', 'plate', 'vip']]);
        assertEquals([got.chains, got.index], [{ note: 1, vip: 1 }, ['note', 'vip']]);
        assertEquals(got.loaded, [{ note: 'call first', vip: true }]);
        assertEquals(got.unindexed, [['customer', true, 'plate']]);
        assertEquals(got.erased, [['customer', true, 'plate', 'hand']]);
    },
);

// blueprint-test: R15-43.retention
storesLive('by hand, by time and by end event each erase and record the reason', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${RECORD}
store.setCustomFieldHooks({
    retention: async () => [{ aggregate: 'customer', field: 'note', days: 30 }],
    endedBy: async (aggregate, type, record) => type === '${EMAIL_CHANGED}' ? ['vip'] : [],
    erased: async (aggregate, record, field, reason) => erased.push([field, reason]),
});
await store.eraseCustomField('customer', id, 'plate');
const now = Date.now();
const early = await store.sweepRetention(now + 29 * 86_400_000);
const afterEarly = await chains();
const late = await store.sweepRetention(now + 31 * 86_400_000);
const afterLate = [await chains(), await index()];
await store.append([event('${EMAIL_CHANGED}', id, { id, email: 'b@example.test' })]);
return { early, afterEarly, late, afterLate, end: [await chains(), await index()], erased };`);
    assertEquals([got.early, got.afterEarly], [0, { note: 1, vip: 1 }]);
    assertEquals([got.late, got.afterLate], [1, [{ vip: 1 }, ['vip']]]);
    assertEquals(got.end, [{}, []]);
    assertEquals(got.erased, [['plate', 'hand'], ['note', 'time'], ['vip', 'event']]);
});
