import { assertEquals } from '@std/assert';
import { live } from './live.ts';
import { officialHashV2 } from './v04StoresKit.ts';
import { envelope, jsonbText, numericText, V2_VECTOR } from './v04W3StoresKit.ts';

// Formula version 2 on PostgreSQL covers correlation, causation and caller as EventSourcingDB does: they sit in the
// hashed data, in the same nimbusMeta envelope.

type Row = {
    id: string;
    input: {
        id: number;
        subject: string;
        type: string;
        source: string;
        correlation: string | null;
        causation: string | null;
        data: Record<string, unknown>;
        time: string;
    };
    expect: { value: { predecessorHash: string; data: string; hash: string } };
};

const vector = JSON.parse(await Deno.readTextFile(V2_VECTOR)) as { suite: string; cases: Row[] };

// blueprint-test: R15-36.v2-rows
Deno.test('the vector of version 2 holds the official hashes of the envelope of each input', async () => {
    assertEquals(vector.suite, 'hash-chain-v2');
    assertEquals(vector.cases.length, 12);
    let predecessor = '0'.repeat(64);
    for (const { input, expect: { value } } of vector.cases) {
        // deno-lint-ignore no-explicit-any
        assertEquals(value.data, envelope(input.data as any, input));
        assertEquals(value.predecessorHash, predecessor);
        assertEquals(
            await officialHashV2({
                specversion: '1.0',
                id: String(input.id),
                predecessorhash: predecessor,
                time: input.time,
                source: input.source,
                subject: input.subject,
                type: input.type,
                datacontenttype: 'application/json',
                data: value.data,
            }),
            value.hash,
        );
        predecessor = value.hash;
    }
    assertEquals(numericText(1.5e-7), '0.00000015');
    assertEquals(numericText(1e21), '1' + '0'.repeat(21));
    assertEquals(
        jsonbText({ b: 1, aa: [true, null], 'ä': 'x\u0001' }),
        '{"b": 1, "aa": [true, null], "ä": "x\\u0001"}',
    );
});

const CONNECT = `import postgres from 'postgres';
const sql = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
`;

// blueprint-test: R15-36.v2-rows
// blueprint-test: V.hash-chain-v2
live('the trigger stores the inputs of the vector with its hashes of version 2', {
    targets: ['nimbus-postgres'],
}, async (app) => {
    const got = await app.ask(
        `${CONNECT}
import { subjectToStream } from './src/eventstore/events.ts';
await boot();
for (const i of input) {
    const { aggregate, aggregateId } = subjectToStream(i.subject);
    await sql\`INSERT INTO eventstore (id, aggregate, aggregate_id, playhead, event, source, correlation_id, causation_id,
            payload, recorded_on)
        OVERRIDING SYSTEM VALUE
        VALUES (\${i.id}, \${aggregate}, \${aggregateId}, \${i.id}, \${i.type}, \${i.source}, \${i.correlation},
            \${i.causation}, \${sql.json(i.data)}, \${i.time}::text::timestamptz)\`;
}
const rows = await sql\`SELECT predecessor_hash AS "predecessorHash",
    eventstore_data_v2(payload, correlation_id, causation_id, caller) AS data, hash FROM eventstore ORDER BY id\`;
const { code, answer } = await ops('verify');
await sql.end();
return { rows: rows.map((r) => ({ ...r })), code, answer };`,
        vector.cases.map((c) => c.input),
    );
    const want = vector.cases.map((c) => c.expect.value);
    for (const [n, row] of got.rows.entries()) assertEquals(row, want[n], vector.cases[n].id);
    assertEquals([got.code, got.answer], [0, { intact: true, brokenAt: null, checked: 12, unchecked: 0 }]);
});

// blueprint-test: R15-38.official-client-accepts
live('an appended row hashes its caller, correlation and causation; the official check accepts it', {
    targets: ['nimbus-postgres'],
}, async (app) => {
    const caller = { subject: 'u-1', tenant: 't-1', realSubject: 'admin', system: null };
    const got = await app.ask(
        `${CONNECT}
await boot();
await append('library.loan.hold-placed', '/loan/l1', { id: 'l1' }, { correlationid: 'corr', causationid: 'cause', caller: input });
const [row] = await sql\`SELECT specversion, id::text AS id, predecessor_hash AS predecessorhash, source,
    '/' || aggregate || '/' || aggregate_id AS subject, event AS type, datacontenttype, traceparent, tracestate,
    eventstore_data_v2(payload, correlation_id, causation_id, caller) AS data,
    to_char(recorded_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS time, hash FROM eventstore\`;
await sql.end();
return { ...row };`,
        caller,
    );
    assertEquals(
        got.data,
        envelope({ id: 'l1' }, { correlation: 'corr', causation: 'cause', caller }),
    );
    assertEquals(await officialHashV2(got), got.hash);
});
