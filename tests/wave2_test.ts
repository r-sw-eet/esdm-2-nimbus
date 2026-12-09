import { assert, assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { causationId, mintedId } from '../src/adapter/nimbus/runtime/reaction.ts';
import {
    type Constraint,
    reindex as hiddenOf,
    run as runSearch,
    type SearchCollection,
    type SearchConfig,
    type SortKey,
} from '../src/adapter/nimbus/runtime/query.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { runEmitted } from './emittedApp.ts';
import { type Doc, FakeCollection } from './fakeMongo.ts';

// The second review wave: reactions take effect once, the outbox keeps its order and halts, a halt counts
// real failures only, a key is worked out under the failure rule, and the page is read again under its filter.

const generated = new Map<string, Promise<{ esdb: Map<string, string>; pg: Map<string, string> }>>();
const appFiles = (app: string) => {
    let files = generated.get(app);
    if (files === undefined) {
        files = (async () => {
            const model = createModel(
                await loadDirectory(new URL(`../examples/${app}/model`, import.meta.url).pathname),
            );
            return {
                esdb: new NimbusEventSourcingDbAdapter().generate(model, { appName: app }).files(),
                pg: new NimbusPostgresAdapter().generate(model, { appName: app }).files(),
            };
        })();
        generated.set(app, files);
    }
    return files;
};

// The drivers below wait out real backoff pauses, so they all start at once and each test awaits its own.
const started = new Map<string, Promise<Doc>>();
const once = (name: string, run: () => Promise<Doc>): Promise<Doc> => {
    let running = started.get(name);
    if (running === undefined) {
        running = run();
        started.set(name, running);
    }
    return running;
};

// ---- the process manager outbox (0006 §6) ---------------------------------------------------

const INSTANCE = `{ state: {}, position: 1, retired: false, retiredAt: null, timers: {}, nextDue: null, halted: null }`;

const ORDER_DRIVER = `import { db, Exception, wiring } from './stubs.ts';
import { StoreFailure } from './eventstore/store.ts';
import { startProcessManager } from './process/engine.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const instances = db.collection('pm_loan_watch');
instances.docs.push({
    _id: 'l1', ...${INSTANCE},
    outbox: [
        { id: 'loan-watch:l1:7:0', command: 'first', type: 't.first', data: { id: 'c1' } },
        { id: 'loan-watch:l1:7:1', command: 'second', type: 't.second', data: { id: 'c1' } },
    ],
});
const sent: string[] = [];
const applied: string[] = [];
let firstTries = 0;
// The store is out of reach for the first two tries of the first command; the second command is only
// allowed once the first took effect, as two steps of one aggregate are.
wiring.route = (command: { type: string }) => {
    sent.push(command.type);
    if (command.type === 't.first') {
        if (firstTries++ < 2) return Promise.reject(new StoreFailure('unreachable', 'fetch failed'));
        applied.push('first');
        return Promise.resolve();
    }
    if (!applied.includes('first')) {
        return Promise.reject(
            new Exception('CONFLICT', 'second is not allowed while "undefined"', { errorCode: 'ILLEGAL_TRANSITION' }, 409),
        );
    }
    applied.push('second');
    return Promise.resolve();
};
startProcessManager(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const begun = Date.now();
while (instances.docs[0].outbox.length > 0 && Date.now() - begun < 60_000) await sleep(20);
await sleep(300);
console.log(JSON.stringify({ sent, applied, outbox: instances.docs[0].outbox.length }));
Deno.exit(0);
`;

// Catches the outbox that skipped a command waiting for its retry and sent the one behind it: that one met
// a subject its predecessor had not changed yet, was refused as a domain refusal and left the outbox for good.
Deno.test('a process manager sends the commands of one instance in order: the second waits for the first', async () => {
    const answer = await once('order', async () => runEmitted((await appFiles('library')).esdb, ORDER_DRIVER));
    assertEquals(answer.sent, ['t.first', 't.first', 't.first', 't.second']);
    assertEquals(answer.applied, ['first', 'second'], 'a command was dropped or overtook its predecessor');
    assertEquals(answer.outbox, 0);
});

const HALT_DRIVER = `import { db, wiring } from './stubs.ts';
import { StoreFailure } from './eventstore/store.ts';
import { startProcessManager } from './process/engine.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const instances = db.collection('pm_loan_watch');
instances.docs.push({
    _id: 'l1', ...${INSTANCE},
    outbox: [
        { id: 'loan-watch:l1:7:0', command: 'poison', type: 't.poison', data: {} },
        { id: 'loan-watch:l1:7:1', command: 'behind', type: 't.behind', data: {} },
    ],
});
instances.docs.push({
    _id: 'l2', ...${INSTANCE},
    outbox: [{ id: 'loan-watch:l2:8:0', command: 'fine', type: 't.fine', data: {} }],
});
const calls: string[] = [];
let poisoned = 0;
wiring.route = (command: { type: string }) => {
    calls.push(command.type);
    if (command.type !== 't.poison') return Promise.resolve();
    poisoned++;
    // The second try meets a store out of reach: it neither counts as a failure nor forgives the first one.
    return Promise.reject(poisoned === 2 ? new StoreFailure('unreachable', 'fetch failed') : new TypeError('data.id is undefined'));
};
startProcessManager(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const begun = Date.now();
while (instances.docs[0].halted === null && Date.now() - begun < 60_000) await sleep(20);
const triesAtHalt = poisoned;
// Long enough for a tick to send anything a halted instance still owed.
await sleep(1200);
const health = (await import('./shared/registry.ts').then((m) => m.haltedProcesses(['loan-watch']), () => null))
    ?.map(({ id, instance, error, attempts }) => ({ id, instance, error, attempts }));
console.log(JSON.stringify({
    calls, triesAtHalt, tries: poisoned, halted: instances.docs[0].halted,
    owed: instances.docs[0].outbox.map((o: { command: string }) => o.command),
    other: { halted: instances.docs[1].halted, outbox: instances.docs[1].outbox.length },
    health,
}));
Deno.exit(0);
`;

// Catches the outbox that sent a command failing for a reason no retry gets past again without end, and a
// count of failures that a store out of reach in between set back to zero.
Deno.test('three real failures of an outbox command halt its instance; a transient one in between does not count', async () => {
    const answer = await once('halt', async () => runEmitted((await appFiles('library')).esdb, HALT_DRIVER));
    assertEquals(answer.triesAtHalt, 4, 'two real failures, one transient, then the third real failure');
    assertEquals(answer.tries, 4, 'a halted instance sent its command again');
    assertStringIncludes(JSON.stringify(answer.halted), 'data.id is undefined');
    assertEquals(answer.calls.includes('t.behind'), false, 'the command behind the failing one went out');
    assertEquals(answer.owed, ['poison', 'behind'], 'the halted instance keeps what it owes');
    assertEquals(answer.other, { halted: null, outbox: 0 }, 'another instance stopped with the halted one');
    assertEquals(answer.health, [{
        id: 'pm_loan_watch_1',
        instance: 'l1',
        error: 'TypeError: data.id is undefined',
        attempts: 3,
    }]);
});

Deno.test('GET /health lists halted process manager instances on both stores; an app without one answers none', async () => {
    const { esdb, pg } = await appFiles('library');
    for (const files of [esdb, pg]) {
        const http = files.get('src/http.ts')!;
        assertStringIncludes(http, 'within(() => healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS))');
        assertStringIncludes(http, 'haltedProcesses: report.haltedProcesses,');
        assertStringIncludes(http, 'processes: report.status.processes,');
        assertStringIncludes(files.get('src/mongodb.ts')!, "{ key: { halted: 1 }, name: 'halted_any' },");
    }
    assertEquals(pg.get('src/shared/registry.ts'), esdb.get('src/shared/registry.ts'));
    const todo = await appFiles('todo');
    const none = await runEmitted(
        todo.esdb,
        `import { PROCESS_MANAGERS } from './names.ts';\nimport { haltedProcesses } from './shared/registry.ts';\nconsole.log(JSON.stringify(await haltedProcesses(PROCESS_MANAGERS)));\n`,
    );
    assertEquals(none, []);
});

// ---- reactions take effect once (0017 rule 9) -----------------------------------------------

const HANDLERS = `import { runAddCopy } from './write/circulation/copy/shell/commands/addCopy.command.ts';
import { runCheckOutCopy } from './write/circulation/copy/shell/commands/checkOutCopy.command.ts';
import { runShelveCopy } from './write/circulation/copy/shell/commands/shelveCopy.command.ts';
import { runBlockReader } from './write/members/reader/shell/commands/blockReader.command.ts';
import { runIssueCard } from './write/members/reader/shell/commands/issueCard.command.ts';
import { runUnblockReader } from './write/members/reader/shell/commands/unblockReader.command.ts';

// deno-lint-ignore no-explicit-any
const handlers: Record<string, (command: any) => Promise<any>> = {
    'library.copy.add-copy': runAddCopy,
    'library.copy.check-out-copy': runCheckOutCopy,
    'library.copy.shelve-copy': runShelveCopy,
    'library.reader.block-reader': runBlockReader,
    'library.reader.issue-card': runIssueCard,
    'library.reader.unblock-reader': runUnblockReader,
};
// The write side as the router hands it a command, without the schema check.
// deno-lint-ignore no-explicit-any
export const route = (command: any) => handlers[command.type](command);
export const send = (type: string, data: Record<string, unknown>) =>
    route({ type, source: 'https://it.example', correlationid: 'caller', data });
`;

const POLICY_DRIVER = `import { esdb, serveEsdb, wiring } from './stubs.ts';
import { onBlockOnFee as blockOnFeePolicy } from './policies/blockOnFee.policy.ts';
import { onStockFirstCopy as stockFirstCopyPolicy } from './policies/stockFirstCopy.policy.ts';
import { route, send } from './handlers.ts';

serveEsdb();
wiring.route = route;
const stored = (type: string, id: string, subject: string, payload: Record<string, unknown>) => ({
    id, type, subject, source: 'https://it.example', time: new Date(),
    data: { payload, nimbusMeta: { correlationid: 'chain-' + id } },
}) as never;
const typesOf = (subject: string) =>
    esdb.events.filter((e) => e.subject === subject).map((e) => e.type.split('.').at(-1));

// A policy whose command mints its target: the event is handled, the app dies before the cursor moves,
// and the event is handled again after the restart.
const cataloged = (id: string, title: string) =>
    stored('library.title.title-cataloged', id, '/title/' + title, {
        id: title, title: 'T', authors: 'A', isbn: 'i', genre: 'g', year: 2000, subjects: [], branch: 'b',
        lat: 1, lng: 2, inventoryNumber: 'n', shelfMark: 's',
    });
await stockFirstCopyPolicy(cataloged('41', 't1'));
await stockFirstCopyPolicy(cataloged('41', 't1'));
await stockFirstCopyPolicy(cataloged('42', 't2'));
const copies = esdb.events.filter((e) => e.type === 'library.copy.copy-added');

// A policy whose command changes an aggregate: the reader is blocked for a fine, pays and is unblocked,
// then the fine's event is handled again.
const reader = 'r1';
await esdb.writeEvents([{
    type: 'library.reader.reader-registered', subject: '/reader/' + reader, source: 'https://it.example',
    data: { payload: { id: reader, name: 'R', email: 'r@example.org' }, nimbusMeta: { correlationid: 'caller' } },
}]);
await send('library.reader.issue-card', { id: reader, cardNumber: '1', validUntil: '2030-01-01' });
const charged = (id: string, fine: string) =>
    stored('library.fine.fine-charged', id, '/fine/' + fine, { id: fine, loanId: 'l1', readerId: reader, amount: 200 });
await blockOnFeePolicy(charged('50', 'f1'));
await send('library.reader.unblock-reader', { id: reader });
await blockOnFeePolicy(charged('50', 'f1'));
const afterReplay = typesOf('/reader/' + reader);
// Another fine is another reaction; handled three times at once it still blocks once.
await Promise.all([1, 2, 3].map(() => blockOnFeePolicy(charged('51', 'f2'))));
const blocked = esdb.events.filter((e) => e.type === 'library.reader.reader-blocked');

console.log(JSON.stringify({
    copySubjects: copies.map((e) => e.subject), copyMeta: copies.map((e) => e.data.nimbusMeta),
    afterReplay, afterSecondFine: typesOf('/reader/' + reader), blockedMeta: blocked.map((e) => e.data.nimbusMeta),
}));
Deno.exit(0);
`;

const UUID_V5 = /^\/copy\/[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Catches a policy whose reaction took effect twice when its event was handled again after a restart: a
// second minted aggregate, and a reader blocked again for a fine already paid.
Deno.test('a policy event handled twice has one effect: one minted aggregate, one change of the target', async () => {
    const answer = await once(
        'policy',
        async () => runEmitted((await appFiles('library')).esdb, POLICY_DRIVER, { 'handlers.ts': HANDLERS }),
    );
    assertEquals(answer.copySubjects.length, 2, `one copy per cataloged title, got ${answer.copySubjects}`);
    assertEquals(new Set(answer.copySubjects).size, 2);
    for (const subject of answer.copySubjects) assertMatch(subject, UUID_V5);
    assertEquals(answer.copySubjects[0], '/copy/' + mintedId(causationId('policy_stock_first_copy_1', '41', 0)));
    // The command of a reaction carries the id of the reaction as its correlation.
    assertEquals(answer.copyMeta, [
        { correlationid: 'policy_stock_first_copy_1:41:0', causationid: 'policy_stock_first_copy_1:41:0' },
        { correlationid: 'policy_stock_first_copy_1:42:0', causationid: 'policy_stock_first_copy_1:42:0' },
    ]);
    assertEquals(
        answer.afterReplay,
        ['reader-registered', 'card-issued', 'reader-blocked', 'reader-unblocked'],
        'the fine handled again blocked the reader again',
    );
    assertEquals(answer.afterSecondFine.at(-1), 'reader-blocked');
    assertEquals(answer.afterSecondFine.length, 5, 'one reaction handled three times at once blocked more than once');
    assertEquals(answer.blockedMeta.map((m: Doc) => m.causationid), [
        'policy_block_on_fee_1:50:0',
        'policy_block_on_fee_1:51:0',
    ]);
});

const PM_REPLAY_DRIVER = `import { db, esdb, serveEsdb, wiring } from './stubs.ts';
import { startProcessManager } from './process/engine.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';
import { route, send } from './handlers.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
serveEsdb();
wiring.route = route;
const { id: copy } = await send('library.copy.add-copy', {
    titleId: 't1', title: 'T', authors: 'A', subjects: [], genre: 'g', branch: 'b', lat: 1, lng: 2,
    inventoryNumber: 'n', shelfMark: 's',
});
const checkOut = (readerId: string) =>
    send('library.copy.check-out-copy', { id: copy, readerId, email: 'e', dueAt: 'd', remindAt: 'r' });
await checkOut('r1');
// The loan came back: the instance owes shelve-copy.
const instances = db.collection('pm_loan_watch');
instances.docs.push({
    _id: 'l1', ...${INSTANCE},
    outbox: [{ id: 'loan-watch:l1:9:1', command: 'shelve-copy', type: 'library.copy.shelve-copy', data: { id: copy } }],
});
// The crash: the command was accepted, but the write that takes it out of the outbox never reached the
// store. Before the next tick sends it again, the next reader borrows the copy.
let crashes = 1;
(db.hooks as { before?: unknown }).before = async (turn: { collection: string; op: string }) => {
    if (turn.collection === 'pm_loan_watch' && turn.op === 'updateOne' && crashes-- > 0) {
        await checkOut('r2');
        throw Object.assign(new Error('connection reset'), { name: 'MongoNetworkError' });
    }
};
startProcessManager(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
const begun = Date.now();
while (instances.docs[0].outbox.length > 0 && Date.now() - begun < 60_000) await sleep(20);
await sleep(300);
console.log(JSON.stringify({
    outbox: instances.docs[0].outbox.length,
    copy: esdb.events.filter((e) => e.subject === '/copy/' + copy).map((e) => e.type.split('.').at(-1)),
}));
Deno.exit(0);
`;

// Catches an outbox command applied twice: accepted, then sent again because the crash came before it left
// the outbox. The copy was shelved a second time while the next reader had it.
Deno.test('an outbox command sent again after a crash before it left the outbox has one effect', async () => {
    const answer = await once(
        'pmReplay',
        async () => runEmitted((await appFiles('library')).esdb, PM_REPLAY_DRIVER, { 'handlers.ts': HANDLERS }),
    );
    assertEquals(answer.outbox, 0, 'the command sent again must leave the outbox');
    assertEquals(answer.copy, ['copy-added', 'copy-checked-out', 'copy-shelved', 'copy-checked-out']);
});

Deno.test('a minted identity is the UUIDv5 of the reaction id in the URL namespace', () => {
    assertEquals(causationId('stock-first-copy', '42', 0), 'stock-first-copy:42:0');
    assertEquals(mintedId('stock-first-copy:42:0'), '9bb92e32-d1cb-5002-8d8f-988fa6ff47a0');
});

Deno.test('every reaction names its command, and both stores keep the name with the event', async () => {
    const { esdb, pg } = await appFiles('library');
    for (const files of [esdb, pg]) {
        assertStringIncludes(
            files.get('src/policies/openLoanOnCheckOut.policy.ts')!,
            "causationid: causationId('policy_open_loan_on_check_out_1', event.id, 0),",
        );
        assertStringIncludes(files.get('src/process/engine.ts')!, 'causationid: outgoing.id,');
        assertStringIncludes(files.get('src/process/core.ts')!, "from '../shared/reaction.ts';");
        for (const [path, text] of files) {
            if (!/\/shell\/commands\/[a-zA-Z]+\.command\.ts$/.test(path) || path.includes('register')) continue;
            // Every write goes through the causation: a create mints from it, a mutate looks for it.
            assert(
                text.includes('mintedId(causationOf(command))') || text.includes('alreadyDone('),
                `${path} neither mints from the reaction nor skips a replay`,
            );
            assertStringIncludes(text, 'caused(', path);
        }
    }
    const db = pg.get('src/eventstore/db.ts')!;
    assertStringIncludes(db, "causation_id: 'TEXT'");
    assertStringIncludes(db, "e->>'type', e->>'source', e->>'correlationId', e->'payload', e->>'causationId'");
    assertStringIncludes(pg.get('src/eventstore/store.ts')!, 'causationId: causationOf(event),');
    assertStringIncludes(
        esdb.get('src/eventstore/store.ts')!,
        '...(causation === null ? {} : { causationid: causation }),',
    );
    // One write path: the boundary store appends through decide's checked write, which calls the store's append.
    const boundaryStore = esdb.get('src/write/boundaryStore.ts')!;
    assertStringIncludes(boundaryStore, "import { head, isEventQlQueryTrue, query } from '../eventstore/store.ts';");
    assertStringIncludes(boundaryStore, 'await writeEvents(events, [...preconditions, ...checks]);');
    assertStringIncludes(esdb.get('src/write/decide.ts')!, 'return appendEvents(events, preconditions);');
    assertEquals(boundaryStore.includes('@nimbus-cqrs/eventsourcingdb'), false);
});

// The halt rule of subscriptions (counts, transient failures, the lane key) is tested in wave3_test.ts.

// ---- the page of a search is read again under what admitted it (0009) ------------------------

const CFG: SearchConfig = {
    fields: [{ name: 'text', weight: 1, list: false }],
    prefix: null,
    typos: null,
    second: false,
    synonyms: [],
    stemming: false,
    branchFields: null,
    geo: null,
    facets: ['district'],
};
const BY_RELEVANCE: SortKey[] = [{ field: 'relevance', desc: false, kind: 'relevance' }];
const IN_DISTRICT: Constraint[] = [{
    name: 'in-district',
    params: ['district'],
    fields: ['district'],
    filter: (p) => ({ district: p.district }),
}];

// Catches the page that showed a row which, between scoring and the page read, was renamed away from the
// words or moved out of the filter: it stood on the page with its new text and a hit it no longer earns.
Deno.test('a row that no longer matches the words or the filter when the page is read leaves the page', async () => {
    let changeBeforePage = true;
    const rows: FakeCollection = new FakeCollection('rows_recheck', {
        before: () => {
            // The read after the end of the words, the candidates and the facet's own candidates is the page read.
            if (changeBeforePage && rows.log.filter((op) => op === 'find').length === 3) {
                changeBeforePage = false;
                const renamed = rows.docs.find((d) => d.id === 'b')!;
                Object.assign(renamed, { text: 'garten' }, hiddenOf({ text: 'garten' }, [], CFG));
                rows.docs.find((d) => d.id === 'c')!.district = 'SP';
                rows.docs.splice(rows.docs.findIndex((d) => d.id === 'e'), 1);
            }
        },
    });
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
        const doc: Doc = { id, text: 'haus am meer', district: 'ML' };
        rows.docs.push({ ...doc, ...hiddenOf(doc, [], CFG) });
    }
    const answer = await runSearch(
        rows as unknown as SearchCollection,
        CFG,
        'q',
        { q: 'haus', district: 'ML', page: 1, pageSize: 50 },
        IN_DISTRICT,
        BY_RELEVANCE,
        'id',
    );
    assertEquals(changeBeforePage, false, 'the rows never changed: the page read moved');
    assertEquals(answer.items.map((d) => d.id), ['a', 'd']);
    assertEquals(answer.hits, [{ matchedIn: ['text'] }, { matchedIn: ['text'] }]);
    // What was scored stays as scored.
    assertEquals(answer.total, 5);
    assertEquals(answer.facets, { district: [{ value: 'ML', count: 5 }] });
});

// ---- the stack comes back and keeps its events ------------------------------------------------

Deno.test('every service of both stacks restarts unless stopped, and EventSourcingDB keeps its data on a volume', async () => {
    const { esdb, pg } = await appFiles('todo');
    for (const [compose, services] of [[esdb.get('compose.yaml')!, 4], [pg.get('compose.yaml')!, 4]] as const) {
        assertEquals(compose.match(/^ {4}restart: unless-stopped$/gm)?.length, services, compose);
        // One cadence for every healthcheck of the family.
        const checks = compose.match(/^ {4}healthcheck:$/gm)?.length ?? 0;
        assertEquals(checks, 4, 'every service, the worker included');
        for (const line of ['interval: 30s', 'timeout: 5s', 'retries: 3', 'start_period: 120s', 'start_interval: 1s']) {
            assertEquals(compose.split('      ' + line + '\n').length - 1, checks, line);
        }
    }
    const compose = esdb.get('compose.yaml')!;
    assertEquals(compose.includes('--data-directory-temporary'), false);
    assertStringIncludes(compose, '      - --data-directory=/var/lib/esdb\n');
    assertStringIncludes(compose, '    volumes:\n      - eventstore-data:/var/lib/esdb\n');
    assertStringIncludes(compose, 'volumes:\n  eventstore-data:\n  readstore-data:\n');
    // A store that keeps its data wants a token of 32 characters; the local one is the same in both files.
    const token = /--api-token=(\S+)/.exec(esdb.get('compose.override.yaml')!)![1];
    assert(token.length >= 32, token);
    assertStringIncludes(esdb.get('.env.example')!, `ESDB_API_TOKEN=${token}\n`);
});
