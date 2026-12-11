import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { type App, freePort, live, type Options } from './live.ts';
import type { Json } from './family.ts';
import { freshEventSourcingDb, FULL } from './stores.ts';

// Feeds and appends when a halt, a restore, a silent server, a restart or a second worker comes in between.

const POSTGRES: Options = { targets: ['nimbus-postgres'] };
const ESDB: Options = { targets: ['nimbus-esdb'] };
const exists = (path: string): Promise<boolean> => Deno.stat(path).then(() => true, () => false);
const until = async (ask: () => boolean | Promise<boolean>, ms = 60_000): Promise<boolean> => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
        if (await ask()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
};

// ---- a halt and its repair

// blueprint-test: R11-2.skip-loses-no-older-event
live('a skip passes over its event only, and an older one that was being tried is handled', {}, async (app) => {
    const got = await app.ask(`import { skip } from './src/shared/registry.ts';
await boot();
await ensure();
await feed3();
let away = true;
const tried = { 1: 0, 2: 0, 3: 0 };
const done = [];
subscribe({ handle: async (e) => {
    tried[e.id]++;
    if (e.id === '1' && away) throw lostEventStore();
    if (e.id === '2') throw new Error('broken');
    done.push(e.id);
} });
await untilState('halted');
const { event } = await status();
// Nothing is tried again behind a halt, though the pause of event 1 is over.
await wait(700);
const before = tried[1];
await wait(3000);
const during = tried[1] - before;
done.length = 0;
const { ok } = await skip('rows_1', event.id);
const skipped = await subscriptionRecord();
away = false;
await untilCursor(3);
const after = await subscriptionRecord();
return { event: event.id, during, ok, moved: (skipped.position ?? 0) > 0, skipped: skipped.skipped, triedTwo: tried[2],
    one: done.includes('1'), two: done.includes('2'), three: tried[3] > 0, left: after.skipped ?? [], state: after.state };`);
    assertEquals(got, {
        event: '2',
        during: 0,
        ok: true,
        moved: false,
        skipped: ['2'],
        triedTwo: 3,
        one: true,
        two: false,
        three: true,
        left: [],
        state: 'running',
    });
});

// blueprint-test: R11-2.skipped-event-survives-a-restart
live('a stored skip passes over its event in the next worker', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: { skipped: ['2'] } });
const done = [];
subscribe({ handle: async (e) => { done.push(e.id); }, check: (e) => { if (e.id === '2') throw new Error('broken'); } });
await untilCursor(3);
return { done: done.sort(), skipped: (await subscriptionRecord()).skipped, state: (await status()).state };`);
    assertEquals(got, { done: ['1', '3'], skipped: [], state: 'running' });
});

// blueprint-test: R11-2.halt-behind-the-cursor-of-another-worker
live('a halt on an event that another worker has passed stops nobody', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
const done = [];
subscribe({ handle: async (e) => {
    if (e.id !== '1') return void done.push(e.id);
    await (await coll('subscriptions')).updateOne({ _id: 'rows_1' }, { $set: { position: 1 } });
    throw new Error('broken');
} });
await untilCursor(3);
await wait(300);
return { done: done.sort(), state: (await status()).state, warned: logged('warn', 'rows_1').length > 0 };`);
    assertEquals(got, { done: ['2', '3'], state: 'running', warned: true });
});

// blueprint-test: R11-2.halt-without-a-record-is-not-lost
live('a halt whose record is gone ends the feed', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
await feed3();
recordPauses();
const done = [];
subscribe({ handle: async (e) => {
    if (e.id !== '2') return void done.push(e.id);
    await (await coll('subscriptions')).deleteOne({ _id: 'rows_1' });
    throw new Error('broken');
} });
return { ended: await until(() => logged('ended').length) };`);
    assertEquals(got, { ended: 1 });
});

// blueprint-test: R11-15.one-blocked-key-does-not-stop-the-feed
live('events that wait for a blocked key hold up no other key, and 16 keys run at once', {}, async (app) => {
    const got = await app.ask(`
await boot();
await ensure();
for (let i = 0; i < 40; i++) await append('test.row.a', '/row/blocked');
for (let i = 0; i < 30; i++) await append('test.row.a', '/row/free' + i);
let open;
const gate = new Promise((resolve) => open = resolve);
let running = 0;
let most = 0;
let free = 0;
let blocked = 0;
subscribe({ handle: async (e) => {
    running++;
    most = Math.max(most, running);
    if (e.subject === '/row/blocked') { await gate; blocked++; } else { await wait(50); free++; }
    running--;
} });
await until(() => free === 30);
const before = { free, blocked };
open();
await until(() => blocked === 40);
return { before, blocked, most };`);
    assertEquals(got, { before: { free: 30, blocked: 0 }, blocked: 40, most: 16 });
});

// blueprint-test: R11-16.window-ends-at-its-size
live('a feed takes in 64 MiB of payload from an open event on, or one event that is larger', {}, async (app) => {
    const got = await app.ask(`
const MIB = 1048576;
const feed = async (type, sizes) => {
    if (pg) {
        for (const [n, size] of sizes.entries()) await append(type, '/row/' + n, { text: 'x'.repeat(size) });
        return;
    }
    // EventSourcingDB stores no event above 64 KiB, so a server in its place sends them.
    const event = (n, size) => ({ ...storeEvent(type, '/row/' + n, { text: 'x'.repeat(size) }, n + 1), time: '2026-01-01T00:00:00Z', hash: 'h' + (n + 1) });
    const server = await standIn(async ({ path, body }, wire) => {
        if (path !== '/api/v2/data/observe-events') return await wire.send(200, VERIFIED);
        await wire.open();
        const after = Number(body.options.lowerBound?.id ?? 0);
        for (const [n, size] of sizes.entries()) if (n + 1 > after) await wire.line({ type: 'event', data: event(n, size) });
        for (;;) { await wire.line({ type: 'heartbeat', data: {} }); await wait(1000); }
    });
    Deno.env.set('ESDB_URL', server.url);
};
const run = async (id, type, expected, all) => {
    let open;
    const gate = new Promise((resolve) => open = resolve);
    let first = false;
    let behind = 0;
    subscribe({ id, types: [type], handle: async (e) => { if (e.subject === '/row/0') { first = true; await gate; } else behind++; } });
    await until(() => first && behind >= expected, 120_000);
    await wait(2000);
    const waiting = behind;
    open();
    await until(() => behind >= all, 120_000);
    return { waiting, all: behind };
};
await boot();
await ensure('many_1');
await ensure('one_1');
await feed('test.row.a', Array(80).fill(MIB));
const many = await run('many_1', 'test.row.a', 63, 79);
await feed('test.row.b', [65 * MIB, 0, 0, 0]);
return { many, one: await run('one_1', 'test.row.b', 0, 3) };`);
    assertEquals(got, { many: { waiting: 63, all: 79 }, one: { waiting: 0, all: 3 } });
});

// ---- the event store of a cursor

const bootEnds = async (app: App): Promise<{ code: number; log: string }> => {
    const worker = app.start('worker');
    const late = setTimeout(() => void worker.stop(), 120_000);
    const code = await worker.exit;
    clearTimeout(late);
    return { code, log: worker.output() };
};
const SEED = `
await boot();
await started();
await feed3();
const docs = await coll('subscriptions');
`;

// blueprint-test: R11-4.event-store-of-another-moment-ends-the-boot
live('a cursor beyond the head, or on another event, ends the worker with 78', {}, async (app) => {
    const text = 'the event store is not the one this read store has read';
    await app.ask(`${SEED}await docs.updateOne({ _id: 'readers_1' }, { $set: { position: 99 } });`);
    const beyond = await bootEnds(app);
    await app.ask(
        `${SEED}await docs.updateOne({ _id: 'readers_1' }, { $set: { position: 2, last: { id: '2', hash: 'f'.repeat(64) } } });`,
    );
    const other = await bootEnds(app);
    assertEquals([beyond.code, other.code], [78, 78]);
    for (const { log } of [beyond, other]) assertStringIncludes(log, text);
});

// blueprint-test: R11-4.cursor-of-an-older-release-goes-on
live('a cursor without a hash, or with one behind its position, goes on and gets the new one', {}, async (app) => {
    const got = await app.ask(`
import { hashAt } from './src/eventstore/store.ts';
import { checkStore } from './src/shared/subscription.ts';
await boot();
await ensure();
await ensure('behind_1');
await feed3();
const docs = await coll('subscriptions');
await docs.updateOne({ _id: 'rows_1' }, { $set: { position: 2 }, $unset: { last: '' } });
await docs.updateOne({ _id: 'behind_1' }, { $set: { position: 2, last: { id: '1', hash: await hashAt(1) } } });
await checkStore(['rows_1', 'behind_1']);
const done = [];
subscribe({ handle: async (e) => { done.push(e.id); } });
subscribe({ id: 'behind_1', handle: async (e) => { done.push(e.id); } });
await untilCursor(3);
await untilCursor(3, 'behind_1');
const hash = await hashAt(3);
const of = async (id) => { const { last } = await subscriptionRecord(id); return last.id === '3' && last.hash === hash; };
return { done, hash: hash !== null, rows: await of('rows_1'), behind: await of('behind_1') };`);
    assertEquals(got, { done: ['3', '3'], hash: true, rows: true, behind: true });
});

// blueprint-test: R12-3.worker-beside-a-busy-one-boots
live('the check at boot passes while another worker moves the cursor', {}, async (app) => {
    await app.ask(`${SEED}
import { hashAt } from './src/eventstore/store.ts';
await docs.updateOne({ _id: 'readers_1' }, { $set: { position: 3, last: { id: '3', hash: await hashAt(3) } } });`);
    const busy = app.ask(`
import { save } from './src/shared/cursor.ts';
await boot();
const exists = (file) => Deno.stat(file).then(() => true, () => false);
let at = await cursor('readers_1');
while (!await exists('checked')) {
    await append('test.row.a', '/row/1');
    await save('readers_1', ++at);
    if (at === 10) Deno.writeTextFileSync('busy', '');
}
return at === await (await import('./src/eventstore/store.ts')).head();`);
    const checks = app.ask(`
import { checkStore } from './src/shared/subscription.ts';
await boot();
// The other worker gets a moment before each read of the cursor.
onMongo(({ op, collection }) => op === 'findOne' && collection === 'subscriptions' ? wait(10) : null);
await until(() => Deno.stat('busy').then(() => true, () => false));
const before = await cursor('readers_1');
const failed = [];
for (let i = 0; i < 300; i++) await checkStore(['readers_1']).catch((error) => failed.push(String(error)));
const after = await cursor('readers_1');
const stillBusy = await until(async () => await cursor('readers_1') > after, 10_000);
Deno.writeTextFileSync('checked', '');
return { failed, moved: after > before, stillBusy };`);
    const [exact, got] = await Promise.all([busy, checks]);
    assertEquals({ ...got, exact }, { failed: [], moved: true, stillBusy: true, exact: true });
});

// blueprint-test: R11-4.restore-under-a-running-worker-halts
live('an older event store behind a running feed halts it', {}, async (app) => {
    const older = app.target === 'nimbus-esdb' ? await freshEventSourcingDb() : null;
    try {
        const got = await app.ask(
            `
import { Proxy } from './proxy.ts';
const name = pg ? 'POSTGRES_URL' : 'ESDB_URL';
const proxy = await Proxy.before(Deno.env.get(name));
const direct = Deno.env.get(name);
Deno.env.set(name, proxy.url);
await boot();
await ensure();
await feed3();
recordPauses();
subscribe();
await untilCursor(3);
if (pg) {
    const { default: postgres } = await import('postgres');
    const sql = postgres(direct, { max: 1 });
    await sql\`SET session_replication_role = replica\`;
    await sql\`DELETE FROM eventstore WHERE id > 1\`;
} else proxy.retarget(input);
proxy.cut();
await untilState('halted');
const { state, event, attempts, error } = await status();
return { state, event, attempts, named: error.includes('the event store is not the one this read store has read'), at: await cursor() };`,
            older?.env.ESDB_URL ?? null,
        );
        assertEquals(got, {
            state: 'halted',
            event: { id: '3', type: 'read-after' },
            attempts: 3,
            named: true,
            at: 3,
        });
    } finally {
        await older?.remove();
    }
});

// ---- connections, memory, isolation

// blueprint-test: R11-5.silent-connections-are-replaced
live('a feed behind silent connections goes on over new ones', POSTGRES, async (app) => {
    const reading = app.ask(`
import { Proxy } from './proxy.ts';
const proxy = await Proxy.before(Deno.env.get('POSTGRES_URL'));
Deno.env.set('POSTGRES_URL', proxy.url);
await boot();
await ensure();
await append('test.row.a', '/row/1');
const done = [];
subscribe({ handle: async (e) => { done.push(e.id); } });
await untilCursor(1);
// Every connection of the pools is open, so none is left that could be opened fresh.
const { appends, commands, feeds } = await import('./src/eventstore/db.ts');
await Promise.all([...Array(3).fill(feeds()), ...Array(9).fill(commands()), appends()].map((pool) => pool.call((sql) => sql\`SELECT pg_sleep(0.5)\`, 10_000)));
proxy.mute();
const from = performance.now();
Deno.writeTextFileSync('muted', '');
await until(() => done.includes('2'), 60_000);
return { done, seconds: (performance.now() - from) / 1000, halted: (await status()).state === 'halted' };`);
    await until(() => exists(`${app.dir}/muted`));
    await app.ask(`await boot(); await append('test.row.a', '/row/2');`);
    const got = await reading;
    assertEquals([got.done, got.halted], [['1', '2'], false]);
    // READ_DEADLINE_MS, the first pause and the poll; the old code never got there.
    assert(got.seconds < 45, `${got.seconds} s`);
});

// blueprint-test: R11-5.read-only-server-is-left
live('connections that the server opened read only are replaced', POSTGRES, async (app) => {
    const got = await app.ask(`
const { default: postgres } = await import('postgres');
const direct = Deno.env.get('POSTGRES_URL');
const name = new URL(direct).pathname.slice(1);
const admin = postgres(direct, { max: 1, connection: { default_transaction_read_only: 'off' } });
await boot();
await admin.unsafe(\`ALTER DATABASE \${name} SET default_transaction_read_only = on\`);
await admin\`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = \${name} AND pid <> pg_backend_pid()\`;
await wait(200);
const kind = async (id) => { try { await append('test.row.a', '/row/' + id); return 'stored'; } catch (error) { return (await import('./src/shared/failure.ts')).classify(error); } };
const during = [];
for (let i = 0; i < 4; i++) { during.push(await kind('a' + i)); await wait(50); }
await admin.unsafe(\`ALTER DATABASE \${name} RESET default_transaction_read_only\`);
let tries = 0;
const stored = await until(async () => await kind('b' + tries++) === 'stored');
return { during: [...new Set(during)], after: [stored, await kind('c')] };`);
    assertEquals(got, { during: ['transient'], after: [true, 'stored'] });
});

/** The sessions of the app on the server, and how many of them wait for a lock. */
const watched = async (url: string) => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url, { max: 1, onnotice: () => {}, connection: { application_name: 'the test' } });
    return {
        sql,
        sessions: async (): Promise<{ all: number; waiting: number }> =>
            (await sql`SELECT count(*)::int AS all, count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS waiting
                FROM pg_stat_activity WHERE datname = current_database() AND application_name <> 'the test'`)[
                0
            ] as never,
    };
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// blueprint-test: R11-5.blocked-table-stays-within-the-bound
live(
    'an api before a blocked table opens no more connections than it may',
    { ...POSTGRES, example: 'todo', env: { APP_CPUS: '2' } },
    async (app) => {
        await app.ask('await boot(); await started();');
        const { sql, sessions } = await watched(app.env.POSTGRES_URL);
        const holder = await watched(app.env.POSTGRES_URL);
        const port = freePort();
        const api = app.start('api', { HTTP_PORT: String(port) });
        const answers = new Set<string>();
        let last = 0;
        let locked = true;
        let stopped = false;
        let n = 0;
        const send = async (command: string, body: Json) => {
            const response = await fetch(`http://127.0.0.1:${port}/tasks/${command}`, {
                method: 'POST',
                body: JSON.stringify(body),
            });
            const { details } = await response.json();
            answers.add(`${response.status} ${response.status === 200 ? '' : details?.errorCode}`);
            if (response.status === 200 && !locked) last ||= performance.now();
        };
        const caller = async (command: string) => {
            while (!stopped) await send(command, { id: 'n' + n++, title: 'x' });
        };
        try {
            assert(
                await until(() =>
                    fetch(`http://127.0.0.1:${port}/health/ready`).then(
                        async (r) => (await r.text(), r.ok),
                        () => false,
                    )
                ),
            );
            const held = holder.sql.begin(async (tx) => {
                await tx`LOCK TABLE eventstore IN ACCESS EXCLUSIVE MODE`;
                await pause(45_000);
            });
            const callers = [...Array(40).fill('add-task'), ...Array(20).fill('rename-task')].map(caller);
            let most = 0;
            const count = (async () => {
                while (!stopped) {
                    most = Math.max(most, (await sessions()).all);
                    await pause(500);
                }
            })();
            await held;
            locked = false;
            const free = performance.now();
            await until(() => last > 0 && performance.now() > free + 5_000, 60_000);
            stopped = true;
            await Promise.all([...callers, count]);
            await pause(30_000);
            const after = await sessions();
            assert(most <= 11, `${most} sessions`);
            assert(last > 0, 'no command went through after the lock');
            assertEquals(
                [...answers].filter((a) => !['200 ', '409 ILLEGAL_TRANSITION', '503 STORE_UNAVAILABLE'].includes(a)),
                [],
            );
            assertEquals([after.all <= 10, after.waiting], [true, 0], String(after.all));
        } finally {
            stopped = true;
            await api.stop();
            await Promise.all([sql.end(), holder.sql.end()]);
        }
    },
);

// blueprint-test: R11-5.server-ends-what-was-given-up
live('the server ends a statement nobody waits for any more', POSTGRES, async (app) => {
    const { sql, sessions } = await watched(app.env.POSTGRES_URL);
    const holder = await watched(app.env.POSTGRES_URL);
    try {
        await app.ask('await boot();');
        const release = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<void>();
        const held = holder.sql.begin(async (tx) => {
            await tx`LOCK TABLE eventstore IN ACCESS EXCLUSIVE MODE`;
            ready.resolve();
            await release.promise;
        });
        await ready.promise;
        const calls = app.ask(`import * as store from './src/eventstore/store.ts';
const { classify } = await import('./src/shared/failure.ts');
store.connect();
const judged = async (call) => {
    const from = performance.now();
    const kind = await call().then(() => 'passes', classify);
    return [kind, (performance.now() - from) / 1000];
};
const both = await Promise.all([judged(async () => { for await (const _ of store.load('/row/1')); }), judged(() => append('test.row.a', '/row/1'))]);
Deno.writeTextFileSync('failed', '');
await until(async () => { try { Deno.statSync('released'); return true; } catch { return false; } });
await wait(5000);
const count = async () => { let n = 0; for await (const _ of store.load('/row/1')) n++; return n; };
const stored = await count();
await append('test.row.a', '/row/1');
return { both, stored, then: await count() };`);
        assert(await until(() => exists(`${app.dir}/failed`)));
        const from = performance.now();
        await until(async () => (await sessions()).waiting === 0, 30_000);
        const waited = performance.now() - from;
        release.resolve();
        await held;
        Deno.writeTextFileSync(`${app.dir}/released`, '');
        const { both: [load, append], stored, then } = await calls;
        assert(waited < 10_000, `${waited} ms`);
        assertEquals([load[0], append[0], stored, then], ['transient', 'transient', 0, 1]);
        assert(load[1] >= 9.9 && load[1] < 19, `load ${load[1]} s`);
        assert(append[1] >= 19.9 && append[1] < 35, `append ${append[1]} s`);
    } finally {
        await Promise.all([sql.end(), holder.sql.end()]);
    }
});

// blueprint-test: R11-5.replaced-connections-do-not-pile-up
live('connections that are replaced under load are gone afterwards', POSTGRES, async (app) => {
    const got = await app.ask(`import { renew } from './src/eventstore/db.ts';
import * as store from './src/eventstore/store.ts';
const { default: postgres } = await import('postgres');
const admin = postgres(Deno.env.get('POSTGRES_URL'), { max: 1, connection: { application_name: 'the test' } });
await boot();
await append('test.row.a', '/row/1');
await store.close();
// Every read takes 30 ms on the server, so calls wait for a connection all the time.
await admin.unsafe('ALTER TABLE eventstore RENAME TO stored; CREATE VIEW eventstore AS SELECT * FROM stored WHERE (SELECT pg_sleep(0.03)::text) IS NOT NULL');
store.connect();
let running = true;
let loads = 0;
const callers = Array.from({ length: 60 }, async () => {
    while (running) { for await (const _ of store.load('/row/1')); loads++; }
});
for (let i = 0; i < 10; i++) { await wait(500); renew(); }
const before = loads;
const goesOn = await until(() => loads > before, 30_000);
running = false;
await Promise.all(callers);
await wait(30_000);
const [{ n }] = await admin\`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name <> 'the test'\`;
await admin.end();
return { goesOn, n };`);
    assertEquals(got.goesOn, true);
    assert(got.n <= 10, `${got.n} sessions`);
});

if (FULL) {
    // blueprint-test: R11-5.long-schema-change-is-completed
    live('a schema change that takes longer than a statement may is completed', POSTGRES, async (app) => {
        const { sql } = await watched(app.env.POSTGRES_URL);
        try {
            await app.ask(
                `await boot(); await started(); for (const n of [1, 2, 3]) await append('test.row.a', '/row/' + n);`,
            );
            await sql.unsafe(`DROP INDEX eventstore_payload;
CREATE FUNCTION slow_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(25); END $$;
CREATE EVENT TRIGGER slow_ddl ON ddl_command_end WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION slow_ddl();`);
            const port = freePort();
            const api = app.start('api', { HTTP_PORT: String(port) });
            try {
                const up = () =>
                    fetch(`http://127.0.0.1:${port}/health/ready`).then(
                        async (r) => (await r.text(), r.ok),
                        () => false,
                    );
                assert(await until(up, 120_000), api.output());
            } finally {
                await api.stop();
            }
            assertEquals((await sql`SELECT 1 FROM pg_indexes WHERE indexname = 'eventstore_payload'`).length, 1);
        } finally {
            await sql.end();
        }
    });
}

// blueprint-test: R11-6.memory-does-not-grow-with-the-events
live('a feed keeps nothing of the events it has handled', {}, async (app) => {
    const got = await app.ask(
        `
import { append as write } from './src/eventstore/store.ts';
await boot();
await ensure();
const batch = (from) => write(Array.from({ length: 100 }, (_, i) => ({ source: 'https://it', subject: '/row/' + (from + i) % 50,
    type: 'test.row.a', correlationid: 'c', data: { text: String(from + i).padEnd(8000, 'x') } })), []);
let done = 0;
subscribe({ handle: async () => { done++; } });
const settle = async () => { await wait(500); logs.length = 0; globalThis.gc(); await wait(50); globalThis.gc(); return Deno.memoryUsage().heapUsed; };
for (let i = 0; i < 1000; i += 100) await batch(i);
await until(() => done === 1000, 60_000);
const first = await settle();
for (let i = 1000; i < 5000; i += 100) await batch(i);
await until(() => done === 5000, 60_000);
return { done, grown: (await settle() - first) / 1e6 };`,
        null,
        { DENO_V8_FLAGS: '--expose-gc' },
    );
    assertEquals(got.done, 5000);
    // The events between the two measurements have 32 MB.
    assert(got.grown < 8, `${got.grown} MB`);
});

// blueprint-test: R11-8.other-isolation-default-of-the-database
live('two processes append correctly when the database has another isolation level', POSTGRES, async (app) => {
    await app.ask(`
const { default: postgres } = await import('postgres');
const sql = postgres(Deno.env.get('POSTGRES_URL'), { max: 1 });
await sql.unsafe(\`ALTER DATABASE \${new URL(Deno.env.get('POSTGRES_URL')).pathname.slice(1)} SET default_transaction_isolation = 'repeatable read'\`);
await sql.end();
await boot();`);
    const writer = `import { isSubjectPristine } from './src/eventstore/store.ts';
await boot();
Deno.writeTextFileSync('ready' + input, '');
await until(() => ['a', 'b'].every((n) => { try { return Deno.statSync('ready' + n) !== null; } catch { return false; } }));
let won = 0;
for (let i = 0; i < 150; i++) {
    await append('test.row.b', '/own/' + input + i);
    await append('test.row.a', '/seat/' + i, { by: input }, {}, [isSubjectPristine('/seat/' + i)]).then(() => won++, () => {});
}
return won;`;
    const [a, b] = await Promise.all([app.ask(writer, 'a'), app.ask(writer, 'b')]);
    const stored = await app.ask(`await boot(); return (await events('test.row.a')).length;`);
    const { code } = await app.ops('verify');
    assertEquals({ won: a + b, stored, code }, { won: 150, stored: 150, code: 0 });
});

// blueprint-test: R11-10.stream-that-opens-and-fails-goes-on-counting
live('a stream that opens and breaks clears neither its count nor its pause', ESDB, async (app) => {
    const got = await app.ask(`
const run = async (line) => {
    const server = await standIn(async ({ path }, wire) => {
        if (path !== '/api/v2/data/observe-events') return await wire.send(200, VERIFIED);
        await wire.open();
        if (line !== null) await wire.line(line);
        await wait(20);
        wire.close();
    });
    Deno.env.set('ESDB_URL', server.url);
    return server;
};
const { initMongoDB } = await import('./src/mongodb.ts');
const { connect } = await import('./src/eventstore/store.ts');
await run(null);
connect();
initMongoDB();
await ensure('closes_1');
const pauses = recordPauses();
subscribe({ id: 'closes_1' });
await until(() => pauses.length >= 8);
const seen = new Set();
for (let i = 0; i < 30; i++) { const s = await status('closes_1'); seen.add([s.state, s.attempts, s.since].join()); await wait(10); }
return { pauses: pauses.slice(0, 8), states: seen.size, state: [...seen][0].split(',').slice(0, 2) };`);
    assertEquals(got, {
        pauses: [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000],
        states: 1,
        state: ['retrying', '0'],
    });
});

// ---- the deadline of an append, across threads

// blueprint-test: R11-11.wait-in-the-queue-counts
live('the wait in the queue counts for the deadline of an append', { ...POSTGRES, example: 'todo' }, async (app) => {
    const { default: postgres } = await import('postgres');
    await app.ask(`await boot(); await started();`);
    const port = freePort();
    const api = app.start('api', { APP_CPUS: '3', HTTP_PORT: String(port) });
    const sql = postgres(app.env.POSTGRES_URL, { max: 2, onnotice: () => {} });
    const add = async (title: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/tasks/add-task`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title }),
        });
        const body = await response.json();
        return [response.status, body.details?.errorCode ?? body.errorCode ?? null];
    };
    try {
        assert(
            await until(() =>
                fetch(`http://127.0.0.1:${port}/health/ready`).then((r) => (r.body?.cancel(), r.ok), () => false)
            ),
        );
        const lock = await sql.reserve();
        await lock`SELECT pg_advisory_lock(4711)`;
        const from = performance.now();
        const first = add('running');
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const answers = await Promise.all([first, ...Array.from({ length: 8 }, (_, i) => add('waiting ' + i))]);
        const seconds = (performance.now() - from) / 1000;
        await lock`SELECT pg_advisory_unlock(4711)`;
        lock.release();
        assertEquals(answers.map((a) => a.join(' ')), Array(9).fill('503 STORE_UNAVAILABLE'));
        assertEquals((await add('later'))[0], 200);
        // Those that waited would get another 20 s if their wait did not count.
        assert(seconds > 19 && seconds < 35, `${seconds} s`);
    } finally {
        await sql.end({ timeout: 1 });
        await api.stop();
    }
});

// ---- the end of a worker, and two of them

type Receiver = { url: string; keys: string[]; close: () => Promise<void> };
const receiver = (answer: (n: number) => Response | Promise<Response>): Receiver => {
    const keys: string[] = [];
    const server = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen: () => {} }, async (request) => {
        await request.text();
        keys.push(request.headers.get('idempotency-key') ?? '');
        return await answer(keys.length);
    });
    return { url: `http://127.0.0.1:${server.addr.port}`, keys, close: () => server.shutdown() };
};

// blueprint-test: R11-12.stopped-worker-sends-nothing-twice
live(
    'a worker that is told to stop finishes its call and saves its cursor',
    { example: '0010-external-systems' },
    async (app) => {
        const mail = receiver(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            return new Response('{}', { status: 201 });
        });
        const env = { POSTBOX_BASE_URL: mail.url, POSTBOX_API_KEY: 'k' };
        try {
            await app.ask(`await boot(); await started();
for (const id of ['a', 'b', 'c']) await post('/listing/list-company', { id, name: 'Firma', email: id + '@example.org' });`);
            const worker = app.start('worker', env);
            assert(await until(() => mail.keys.length === 3));
            const from = performance.now();
            worker.term();
            const code = await worker.exit;
            const seconds = (performance.now() - from) / 1000;
            const next = app.start('worker', env);
            await new Promise((resolve) => setTimeout(resolve, 6000));
            await next.stop();
            assertEquals({ code, calls: mail.keys.length }, { code: 0, calls: 3 });
            assert(seconds < 8, `${seconds} s`);
        } finally {
            await mail.close();
        }
    },
);

/** A sent command stays in the outbox for two ticks, so the other worker sends it as well. */
const SLOW_OUTBOX: Options = {
    files: (files) => {
        const engine = files.get('src/process/engine.ts')!;
        const pull = /(\n +)(await collection\.updateOne\(\s*\{ _id: instance \},\s*\{ \$pull: \{ outbox)/;
        if (!pull.test(engine)) throw new Error('the engine takes nothing out of its outbox');
        files.set(
            'src/process/engine.ts',
            engine.replace(pull, '$1await new Promise((resolve) => setTimeout(resolve, 2 * TICK_MS));$1$2'),
        );
    },
};

// blueprint-test: R11-14.two-workers-take-effect-once
live('two workers on one store do everything once, calls aside', SLOW_OUTBOX, async (app) => {
    const mail = receiver(() => new Response('{}', { status: 200 }));
    const env = { MAILER_BASE_URL: mail.url, MAILER_API_KEY: 'k' };
    try {
        await app.ask(`await boot(); await started();`);
        const workers = [
            app.start('worker', { ...env, OPS_HEARTBEAT: `${app.dir}/one` }),
            app.start('worker', { ...env, OPS_HEARTBEAT: `${app.dir}/two` }),
        ];
        const got = await app.ask(`
await boot();
for (let i = 0; i < 40; i++) {
    const id = 'l' + i;
    await append('library.loan.loan-opened', '/loan/' + id, { id, copyId: 'c' + i, readerId: 'r1', email: 'r1@example.org', title: 'T', status: 'on-loan',
        remindAt: '2020-01-01T00:00:00.000Z', dueAt: '2020-01-02T00:00:00.000Z' });
}
const all = () => events().then((list) => list.filter((e) => e.type === 'library.fine.fine-charged'));
await until(async () => (await all()).length >= 40, 60_000);
await settled('pm_loan_watch_1');
await until(async () => (await (await coll('pm_loan_watch')).countDocuments({ 'outbox.0': { $exists: true } })) === 0);
await wait(1500);
const of = async (type) => (await events(type)).length;
return { reminded: await of('library.loan.borrower-reminded'), overdue: await of('library.loan.loan-overdue'), fines: (await all()).length,
    halted: (await (await coll('pm_loan_watch')).countDocuments({ halted: { $ne: null } })) + (await (await coll('subscriptions')).countDocuments({ state: 'halted' })) };`);
        for (const worker of workers) await worker.stop();
        assertEquals(got, { reminded: 40, overdue: 40, fines: 40, halted: 0 });
        const [one, two] = workers.map((w) => new Set(w.output().match(/loan-watch:\S+(?= (accepted|rejected))/g)));
        assert(one.intersection(two).size >= 10, `${one.intersection(two).size} commands were sent by both workers`);
        assertEquals(new Set(mail.keys).size, 40);
        assert(mail.keys.length <= 80, `${mail.keys.length} calls`);
    } finally {
        await mail.close();
    }
});
