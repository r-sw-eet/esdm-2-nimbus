import { assert, assertEquals } from '@std/assert';
import { storesLive } from './v04StoresKit.ts';
import { K1, K1_ID, K2, K2_ID, KEY_RING_MODEL } from './v05KeyRingKit.ts';

// The key ring and forget after a restore on real stores, both targets (R16-22 to R16-27). Rows are written under
// K1 by switching the environment inside the app process, then read under the ring of the test.

const PRELUDE = `import * as secrets from './src/eventstore/secrets.ts';
import * as store from './src/eventstore/store.ts';
const useRing = (current, old) => {
    Deno.env.set('SECRETS_KEY', current);
    if (old) Deno.env.set('SECRETS_KEYS_OLD', old);
    else Deno.env.delete('SECRETS_KEYS_OLD');
    secrets.forgetKey();
};
await boot();
await started();
const register = async (id, email, bankAccount) => (await post('/customers/register-customer',
    { id, name: 'Ann Example', email, password: 'correct horse', ...(bankAccount ? { bankAccount } : {}) })).status;
const forget = async (id) => (await post('/customers/forget-customer', { id })).status;
const rows = async (id) => ({
    secrets: (await personalDb\`SELECT key, kind, key_id FROM secrets WHERE split_part(key, '/', 2) = \${id} ORDER BY key\`)
        .map((r) => [r.key.split('/')[2], r.kind, r.key_id]),
    lookups: (await personalDb\`SELECT scope, key_id FROM personal_lookup WHERE subject = \${id}\`)
        .map((r) => [r.scope, r.key_id]),
});
const left = async (id) => (await personalDb\`
    SELECT (SELECT count(*) FROM personal_events WHERE subject = \${id})::int AS chain,
        (SELECT count(*) FROM personal_newest WHERE subject = \${id})::int AS newest,
        (SELECT count(*) FROM secrets WHERE split_part(key, '/', 2) = \${id})::int AS secrets,
        (SELECT count(*) FROM personal_lookup WHERE subject = \${id})::int AS lookups,
        (SELECT count(*) FROM forgotten WHERE subject = \${id})::int AS forgotten\`)[0];
const eventsOf = async (...ids) => (await events()).filter((e) => ids.some((id) => e.subject === '/customer/' + id)).length;
`;

const ON_K1 = { model: KEY_RING_MODEL, env: { SECRETS_KEY: K1 } };
const RING_K2_K1 = { model: KEY_RING_MODEL, env: { SECRETS_KEY: K2, SECRETS_KEYS_OLD: K1 } };
// The forget list lies in the app's folder, under the temp folder; the verbs read and write only OPS_FILES_DIR.
const ON_K1_FILES = {
    model: KEY_RING_MODEL,
    env: { SECRETS_KEY: K1, OPS_FILES_DIR: Deno.env.get('TMPDIR') || '/tmp' },
};

// blueprint-test: R16-22.rows-carry-key-id
storesLive('a new encrypt row and a new lookup row carry the current key id; a hash row none', ON_K1, async (app) => {
    const got = await app.ask(`${PRELUDE}
const id = unique('cu');
const status = await register(id, unique('ann') + '@example.test', 'DE02120300000000202051');
return { status, ...(await rows(id)) };`);
    assertEquals(got, {
        status: 200,
        secrets: [['bankAccount', 'encrypt', K1_ID], ['password', 'hash', null]],
        lookups: [['crm.customer.registered/email', K1_ID]],
    });
});

// blueprint-test: R16-23.rotation-keeps-uniqueness
storesLive(
    'after a key change with the old key kept, old secrets open and a known e-mail is refused',
    RING_K2_K1,
    async (app) => {
        const got = await app.ask(
            `${PRELUDE}
useRing(input.k1);
const [ann, bo] = [unique('cu'), unique('cu')];
const email = unique('ann') + '@example.test';
const first = await register(ann, email, 'DE02120300000000202051');
useRing(input.k2, input.k1);
return {
    first,
    opens: await store.secret('customer/' + ann + '/bankAccount'),
    password: await store.verifySecret('customer/' + ann + '/password', 'correct horse'),
    duplicate: await register(unique('cu'), email),
    newOne: await register(bo, unique('bo') + '@example.test', 'DE89370400440532013000'),
    annRows: await rows(ann),
    boRows: await rows(bo),
    boOpens: await store.secret('customer/' + bo + '/bankAccount'),
};`,
            { k1: K1, k2: K2 },
        );
        assertEquals(got, {
            first: 200,
            opens: 'DE02120300000000202051',
            password: true,
            duplicate: 409,
            newOne: 200,
            annRows: {
                secrets: [['bankAccount', 'encrypt', K1_ID], ['password', 'hash', null]],
                lookups: [['crm.customer.registered/email', K1_ID]],
            },
            boRows: {
                secrets: [['bankAccount', 'encrypt', K2_ID], ['password', 'hash', null]],
                lookups: [['crm.customer.registered/email', K2_ID]],
            },
            boOpens: 'DE89370400440532013000',
        });
    },
);

// blueprint-test: R16-24.unknown-key-exits-78
storesLive('a changed key without the old one exits 78 naming the key id and the row count', ON_K1, async (app) => {
    const got = await app.ask(
        `${PRELUDE}
const status = await register(unique('cu'), unique('ann') + '@example.test', 'DE02120300000000202051');
useRing(input.k2, input.k1);
await store.prepare();
return { status, ringPasses: true };`,
        { k1: K1, k2: K2 },
    );
    assertEquals(got, { status: 200, ringPasses: true });
    const unknown = await app.run('api', { SECRETS_KEY: K2, SECRETS_KEYS_OLD: '' });
    assertEquals(unknown.code, 78, unknown.output);
    assert(unknown.output.includes(`no key of the ring has the key id ${K1_ID} (2 rows)`), unknown.output);
    // R16-20 at boot: a ring that does not decode exits 78 and names the setting, never a key.
    const short = await app.run('api', { SECRETS_KEY: K2, SECRETS_KEYS_OLD: '0101' });
    assertEquals(short.code, 78, short.output);
    assert(short.output.includes('SECRETS_KEYS_OLD'), short.output);
    const doubled = await app.run('api', { SECRETS_KEY: K2, SECRETS_KEYS_OLD: K2 });
    assertEquals(doubled.code, 78, doubled.output);
    for (const output of [unknown.output, short.output, doubled.output]) {
        assert(!output.includes(K1) && !output.includes(K2), output);
    }
});

/** Turns the rows of one customer into the 0.4 format with Web Crypto alone: AES under the root, the 0.4 lookup key. */
const TO_04 = `const to04 = async (id, rootHex, email) => {
    const root = Uint8Array.from(rootHex.match(/../g), (p) => parseInt(p, 16));
    const key = 'customer/' + id + '/bankAccount';
    const plain = await store.secret(key);
    const aes = await crypto.subtle.importKey('raw', root, 'AES-GCM', false, ['encrypt']);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(key) },
        aes, new TextEncoder().encode(plain)));
    const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
    await personalDb\`UPDATE secrets SET value = \${b64(sealed)}, nonce = \${b64(nonce)}, key_id = NULL WHERE key = \${key}\`;
    const hmac = async (k, text) => new Uint8Array(await crypto.subtle.sign('HMAC',
        await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), new TextEncoder().encode(text)));
    const lookupKey = await hmac(root, 'personal-lookup');
    const hash = [...await hmac(lookupKey, email)].map((b) => b.toString(16).padStart(2, '0')).join('');
    await personalDb\`UPDATE personal_lookup SET hash = \${hash}, key_id = NULL WHERE subject = \${id}\`;
};
`;

// blueprint-test: R16-24.legacy-rows-checked
storesLive('0.4 rows read under their root key; rows no ring key opens or matches exit 78', ON_K1, async (app) => {
    const got = await app.ask(
        `${PRELUDE}${TO_04}
const id = unique('cu');
const email = unique('ann') + '@example.test';
const status = await register(id, email, 'DE02120300000000202051');
await to04(id, input.k1, email);
await store.prepare();
return {
    status,
    rows: await rows(id),
    opens: await store.secret('customer/' + id + '/bankAccount'),
    duplicate: await register(unique('cu'), email),
};`,
        { k1: K1 },
    );
    assertEquals(got, {
        status: 200,
        rows: {
            secrets: [['bankAccount', 'encrypt', null], ['password', 'hash', null]],
            lookups: [['crm.customer.registered/email', null]],
        },
        opens: 'DE02120300000000202051',
        duplicate: 409,
    });
    const wrong = await app.run('api', { SECRETS_KEY: K2 });
    assertEquals(wrong.code, 78, wrong.output);
    assert(wrong.output.includes('no key of the ring opens the rows of the 0.4 format'), wrong.output);
    // Only a 0.4 lookup row left: the boot check still sees the wrong key (decision 9).
    await app.ask(`await personalDb\`DELETE FROM secrets WHERE kind = 'encrypt'\`; return null;`);
    const lookupOnly = await app.run('api', { SECRETS_KEY: K2 });
    assertEquals(lookupOnly.code, 78, lookupOnly.output);
    assert(lookupOnly.output.includes('no key of the ring opens the rows of the 0.4 format'), lookupOnly.output);
});

// blueprint-test: R16-25.rekey-resumes
storesLive(
    'rekey stopped after one batch and run again leaves no row of the old key; --check changes nothing',
    RING_K2_K1,
    async (app) => {
        const written = await app.ask(
            `${PRELUDE}
useRing(input.k1);
const ids = [unique('cu'), unique('cu'), unique('cu')];
for (const id of ids) await register(id, unique('ann') + '@example.test', 'IBAN-' + id);
useRing(input.k2, input.k1);
const { rekey } = await import('./src/eventstore/opsKeyRing.ts');
const one = await rekey(false, { batch: 1, batches: 1 });
const check = await rekey(true);
return { ids, one, check, events: await eventsOf(...ids), verify: (await store.verify()).intact };`,
            { k1: K1, k2: K2 },
        ) as {
            ids: string[];
            events: number;
        } & Record<string, unknown>;
        const byTable = { secrets: { [K1_ID]: 2 }, personal_lookup: { [K1_ID]: 2 } };
        assertEquals(written.one, {
            code: 1,
            body: { verb: 'rekey', moved: { secrets: 1, lookups: 1 }, left: { [K1_ID]: 4 }, left_by_table: byTable },
        });
        assertEquals(written.check, {
            code: 0,
            body: { verb: 'rekey', check: true, left: { [K1_ID]: 4 }, left_by_table: byTable },
        });
        const none = { secrets: {}, personal_lookup: {} };
        assertEquals(await app.ops('rekey', '--check'), {
            code: 0,
            answer: { verb: 'rekey', check: true, left: { [K1_ID]: 4 }, left_by_table: byTable },
        });
        assertEquals(await app.ops('rekey'), {
            code: 0,
            answer: { verb: 'rekey', moved: { secrets: 2, lookups: 2 }, left: {}, left_by_table: none },
        });
        assertEquals(await app.ops('rekey'), {
            code: 0,
            answer: { verb: 'rekey', moved: { secrets: 0, lookups: 0 }, left: {}, left_by_table: none },
        });
        assertEquals((await app.ops('rekey', '--check')).answer, {
            verb: 'rekey',
            check: true,
            left: {},
            left_by_table: none,
        });
        // The old key may leave the ring now: every secret opens, every address is still taken, the history is the same.
        const after = await app.ask(
            `${PRELUDE}
useRing(input.k2);
await store.prepare();
const opened = [];
for (const id of input.ids) opened.push(await store.secret('customer/' + id + '/bankAccount') === 'IBAN-' + id);
const [{ email }] = await personalDb\`SELECT data->>'email' AS email FROM personal_events WHERE subject = \${input.ids[0]}\`;
return { opened, duplicate: await register(unique('cu'), email), events: await eventsOf(...input.ids),
    verify: (await store.verify()).intact, keyIds: (await personalDb\`SELECT DISTINCT key_id FROM personal_lookup\`).map((r) => r.key_id) };`,
            {
                k2: K2,
                ids: written.ids,
            },
        );
        assertEquals(after, {
            opened: [true, true, true],
            duplicate: 409,
            events: written.events,
            verify: true,
            keyIds: [K2_ID],
        });
    },
);

// blueprint-test: R16-25.rekey-beside-writes
storesLive('a secret written during a rekey run is not overwritten with its old value', RING_K2_K1, async (app) => {
    const got = await app.ask(
        `${PRELUDE}
const { rekeySecrets } = await import('./src/eventstore/opsKeyRing.ts');
const { storeSecret } = await import('./src/eventstore/personalStore.ts');
useRing(input.k1);
const id = unique('cu');
await register(id, unique('ann') + '@example.test', 'OLD-IBAN');
useRing(input.k2, input.k1);
const key = 'customer/' + id + '/bankAccount';
// A process that still writes under K1 changes the secret between the read and the write of the batch.
const between = async () => {
    useRing(input.k1);
    await storeSecret(await secrets.seal({ key, kind: 'encrypt', value: 'NEW-IBAN' }));
    useRing(input.k2, input.k1);
};
const first = await rekeySecrets({ between });
const during = await store.secret(key);
const second = await rekeySecrets();
return { first, during, second, after: await store.secret(key), rows: (await rows(id)).secrets };`,
        { k1: K1, k2: K2 },
    );
    assertEquals(got, {
        first: 0,
        during: 'NEW-IBAN',
        second: 1,
        after: 'NEW-IBAN',
        rows: [['bankAccount', 'encrypt', K2_ID], ['password', 'hash', null]],
    });
});

/** The personal rows of one id as they are, and putting them back as a restore of the personal tables would. */
const SNAPSHOT = `const snapshot = async (id) => ({
    events: await personalDb\`SELECT subject, source, type, data, event_id FROM personal_events WHERE subject = \${id} ORDER BY position\`,
    newest: await personalDb\`SELECT subject, field, record, value, position, event_id FROM personal_newest WHERE subject = \${id}\`,
    secrets: await personalDb\`SELECT key, kind, value, nonce, key_id FROM secrets WHERE split_part(key, '/', 2) = \${id}\`,
    lookups: await personalDb\`SELECT scope, hash, subject, event_id, key_id FROM personal_lookup WHERE subject = \${id}\`,
});
const restore = async (id, s) => {
    for (const r of s.events) await personalDb\`INSERT INTO personal_events (subject, source, type, data, event_id)
        VALUES (\${r.subject}, \${r.source}, \${r.type}, \${personalDb.json(r.data)}, \${r.event_id})\`;
    for (const r of s.newest) await personalDb\`INSERT INTO personal_newest (subject, field, record, value, position, event_id)
        VALUES (\${r.subject}, \${r.field}, \${r.record}, \${personalDb.json(r.value)}, \${r.position}, \${r.event_id})\`;
    for (const r of s.secrets) await personalDb\`INSERT INTO secrets (key, kind, value, nonce, key_id)
        VALUES (\${r.key}, \${r.kind}, \${r.value}, \${r.nonce}, \${r.key_id})\`;
    for (const r of s.lookups) await personalDb\`INSERT INTO personal_lookup (scope, hash, subject, event_id, key_id)
        VALUES (\${r.scope}, \${r.hash}, \${r.subject}, \${r.event_id}, \${r.key_id})\`;
    await personalDb\`DELETE FROM forgotten WHERE subject = \${id}\`;
};
`;

// blueprint-test: R16-26.forget-events-at-boot
storesLive(
    'personal tables restored to before a forget, event store newer: the subject is erased at boot',
    ON_K1,
    async (app) => {
        const got = await app.ask(`${PRELUDE}${SNAPSHOT}
const [ann, bo] = [unique('cu'), unique('cu')];
const email = unique('ann') + '@example.test';
await register(ann, email, 'DE02120300000000202051');
await register(bo, unique('bo') + '@example.test');
const saved = await snapshot(ann);
const forgot = await forget(ann);
const stored = await eventsOf(ann, bo);
await restore(ann, saved);
const restored = await left(ann);
await store.prepare();
return {
    forgot, restored, erased: await left(ann), other: await left(bo),
    secret: await store.secret('customer/' + ann + '/bankAccount'),
    noEvent: await eventsOf(ann, bo) === stored,
    free: await register(unique('cu'), email),
};`);
        assertEquals(got, {
            forgot: 200,
            restored: { chain: 1, newest: 2, secrets: 2, lookups: 1, forgotten: 0 },
            erased: { chain: 0, newest: 0, secrets: 0, lookups: 0, forgotten: 1 },
            other: { chain: 1, newest: 2, secrets: 1, lookups: 1, forgotten: 0 },
            secret: null,
            noEvent: true,
            free: 200,
        });
    },
);

// blueprint-test: R16-27.forget-list-roundtrip
storesLive(
    'forgotten-import of the newest list erases a subject a restore brought back, and writes no event',
    ON_K1_FILES,
    async (app) => {
        const list = `${app.dir}/forgotten.json`;
        const before = await app.ask(`${PRELUDE}${SNAPSHOT}
const [ann, bo] = [unique('cu'), unique('cu')];
await register(ann, unique('ann') + '@example.test');
await register(bo, unique('bo') + '@example.test');
await forget(ann);
const saved = await snapshot(bo);
await forget(bo);
const [{ at: annAt }] = await personalDb\`SELECT at FROM forgotten WHERE subject = \${ann}\`;
return { ann, bo, saved, annAt: annAt.toISOString(), events: await eventsOf(ann, bo),
    count: (await personalDb\`SELECT count(*)::int AS n FROM forgotten\`)[0].n };`) as Record<string, unknown> & {
            ann: string;
            bo: string;
            count: number;
        };
        assertEquals(await app.ops('forgotten-export', list), { code: 0, answer: { exported: before.count } });
        const exported = JSON.parse(await Deno.readTextFile(list));
        const subjects = exported.forgotten.map((e: { subject: string }) => e.subject);
        assertEquals(subjects, [...subjects].sort());
        assert(subjects.includes(before.ann) && subjects.includes(before.bo), JSON.stringify(exported));
        assert(!Number.isNaN(Date.parse(exported.exportedAt)));
        // The personal tables go back to before the forget of bo; the list on the side is newer.
        const restored = await app.ask(
            `${PRELUDE}${SNAPSHOT}
await restore(input.bo, input.saved);
return left(input.bo);`,
            before,
        );
        assertEquals(restored, { chain: 1, newest: 2, secrets: 1, lookups: 1, forgotten: 0 });
        assertEquals(await app.ops('forgotten-import', list), {
            code: 0,
            answer: { imported: before.count, new: 1 },
        });
        const got = await app.ask(
            `${PRELUDE}
const at = async (id) => (await personalDb\`SELECT at FROM forgotten WHERE subject = \${id}\`)[0].at.toISOString();
return { bo: await left(input.bo), annAt: await at(input.ann), boAt: await at(input.bo), events: await eventsOf(input.ann, input.bo) };`,
            before,
        );
        const listed = exported.forgotten.find((e: { subject: string }) => e.subject === before.bo).at;
        assertEquals(got, {
            bo: { chain: 0, newest: 0, secrets: 0, lookups: 0, forgotten: 1 },
            annAt: before.annAt,
            boAt: listed,
            events: before.events,
        });
    },
);
