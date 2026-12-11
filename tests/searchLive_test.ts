import { assertEquals } from '@std/assert';
import type { Json } from './family.ts';
import { live, type Options, withApp } from './live.ts';
import { FULL, seedsOf } from './stores.ts';

// The search of a generated app and the vocabulary behind it, on a real MongoDB.

const SEARCH: Options = { example: '0009-search-index' };
const ROWS_ONLY: Options = { ...SEARCH, events: false };

const DATA = JSON.parse(await Deno.readTextFile(new URL('./family/vectors/search.json', import.meta.url))).data;

const COMPANIES = `import { projectCompanies } from './src/read/listing/companies/projections/companies.projection.ts';
const company = (id, name, over = {}) => ({ id, slug: id, name, city: 'Olda', district: 'ML', branchCodes: ['25'],
    branchTitles: ['Lager'], description: 'Lohnfertigung', lat: 51, lng: 7, listedOn: '2026-01-01', ...over });
const listed = (id, name, over) => append('directory.company.listed', '/company/' + id, company(id, name, over));
const renamed = (id, name) => append('directory.company.renamed', '/company/' + id, { id, name });
const applyListed = (n, id, name, over) => projectCompanies(storeEvent('directory.company.listed', '/company/' + id, company(id, name, over), n));
const applyRenamed = (n, id, name) => projectCompanies(storeEvent('directory.company.renamed', '/company/' + id, { id, name }, n));
const vocabularyOf = async (rows) => (await (await coll(rows + '_vocabulary')).find({ _id: { $type: 'string' } }).toArray()).map((d) => d._id).sort();
const wordsOf = async (rows) => {
    const words = new Set();
    for (const d of await (await coll(rows)).find({}).toArray()) {
        for (const part of [d._words, d._second]) for (const list of Object.values(part ?? {})) list.forEach((w) => words.add(w));
    }
    return [...words].sort();
};
const equal = async () => {
    const words = await wordsOf('rm_companies');
    return words.length > 0 && JSON.stringify(words) === JSON.stringify(await vocabularyOf('rm_companies'));
};
const search = async (request) => {
    const { status, body } = await get('/listing/find-companies?' + request);
    if (status !== 200) throw new Error(status + ' ' + JSON.stringify(body));
    return body;
};
const found = async (q) => (await search('q=' + q)).items.map((i) => i.id);
`;

// blueprint-test: S3-query.vocabulary-equals-the-words-of-the-rows
live('the vocabulary is the set of words of the rows', SEARCH, async (app) => {
    const first = await app.ask(`${COMPANIES}
await boot();
await started();
await feed('companies_1');
const seen = [];
const step = async (...qs) => { await settled('companies_1'); seen.push([await equal(), ...await Promise.all(qs.map(found))]); };
await listed('a', 'Hammerwerk'); await listed('b', 'Zahnrad'); await listed('c', 'Ziegelei');
await step('hammerwerk');
await listed('a', 'Hammerwerk');
await step('hammerwerk');
await renamed('b', 'Kupferschmied');
await step('kupferschmied', 'zahnrad');
await renamed('b', 'Brauhaus');
await step('brauhaus', 'kupferschmied');
return seen;`);
    assertEquals(first, [
        [true, ['a']],
        [true, ['a']],
        [true, ['b'], []],
        [true, ['b'], []],
    ]);
    const restarted = await app.ask(`${COMPANIES}
(await import('./src/mongodb.ts')).initMongoDB();
const words = await coll('rm_companies_vocabulary');
await words.insertOne({ _id: 'geisterwort' });
await words.deleteOne({ _id: 'hammerwerk' });
await boot();
await renamed('c', 'Glasbläser');
await feed('companies_1');
await settled('companies_1');
return [await equal(), await found('glasblaeser'), await found('glasblaser'), await found('ziegelei'), await found('hammerwerk'),
    (await vocabularyOf('rm_companies')).includes('geisterwort')];`);
    assertEquals(restarted, [true, ['c'], ['c'], [], ['a'], false]);
});

// blueprint-test: S3-query.vocabulary-holds-under-parallel-renames
for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
    Deno.test({
        name: `${target}: 40 companies renamed side by side keep the vocabulary right`,
        ignore: !FULL,
        fn: () =>
            withApp(target, SEARCH, async (app) => {
                const got = await app.ask(`${COMPANIES}
await boot();
await started();
const POOL = ['Amboss', 'Bohrer', 'Cutter', 'Dreher', 'Eisen', 'Feile', 'Gewinde'];
const ids = Array.from({ length: 40 }, (_, i) => 'c' + i);
await Promise.all(ids.map((id, i) => listed(id, POOL[i % 7])));
for (let round = 0; round < 11; round++) await Promise.all(ids.map((id, i) => renamed(id, POOL[(i + round * 3) % 7] + ' ' + (round === 10 ? 'Letzte' + i : 'Runde' + round + i % 3))));
await feed('companies_1');
let done = false;
let searches = 0;
let failed = 0;
const searching = (async () => {
    while (!done) {
        const answers = await Promise.all(POOL.map((q) => get('/listing/find-companies?q=' + q)));
        searches += answers.length;
        failed += answers.filter((a) => a.status !== 200).length;
    }
})();
const through = await settled('companies_1', 60_000);
done = true;
await searching;
const rows = await (await coll('rm_companies')).find({}).toArray();
return { through, failed, searched: searches > 0, equal: await equal(), rows: rows.length, ids: new Set(rows.map((r) => r.id)).size,
    last: rows.every((r) => r.name.endsWith('Letzte' + r.id.slice(1))), old: (await vocabularyOf('rm_companies')).filter((w) => w.startsWith('runde')), found: await found('letzte7') };`);
                assertEquals(got.found[0], 'c7');
                assertEquals({ ...got, found: null }, {
                    through: true,
                    failed: 0,
                    searched: true,
                    equal: true,
                    rows: 40,
                    ids: 40,
                    last: true,
                    old: [],
                    found: null,
                });
            }),
    });
}

const RANDOM_FAILURES = `import { AsyncLocalStorage } from 'node:async_hooks';
${COMPANIES}
await boot();
const POOL = ['Amboss', 'Bohrer', 'Cutter', 'Dreher', 'Eisen'];
const IDS = ['a', 'b', 'c'];
// Each lane draws its faults on its own, so a seed gives the same ones again.
const lane = new AsyncLocalStorage();
const drawn = (seed) => {
    let x = seed;
    const pick = (n) => (x = (x * 48271) % 2147483647) % n;
    for (let i = 0; i < 10; i++) pick(1);
    return pick;
};
const WRITES = ['updateOne', 'replaceOne', 'bulkWrite', 'deleteOne'];
const proto = Object.getPrototypeOf(await coll('x'));
for (const op of [...WRITES, 'findOne']) {
    const real = proto[op];
    proto[op] = async function (...args) {
        const pick = lane.getStore();
        const fault = pick === undefined ? 9 : pick(12);
        if (fault === 0) throw lostReadStore();
        const answer = await real.apply(this, args);
        if (fault === 1) throw lostReadStore();
        if (pick !== undefined) await wait(pick(2));
        return answer;
    };
}
const broken = [];
for (const seed of input) {
    const pick = drawn(seed);
    await (await coll('rm_companies')).deleteMany({});
    await (await coll('rm_companies_vocabulary')).deleteMany({ _id: { $type: 'string' } });
    await (await coll('rm_companies_vocabulary')).updateOne({ _id: 0 }, { $inc: { version: 1 } }, { upsert: true });
    const plan = IDS.map((id) => Array.from({ length: 5 }, (_, i) => ({ id, again: i === 0 || pick(4) === 0, name: POOL[pick(5)] + ' ' + POOL[pick(5)] })));
    let n = 0;
    const lanes = plan.map((writes) => writes.map((w) => ({ ...w, n: ++n })));
    await Promise.all(lanes.map((writes, i) => lane.run(drawn(seed * 3 + i), async () => {
        for (const w of writes) {
            for (;;) {
                try {
                    await (w.again ? applyListed(w.n, w.id, w.name) : applyRenamed(w.n, w.id, w.name));
                    break;
                } catch (error) {
                    if (error.constructor.name !== 'MongoNetworkError') throw error;
                }
            }
        }
    })));
    const rows = await (await coll('rm_companies')).find({}).toArray();
    const names = Object.fromEntries(rows.map((r) => [r.id, r.name]));
    const right = lanes.every((writes) => names[writes[0].id] === writes.at(-1).name);
    const answers = await Promise.all(POOL.map(async (q) => JSON.stringify((await found(q)).sort()) === JSON.stringify(IDS.filter((id) => names[id].includes(q)))));
    if (!await equal() || rows.length !== IDS.length || !right || answers.includes(false)) broken.push(seed);
}
return broken;`;

// blueprint-test: S3-query.vocabulary-holds-under-random-failures
for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
    Deno.test({
        name: `${target}: the vocabulary holds under random failures, 400 seeds`,
        ignore: !FULL,
        fn: () =>
            withApp(target, ROWS_ONLY, async (app) => {
                const seeds = seedsOf(400);
                const broken = [];
                for (let i = 0; i < seeds.length; i += 100) {
                    broken.push(...await app.ask(RANDOM_FAILURES, seeds.slice(i, i + 100)));
                }
                assertEquals(broken, [], `failing seeds, run one with ESDM_TEST_SEED: ${broken.join(', ')}`);
            }),
    });
}

// blueprint-test: S3-query.vocabulary-is-read-once-per-version
live('a search reads the vocabulary once per version', ROWS_ONLY, async (app) => {
    const got = await app.ask(`${COMPANIES}
await boot();
await applyListed(1, 'a', 'Hammer Werk');
await applyListed(2, 'b', 'Zahnrad');
const reads = onReads();
const round = async (times, q) => {
    reads.length = 0;
    const ids = [];
    for (let i = 0; i < times; i++) ids.push((await found(q)).join());
    return [reads.filter((r) => r.op === 'find' && r.collection === 'rm_companies_vocabulary').length,
        reads.filter((r) => r.op === 'distinct' && /^_(words|second)/.test(r.args[0])).length, [...new Set(ids)]];
};
const first = await round(5, 'hammer');
await applyRenamed(3, 'a', 'Werk Hammer');
const same = await round(2, 'hammer');
await applyRenamed(4, 'a', 'Werk Amboss');
return [first, same, await round(2, 'amboss')];`);
    assertEquals(got, [[1, 0, ['a']], [0, 0, ['a']], [1, 0, ['a']]]);
});

// blueprint-test: S3-query.refused-row-write-changes-no-words
live('a write the position guard refuses adds no words', ROWS_ONLY, async (app) => {
    const got = await app.ask(`${COMPANIES}
await boot();
await applyListed(2, 'a', 'Altwort');
await applyRenamed(5, 'a', 'Neuwort');
const state = async () => [await (await coll('rm_companies')).findOne({ id: 'a' }, { projection: { _id: 0 } }), await vocabularyOf('rm_companies')];
const before = await state();
await applyRenamed(3, 'a', 'Altwort');
await applyListed(3, 'a', 'Altwort');
const after = await state();
return { same: JSON.stringify(before) === JSON.stringify(after), position: after[0]._position, name: after[0].name, words: after[1].filter((w) => w.endsWith('wort')) };`);
    assertEquals(got, { same: true, position: 5, name: 'Neuwort', words: ['neuwort'] });
});

// blueprint-test: S3-query.failed-vocabulary-write-is-repeated
live('a vocabulary write that failed once is repeated', SEARCH, async (app) => {
    const got = await app.ask(`${COMPANIES}
await boot();
await started();
await feed('companies_1');
await listed('a', 'Zahnrad');
await settled('companies_1');
let failed = 0;
let row = null;
const rows = await coll('rm_companies');
onMongo(async ({ op, collection }) => {
    if (collection !== 'rm_companies_vocabulary' || op === 'findOne' || failed > 0) return;
    failed++;
    row = (await rows.find({ id: 'a' }).toArray())[0].name;
    throw lostReadStore();
});
await renamed('a', 'Brauhaus');
await settled('companies_1');
const words = await vocabularyOf('rm_companies');
return { failed, row, equal: await equal(), words: words.filter((w) => ['zahnrad', 'brauhaus'].includes(w)) };`);
    assertEquals(got, { failed: 1, row: 'Brauhaus', equal: true, words: ['brauhaus'] });
});

// blueprint-test: S3-query.narrowed-search-answers-like-a-scan
live('a search answers like a scan over all rows and reads only its page whole', ROWS_ONLY, async (app) => {
    const requests = DATA.sample.map((s: Json) => {
        const query = s.case.split('.')[0];
        const parts = s.case === query ? [] : s.case.slice(query.length + 1).split(/\.(?=q=|districts=|branch=)/);
        return {
            query,
            request: [...parts, DATA.orders[query][s.order], DATA.pages[query][s.page]].filter((p) => p !== '')
                .join('&'),
        };
    });
    const got = await app.ask(
        `import { projectCompanies } from './src/read/listing/companies/projections/companies.projection.ts';
import { projectCompaniesTuned } from './src/read/listing/companies-tuned/projections/companiesTuned.projection.ts';
import { reindex, search as score, vocabularyOf } from './src/shared/query.ts';
await boot();
for (const [i, row] of input.rows.entries()) {
    const event = storeEvent('directory.company.listed', '/company/' + row.id, row, i + 1);
    await projectCompanies(event);
    await projectCompaniesTuned(event);
}
const configOf = (text, name) => JSON.parse(new RegExp('const ' + name + '[^=]*= ([\\\\[{][\\\\s\\\\S]*?\\\\n[\\\\]}]);').exec(text)[1]);
const files = {
    'find-companies': Deno.readTextFileSync('src/read/listing/companies/queries/findCompanies.query.ts'),
    'find-companies-tuned': Deno.readTextFileSync('src/read/listing/companies-tuned/queries/findCompaniesTuned.query.ts'),
};
const reads = onReads();
const differ = [];
let words = 0;
for (const { query, request } of input.requests) {
    const tuned = query.endsWith('-tuned');
    const cfg = configOf(files[query], 'SEARCH');
    const all = input.rows.map((row) => {
        const own = tuned ? Object.fromEntries(input.tunedFields.map((f) => [f, row[f]])) : row;
        return { ...own, ...reindex(own, [], cfg) };
    });
    const given = new URLSearchParams(request);
    const params = { sort: 'relevance,name', page: 1, pageSize: 15, ...Object.fromEntries(given) };
    const districts = given.getAll('districts');
    const branch = given.get('branch');
    const admits = (except) => all.filter((r) => (districts.length === 0 || except === 'district' || districts.includes(r.district)) &&
        (branch === null || except === 'branchCodes' || r.branchCodes.includes(branch)));
    const stored = all.flatMap((r) => [r._words, r._second].flatMap((p) => Object.values(p).flat()));
    const vocabulary = cfg.branchFields === null ? null : vocabularyOf(cfg, stored, all.flatMap((r) => cfg.branchFields.flatMap((f) => r[f])));
    const scan = score(cfg, query, params, admits(null), Object.fromEntries(cfg.facets.map((f) => [f, admits(f)])), configOf(files[query], 'SORTS')[params.sort], 'id', vocabulary);
    reads.length = 0;
    const { status, body } = await get('/listing/' + query + '?' + request);
    const whole = reads.flatMap((r) => r.op === 'aggregate' ? r.docs.flatMap((d) => d.items ?? d.ranked ?? []) : r.docs).filter((d) => 'description' in d).length;
    const shown = { ...scan, items: scan.items.map((r) => r.id) };
    const answer = { ...body, items: body.items?.map((r) => r.id) };
    const sorted = (v) => JSON.stringify(v, Object.keys(v).concat(['matchedIn', 'distance', 'value', 'count', 'district', 'branchCodes']).sort());
    if (status !== 200 || sorted(answer) !== sorted(shown) || whole !== body.items.length) differ.push({ query, request, whole, answer, shown });
    if (given.has('q')) words++;
}
return { differ, asked: input.requests.length, words };`,
        { rows: DATA.rows, tunedFields: DATA.tunedFields, requests },
    );
    assertEquals(got.differ, []);
    assertEquals([got.asked, got.words > 20], [44, true]);
});

// blueprint-test: S3-query.distance-without-near-reads-nothing
live('a sort by distance without a point is refused before any read', ROWS_ONLY, async (app) => {
    const got = await app.ask(`
await boot();
const reads = onReads();
const { status, body } = await get('/listing/find-companies?sort=distance');
return { status, code: body.details.errorCode, parameter: body.details.parameter, reads: reads.length };`);
    assertEquals(got, { status: 400, code: 'INVALID_PARAMETER', parameter: 'near', reads: 0 });
});

// blueprint-test: S3-query.nearest-page-is-right-on-ties
live('rows at one distance are on the right page', ROWS_ONLY, async (app) => {
    const rows = Array.from({ length: 30 }, (_, i) => {
        const tied = i >= 10 && i < 20;
        // The ids of the tied rows run against their distance below one meter.
        return { id: tied ? `t${29 - i}` : `r${i + 10}`, lat: 51 + (tied ? 0.01 + i * 1e-8 : i * 0.0008) };
    });
    const got = await app.ask(
        `${COMPANIES}
await boot();
for (const [i, row] of input.entries()) await applyListed(i + 1, row.id, 'Firma', { lat: row.lat, lng: 7 });
const pages = [];
for (const page of [1, 2]) pages.push(await search('sort=distance&near=51,7&page=' + page));
return pages.map((p) => ({ total: p.total, rows: p.items.map((i, n) => [i.id, p.hits[n].distance]) }));`,
        rows,
    );
    const meters = (lat: number) => Math.floor(2 * 6371000 * Math.asin(Math.sin((lat - 51) * Math.PI / 360)) + 0.5);
    const order = rows.map((r) => [r.id, meters(r.lat)] as [string, number])
        .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
    const tie = order.map(([, m]) => m).filter((m, _, all) => all.filter((x) => x === m).length === 10);
    assertEquals([new Set(tie).size, order.findIndex(([, m]) => m === tie[0]) < 15, tie.length], [1, true, 10]);
    assertEquals(got, [{ total: 30, rows: order.slice(0, 15) }, { total: 30, rows: order.slice(15) }]);
});

// blueprint-test: R12-1.row-without-a-point-comes-last
live('a row without a point is found, and comes after every row with one', ROWS_ONLY, async (app) => {
    const got = await app.ask(`${COMPANIES}
await boot();
// A null read as 0 would make c4 the nearest row.
for (const [i, [id, name, lat]] of [['c3', 'Stahl D', 2], ['c1', 'Stahl C', 3], ['c2', 'Stahl B', 4], ['c4', 'Stahl E', 4], ['c5', 'Stahl A', 4]].entries()) {
    await applyListed(i + 1, id, name, { lat, lng: 7 });
}
const rows = await coll('rm_companies');
await rows.updateOne({ id: 'c2' }, { $unset: { lat: '', lng: '' } });
await rows.updateOne({ id: 'c4' }, { $set: { lat: null } });
await rows.updateOne({ id: 'c5' }, { $unset: { lng: '' } });
const ask = async (request) => {
    const { status, body } = await get('/listing/find-companies?near=0.5,7&' + request);
    return [status, body.total, body.items?.map((row, i) => [row.id, 'distance' in body.hits[i] ? body.hits[i].distance : 'none'])];
};
const answers = {};
for (const q of ['', '&q=stahl']) {
    for (const part of ['pageSize=50', 'pageSize=2&page=1', 'pageSize=2&page=2', 'pageSize=2&page=3']) answers[part + q] = await ask('sort=distance&' + part + q);
}
answers.name = await ask('sort=name&pageSize=50');
return answers;`);
    const [c1, c3] = [['c1', 277_987], ['c3', 166_792]];
    const [c2, c4, c5] = ['c2', 'c4', 'c5'].map((id) => [id, 'none']);
    const pages = (q: string) => ({
        ['pageSize=50' + q]: [200, 5, [c3, c1, c2, c4, c5]],
        ['pageSize=2&page=1' + q]: [200, 5, [c3, c1]],
        ['pageSize=2&page=2' + q]: [200, 5, [c2, c4]],
        ['pageSize=2&page=3' + q]: [200, 5, [c5]],
    });
    assertEquals(got, { ...pages(''), ...pages('&q=stahl'), name: [200, 5, [c5, c2, c1, c3, c4]] });
});

const CHANGED_PAGE = `${COMPANIES}
await boot();
await applyListed(1, 'a', 'Hammer Eins');
await applyListed(2, 'b', 'Hammer Zwei');
await applyListed(3, 'c', 'Hammer Zwölf');
const rows = await coll('rm_companies');
let change = null;
// The page is read by the keys of its rows, after the scoring.
onReads(async ({ op, args }) => {
    if (change === null || op !== 'find' || !JSON.stringify(args[0]).includes('"id":{"$in"')) return;
    const now = change;
    change = null;
    await now();
});
const asked = async (request, act) => {
    change = act;
    const body = await search(request);
    return { hooked: change === null, total: body.total, items: body.items.map((i) => i.id), hits: body.hits.length, facets: body.facets,
        hidden: JSON.stringify(body).includes('"_') };
};
`;
const SCORED = { district: [{ value: 'ML', count: 3 }], branchCodes: [{ value: '25', count: 3 }] };

// blueprint-test: R7-5.row-that-stops-matching-leaves-the-page
live('a row that stops matching leaves the page with its hit', ROWS_ONLY, async (app) => {
    const got = await app.ask(`${CHANGED_PAGE}
// The third company matches in its city too, so a hit that moved by one shows.
await applyListed(4, 'c', 'Hammer Zwölf', { city: 'Hammer' });
const answer = await asked('q=hammer&sort=name', () => applyRenamed(5, 'b', 'Ziegelei'));
change = null;
const body = await (async () => { await applyRenamed(6, 'b', 'Hammer Zwei'); change = () => applyRenamed(7, 'b', 'Ziegelei'); return await search('q=hammer&sort=name'); })();
return { ...answer, pairs: body.items.map((i, n) => [i.id, body.hits[n].matchedIn]) };`);
    assertEquals(got, {
        hooked: true,
        total: 3,
        items: ['a', 'c'],
        hits: 2,
        facets: SCORED,
        hidden: false,
        pairs: [['a', ['name']], ['c', ['name', 'city']]],
    });
});

// blueprint-test: R7-5.row-that-left-the-filter-leaves-the-page
live('a row that left the filter leaves the page', ROWS_ONLY, async (app) => {
    const got = await app.ask(`${CHANGED_PAGE}
const toSoret = () => applyListed(4, 'b', 'Hammer Zwei', { district: 'SP' });
const word = await asked('q=hammer&sort=name&districts=ML', toSoret);
await applyListed(5, 'b', 'Hammer Zwei');
const none = await asked('sort=distance&near=51,7&districts=ML', () => applyListed(6, 'b', 'Hammer Zwei', { district: 'SP' }));
return [word, none];`);
    const left = { hooked: true, total: 3, hits: 2, facets: SCORED, hidden: false };
    assertEquals(got, [{ ...left, items: ['a', 'c'] }, { ...left, items: ['a', 'c'] }]);
});

// blueprint-test: R7-5.removed-row-leaves-the-page
live('a removed row leaves the page, a changed one that still matches stays', ROWS_ONLY, async (app) => {
    const got = await app.ask(`${CHANGED_PAGE}
change = async () => {
    await rows.deleteOne({ id: 'b' });
    await applyListed(4, 'c', 'Hammer Zwölf', { description: 'Neu beschrieben' });
};
const body = await search('q=hammer&sort=name');
return { hooked: change === null, total: body.total, hits: body.hits.length, items: body.items.map((i) => [i.id, i.description]) };`);
    assertEquals(got, {
        hooked: true,
        total: 3,
        hits: 2,
        items: [['a', 'Lohnfertigung'], ['c', 'Neu beschrieben']],
    });
});
