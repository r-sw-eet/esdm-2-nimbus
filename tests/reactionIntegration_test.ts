import { assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { mintedId } from '../src/adapter/nimbus/runtime/reaction.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { checkDrivers, runDriver } from './liveStores.ts';

// The generated write side against the real stores: a command of a reaction that arrives again, alone or
// several at once, takes effect once. PostgreSQL is a throwaway one (the driver drops the store tables).
const postgres = Deno.env.get('ESDM_IT_POSTGRES_URL');
const esdbUrl = Deno.env.get('ESDM_IT_ESDB_URL');
const esdbToken = Deno.env.get('ESDM_IT_ESDB_TOKEN');

const PG_STORE = `import { ensureEventStoreSchema, setupEventStore, verifyEventChain } from './src/eventstore/db.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;

setupEventStore(Deno.env.get('POSTGRES_URL')!);
await getSql().unsafe('DROP TABLE IF EXISTS eventstore, subscriptions CASCADE');
await ensureEventStoreSchema();
const stream = async (id: string) =>
    (await getSql()\`SELECT event, causation_id FROM eventstore WHERE aggregate_id = \${id} ORDER BY id\`)
        .map((row) => ({ type: row.event as string, causation: row.causation_id as string | null }));
const chain = async () => (await verifyEventChain()).intact;
`;

const ESDB_STORE = `import { causedBy, load } from './src/eventstore/store.ts';

const stream = async (id: string) => {
    const events: { type: string; causation: string | null }[] = [];
    for await (const event of load('/copy/' + id)) events.push({ type: event.type, causation: causedBy(event) });
    return events;
};
const chain = () => Promise.resolve(true);
`;

const SCENARIO = `import { runAddCopy } from './src/write/circulation/copy/shell/commands/addCopy.command.ts';
import { runCheckOutCopy } from './src/write/circulation/copy/shell/commands/checkOutCopy.command.ts';
import { runShelveCopy } from './src/write/circulation/copy/shell/commands/shelveCopy.command.ts';

const run = Deno.env.get('RUN')!;
const command = (type: string, data: Record<string, unknown>, causationid?: string) => ({
    specversion: '1.0', id: crypto.randomUUID(), time: new Date().toISOString(), source: 'https://it.example',
    correlationid: crypto.randomUUID(), type, data, ...(causationid === undefined ? {} : { causationid }),
}) as never;
const settled = (answers: PromiseSettledResult<{ id: string }>[]) =>
    answers.map((a) => a.status === 'fulfilled' ? a.value.id : 'refused ' + String(a.reason?.details?.errorCode ?? a.reason));
const add = (reaction: string) =>
    runAddCopy(command('library.copy.add-copy', {
        titleId: 't1', title: 'T', authors: 'A', subjects: [], genre: 'g', branch: 'b', lat: 1, lng: 2,
        inventoryNumber: 'n', shelfMark: 's',
    }, reaction));
const checkOut = (id: string, reaction?: string) =>
    runCheckOutCopy(command('library.copy.check-out-copy', {
        id, readerId: 'r', email: 'e', dueAt: 'd', remindAt: 'r',
    }, reaction));
const shelve = (id: string, reaction: string) =>
    runShelveCopy(command('library.copy.shelve-copy', { id }, reaction));

// A create of a reaction: sent, sent again, and one sent four times at once.
const first = await add(run + ':add:0');
const again = await add(run + ':add:0');
const raced = settled(await Promise.allSettled([1, 2, 3, 4].map(() => add(run + ':race:0'))));

// A change of a reaction: it is applied, the aggregate moves on, and the same command arrives again.
const id = first.id;
await checkOut(id, run + ':out:0');
await shelve(id, run + ':shelve:0');
await checkOut(id);
const replay = settled(await Promise.allSettled([shelve(id, run + ':shelve:0')]));
const afterReplay = (await stream(id)).length;
// Another reaction, four times at once: one append lands, the others find it when they decide again.
const racedChange = settled(await Promise.allSettled([1, 2, 3, 4].map(() => shelve(id, run + ':shelve:1'))));

console.log(JSON.stringify({
    first: first.id, again: again.id, raced, racedStream: await stream(raced[0]), replay, afterReplay, racedChange,
    stream: await stream(id), chain: await chain(),
}));
Deno.exit(0);
`;

type Target = {
    name: string;
    env: Record<string, string> | null;
    files: () => Promise<Map<string, string>>;
    store: string;
};

const model = async () =>
    createModel(await loadDirectory(new URL('../examples/library/model', import.meta.url).pathname));

const TARGETS: Target[] = [
    {
        name: 'nimbus-postgres',
        env: postgres === undefined ? null : { POSTGRES_URL: postgres },
        files: async () => new NimbusPostgresAdapter().generate(await model(), { appName: 'it' }).files(),
        store: PG_STORE,
    },
    {
        name: 'nimbus-esdb',
        env: esdbUrl === undefined || esdbToken === undefined ? null : { ESDB_URL: esdbUrl, ESDB_API_TOKEN: esdbToken },
        files: async () => new NimbusEventSourcingDbAdapter().generate(await model(), { appName: 'it' }).files(),
        store: ESDB_STORE,
    },
];

// The imports of both parts first, then the store is set up, then the scenario runs.
const driverOf = (target: Target) =>
    SCENARIO.match(/^import .*\n/gm)!.join('') + target.store + SCENARIO.replace(/^import .*\n/gm, '');

// Catches a skipped driver that imports code the generator no longer emits: it would fail only on a live store.
Deno.test('the reaction live-store drivers type-check against the generated apps', async () => {
    for (const target of TARGETS) await checkDrivers(await target.files(), { [target.name]: driverOf(target) });
});

for (const target of TARGETS) {
    Deno.test({
        name:
            `${target.name}: on the real store a reaction's command that arrives again or several at once has one effect`,
        ignore: target.env === null,
        fn: async () => {
            const run = crypto.randomUUID();
            const { line, result } = await runDriver(await target.files(), driverOf(target), {
                ...target.env!,
                RUN: run,
            });
            const copy = mintedId(run + ':add:0');
            assertEquals(result.first, copy, line);
            assertEquals(result.again, copy, 'the create sent again made another aggregate: ' + line);
            const racedCopy = mintedId(run + ':race:0');
            assertEquals(result.raced, Array(4).fill(racedCopy), line);
            assertEquals((result.racedStream as unknown[]).length, 1, line);
            assertEquals(result.replay, [copy], 'the change sent again must be answered as done: ' + line);
            assertEquals(result.afterReplay, 4, 'the change sent again was applied again: ' + line);
            assertEquals(result.racedChange, Array(4).fill(copy), line);
            assertEquals(result.stream, [
                { type: 'library.copy.copy-added', causation: run + ':add:0' },
                { type: 'library.copy.copy-checked-out', causation: run + ':out:0' },
                { type: 'library.copy.copy-shelved', causation: run + ':shelve:0' },
                { type: 'library.copy.copy-checked-out', causation: null },
                { type: 'library.copy.copy-shelved', causation: run + ':shelve:1' },
            ], line);
            assertEquals(result.chain, true, line);
        },
    });
}
