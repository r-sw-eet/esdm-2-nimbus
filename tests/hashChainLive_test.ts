import { assertEquals } from '@std/assert';
import { live, type Options } from './live.ts';

// The hash chain of the PostgreSQL event store and `ops verify`, on a real PostgreSQL.

const POSTGRES: Options = { targets: ['nimbus-postgres'] };

/** Eight events through the app; `fresh` puts the table back to them before the next change. */
const EIGHT = `import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
await boot();
const sql = getSql();
for (let n = 1; n <= 8; n++) await append('library.loan.hold-placed', '/loan/l' + n, { id: 'l' + n, heldFor: 'r' + n }, { causationid: 'cause-' + n, caller: { subject: 'u' + n, tenant: 't' } });
await sql.unsafe('CREATE TABLE kept AS SELECT * FROM eventstore');
const fresh = () => sql.unsafe(\`
    ALTER TABLE eventstore DISABLE TRIGGER USER;
    DELETE FROM eventstore;
    INSERT INTO eventstore (id, aggregate, aggregate_id, playhead, event, source, correlation_id, payload, recorded_on, predecessor_hash, hash, causation_id, hash_version, specversion, datacontenttype, traceparent, tracestate, caller)
        OVERRIDING SYSTEM VALUE
        SELECT id, aggregate, aggregate_id, playhead, event, source, correlation_id, payload, recorded_on, predecessor_hash, hash, causation_id, hash_version, specversion, datacontenttype, traceparent, tracestate, caller FROM kept;
    ALTER TABLE eventstore ENABLE TRIGGER USER;\`);
const verified = async (...statements) => {
    await fresh();
    for (const s of statements) await sql.unsafe(s);
    const { code, answer } = await ops('verify');
    return [code, answer];
};
`;

// blueprint-test: R7-14.intact-chain-verifies
live('an untouched store verifies', POSTGRES, async (app) => {
    const got = await app.ask(`${EIGHT}
const full = await verified();
const rows = await sql.unsafe('SELECT predecessor_hash, hash, hash_version FROM eventstore ORDER BY id');
const linked = rows.every((r, i) => r.predecessor_hash === (i === 0 ? '0'.repeat(64) : rows[i - 1].hash) && /^esdb:hash:v2:[0-9a-f]{64}$/.test(r.hash) && r.hash_version === 2);
await sql.unsafe('DELETE FROM eventstore');
const { code, answer } = await ops('verify');
return { full, linked, none: [code, answer] };`);
    assertEquals(got, {
        full: [0, { intact: true, brokenAt: null, checked: 8, unchecked: 0 }],
        linked: true,
        none: [0, { intact: true, brokenAt: null, checked: 0, unchecked: 0 }],
    });
});

// The fields that formula version 2 covers (0003 section 4); correlation, causation and caller sit in its data.
const CHANGES = [
    "aggregate_id = 'other'",
    "event = 'library.loan.loan-opened'",
    "source = 'https://other'",
    'correlation_id = NULL',
    "correlation_id = 'other'",
    'causation_id = NULL',
    "causation_id = 'other'",
    'caller = NULL',
    `caller = '{"subject": "other", "tenant": "t"}'`,
    "specversion = '1.1'",
    "datacontenttype = 'text/plain'",
    "traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'",
    "tracestate = 'k=v'",
    `payload = '{"id": "l4", "heldFor": "other"}'`,
    "recorded_on = recorded_on + interval '1 microsecond'",
    "hash = repeat('a', 64)",
    "predecessor_hash = repeat('a', 64)",
];

// blueprint-test: R7-14.changed-field-names-its-event
live('a change of any field names its event', POSTGRES, async (app) => {
    const got = await app.ask(
        `${EIGHT}
const seen = [];
for (const change of input) seen.push([change, ...await verified('UPDATE eventstore SET ' + change + ' WHERE id = 4')]);
return seen;`,
        CHANGES,
    );
    assertEquals(got, CHANGES.map((c) => [c, 1, { intact: false, brokenAt: '4', checked: 8, unchecked: 0 }]));
});

// blueprint-test: R7-14.removed-row-names-the-next
live('a removed row names the next one', POSTGRES, async (app) => {
    const got = await app.ask(`${EIGHT}
return [await verified('DELETE FROM eventstore WHERE id = 4'), await verified('DELETE FROM eventstore WHERE id = 1')];`);
    assertEquals(got, ['5', '2'].map((brokenAt) => [1, { intact: false, brokenAt, checked: 7, unchecked: 0 }]));
});

// blueprint-test: R7-14.swapped-rows-name-the-lower-id
live('two swapped rows name the lower id', POSTGRES, async (app) => {
    const got = await app.ask(`${EIGHT}
// The column takes no update of its value, so the rows trade places by their other columns.
const columns = (await sql.unsafe("SELECT column_name FROM information_schema.columns WHERE table_name = 'eventstore' AND column_name <> 'id'")).map((c) => c.column_name);
const set = columns.map((c) => c + ' = k.' + c).join(', ');
return await verified(
    'ALTER TABLE eventstore DROP CONSTRAINT eventstore_aggregate_aggregate_id_playhead_key',
    'UPDATE eventstore e SET ' + set + ' FROM kept k WHERE k.id = 9 - e.id AND e.id IN (4, 5)',
);`);
    assertEquals([got[0], got[1].intact, got[1].brokenAt], [1, false, '4']);
});

// blueprint-test: R7-14.reset-version-names-its-row
live('a reset version names its row', POSTGRES, async (app) => {
    const got = await app.ask(`${EIGHT}
return [
    await verified('UPDATE eventstore SET hash_version = NULL WHERE id = 4'),
    await verified('UPDATE eventstore SET hash_version = 1 WHERE id = 4'),
];`);
    assertEquals(got, Array(2).fill([1, { intact: false, brokenAt: '4', checked: 8, unchecked: 0 }]));
});

// blueprint-test: R7-14.limits-are-as-stated
live('a cut end and a reset beginning do not show', POSTGRES, async (app) => {
    const got = await app.ask(`${EIGHT}
return [
    await verified('DELETE FROM eventstore WHERE id = 8'),
    await verified('UPDATE eventstore SET hash_version = NULL WHERE id <= 3'),
];`);
    assertEquals(got, [
        [0, { intact: true, brokenAt: null, checked: 7, unchecked: 0 }],
        [0, { intact: true, brokenAt: null, checked: 5, unchecked: 3 }],
    ]);
});

// blueprint-test: R7-14.refused-append-leaves-the-chain-intact
live('a refused append leaves the chain intact', POSTGRES, async (app) => {
    const got = await app.ask(`import { isSubjectPopulated, isSubjectPristine } from './src/eventstore/store.ts';
${EIGHT}
const count = async () => Number((await sql.unsafe('SELECT count(*) AS n FROM eventstore'))[0].n);
const refused = await append('library.loan.hold-placed', '/loan/l1', {}, {}, [isSubjectPristine('/loan/l1')]).then(() => false, () => true);
const after = await count();
// The second event of the append breaks the table, so the id of the first one is used up.
await sql.unsafe("SELECT nextval(pg_get_serial_sequence('eventstore', 'id'))");
await append('library.loan.hold-placed', '/loan/l1', { id: 'l1' }, {}, [isSubjectPopulated('/loan/l1')]);
const ids = (await sql.unsafe('SELECT id FROM eventstore ORDER BY id')).map((r) => Number(r.id));
const { code, answer } = await ops('verify');
return { refused, after, gap: ids.at(-1) > 9, code, answer };`);
    assertEquals(got, {
        refused: true,
        after: 8,
        gap: true,
        code: 0,
        answer: { intact: true, brokenAt: null, checked: 9, unchecked: 0 },
    });
});

// blueprint-test: R7-14.parallel-appends-stay-intact
live('appends of two processes keep one chain', POSTGRES, async (app) => {
    await app.ask('await boot();');
    const writers = (first: number) =>
        new Deno.Command(Deno.execPath(), {
            args: ['run', '-A', '--no-check', 'writers.ts', String(first)],
            cwd: app.dir,
            env: app.env,
            stdout: 'piped',
            stderr: 'inherit',
        }).output();
    await Deno.writeTextFile(
        `${app.dir}/writers.ts`,
        `import { append, boot } from './kit.ts';
import { isSubjectPopulated } from './src/eventstore/store.ts';
await boot();
let refused = 0;
await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const subject = '/loan/w' + (Number(Deno.args[0]) + i);
    for (let n = 1; n <= 25; n++) {
        await append('library.loan.hold-placed', subject, { n }, {}, n % 5 === 0 ? [isSubjectPopulated('/loan/none')] : []).catch(() => refused++);
    }
}));
await Deno.stdout.write(new TextEncoder().encode(String(refused)));
Deno.exit(0);
`,
    );
    const [a, b] = await Promise.all([writers(0), writers(8)]);
    assertEquals([a, b].map((o) => new TextDecoder().decode(o.stdout)), ['40', '40']);
    assertEquals(await app.ops('verify'), {
        code: 0,
        answer: { intact: true, brokenAt: null, checked: 320, unchecked: 0 },
    });
});

// The event table of the release before: no version, and a correlation that had to be there.
const OLDER = `
    CREATE TABLE eventstore (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, aggregate TEXT NOT NULL, aggregate_id TEXT NOT NULL,
        playhead INTEGER NOT NULL, event TEXT NOT NULL, source TEXT NOT NULL, correlation_id TEXT NOT NULL,
        payload JSONB NOT NULL, recorded_on TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (aggregate, aggregate_id, playhead));
    INSERT INTO eventstore (aggregate, aggregate_id, playhead, event, source, correlation_id, payload)
        SELECT 'loan', 'l' || n, 1, 'library.loan.hold-placed', 's', 'c', '{}' FROM generate_series(1, 3) n;`;
const HASHES = `
    ALTER TABLE eventstore ADD COLUMN predecessor_hash TEXT, ADD COLUMN hash TEXT;
    UPDATE eventstore SET hash = md5(id::text), predecessor_hash = md5((id - 1)::text);`;

// blueprint-test: R7-14.older-store-boots-appends-and-verifies
for (const hashed of [false, true]) {
    live(`an older store ${hashed ? 'with' : 'without'} hashes boots, appends and verifies`, POSTGRES, async (app) => {
        const got = await app.ask(
            `import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { connect } from './src/eventstore/store.ts';
connect();
const sql = getSql();
await sql.unsafe(input);
const old = () => sql.unsafe('SELECT to_jsonb(e) AS row FROM eventstore e WHERE id <= 3 ORDER BY id').then((all) => all.map(({ row }) => {
    const { hash_version, causation_id, hash, predecessor_hash, specversion, datacontenttype, traceparent, tracestate, caller, ...rest } = row;
    return { hash_version: hash_version ?? null, hash: hash ?? null, predecessor_hash: predecessor_hash ?? null, causation_id: causation_id ?? null,
        specversion: specversion ?? null, datacontenttype: datacontenttype ?? null, traceparent: traceparent ?? null, tracestate: tracestate ?? null,
        caller: caller ?? null, ...rest };
}));
const before = JSON.stringify(await old());
await boot();
for (const n of [4, 5]) await append('library.loan.hold-placed', '/loan/l' + n);
await boot();
const { code, answer } = await ops('verify');
const rows = await sql.unsafe('SELECT predecessor_hash, hash, hash_version FROM eventstore ORDER BY id');
return { code, answer, same: JSON.stringify(await old()) === before, versions: rows.map((r) => r.hash_version), third: rows[2].hash, link: rows[3].predecessor_hash };`,
            OLDER + (hashed ? HASHES : ''),
        );
        assertEquals(got, {
            code: 0,
            answer: { intact: true, brokenAt: null, checked: 2, unchecked: 3 },
            same: true,
            versions: [null, null, null, 2, 2],
            third: hashed ? 'eccbc87e4b5ce2fe28308fd9f2a7baf3' : null,
            link: hashed ? 'eccbc87e4b5ce2fe28308fd9f2a7baf3' : '0'.repeat(64),
        });
    });
}

// blueprint-test: R7-14.verify-without-a-store-exits-3
live(
    'ops verify without a store exits 3',
    { ...POSTGRES, env: { POSTGRES_URL: 'postgres://app:app@127.0.0.1:1/app' } },
    async (app) => {
        const { code, answer } = await app.ops('verify');
        assertEquals([code, answer.error ?? answer.code], [3, 'STORE_UNAVAILABLE']);
    },
);

// blueprint-test: R7-14.verify-without-a-store-exits-3
live('ops verify on a silent store exits 3', POSTGRES, async (app) => {
    const got = await app.ask(`await boot();
const silent = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const held = [];
(async () => { for await (const conn of silent) held.push(conn); })();
const url = new URL(Deno.env.get('POSTGRES_URL'));
url.port = String(silent.addr.port);
Deno.env.set('POSTGRES_URL', url.href);
const from = performance.now();
const { code, answer } = await ops('verify');
return { code, error: answer.error, bounded: performance.now() - from < 45_000 };`);
    assertEquals(got, { code: 3, error: 'STORE_UNAVAILABLE', bounded: true });
});

// blueprint-test: R7-14.verify-is-a-usage-error-on-eventsourcingdb
live('ops verify is a usage error on EventSourcingDB', { targets: ['nimbus-esdb'], events: false }, async (app) => {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', 'src/ops.ts', 'verify'],
        cwd: app.dir,
        env: app.env,
    }).output();
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    assertEquals([out.code, text(out.stdout)], [64, '']);
    assertEquals(text(out.stderr).includes('retry-instance'), true);
});
