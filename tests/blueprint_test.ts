import { assert, assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { checkDrivers, runDriver } from './liveStores.ts';

// Rows of the family blueprint (S/wave3/blueprint.md) that drive the generated app on a real store.

const mongo = Deno.env.get('ESDM_IT_MONGO_URL');
// Steps that need only a socket run always; the store is a server that accepts and never answers.

const libraryFiles = async (): Promise<Map<string, string>> => {
    const dir = new URL('../examples/library/model', import.meta.url).pathname;
    const model = createModel(await loadDirectory(dir));
    model.wiring = await loadWiring(dir, null);
    return new NimbusEventSourcingDbAdapter().generate(model, { appName: 'library' }).files();
};

// A row lands between any two reads of the collection: a page and total read apart then disagree.
const PAGE_ONE_READ = `import { MongoClient } from 'mongodb';
import { page } from './src/shared/rows.ts';
const client = new MongoClient(Deno.env.get('MONGO_URL')!);
const rows = client.db('it_' + crypto.randomUUID().slice(0, 8)).collection('rm_rows');
await rows.insertMany([{ id: 'a' }, { id: 'b' }]);
let reads = 0;
const racing = new Proxy(rows, {
    get(target, name) {
        const real = Reflect.get(target, name);
        if (!['find', 'countDocuments', 'aggregate', 'distinct'].includes(String(name))) return real.bind(target);
        return (...args: unknown[]) => {
            reads++;
            if (reads === 2) {
                const later = target.insertOne({ id: 'c' });
                if (name === 'find') return { toArray: () => later.then(() => real.apply(target, args).toArray()) };
                if (name === 'aggregate') return { toArray: () => later.then(() => real.apply(target, args).toArray()) };
                return later.then(() => real.apply(target, args));
            }
            return real.apply(target, args);
        };
    },
});
// deno-lint-ignore no-explicit-any
const answer = await page(racing as any, {}, [['id', 1]], 10, 0);
await rows.drop();
await client.close();
console.log(JSON.stringify({ reads, items: answer.items.length, total: answer.total }));
`;

Deno.test('blueprint rows.page: page and total come from one read', {
    ignore: mongo === undefined,
}, async () => {
    const { result } = await runDriver(await libraryFiles(), PAGE_ONE_READ, { MONGO_URL: mongo! });
    assertEquals(result.total, result.items, 'the total counts the rows of the page');
    assertEquals(result.reads, 1, 'page reads the collection once');
});

// A store that takes the connection and never answers: every call must give up as unreachable (transient).
const ESDB_SILENT = `import { append, load, StoreFailure } from './src/eventstore/store.ts';
const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const held: Deno.Conn[] = [];
(async () => {
    for await (const conn of listener) held.push(conn);
})();
Deno.env.set('ESDB_URL', 'http://127.0.0.1:' + (listener.addr as Deno.NetAddr).port);
Deno.env.set('ESDB_API_TOKEN', 'token');
const outcome = async (run: () => Promise<unknown>) => {
    const started = Date.now();
    const hung = new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 25_000));
    const ended = run().then(() => 'answered', (e) => e instanceof StoreFailure ? e.kind : String(e));
    return { kind: await Promise.race([ended, hung]), seconds: Math.round((Date.now() - started) / 1000) };
};
const read = await outcome(async () => {
    for await (const _ of load('/books/1')) break;
});
const write = await outcome(() => append([]));
console.log(JSON.stringify({ read, write }));
Deno.exit(0);
`;

Deno.test('blueprint store: every ESDB call on a silent server fails unreachable within the stall bound', async () => {
    const { result } = await runDriver(await libraryFiles(), ESDB_SILENT, {});
    const bound = { kind: 'unreachable', within: true };
    for (const name of ['read', 'write'] as const) {
        const got = result[name] as { kind: string; seconds: number };
        assertEquals({ kind: got.kind, within: got.seconds <= 12 }, bound, name + ': ' + JSON.stringify(got));
    }
});

// Instance records of an older release lack fields (timers, outbox, halted, failures, nextDue): they read as a fresh
// instance's, take the next event, and a timer they hold fires though no nextDue was written for it.
const PM_OLD_RECORDS = `import { initMongoDB } from './src/mongodb.ts';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { handleFeedEvent, startProcessManager } from './src/process/engine.ts';
import { loanWatchProcessManager as def } from './src/process/loanWatch.process.ts';
Deno.env.set('MONGO_DB', 'it_' + crypto.randomUUID().slice(0, 8));
initMongoDB();
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
const pm = db.collection('pm_loan_watch');
const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
await pm.insertMany([
    { _id: 'bare', state: { id: 'bare', returned: false } },
    { _id: 'timed', state: { id: 'timed', returned: false }, position: 3, timers: { remind: { armingId: 'arm-1', due: later(-1) } } },
] as never[]);
const source = 'https://it.example';
await handleFeedEvent(def, source)({
    id: '7', position: 7, type: 'library.loan.loan-renewed', time: new Date().toISOString(),
    data: { id: 'bare', remindAt: later(5), dueAt: later(9) },
});
const bare = await pm.findOne({ _id: 'bare' } as never);
startProcessManager(def, source, { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const end = Date.now() + 60_000;
let timed = await pm.findOne({ _id: 'timed' } as never);
while (Date.now() < end && timed?.timers?.remind !== undefined) {
    await new Promise((r) => setTimeout(r, 100));
    timed = await pm.findOne({ _id: 'timed' } as never);
}
await db.dropDatabase();
console.log(JSON.stringify({
    bare: { position: bare?.position, halted: bare?.halted ?? null, remind: bare?.timers?.remind !== undefined, due: bare?.nextDue ?? null },
    remindAt: later(5).slice(0, 10),
    timedFired: timed?.timers?.remind === undefined,
}));
Deno.exit(0);
`;

Deno.test('blueprint process engine: an older instance record takes its next event and its timer fires', {
    ignore: mongo === undefined,
}, async () => {
    const { result } = await runDriver(await libraryFiles(), PM_OLD_RECORDS, { MONGO_URL: mongo! });
    const bare = result.bare as { position: number; halted: unknown; remind: boolean; due: string | null };
    assertEquals(
        { position: bare.position, halted: bare.halted, remind: bare.remind, due: bare.due?.slice(0, 10) },
        { position: 7, halted: null, remind: true, due: result.remindAt },
        'the record without timers and outbox takes the event',
    );
    assertEquals(result.timedFired, true, 'a due timer on a record without nextDue fires');
});

// 101 halted instances: /health lists a bounded answer (the first HALTED_LIST_CAP by instance id), `ops status`
// lists every one and exits 1.
const HALT_LISTING = `import { initMongoDB } from './src/mongodb.ts';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './src/names.ts';
import { healthReport } from './src/shared/health.ts';
Deno.env.set('MONGO_DB', 'it_' + crypto.randomUUID().slice(0, 8));
initMongoDB();
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
const pm = 'pm_' + PROCESS_MANAGERS[0].replaceAll('-', '_');
const halt = (n: number) => ({
    _id: 'i' + String(n).padStart(3, '0'), state: {}, outbox: [], halted: {
        command: { id: 'c' + n, type: 'charge-fine' }, event: null, error: 'refused', attempts: 3,
        since: new Date().toISOString(),
    },
});
await db.collection(pm).insertMany(Array.from({ length: 101 }, (_, n) => halt(100 - n)) as never[]);
const health = (await healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS)).haltedProcesses.map((h) => h.instance);
const out = await new Deno.Command('deno', { args: ['run', '-A', '--no-check', 'src/ops.ts', 'status'] }).output();
const ops = JSON.parse(new TextDecoder().decode(out.stdout).trim().split('\\n').pop()!);
await db.dropDatabase();
console.log(JSON.stringify({
    health: { count: health.length, first: health[0], last: health.at(-1) },
    ops: { count: ops.haltedProcesses.length, code: out.code },
}));
Deno.exit(0);
`;

Deno.test('blueprint registry: /health lists at most 100 halted instances, ops status every one', {
    ignore: mongo === undefined,
}, async () => {
    const { result } = await runDriver(await libraryFiles(), HALT_LISTING, { MONGO_URL: mongo! });
    assertEquals(result, {
        health: { count: 100, first: 'i000', last: 'i099' },
        ops: { count: 101, code: 1 },
    });
});

// Seven timers at odd offsets, then a record that another worker writes: the wake fires the first, the poll the last.
const PM_EXACT_DUE = `import { initMongoDB } from './src/mongodb.ts';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { startProcessManager } from './src/process/engine.ts';
import { loanWatchProcessManager as def } from './src/process/loanWatch.process.ts';
Deno.env.set('MONGO_DB', 'it_' + crypto.randomUUID().slice(0, 8));
initMongoDB();
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
const pm = db.collection('pm_loan_watch');
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
type Planted = { _id: string; state: Record<string, unknown>; timers: { remind: { armingId: string; due: string } }; nextDue: string | null; outbox: unknown[] };
const planted: Planted[] = [];
for (let i = 0; i < 7; i++) {
    const due = at(600 + i * 97);
    planted.push({
        _id: 'wake-' + i, state: { id: 'wake-' + i, returned: false }, timers: { remind: { armingId: 'arm-' + i, due } },
        nextDue: due, outbox: [],
    });
}
await pm.insertMany(planted as never[]);
const fired: Record<string, number> = {};
startProcessManager(def, 'https://it.example', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const end = Date.now() + 60_000;
while (Date.now() < end && Object.keys(fired).length < 7) {
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 7; i++) {
        if (fired['wake-' + i] !== undefined) continue;
        const doc = await pm.findOne({ _id: 'wake-' + i } as never);
        if (doc?.timers?.remind === undefined) fired['wake-' + i] = Date.now();
    }
}
const early = planted.filter((p, i) => fired['wake-' + i] < Date.parse(p.timers.remind.due)).length;
// Another worker writes a due timer without the engine seeing the commit: the safety poll must catch it.
const foreign = { _id: 'wake-foreign', state: { id: 'wake-foreign', returned: false }, timers: { remind: { armingId: 'arm-f', due: at(300) } }, nextDue: at(300), outbox: [] };
await pm.insertOne(foreign as never);
const foreignEnd = Date.now() + (Deno.env.get('POLLS') === 'no' ? 0 : 60_000);
let foreignFired = 0;
while (Date.now() < foreignEnd) {
    const doc = await pm.findOne({ _id: 'wake-foreign' } as never);
    if (doc?.timers?.remind === undefined) { foreignFired = Date.now(); break; }
    await new Promise((r) => setTimeout(r, 50));
}
await db.dropDatabase();
console.log(JSON.stringify({
    all: Object.keys(fired).length, early, foreign: foreignFired > 0,
}));
Deno.exit(0);
`;

Deno.test('blueprint process engine: timers fire at their due time, and the safety poll covers other workers', {
    ignore: mongo === undefined,
}, async () => {
    const files = await libraryFiles();
    const polled = (await runDriver(files, PM_EXACT_DUE, { MONGO_URL: mongo! })).result;
    assertEquals(polled, { all: 7, early: 0, foreign: true });
    // Without the poll only the wake at the due time is left.
    const engine = files.get('src/process/engine.ts')!;
    assert(engine.includes('TICK_MS = 250'));
    const rare = new Map(files).set('src/process/engine.ts', engine.replace('TICK_MS = 250', 'TICK_MS = 600_000'));
    const woken = (await runDriver(rare, PM_EXACT_DUE, { MONGO_URL: mongo!, POLLS: 'no' })).result;
    assertEquals(woken, { all: 7, early: 0, foreign: false });
});

Deno.test('blueprint live drivers type-check against the generated app', async () => {
    await checkDrivers(await libraryFiles(), {
        PAGE_ONE_READ,
        ESDB_SILENT,
        PM_OLD_RECORDS,
        HALT_LISTING,
        PM_EXACT_DUE,
    });
});

// Step 20 (rule 12:42): every data-only runtime type is a readonly type alias, contracts stay
// interfaces. A driver that assigns to a record field must fail to type-check against the app,
// which only holds once the interfaces are readonly types.
const KINDS_ASSIGN = `import { type InstanceDoc, type Timer } from './src/process/core.ts';
import type { HealthReport } from './src/shared/health.ts';
const doc: InstanceDoc = null as unknown as InstanceDoc;
doc.position = 5;
const t: Timer = null as unknown as Timer;
t.due = '';
const h: HealthReport = null as unknown as HealthReport;
h.status = null as unknown as HealthReport['status'];
console.log(JSON.stringify({ ok: true, doc, t, h }));
`;

/** Inverse of checkDrivers: the driver must NOT type-check (readonly bites), with the error text shown. */
const assertDriverRejected = async (files: Map<string, string>, driver: string, name: string): Promise<void> => {
    const { writeApp } = await import('./liveStores.ts');
    const dir = await writeApp(files, driver);
    try {
        const out = await new Deno.Command('deno', {
            args: ['check', 'driver.ts'],
            cwd: dir,
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        const errors = new TextDecoder().decode(out.stderr).replace(
            new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g'),
            '',
        );
        assertEquals(out.success, false, `${name} must not type-check (fields must be readonly):\n${errors}`);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

Deno.test('data-only runtime kinds are readonly: assignment to a record field does not type-check', async () => {
    const files = await libraryFiles();
    await assertDriverRejected(files, KINDS_ASSIGN, 'KINDS_ASSIGN');
});
