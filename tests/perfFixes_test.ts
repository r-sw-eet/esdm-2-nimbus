import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import {
    compareBytes,
    type Constraint,
    type Doc,
    mongoFilter,
    reindex as hiddenOf,
    run as runSearch,
    search,
    type SearchCollection,
    type SearchConfig,
    type SortKey,
} from '../src/adapter/nimbus/runtime/query.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { evaluate as storeValue } from './fakeMongo.ts';

// ---- a MongoDB stand-in that counts every document it hands out ------------------------

const valueAt = (doc: Doc, path: string): unknown =>
    path.split('.').reduce<unknown>((v, k) => (v as Doc | undefined)?.[k], doc);

const holds = (value: unknown, test: (v: unknown) => boolean): boolean =>
    Array.isArray(value) ? value.some(test) || test(value) : test(value);

const matches = (doc: Doc, filter: Doc): boolean =>
    Object.entries(filter).every(([key, cond]) => {
        if (key === '$and') return (cond as Doc[]).every((f) => matches(doc, f));
        if (key === '$or') return (cond as Doc[]).some((f) => matches(doc, f));
        if (key === '$nor') return !(cond as Doc[]).some((f) => matches(doc, f));
        const value = valueAt(doc, key);
        if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
            return Object.entries(cond as Doc).every(([op, arg]) => {
                if (op === '$in') return holds(value, (v) => (arg as unknown[]).includes(v));
                if (op === '$eq') return holds(value, (v) => v === arg);
                if (op === '$ne') return !holds(value, (v) => v === arg);
                throw new Error('fake collection: no ' + op);
            });
        }
        return holds(value, (v) => v === cond);
    });

// A computed sub-document keeps, per array, the elements in the $filter's $in list.
const computed = (doc: Doc, spec: Doc): Doc =>
    Object.fromEntries(
        Object.entries(spec).map(([name, expr]) => {
            const path = String(expr.$filter.input.$ifNull[0]).slice(1);
            const wanted = expr.$filter.cond.$in[1] as unknown[];
            return [name, ((valueAt(doc, path) as unknown[] | undefined) ?? []).filter((w) => wanted.includes(w))];
        }),
    );

const project = (doc: Doc, projection: Doc | undefined): Doc => {
    if (projection === undefined) return doc;
    const kept = Object.entries(projection).filter(([k, v]) => v !== 0 && k !== '_id');
    if (kept.length > 0) {
        return Object.fromEntries(
            kept.filter(([k, v]) => v !== 1 || k in doc).map(([k, v]) => [k, v === 1 ? doc[k] : computed(doc, v)]),
        );
    }
    return Object.fromEntries(Object.entries(doc).filter(([k]) => projection[k] !== 0));
};

const byteOrder = (a: unknown, b: unknown): number =>
    typeof a === 'number' && typeof b === 'number' ? a - b : compareBytes(String(a ?? ''), String(b ?? ''));

const OPS: Record<string, (...xs: number[]) => number> = {
    $sin: Math.sin,
    $cos: Math.cos,
    $asin: Math.asin,
    $sqrt: Math.sqrt,
    $pow: Math.pow,
    $min: Math.min,
    $divide: (a, b) => a / b,
    $subtract: (a, b) => a - b,
    $add: (...xs) => xs.reduce((a, b) => a + b, 0),
    $multiply: (...xs) => xs.reduce((a, b) => a * b, 1),
};

// Evaluates the store expressions the distance ranking uses.
const evaluate = (doc: Doc, expr: unknown): unknown => {
    if (typeof expr === 'number' || expr === null) return expr;
    if (typeof expr === 'string') return valueAt(doc, expr.slice(1));
    const [op, arg] = Object.entries(expr as Doc)[0];
    if (op === '$cond') return evaluate(doc, arg[0]) ? evaluate(doc, arg[1]) : evaluate(doc, arg[2]);
    if (op === '$and') return (arg as unknown[]).every((x) => evaluate(doc, x));
    if (op === '$ifNull') return evaluate(doc, arg[0]) ?? arg[1];
    if (op === '$isNumber') return typeof evaluate(doc, arg) === 'number';
    return OPS[op](...[arg].flat().map((x) => evaluate(doc, x) as number));
};

class CountingCollection implements SearchCollection {
    fetched = 0;
    calls = 0;
    largest = 0;
    constructor(readonly docs: Doc[]) {}
    find(filter: Doc, options?: { projection?: Doc; sort?: [string, 1 | -1][]; skip?: number; limit?: number }) {
        return {
            toArray: () => {
                let found = this.docs.filter((d) => matches(d, filter));
                if (options?.sort !== undefined) {
                    const order = options.sort;
                    found = [...found].sort((a, b) => {
                        for (const [path, dir] of order) {
                            const c = byteOrder(valueAt(a, path), valueAt(b, path));
                            if (c !== 0) return c * dir;
                        }
                        return 0;
                    });
                }
                const from = options?.skip ?? 0;
                found = found.slice(from, options?.limit === undefined ? undefined : from + options.limit);
                const out = found.map((d) => project(d, options?.projection));
                this.fetched += out.length;
                this.calls++;
                // Rows of a batch larger than a page are candidates, not the page read whole.
                if (out.length > 50) {
                    for (const d of out) this.largest = Math.max(this.largest, JSON.stringify(d).length);
                }
                return Promise.resolve(out);
            },
        };
    }
    private ranked(pipeline: Doc[]) {
        const rows = this.rankedRows(pipeline);
        return { toArray: () => Promise.resolve(rows) };
    }
    private rankedRows(pipeline: Doc[]): Doc[] {
        let rows: Doc[] = this.docs;
        for (const stage of pipeline) {
            const [op, arg] = Object.entries(stage)[0] as [string, Doc];
            if (op === '$match') rows = rows.filter((d) => matches(d, arg));
            else if (op === '$addFields') rows = rows.map((d) => ({ ...d, _reach: evaluate(d, arg._reach) }));
            else if (op === '$project') rows = rows.map((d) => project(d, arg));
            // Nulls first, as the store sorts them.
            else if (op === '$sort') rows = [...rows].sort((a, b) => (a._reach ?? -Infinity) - (b._reach ?? -Infinity));
            else if (op === '$limit') rows = rows.slice(0, arg as unknown as number);
        }
        this.fetched += rows.length;
        if (rows.length > 50) { for (const d of rows) this.largest = Math.max(this.largest, JSON.stringify(d).length); }
        return rows;
    }
    countDocuments(filter: Doc): Promise<number> {
        return Promise.resolve(this.docs.filter((d) => matches(d, filter)).length);
    }
    // The two pipelines the search runs: facet counts, and candidates ranked by a computed distance.
    aggregate(pipeline: Doc[]) {
        // One read of a page, or of the ranked rows of `nearest`, and the count; each item is a document of its own.
        const answer = (items: Doc[]) => {
            const n = this.docs.filter((d) => matches(d, pipeline[0].$match)).length;
            const total = n === 0 ? [] : [{ n }];
            return items.length === 0 ? [{ total }] : items.map((item) => ({ items: item, total }));
        };
        const split = pipeline.find((stage) => stage.$facet !== undefined)?.$facet;
        if (split !== undefined && split.items[0].$skip !== undefined) {
            const sort = pipeline.length === 4 ? Object.entries(pipeline[1].$sort) as [string, 1 | -1][] : undefined;
            const cut = Object.assign({}, ...split.items);
            return {
                toArray: () =>
                    this.find(pipeline[0].$match, {
                        sort,
                        skip: cut.$skip,
                        limit: cut.$limit,
                        projection: cut.$project,
                    }).toArray().then(answer),
            };
        }
        if (split !== undefined) {
            return { toArray: () => Promise.resolve(answer(this.rankedRows([pipeline[0], ...split.items]))) };
        }
        if (pipeline[1].$project?.word !== undefined) {
            // `everyWord`: the words of all rows.
            const lists = pipeline[1].$project.word.$concatArrays as Doc[];
            const words = this.docs.flatMap((d) => lists.flatMap((list) => evaluate(d, list) as string[]));
            return { toArray: () => Promise.resolve([...new Set(words)].map((_id) => ({ _id }))) };
        }
        if (pipeline[1].$project?.v === undefined) return this.ranked(pipeline);
        const counts = new Map<unknown, number>();
        for (const d of this.docs.filter((d) => matches(d, pipeline[0].$match))) {
            for (const value of storeValue(d, pipeline[1].$project.v) as unknown[]) {
                counts.set(value, (counts.get(value) ?? 0) + 1);
            }
        }
        this.fetched += counts.size;
        return { toArray: () => Promise.resolve([...counts].map(([_id, count]) => ({ _id, count }))) };
    }
    distinct(key: string): Promise<unknown[]> {
        return Promise.resolve([...new Set(this.docs.flatMap((d) => [valueAt(d, key)].flat()))]);
    }
}

const CFG: SearchConfig = {
    fields: [{ name: 'title', weight: 2, list: false }, { name: 'tags', weight: 1, list: true }],
    prefix: 3,
    typos: [5, 9],
    second: true,
    synonyms: [['roman', ['novel']]],
    stemming: true,
    branchFields: null,
    geo: null,
    facets: ['branch'],
};
const CONSTRAINTS: Constraint[] = [
    { name: 'branches', params: ['branches'], fields: ['branch'], filter: (p) => ({ branch: { $in: p.branches } }) },
];
const SORT: SortKey[] = [{ field: 'relevance', desc: false, kind: 'relevance' }];
const FILLER = ['Haus', 'Garten', 'Meer', 'Stadt', 'Wald', 'Fluss', 'Berg', 'Nacht', 'Sommer', 'Winter'];

const corpus = (): Doc[] => {
    const docs: Doc[] = [];
    for (let i = 0; i < 5000; i++) {
        const title = i === 1234
            ? 'Die Zauberflöte im Moor'
            : i === 4321
            ? 'Zauberflöten für Kinder'
            : `${FILLER[i % 10]} ${FILLER[(i * 7) % 10]} Nummer ${i}`;
        const row: Doc = { id: `c-${String(i).padStart(4, '0')}`, title, tags: ['roman'], branch: `B${i % 3}` };
        docs.push({ ...row, ...hiddenOf(row, [], CFG) });
    }
    return docs;
};

// The answer the old handler gave: every row loaded and scored, one full load per facet.
const wholeCollectionAnswer = (docs: Doc[], p: Doc) => {
    const rows = docs.filter((d) => matches(d, mongoFilter(CONSTRAINTS, p)));
    const facetRows = { branch: docs.filter((d) => matches(d, mongoFilter(CONSTRAINTS, p, 'branch'))) };
    return search(CFG, 'q', p, rows, facetRows, SORT, 'id', null);
};

const strip = (answer: { items: Doc[] }) => ({ ...answer, items: answer.items.map((d) => d.id) });

Deno.test('0009 search fetches only candidates, not the whole read model (catches find(filter).toArray())', async () => {
    const docs = corpus();
    for (const q of ['Zauberflöte', 'zauberflote', 'zauberf', 'Zauberflöhte', 'zauberflöte moor']) {
        for (const branches of [undefined, ['B1'], ['B0', 'B2']]) {
            const p: Doc = { q, page: 1, pageSize: 50, ...(branches ? { branches } : {}) };
            const collection = new CountingCollection(docs);
            const answer = await runSearch(collection, CFG, 'q', p, CONSTRAINTS, SORT, 'id');
            assert(collection.fetched <= 8, `${q}: fetched ${collection.fetched} of 5000 documents`);
            assertEquals(strip(answer), strip(wholeCollectionAnswer(docs, p)), q);
        }
    }
});

Deno.test('0009 search with a word nobody stored fetches nothing and answers like a full scan', async () => {
    const docs = corpus();
    const p: Doc = { q: 'quantenphysik', page: 1, pageSize: 50 };
    const collection = new CountingCollection(docs);
    const answer = await runSearch(collection, CFG, 'q', p, CONSTRAINTS, SORT, 'id');
    assertEquals(collection.fetched, 0);
    assertEquals(strip(answer), strip(wholeCollectionAnswer(docs, p)));
});

// ---- reads without words: ordered, paged and counted in the store ------------------------

const GEO_CFG: SearchConfig = { ...CFG, geo: ['lat', 'lng'], facets: ['branch', 'tags'] };
const BY_TITLE: SortKey[] = [{ field: 'title', desc: false, kind: 'text' }];
const BY_DISTANCE: SortKey[] = [{ field: 'distance', desc: false, kind: 'distance' }];

const geoCorpus = (): Doc[] =>
    corpus().map((d, i) => {
        const row = {
            ...d,
            lat: 51 + (i % 97) / 100,
            lng: 7 + (i % 89) / 100,
            tags: i % 5 === 0 ? ['roman', 'neu'] : d.tags,
        };
        return { ...row, ...hiddenOf(row, ['title'], GEO_CFG) };
    });

const fullScan = (docs: Doc[], p: Doc, sort: SortKey[]) => {
    const rows = docs.filter((d) => matches(d, mongoFilter(CONSTRAINTS, p)));
    const facetRows = Object.fromEntries(
        GEO_CFG.facets.map((f) => [f, docs.filter((d) => matches(d, mongoFilter(CONSTRAINTS, p, f)))]),
    );
    const answer = search(GEO_CFG, 'q', p, rows, facetRows, sort, 'id', null);
    // The old handler read every row without its sort copies.
    return { ...answer, items: answer.items.map(({ _sort, ...rest }) => rest) };
};

// Catches the browse that loaded and sorted every row in the process for one page of 15.
Deno.test('0009 browse without words reads one page and the facet counts, answering like a full scan', async () => {
    const docs = geoCorpus();
    for (const branches of [undefined, ['B1']]) {
        for (const page of [1, 7]) {
            const p: Doc = { page, pageSize: 15, ...(branches ? { branches } : {}) };
            const collection = new CountingCollection(docs);
            const answer = await runSearch(collection, GEO_CFG, 'q', p, CONSTRAINTS, BY_TITLE, 'id');
            assertEquals(answer, fullScan(docs, p, BY_TITLE));
            assert(collection.fetched <= 15 + 6, `fetched ${collection.fetched}`);
        }
    }
});

// Catches the nearest-first read that carried every row whole (words, texts) to compute distances.
Deno.test('0009 nearest first reads every row slim, then the page whole, answering like a full scan', async () => {
    // A row without a point comes last.
    const docs = geoCorpus().map((d, i) => (i === 17 ? { ...d, lat: null } : d));
    for (const [q, page] of [[undefined, 2], [undefined, 40], ['roman', 2]] as const) {
        const p: Doc = { near: '51.3,-12.6', page, pageSize: 10, ...(q ? { q } : {}) };
        const collection = new CountingCollection(docs);
        const answer = await runSearch(collection, GEO_CFG, 'q', p, CONSTRAINTS, BY_DISTANCE, 'id');
        assertEquals(answer, fullScan(docs, p, BY_DISTANCE));
        assert(collection.largest < 200, `${q}: a candidate row of ${collection.largest} bytes`);
        if (q === undefined) assert(collection.fetched < 50 + page * 10, `fetched ${collection.fetched} rows`);
    }
});

// Catches the refusal that came only after every row was loaded.
Deno.test('0009 a sort by distance without near is refused before the store is asked', async () => {
    const collection = new CountingCollection(geoCorpus());
    await assertRejects(() => runSearch(collection, GEO_CFG, 'q', { page: 1 }, CONSTRAINTS, BY_DISTANCE, 'id'));
    assertEquals(collection.calls, 0);
});

// Catches word candidates that carried every stored word of every field.
Deno.test('0009 word candidates carry only the stored words that earn the query something', async () => {
    const docs = geoCorpus().map((d) => ({ ...d, _words: { ...d._words, tags: [...d._words.tags, ...FILLER] } }));
    for (const q of ['roman', 'roman haus']) {
        const p: Doc = { q, page: 1, pageSize: 50 };
        const collection = new CountingCollection(docs);
        const answer = await runSearch(collection, GEO_CFG, 'q', p, CONSTRAINTS, SORT, 'id');
        assertEquals(answer, fullScan(docs, p, SORT));
        assert(collection.largest < 150, `${q}: a candidate row of ${collection.largest} bytes`);
    }
});

// ---- generated apps -----------------------------------------------------------------------

const exampleApp = async (name: string, adapter: NimbusEventSourcingDbAdapter) =>
    adapter.generate(
        createModel(await loadDirectory(new URL(`../examples/${name}/model`, import.meta.url).pathname)),
        { appName: name },
    ).files();

Deno.test('every declared read-model index is created at boot (catches indexes that are only declared)', async () => {
    for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
        const files = await exampleApp('library', adapter);
        const mongo = files.get('src/mongodb.ts')!;
        const main = files.get('src/main.ts')!;
        const collections = [...files.keys()].filter((f) => f.endsWith('.collection.ts'));
        assert(collections.length > 0);
        for (const file of collections) {
            const constant = /export const (\w+_COLLECTION)/.exec(files.get(file)!)![1];
            assertStringIncludes(mongo, `import { ${constant} } from './${file.slice(4)}';`);
            assertStringIncludes(mongo, `    ${constant},\n`);
        }
        assertStringIncludes(mongo, 'createIndexes(definition.indexes!)');
        const ensured = main.indexOf("await atBoot('readStore indexes', ensureIndexes);");
        assert(ensured >= 0, 'indexes are created under the boot rule');
        assert(ensured > main.indexOf('initMongoDB();'), 'indexes after the connection');
        assert(ensured < main.indexOf('await startWorker(heartbeat);'), 'indexes before projections');
        const searched = [...files.entries()].find(([f, t]) => f.endsWith('.collection.ts') && t.includes('_words.'));
        assert(searched !== undefined, 'the searched read model indexes its word fields');
    }
    const trials = (await exampleApp('trials', new NimbusPostgresAdapter())).get('src/mongodb.ts')!;
    assertStringIncludes(trials, '{ key: { nextDue: 1 } }');
    assertStringIncludes(trials, "{ key: { 'outbox.0': 1 }");
});

const pgFiles = () => exampleApp('library', new NimbusPostgresAdapter());

Deno.test('an append without a boundary guard is one statement that may carry others (catches a lock held across awaits)', async () => {
    const store = (await pgFiles()).get('src/eventstore/store.ts')!;
    const batch = store.slice(store.indexOf('const appendBatch = '), store.indexOf('const flushQueue = '));
    assertEquals(batch.match(/\bsql`/g)?.length, 1);
    assertStringIncludes(batch, 'SELECT eventstore_append_batch_v1(');
    assertEquals(batch.includes('begin('), false);

    const db = (await pgFiles()).get('src/eventstore/db.ts')!;
    const fn = db.slice(db.indexOf("name: 'eventstore_append_v1'"));
    const lock = fn.indexOf('pg_advisory_xact_lock(lock_key)');
    assert(lock > 0 && lock < fn.indexOf('INSERT INTO eventstore'), 'the lock is taken before an id is drawn');
    assert(fn.indexOf('INSERT INTO eventstore') < fn.indexOf("pg_notify('eventstore'"));
    const grouped = db.slice(db.indexOf("name: 'eventstore_append_batch_v1'"));
    assert(grouped.indexOf('pg_advisory_xact_lock(lock_key)') < grouped.indexOf('EXCEPTION WHEN OTHERS'));
});

Deno.test('the subscription engine has its own pool (catches subscriptions starved by writers)', async () => {
    const files = await pgFiles();
    const store = files.get('src/eventstore/store.ts')!;
    const feed = store.slice(store.indexOf('export async function* observe('), store.indexOf('/** M1 query (0007)'));
    assertEquals(/\bread\(/.test(feed), false);
    assertStringIncludes(feed, 'feeds().call(');
    assertStringIncludes(
        files.get('src/eventstore/db.ts')!,
        'feeds: new Pool(open, 3, READ_DEADLINE_MS),',
    );
});

Deno.test('the runner saves its cursor on a timer and the feed filters types in SQL (catches per-event UPDATEs)', async () => {
    const files = await pgFiles();
    const runner = files.get('src/shared/subscription.ts')!;
    assertEquals(runner.match(/cursor\.save\(/g)?.length, 1, 'one save, inside the timed save');
    assert(
        /setInterval\(\(\) => \{\s+showStandstills\(\);\s+void save\(\);\s+\}, SAVE_EVERY_MS\)/.test(runner),
        'saved on the timer',
    );
    assertStringIncludes(files.get('src/eventstore/store.ts')!, 'AND event IN ${sql([...filter.types])}');
    const wiring = files.get('src/wiring.ts')!;
    assert(/types: \['[^']+'/.test(wiring), 'every subscription names its event types');
});

Deno.test('a process-manager tick is skipped while one runs (catches a tick queued every 250 ms)', async () => {
    const engine = (await exampleApp('trials', new NimbusPostgresAdapter())).get('src/process/engine.ts')!;
    const start = engine.slice(engine.indexOf('export const startProcessManager'));
    assert(start.indexOf('if (ticking !== null') < start.indexOf('tick(def'), 'checked before queueing');
    assertStringIncludes(start, 'ticking = null;\n        });');
});

Deno.test('a policy retries an infrastructure failure, a refusal moves on (catches a dropped reaction)', async () => {
    for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
        const files = await exampleApp('library', adapter);
        const policies = [...files.entries()].filter(([f]) => f.endsWith('.policy.ts'));
        assert(policies.length > 0);
        for (const [, text] of policies) {
            const handler = text.slice(text.indexOf('} catch (error) {'));
            assert(
                handler.indexOf("if (classify(error) !== 'refusal') {") < handler.indexOf('throw error;') &&
                    handler.indexOf('throw error;') < handler.indexOf('getLogger().warn('),
                'infrastructure errors are rethrown before a refusal is logged',
            );
        }
    }
});
