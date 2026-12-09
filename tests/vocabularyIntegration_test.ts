import { assert, assertEquals } from '@std/assert';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { checkDrivers, runDriver } from './liveStores.ts';

// Needs a throwaway MongoDB: the driver drops the database it is given.
const url = Deno.env.get('ESDM_IT_MONGO_URL');

// The emitted read side of the search example against a real store: the rows of 40 companies written side by
// side, each company's events in order, while searches run. The fake store of the other tests answers as the
// tests' author read the manual; this one answers as MongoDB does.
const DRIVER = `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { ensureIndexes, initMongoDB, upgradeReadModels } from './src/mongodb.ts';
import { projectCompanies } from './src/read/listing/companies/projections/companies.projection.ts';
import { projectCompaniesTuned } from './src/read/listing/companies-tuned/projections/companiesTuned.projection.ts';
import { findCompaniesTunedQueryHandler } from './src/read/listing/companies-tuned/queries/findCompaniesTuned.query.ts';
import { companiesTunedHiddenOf } from './src/read/listing/companies-tuned/projections/companiesTuned.hidden.ts';
import { reindex as hiddenOf, run as runSearch } from './src/shared/query.ts';

initMongoDB();
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
await db.dropDatabase();
await ensureIndexes();
await upgradeReadModels();

let position = 0;
const apply = async (type: string, payload: Record<string, unknown>) => {
    const event = {
        id: String(++position), aggregate: 'company', aggregateId: String(payload.id), playhead: 1,
        event: 'directory.company.' + type, source: 'it', correlationId: 'c', payload, recordedOn: new Date(),
    } as never;
    await projectCompanies(event);
    await projectCompaniesTuned(event);
};
const listed = (id: string, name: string, branchTitles: string[]) =>
    apply('listed', {
        id, slug: id, name, city: 'Olda', district: 'OQ', branchCodes: ['25'], branchTitles,
        description: 'Lohnfertigung', lat: 51, lng: 7, listedOn: '2026-01-01',
    });
const ask = async (q: string) => {
    const answer = await findCompaniesTunedQueryHandler({ data: { params: [['q', q]] } } as never);
    return { ids: answer.items.map((item) => item.id), total: answer.total, hits: answer.hits };
};
const vocabulary = async (rows: string) =>
    (await db.collection(rows + '_vocabulary').find({ _id: { $type: 'string' } } as never).toArray())
        .map((d) => String(d._id)).sort();
const stored = async (rows: string) => {
    const words = new Set<string>();
    for (const d of await db.collection(rows).find({}).toArray()) {
        for (const part of [d._words, d._second]) {
            for (const list of Object.values((part ?? {}) as Record<string, string[]>)) list.forEach((w) => words.add(w));
        }
    }
    return [...words].sort();
};
const equal = async (rows: string) => JSON.stringify(await vocabulary(rows)) === JSON.stringify(await stored(rows));

// The rename of the example: once no row is called Verpackung, the word is cut to its branch word again.
await listed('a', 'Verpackung Meyer', ['Packung und Lager']);
await listed('b', 'Verpackung Schulte', ['Spedition']);
const whole = await ask('verpackung');
await apply('renamed', { id: 'a', name: 'Meyer Logistik' });
const oneLeft = await ask('verpackung');
await apply('renamed', { id: 'b', name: 'Schulte Transporte' });
const noneLeft = await ask('verpackung');
await apply('renamed', { id: 'b', name: 'Verpackung Schulte' });
const back = await ask('verpackung');

// An anchor that comes again replaces its row in place.
const before = await db.collection('rm_companies').findOne({ id: 'a' });
await listed('a', 'Meyer Logistik', ['Packung und Lager']);
const after = await db.collection('rm_companies').find({ id: 'a' }).toArray();
const replaced = { rows: after.length, sameId: String(after[0]._id) === String(before!._id) };

// Many rows at once. Every row's branch names the bare words, so a word no row is called by is cut to its
// bare word and finds every row: a search working on an outdated vocabulary answers with the wrong rows.
let seed = 42;
const random = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (letters: string) => letters[Math.floor(random() * letters.length)];
const distance = (a: string, b: string) => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) {
            next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        }
        row = next;
    }
    return row[b.length];
};
// Words no typo or prefix rule links, or the answers expected below are not exact.
const BARE: string[] = [];
while (BARE.length < 60) {
    const word = [0, 1, 2].map(() => pick('bdfgklmnprtz') + pick('aiou')).join('') + pick('bdfgklmnprtz') + 'a';
    if (BARE.every((other) => distance(word, other) > 2)) BARE.push(word);
}
const POOL = BARE.map((word) => 'ver' + word);
// Nor may stemming change one of them.
const apart = POOL.every((word, i) => companiesTunedHiddenOf({ name: word })._words.name[0] === word &&
    companiesTunedHiddenOf({ name: BARE[i] })._words.name[0] === BARE[i]);
const plans = Array.from({ length: 40 }, (_, i) => ({
    id: 'k' + i,
    names: Array.from({ length: 12 }, () => POOL[Math.floor(random() * POOL.length)]),
}));
let searching = true;
const searches = (async () => {
    let asked = 0;
    while (searching) {
        await ask(POOL[asked++ % POOL.length]);
    }
    return asked;
})();
await Promise.all(plans.map(async (plan) => {
    await listed(plan.id, plan.names[0], BARE);
    for (const next of plan.names.slice(1)) await apply('renamed', { id: plan.id, name: next });
}));
searching = false;
const asked = await searches;
const afterChurn = { plain: await equal('rm_companies'), tuned: await equal('rm_companies_tuned') };
const finalNames = plans.map((plan) => plan.names.at(-1)!);
let wrong = 0;
let cut = 0;
for (const word of POOL) {
    const holders = finalNames.filter((held) => held === word).length;
    if (holders === 0) cut++;
    if ((await ask(word)).total !== (holders > 0 ? holders : plans.length)) wrong++;
}
const version = (await db.collection('rm_companies_tuned_vocabulary').findOne({ _id: 0 } as never))?.version ?? 0;

// A vocabulary left wrong by an older version or a crash is made equal to the rows at start.
const words = db.collection('rm_companies_tuned_vocabulary');
await words.insertOne({ _id: 'longgone' } as never);
await words.deleteOne({ _id: BARE[0] } as never);
await ensureIndexes();
await upgradeReadModels();
const afterStart = await equal('rm_companies_tuned');

// A facet value is a string or a string of a list (0009 E4); nothing else counts, in the store as in the process.
const FACETS = {
    fields: [{ name: 'text', weight: 1, list: false }], prefix: null, typos: null, second: false, synonyms: [],
    stemming: false, branchFields: null, geo: null, facets: ['codes'],
};
const facets = db.collection('it_facets');
await facets.insertMany(
    [
        ['a', [3, '3', 'x']], ['b', ['3']], ['c', 3], ['d', null], ['e', [null, 'x']],
        ['f', [true, 'x', 'x', { x: 1 }]], ['g', { x: 'x' }], ['h', ''],
    ].map(([id, codes]) => {
        const doc = { id, text: 'haus', codes };
        return { ...doc, ...hiddenOf(doc, ['text'], FACETS) };
    }) as never,
);
const counted = (await runSearch(
    facets as never, FACETS, 'q', { page: 1, pageSize: 50 }, [], [{ field: 'text', desc: false, kind: 'text' }], 'id',
)).facets;
const scored = (await runSearch(
    facets as never, FACETS, 'q', { q: 'haus', page: 1, pageSize: 50 }, [],
    [{ field: 'relevance', desc: false, kind: 'relevance' }], 'id',
)).facets;

console.log(JSON.stringify({
    whole, oneLeft, noneLeft, back, replaced, apart, afterChurn, wrong, cut, asked, version: Number(version),
    afterStart, counted, scored,
}));
await db.dropDatabase();
Deno.exit(0);
`;

const search = async () =>
    new NimbusPostgresAdapter().generate(
        createModel(await loadDirectory(new URL('../examples/search/model', import.meta.url).pathname)),
        { appName: 'it' },
    ).files();

// Catches a skipped driver that imports code the generator no longer emits: it would fail only on a live store.
Deno.test('the MongoDB live-store driver type-checks against the generated app', async () => {
    await checkDrivers(await search(), { DRIVER });
});

Deno.test({
    name: 'on a real MongoDB the vocabulary follows renames, races and a restart; facets count strings only',
    ignore: url === undefined,
    fn: async () => {
        const answer = await runDriver(await search(), DRIVER, {
            MONGO_URL: url!,
            MONGO_DB: 'esdm_it_vocabulary',
        });
        // deno-lint-ignore no-explicit-any
        const { line, result } = answer as { line: string; result: any };
        assertEquals(result.whole.ids, ['a', 'b'], line);
        assertEquals(result.oneLeft, { ids: ['b'], total: 1, hits: [{ matchedIn: ['name'] }] }, line);
        assertEquals(result.noneLeft, { ids: ['a'], total: 1, hits: [{ matchedIn: ['branchTitles'] }] }, line);
        assertEquals(result.back.ids, ['b'], line);
        assertEquals(result.replaced, { rows: 1, sameId: true }, line);
        assertEquals(result.apart, true, 'the words of the run are not apart: ' + line);
        assertEquals(
            result.afterChurn,
            { plain: true, tuned: true },
            'a vocabulary differs from its rows: ' + line,
        );
        assertEquals(result.wrong, 0, 'a search read an outdated vocabulary: ' + line);
        assert(result.asked > 0 && result.version > 0 && result.cut > 0, line);
        assertEquals(result.afterStart, true, line);
        assertEquals(
            result.counted,
            { codes: [{ value: 'x', count: 3 }, { value: '3', count: 2 }, { value: '', count: 1 }] },
            line,
        );
        assertEquals(result.counted, result.scored, line);
    },
});
