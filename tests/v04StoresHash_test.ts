import { assert, assertEquals } from '@std/assert';
import { OFFICIAL_FIXTURES, officialHashV2, REGISTERED, rfc3339Nano, storesLive } from './v04StoresKit.ts';

// The hash chain of version 2 (0003 section 4): the EventSourcingDB shape and formula in `eventstore` and in every
// chain of `personal_events`, checked against the official client's algorithm and its own fixtures.

// blueprint-test: R15-38.official-client-accepts
Deno.test('the port of the official check reproduces the official fixtures', async () => {
    for (const fixture of OFFICIAL_FIXTURES) assertEquals(await officialHashV2(fixture), fixture.hash);
    assertEquals(rfc3339Nano('2026-10-18T13:55:32.849857379Z'), '2026-10-18T13:55:32.849857379Z');
    assertEquals(rfc3339Nano('2026-10-18T13:55:32.840000Z'), '2026-10-18T13:55:32.84Z');
    assertEquals(rfc3339Nano('2026-10-18T13:55:32.000000Z'), '2026-10-18T13:55:32Z');
});

/** Every row of both tables as the official client receives it: the data byte for byte, the time as it formats it. */
const ROWS = `
const events = pg ? await personalDb\`
    SELECT specversion, id::text AS id, predecessor_hash AS predecessorhash, source,
        '/' || aggregate || '/' || aggregate_id AS subject, event AS type, datacontenttype, traceparent, tracestate,
        eventstore_data_v2(payload, correlation_id, causation_id, caller) AS data, to_char(recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS time, hash,
        hash_version FROM eventstore ORDER BY id\` : [];
const personal = await personalDb\`
    SELECT specversion, id::text AS id, predecessorhash, source, subject, type, datacontenttype, traceparent, tracestate,
        data::text AS data, to_char(time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS time, hash,
        hash_version FROM personal_events ORDER BY id\`;
`;

const REGISTER_TWO = `await boot();
const ids = [unique('cu'), unique('cu')];
for (const id of ids) {
    await store.append([event('${REGISTERED}', id, {
        id, name: 'N ' + id, email: id + '@example.test', password: 'p', customFields: { plate: 'P-' + id },
    })]);
}
await store.append([event('crm.customer.email-changed', ids[0], { id: ids[0], email: 'new@example.test' })]);
`;

// blueprint-test: R15-38.official-client-accepts
storesLive('the official check accepts every row of eventstore and personal_events', {}, async (app) => {
    const got = await app.ask(
        `import * as store from './src/eventstore/store.ts';
${REGISTER_TWO}${ROWS}
const check = async (rows) => {
    const failed = [];
    for (const row of rows) if (await officialHashV2(row) !== row.hash) failed.push(row.id);
    return failed;
};
// The formula in the database, given the fields of the official fixtures.
const sql = [];
for (const f of input) {
    const [{ hash }] = await personalDb\`SELECT event_hash_v2(\${f.specversion}, \${f.id}, \${f.predecessorhash}, \${f.time},
        \${f.source}, \${f.subject}, \${f.type}, \${f.datacontenttype}, \${f.traceparent ?? null}, \${f.tracestate ?? null},
        \${f.data}) AS hash\`;
    sql.push(hash === f.hash);
}
return { events: events.length, personal: personal.length, failed: [...await check(events), ...await check(personal)], sql };`
            .replace('const check', officialSource() + '\nconst check'),
        OFFICIAL_FIXTURES,
    );
    assertEquals(got.events, app.target === 'nimbus-postgres' ? 3 : 0);
    assertEquals(got.personal, 5);
    assertEquals(got.failed, []);
    assertEquals(got.sql, [true, true]);
});

/** The port of the official check, as source for a body that runs in the app. */
function officialSource(): string {
    return `const rfc3339Nano = ${rfc3339Nano.toString()};
const officialHashV2 = ${officialHashV2.toString()};`;
}

// blueprint-test: R15-36.v2-rows
storesLive('new rows are written in the EventSourcingDB shape with version 2; v1 rows still verify', {
    targets: ['nimbus-postgres'],
}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
// Three rows as release 0.3 wrote them: version 1, its formula, its chain.
const V1 = \`encode(sha256(convert_to(jsonb_build_array(predecessor_hash, id, '/' || aggregate || '/' || aggregate_id,
    event, source, correlation_id, causation_id, payload,
    to_char(recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text, 'UTF8')), 'hex')\`;
const old = async () => {
    await personalDb.unsafe('ALTER TABLE eventstore DISABLE TRIGGER USER');
    const [{ id }] = await personalDb.unsafe(\`INSERT INTO eventstore (aggregate, aggregate_id, playhead, event, source,
        correlation_id, payload, predecessor_hash, hash_version)
        SELECT 'customer', 'old-' || (count(*) + 1), 1, 'crm.customer.email-changed', 'https://old', 'c', '{"id": "x"}',
            COALESCE((SELECT hash FROM eventstore ORDER BY id DESC LIMIT 1), repeat('0', 64)), 1 FROM eventstore
        RETURNING id\`);
    await personalDb.unsafe(\`UPDATE eventstore SET hash = \${V1} WHERE id = \${id}\`);
    await personalDb.unsafe('ALTER TABLE eventstore ENABLE TRIGGER USER');
    return String(id);
};
for (let n = 0; n < 3; n++) await old();
const id = unique('cu');
await store.append([event('${REGISTERED}', id, { id, name: 'Ann', email: 'a@example.test', password: 'p' })]);
await store.append([event('crm.customer.email-changed', id, { id, email: 'b@example.test' })]);
const rows = await personalDb\`SELECT hash_version, specversion, datacontenttype, left(hash, 13) AS prefix,
    predecessor_hash = lag(hash) OVER (ORDER BY id) AS linked FROM eventstore ORDER BY id\`;
const mixed = await ops('verify');
// A row of version 1 after one of version 2 is broken.
const late = await old();
const after = await ops('verify');
return { rows, mixed: [mixed.code, mixed.answer], late, after: [after.code, after.answer] };`);
    assertEquals(
        got.rows.map((r: Record<string, unknown>) => [r.hash_version, r.specversion, r.datacontenttype, r.prefix]),
        [
            [1, null, null, got.rows[0].prefix],
            [1, null, null, got.rows[1].prefix],
            [1, null, null, got.rows[2].prefix],
            [2, '1.0', 'application/json', 'esdb:hash:v2:'],
            [2, '1.0', 'application/json', 'esdb:hash:v2:'],
        ],
    );
    assert(got.rows.slice(1).every((r: { linked: boolean }) => r.linked));
    const personal = { personalChains: 1, personalBroken: [] };
    assertEquals(got.mixed, [0, { intact: true, brokenAt: null, checked: 5, unchecked: 0, ...personal }]);
    assertEquals(got.after, [1, { intact: false, brokenAt: got.late, checked: 6, unchecked: 0, ...personal }]);
});

// blueprint-test: R15-37.verify-both-tables
storesLive('ops verify names a broken personal chain without failing the others', {}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${REGISTER_TWO}
const before = await ops('verify');
const [{ id }] = await personalDb\`SELECT min(id)::text AS id FROM personal_events WHERE subject = \${ids[0]}\`;
await personalDb\`UPDATE personal_events SET data = data || '{"name": "changed"}' WHERE id = \${id}\`;
const after = await ops('verify');
return { ids, id, before: [before.code, before.answer], after: [after.code, after.answer] };`);
    const events = app.target === 'nimbus-postgres' ? { brokenAt: null, checked: 3, unchecked: 0 } : {};
    assertEquals(got.before, [0, { intact: true, ...events, personalChains: 4, personalBroken: [] }]);
    assertEquals(got.after, [1, {
        intact: false,
        ...events,
        personalChains: 4,
        personalBroken: [{ subject: got.ids[0], brokenAt: got.id }],
    }]);
});

// blueprint-test: R15-32.join-newest
storesLive(
    'each personal chain links in the order of its position, and verify checks the links in that order',
    {},
    async (app) => {
        const got = await app.ask(`import * as store from './src/eventstore/store.ts';
${REGISTER_TWO}
const rows = await personalDb\`SELECT subject, position::text AS at,
    predecessorhash = COALESCE(lag(hash) OVER (PARTITION BY subject ORDER BY position), repeat('0', 64)) AS linked
    FROM personal_events ORDER BY personal_events.position\`;
const before = await ops('verify');
// The two rows of the changed e-mail swap their positions: the hashes still link, the read order does not.
const pair = await personalDb\`SELECT id, position FROM personal_events WHERE subject = \${ids[0]} ORDER BY position\`;
await personalDb\`UPDATE personal_events SET position = -position WHERE subject = \${ids[0]}\`;
await personalDb\`UPDATE personal_events SET position = \${pair[0].position} WHERE id = \${pair[1].id}\`;
await personalDb\`UPDATE personal_events SET position = \${pair[1].position} WHERE id = \${pair[0].id}\`;
const after = await ops('verify');
return { ids, rows, first: String(pair[1].id), before: before.answer, after: [after.code, after.answer.personalBroken] };`);
        assert(got.rows.every((r: { linked: boolean }) => r.linked), JSON.stringify(got.rows));
        const positions = got.rows.map((r: { at: string }) => BigInt(r.at));
        assert(positions.every((p: bigint, i: number) => i === 0 || p > positions[i - 1]));
        assertEquals(got.before.personalBroken, []);
        assertEquals(got.after, [1, [{ subject: got.ids[0], brokenAt: got.first }]]);
    },
);
