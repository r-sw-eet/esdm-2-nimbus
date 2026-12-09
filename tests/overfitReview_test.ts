import { assert, assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import {
    type Constraint,
    reconcileWords,
    reindex as hiddenOf,
    run as runSearch,
    type SearchCollection,
    type SearchConfig,
    type SortKey,
    type VocabularyCollection,
    writeWords,
} from '../src/adapter/nimbus/runtime/query.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { runEmitted } from './emittedApp.ts';
import { type Doc, FakeCollection, FakeDatabase, type Turn } from './fakeMongo.ts';

const appFiles = async (app: string) => {
    const model = createModel(await loadDirectory(new URL(`../examples/${app}/model`, import.meta.url).pathname));

    return {
        esdb: new NimbusEventSourcingDbAdapter().generate(model, { appName: app }).files(),
        pg: new NimbusPostgresAdapter().generate(model, { appName: app }).files(),
    };
};

// ---- the search vocabulary follows the rows (0009 §3) ------------------------------------

const SEARCH_DRIVER = `import { db } from './stubs.ts';
import { projectCompaniesTuned } from './read/listing/companies-tuned/projections/companiesTuned.projection.ts';
import { findCompaniesTunedQueryHandler } from './read/listing/companies-tuned/queries/findCompaniesTuned.query.ts';

let position = 0;
const apply = (type: string, data: Record<string, unknown>) =>
    projectCompaniesTuned({
        id: String(++position), type: 'directory.company.' + type, subject: '/company/' + data.id, data,
        correlationid: 'c', time: '2026-01-01T00:00:00Z',
    } as never);
const listed = (id: string, name: string, branchTitles: string[]) =>
    apply('listed', {
        id, slug: id, name, city: 'Olda', district: 'OQ', branchCodes: [], branchTitles, description: 'Lohnfertigung',
        lat: 51, lng: 7, listedOn: '2026-01-01',
    });
const ask = async (q: string) => {
    const answer = await findCompaniesTunedQueryHandler({ data: { params: [['q', q]] } } as never);
    return { ids: answer.items.map((item) => item.id), total: answer.total, hits: answer.hits };
};
const vocabulary = () =>
    db.collection('rm_companies_tuned_vocabulary').docs.map((d) => d._id).filter((id) => typeof id === 'string').sort();
const stored = () =>
    [...new Set(db.collection('rm_companies_tuned').docs.flatMap((d) => Object.values(d._words).flat()))].sort();

await listed('a', 'Verpackung Meyer', ['Packung und Lager']);
await listed('b', 'Verpackung Schulte', ['Spedition']);
const whole = await ask('verpackung');
await apply('renamed', { id: 'a', name: 'Meyer Logistik' });
const oneLeft = await ask('verpackung');
await apply('renamed', { id: 'b', name: 'Schulte Transporte' });
const noneLeft = await ask('verpackung');
const equalAfterRenames = JSON.stringify(vocabulary()) === JSON.stringify(stored());
await apply('renamed', { id: 'b', name: 'Verpackung Schulte' });
const back = await ask('verpackung');
console.log(JSON.stringify({ whole, oneLeft, noneLeft, back, equalAfterRenames, holdsWord: vocabulary().includes('verpackung') }));
`;

// Catches the vocabulary that only grew: once no row is called "Verpackung" any more, the word must leave it,
// or the 0009 prefix cut (ver + packung) never happens and the search answers nothing.
Deno.test('a search follows a rename: a word no row holds any more is cut to its branch word again', async () => {
    const { esdb, pg } = await appFiles('search');
    const answer = await runEmitted(esdb, SEARCH_DRIVER);
    assertEquals(answer.whole.ids, ['a', 'b']);
    assertEquals(answer.oneLeft, { ids: ['b'], total: 1, hits: [{ matchedIn: ['name'] }] });
    assertEquals(answer.noneLeft, { ids: ['a'], total: 1, hits: [{ matchedIn: ['branchTitles'] }] });
    assertEquals(answer.equalAfterRenames, true, 'the vocabulary is not the words the rows hold');
    assertEquals(answer.back.ids, ['b'], 'a word that comes back is found as a whole word again');
    assertEquals(answer.holdsWord, true);
    // The read side is the same text on both stores, so one run covers both.
    for (const [path, text] of esdb) {
        if (/\.(hidden|repository|collection|query)\.ts$/.test(path) || path === 'src/shared/query.ts') {
            assertEquals(pg.get(path), text, path);
        }
    }
});

const LIBRARY_DRIVER = `import { db } from './stubs.ts';
import { projectCatalog } from './read/circulation/catalog/projections/catalog.projection.ts';

let position = 0;
const apply = (type: string, data: Record<string, unknown>) =>
    projectCatalog({
        id: String(++position), type: 'library.copy.' + type, subject: '/copy/' + data.id, data,
        correlationid: 'c', time: '2026-01-01T00:00:00Z',
    } as never);
const added = (id: string, title: string) =>
    apply('copy-added', {
        id, titleId: 't-' + id, title, authors: 'Erika Muster', subjects: ['Roman'], genre: 'Krimi', branch: 'Mitte',
        lat: 51, lng: 7, inventoryNumber: 'i-' + id, shelfMark: 'K 1', status: 'available',
    });
const vocabulary = () =>
    db.collection('rm_catalog_vocabulary').docs.map((d) => d._id).filter((id) => typeof id === 'string').sort();
const stored = () =>
    [...new Set(
        db.collection('rm_catalog').docs.flatMap((d) => [...Object.values(d._words), ...Object.values(d._second)].flat()),
    )].sort();

await added('c1', 'Die Zauberflöte');
await added('c2', 'Der Zauberberg');
const both = JSON.stringify(vocabulary()) === JSON.stringify(stored());
await apply('copy-withdrawn', { id: 'c1' });
const afterWithdrawal = { vocabulary: vocabulary(), stored: stored() };
await added('c2', 'Der Zauberberg');
const afterReplay = { vocabulary: vocabulary(), stored: stored(), rows: db.collection('rm_catalog').docs.length };
console.log(JSON.stringify({ both, afterWithdrawal, afterReplay }));
`;

// Catches words that stayed behind after their last row was deleted, and an anchor replay that doubles a row.
Deno.test('a deleted row takes the words only it held out of the vocabulary', async () => {
    const answer = await runEmitted((await appFiles('library')).esdb, LIBRARY_DRIVER);
    assertEquals(answer.both, true);
    assertEquals(answer.afterWithdrawal.vocabulary, answer.afterWithdrawal.stored);
    assertEquals(answer.afterWithdrawal.vocabulary.includes('zauberfloete'), false);
    assertEquals(answer.afterWithdrawal.vocabulary.includes('zauberberg'), true);
    assertEquals(answer.afterReplay.vocabulary, answer.afterReplay.stored);
    assertEquals(answer.afterReplay.rows, 1);
});

const REFUSED_DRIVER = `import { db } from './stubs.ts';
import { projectCatalog } from './read/circulation/catalog/projections/catalog.projection.ts';

const addedAt = (position: number, id: string, title: string) =>
    projectCatalog({
        id: String(position), type: 'library.copy.copy-added', subject: '/copy/' + id,
        data: {
            id, titleId: 't-' + id, title, authors: 'Erika Muster', subjects: ['Roman'], genre: 'Krimi', branch: 'Mitte',
            lat: 51, lng: 7, inventoryNumber: 'i-' + id, shelfMark: 'K 1', status: 'available',
        },
        correlationid: 'c', time: '2026-01-01T00:00:00Z',
    } as never);
const vocabulary = () =>
    db.collection('rm_catalog_vocabulary').docs.map((d) => d._id).filter((id) => typeof id === 'string').sort();
const stored = () =>
    [...new Set(
        db.collection('rm_catalog').docs.flatMap((d) => [...Object.values(d._words), ...Object.values(d._second)].flat()),
    )].sort();

await addedAt(5, 'c1', 'Die Zauberfloete');
await addedAt(4, 'c1', 'Kabale und Liebe');
console.log(JSON.stringify({
    vocabulary: vocabulary(), stored: stored(), title: db.collection('rm_catalog').docs[0].title,
}));
`;

// Catches the vocabulary taking the words of a re-handled older event whose row write the position guard refused.
Deno.test('a refused row write adds none of its words to the vocabulary', async () => {
    const answer = await runEmitted((await appFiles('library')).esdb, REFUSED_DRIVER);
    assertEquals(answer.title, 'Die Zauberfloete', 'the older event must not set the row back');
    assertEquals(answer.vocabulary.includes('kabale'), false, 'the refused text reached the vocabulary');
    assertEquals(answer.vocabulary, answer.stored);
});

const WORDS_CFG: SearchConfig = {
    fields: [{ name: 'text', weight: 1, list: false }],
    prefix: null,
    typos: null,
    second: false,
    synonyms: [],
    stemming: false,
    branchFields: null,
    geo: null,
    facets: [],
};
const BY_RELEVANCE: SortKey[] = [{ field: 'relevance', desc: false, kind: 'relevance' }];
// Every row's branch names the bare words, so a word no row holds is cut to its bare word and finds every row:
// a reader's copy of the vocabulary that lacks a held word, or still has a dropped one, answers wrong.
const CUT_CFG: SearchConfig = {
    ...WORDS_CFG,
    fields: [{ name: 'text', weight: 2, list: false }, { name: 'branch', weight: 1, list: false }],
    branchFields: ['branch'],
};
const BRANCH = 'haus garten meer stadt wald';
const UNIVERSE = ['verhaus', 'vergarten', 'vermeer', 'verstadt', 'verwald'];

class Injected extends Error {}

const mulberry = (seed: number) => () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Rows written side by side in random interleavings, every store call free to fail before it was applied or
// after (its answer lost), every failed handler run again from its start as the subscription does.
const churn = async (seed: number, density: number) => {
    const random = mulberry(seed);
    let faults = true;
    // Mostly a short wait, now and then a long one: a slow call lets whole steps of other lanes pass it.
    const pause = async () => {
        for (let i = Math.floor(random() ** 3 * 60); i > 0; i--) await Promise.resolve();
    };
    const fail = (_turn: Turn) => {
        if (faults && random() < 0.06) throw new Injected('store unreachable');
    };
    const database = new FakeDatabase({
        before: async (turn) => {
            await pause();
            fail(turn);
        },
        after: fail,
    });
    const rows = database.collection(`rows_${seed}`);
    const vocabulary = database.collection(`rows_${seed}_vocabulary`);
    const asRows = rows as unknown as SearchCollection;
    const asWords = vocabulary as unknown as VocabularyCollection;

    const handle = async (handler: () => Promise<void>) => {
        for (;;) {
            try {
                return await handler();
            } catch (error) {
                if (!(error instanceof Injected)) throw error;
            }
        }
    };
    const stored = (key: string) => rows.findOne({ id: key }, { projection: { _words: 1, _second: 1 } });
    // The three row writes the emitted projection does: anchor, mutate with a hidden refresh, delete.
    const anchor = (key: string, text: string) =>
        handle(async () => {
            const doc = { id: key, text, branch: BRANCH };
            const hidden = hiddenOf(doc, [], CUT_CFG);
            const before = await stored(key);
            const write = () => rows.replaceOne({ id: key }, { ...doc, ...hidden }, { upsert: true });
            await writeWords(asRows, asWords, CUT_CFG, key, before, write, () => stored(key));
        });
    const mutate = (key: string, text: string) =>
        handle(async () => {
            await rows.updateOne({ id: key }, { $set: { text } });
            const doc = await rows.findOne({ id: key });
            if (doc === null) return;
            const hidden = hiddenOf(doc, [], CUT_CFG);
            await writeWords(
                asRows,
                asWords,
                CUT_CFG,
                key,
                doc,
                () => rows.updateOne({ _id: doc._id }, { $set: hidden }),
                () => stored(key),
            );
        });
    const remove = (key: string) =>
        handle(async () => {
            const before = await stored(key);
            await writeWords(
                asRows,
                asWords,
                CUT_CFG,
                key,
                before,
                () => rows.deleteOne({ id: key }),
                () => stored(key),
            );
        });
    const ask = (q: string) =>
        runSearch(asRows, CUT_CFG, 'q', { q, page: 1, pageSize: 50 }, [], BY_RELEVANCE, 'id', asWords);

    const lane = async (key: string) => {
        for (let step = 0; step < 10; step++) {
            const text = UNIVERSE.filter(() => random() < density).join(' ');
            const kind = random();
            if (kind < 0.2) await remove(key);
            else if (kind < 0.6) await anchor(key, text);
            else await mutate(key, text);
            // A reader in between fills its copy of the vocabulary, which must not outlive a later change.
            if (random() < 0.5) await ask(UNIVERSE[step % UNIVERSE.length]).catch(() => {});
        }
    };
    await Promise.all(['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map(lane));

    faults = false;
    const wordsOf = (d: Doc) => Object.values(d._words as Record<string, string[]>).flat();
    const held = [...new Set(rows.docs.flatMap(wordsOf))].sort();
    const known = vocabulary.docs.map((d) => d._id).filter((id) => typeof id === 'string').sort();
    const found: Record<string, number> = {};
    const expected: Record<string, number> = {};
    for (const word of UNIVERSE) {
        found[word] = (await ask(word)).total;
        const holding = rows.docs.filter((d) => wordsOf(d).includes(word)).length;
        expected[word] = holding > 0 ? holding : rows.docs.length;
    }
    return { held, known, found, expected, rows: rows.docs.map((d) => d.id).sort() };
};

// Catches a vocabulary that drifts from the rows under races, retries and lost answers (a word missing while a
// row holds it, or kept after its last row gave it up), and a reader that keeps an outdated copy of it.
Deno.test('the vocabulary equals the words the rows hold after any interleaving, failure and retry', async () => {
    for (let seed = 1; seed <= 400; seed++) {
        // Sparse rows make last holders (drops racing adds) common, dense rows make shared words common.
        const end = await churn(seed, seed % 2 === 0 ? 0.12 : 0.35);
        assertEquals(end.known, end.held, `seed ${seed}: vocabulary differs from the rows`);
        assertEquals(end.found, end.expected, `seed ${seed}: a search read an outdated vocabulary`);
        assertEquals(end.rows, [...new Set(end.rows)], `seed ${seed}: a row is stored twice`);
    }
});

// Catches a start that trusts a vocabulary left by an older version (it only grew) or by a crash.
Deno.test('the start makes a vocabulary equal to the rows: stale words leave, missing ones are added', async () => {
    const database = new FakeDatabase();
    const rows = database.collection('rows_start');
    const vocabulary = database.collection('rows_start_vocabulary');
    for (const [id, text] of [['a', 'haus garten'], ['b', 'garten meer']]) {
        const doc = { id, text };
        rows.docs.push({ ...doc, ...hiddenOf(doc, [], WORDS_CFG) });
    }
    vocabulary.docs.push({ _id: 'haus' }, { _id: 'wald' }, { _id: 'stadt' });
    await reconcileWords(
        rows as unknown as SearchCollection,
        vocabulary as unknown as VocabularyCollection,
        WORDS_CFG,
    );
    assertEquals(
        vocabulary.docs.map((d) => d._id).filter((id) => typeof id === 'string').sort(),
        ['garten', 'haus', 'meer'],
    );
});

// ---- facets and the page read (0009 §5) ---------------------------------------------------

const FACET_CFG: SearchConfig = { ...WORDS_CFG, facets: ['codes'] };
const NONE: Constraint[] = [];

// Catches a store count and a process count that differ: 0009 E4 makes a facet a string or a list of strings,
// so a number, a boolean, an object or null is no value on either side, and "x" twice in a row counts once.
Deno.test('a facet counts only strings, a row once per value, the same in the store and in the process', async () => {
    const rows = new FakeCollection('rows_facets');
    for (
        const [id, codes] of [
            ['a', [3, '3', 'x']],
            ['b', ['3']],
            ['c', 3],
            ['d', null],
            ['e', [null, 'x']],
            ['f', [true, 'x', 'x', { x: 1 }]],
            ['g', { x: 'x' }],
            ['h', ''],
        ] as const
    ) {
        const doc = { id, text: 'haus', codes };
        rows.docs.push({ ...doc, ...hiddenOf(doc, [], FACET_CFG) });
    }
    const counted = (await runSearch(
        rows as unknown as SearchCollection,
        FACET_CFG,
        'q',
        { page: 1, pageSize: 50 },
        NONE,
        [{ field: 'text', desc: false, kind: 'text' }],
        'id',
    )).facets;
    // The same rows scored in the process (a search with words) are the reference.
    const scored = (await runSearch(
        rows as unknown as SearchCollection,
        FACET_CFG,
        'q',
        { q: 'haus', page: 1, pageSize: 50 },
        NONE,
        BY_RELEVANCE,
        'id',
    )).facets;
    assertEquals(counted, { codes: [{ value: 'x', count: 3 }, { value: '3', count: 2 }, { value: '', count: 1 }] });
    assertEquals(counted, scored);
});

// Catches the page that showed a row deleted between scoring and the page read, as a row of bare candidates.
Deno.test('a row deleted between scoring and the page read leaves the page with its hit', async () => {
    let deleteBeforePage = true;
    const rows: FakeCollection = new FakeCollection('rows_page', {
        before: () => {
            // The second read of a search with words is the page read: row b is gone by then.
            if (deleteBeforePage && rows.log.filter((op) => op === 'find').length === 1) {
                deleteBeforePage = false;
                rows.docs.splice(rows.docs.findIndex((d) => d.id === 'b'), 1);
            }
        },
    });
    for (const id of ['a', 'b', 'c']) {
        const doc: Doc = { id, text: 'haus am meer', note: 'kept whole' };
        rows.docs.push({ ...doc, ...hiddenOf(doc, [], WORDS_CFG) });
    }
    const answer = await runSearch(
        rows as unknown as SearchCollection,
        WORDS_CFG,
        'q',
        { q: 'haus', page: 1, pageSize: 50 },
        NONE,
        BY_RELEVANCE,
        'id',
    );
    assertEquals(answer.items.map((d) => d.id), ['a', 'c']);
    assert(answer.items.every((d) => d.note === 'kept whole'), 'a row of candidate fields only is on the page');
    assertEquals(answer.hits, [{ matchedIn: ['text'] }, { matchedIn: ['text'] }]);
});

// A halt that stays while other lanes pass, and the status of several failing lanes: wave3_test.ts.

// ---- process manager outbox: retries back off (0017 rule 1) ---------------------------------

const OUTBOX_DRIVER = `import { db, wiring } from './stubs.ts';
import { startProcessManager } from './process/engine.ts';
import { loanWatchProcessManager } from './process/loanWatch.process.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const instances = db.collection('pm_loan_watch');
instances.docs.push({
    _id: 'l1', state: {}, position: 1, retired: false, retiredAt: null, timers: {}, nextDue: null, halted: null,
    outbox: [{ id: 'loan-watch:l1:remind:0', command: 'remind-borrower', type: 't.remind', data: { id: 'l1' } }],
});
const started = Date.now();
const calls: number[] = [];
// The write side is unreachable for the first two attempts.
wiring.route = () => {
    calls.push(Date.now() - started);
    return calls.length <= 2 ? Promise.reject(new Error('fetch failed')) : Promise.resolve();
};
startProcessManager(loanWatchProcessManager, 'test', { newest: () => Promise.resolve(null), reached: () => null, running: () => true });
while (instances.docs[0].outbox.length > 0 && Date.now() - started < 60_000) await sleep(20);
const sentAt = Date.now() - started;
await sleep(700);
console.log(JSON.stringify({ calls, sentAt, outbox: instances.docs[0].outbox.length }));
Deno.exit(0);
`;

// Catches the outbox that sent a failing command again on every tick, four times a second without end.
Deno.test('a process manager sends a failing outbox command again after a pause that doubles', async () => {
    const { esdb, pg } = await appFiles('library');
    assertEquals(pg.get('src/process/engine.ts'), esdb.get('src/process/engine.ts'), 'one engine for both stores');
    const answer = await runEmitted(esdb, OUTBOX_DRIVER);
    assertEquals(answer.outbox, 0, 'the command left the outbox once it passed');
    assertEquals(answer.calls.length, 3, `sent at ${answer.calls} ms`);
    const [first, second, third] = answer.calls as number[];
    assert(second - first >= 500, `the second attempt came ${second - first} ms after the first`);
    assert(third - second >= 1000, `the third attempt came ${third - second} ms after the second`);
});

// ---- policies are ordered by the aggregate their command acts on (0017 rule 9) --------------

// Events in log order; the write side answers the first commands slowest, so anything sent at once overtakes.
const TARGETS = `const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const inFlight: Record<string, number> = {};
let running = 0;
export const seen = { peak: 0, peakPerTarget: 0, done: {} as Record<string, number[]> };
type Command = { type: string; correlationid: string; data: Record<string, unknown> };
// The correlation id carries the event's place in the log, the only thing a policy passes on untouched.
// \`lane\` is the command field that tells which events must stay in order.
export const route = (type: string, lane: string) => async (command: Command) => {
    if (command.type !== type) return;
    const target = String(command.data[lane]);
    const position = Number(command.correlationid);
    running++;
    inFlight[target] = (inFlight[target] ?? 0) + 1;
    seen.peak = Math.max(seen.peak, running);
    seen.peakPerTarget = Math.max(seen.peakPerTarget, inFlight[target]);
    await sleep(3 * (14 - position));
    (seen.done[target] ??= []).push(position);
    inFlight[target]--;
    running--;
};
export const settled = async (count: number) => {
    while (Object.values(seen.done).flat().length < count) await sleep(5);
};
`;

// The store in memory behind the shared runner; the policies, their keys and the wiring are the emitted ones.
const POLICY_STORE = `export const classify = (_e: unknown) => null;
export const log: Record<string, unknown>[] = [];
export async function* observe(after: number | null, filter: { subject: string }, signal: AbortSignal) {
    yield { connected: true } as const;
    let position = after ?? 0;
    while (!signal.aborted) {
        const next = log.find((e) => Number(e.id) > position && String(e.subject).startsWith(filter.subject));
        if (next === undefined) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            continue;
        }
        position = Number(next.id);
        yield { position, hash: 'h' + position, event: next };
    }
}
export const head = () => Promise.resolve(log.length === 0 ? null : log.length);
export const newest = head;
export const prepare = (): Promise<void> => Promise.resolve();
export const probe = (): Promise<void> => Promise.resolve();
export const hashAt = (position: number) => Promise.resolve(log[position - 1] === undefined ? null : 'h' + position);
// deno-lint-ignore no-explicit-any
export const storeEventToNimbusEvent = (event: any) => ({ ...event, data: event.data.payload });
`;

const POLICY_DRIVER = `import { log } from './eventstore/store.ts';
import { ensure } from './shared/cursor.ts';
import { run } from './shared/subscription.ts';
import { wiring } from './stubs.ts';
import { route, seen, settled } from './targets.ts';
import { subscriptions } from './wiring.ts';

const policies = subscriptions.filter((s) => s.id.startsWith('policy_'));
await ensure(policies, () => Promise.resolve(null));
for (const subscription of policies) void run(subscription);
// deno-lint-ignore no-explicit-any
const feed = (events: any[]) => {
    for (const event of events) log.push({ ...event, id: String(log.length + 1), data: { payload: event.data } });
};
wiring.route = route('library.reader.block-reader', 'id');
feed(Array.from({ length: 12 }, (_, i) => ({
    type: 'library.fine.fine-charged', subject: '/fine/f' + i, correlationid: String(i + 1),
    time: '2026-01-01T00:00:00Z',
    data: { id: 'f' + i, loanId: 'l' + i, readerId: 'r' + (i % 3), amount: 2 },
})));
await settled(12);
const blocked = structuredClone(seen);
seen.peak = 0;
seen.peakPerTarget = 0;
seen.done = {};
wiring.route = route('library.loan.open-loan', 'copyId');
// Nine check-outs of three copies: each opens a loan, a new subject of its own.
feed(Array.from({ length: 9 }, (_, i) => ({
    type: 'library.copy.copy-checked-out', subject: '/copy/c' + (i % 3),
    correlationid: String(i + 1), time: '2026-01-01T00:00:00Z',
    data: { id: 'c' + (i % 3), readerId: 'r1', email: 'e', title: 't', dueAt: 'd', remindAt: 'r', status: 'on-loan' },
})));
await settled(9);
console.log(JSON.stringify({ blocked, minted: seen }));
Deno.exit(0);
`;

// deno-lint-ignore no-explicit-any
const assertOrdered = (answer: any, store: string) => {
    for (const [reader, positions] of Object.entries(answer.blocked.done as Record<string, number[]>)) {
        assertEquals(positions, [...positions].sort((a, b) => a - b), `${store}: reader ${reader} out of log order`);
        assertEquals(positions.length, 4, `${store}: reader ${reader} lost commands`);
    }
    assertEquals(answer.blocked.peakPerTarget, 1, `${store}: two commands for one reader in flight at once`);
    assert(answer.blocked.peak > 1, `${store}: readers are handled one after the other`);
};

// open-loan mints its loan, a subject no other event acts on: nothing has to wait for another copy's loan.
// deno-lint-ignore no-explicit-any
const assertMintedSideBySide = (answer: any, store: string) => {
    assert(answer.minted.peak > 1, `${store}: check-outs of different copies wait for each other`);
    assertEquals(answer.minted.peakPerTarget, 1, `${store}: two check-outs of one copy in flight at once`);
    const done = answer.minted.done as Record<string, number[]>;
    assertEquals(Object.keys(done).sort(), ['c0', 'c1', 'c2'], store);
    for (const [copy, positions] of Object.entries(done)) {
        assertEquals(positions, [...positions].sort((a, b) => a - b), `${store}: copy ${copy} out of log order`);
        assertEquals(positions.length, 3, `${store}: copy ${copy} lost commands`);
    }
};

// Both stores once: the real emitted wiring and keys over the one runner, a write side that only records.
let policyRuns: Promise<Record<string, unknown>> | null = null;
const runPolicies = () =>
    policyRuns ??= (async () => {
        const { esdb, pg } = await appFiles('library');
        const extra = { 'targets.ts': TARGETS, 'eventstore/store.ts': POLICY_STORE };
        return {
            EventSourcingDB: await runEmitted(esdb, POLICY_DRIVER, extra),
            PostgreSQL: await runEmitted(pg, POLICY_DRIVER, extra),
        };
    })();

// Catches lanes keyed by the event's own subject: fines are different subjects, so two fines of one reader
// sent their block commands to that reader at the same time, in any order.
Deno.test('two source subjects feeding one target keep stream order; other targets go side by side', async () => {
    for (const [store, answer] of Object.entries(await runPolicies())) assertOrdered(answer, store);
});

// Catches one lane for every command that mints its target: no two of them act on one subject, so only the
// events of one source subject have an order to keep.
Deno.test('a policy whose command mints its target runs two sources side by side, each in its order', async () => {
    for (const [store, answer] of Object.entries(await runPolicies())) assertMintedSideBySide(answer, store);
});
