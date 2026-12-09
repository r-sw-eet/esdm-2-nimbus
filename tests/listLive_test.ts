import { assertEquals } from '@std/assert';
import type { Json } from './family.ts';
import { BOTH, live, type Options, withApp } from './live.ts';
import { FULL } from './stores.ts';

// Lists and rows of a generated app on a real MongoDB.

const DIRECTORY: Options = { example: '0008-query-parameters', events: false };

const vectors = (name: string): Json =>
    JSON.parse(Deno.readTextFileSync(new URL(`./family/vectors/${name}.json`, import.meta.url)));

const LIST = `import { companiesHiddenOf } from './src/read/listing/companies/projections/companies.hidden.ts';
import { projectCompanies } from './src/read/listing/companies/projections/companies.projection.ts';
const company = (id, over = {}) => ({ id, slug: id, name: 'Firma ' + id, district: 'ML', branchCodes: [], listedOn: '2026-01-01', ...over });
const applyListed = (n, id, over) => projectCompanies(storeEvent('directory.company.listed', '/company/' + id, company(id, over), n));
const applyRenamed = (n, id, name) => projectCompanies(storeEvent('directory.company.renamed', '/company/' + id, { id, name }, n));
const fill = async (rows) => {
    const c = await coll('rm_companies');
    await c.deleteMany({});
    if (rows.length > 0) await c.insertMany(rows.map((row, i) => ({ ...row, ...companiesHiddenOf(row), _position: i + 1 })));
};
const ask = async (query, request) => {
    const { status, body } = await get('/listing/' + query + (request === '' ? '' : '?' + request));
    return status === 200 ? { ids: body.items.map((i) => i.id), total: body.total } : { status, details: body.details };
};
`;

/** The answer of a list as 0008 states it, worked out over all rows. */
const SCAN = `import { sortCopy } from './src/shared/query.ts';
const bytes = (a, b) => { const [x, y] = [a, b].map((t) => new TextEncoder().encode(t)); for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i]; return x.length - y.length; };
const scan = (rows, request, defaults) => {
    const given = new URLSearchParams(request);
    const list = (name) => given.has(name) ? given.getAll(name) : null;
    const [districts, branches, branch] = [list('districts'), list('branches'), given.get('branch')];
    const hits = rows.filter((r) => (districts === null || districts.includes(r.district)) && (branch === null || r.branchCodes.includes(branch)) &&
        (branches === null || r.branchCodes.some((c) => branches.includes(c))));
    const sort = given.get('sort') ?? defaults.sort;
    hits.sort((a, b) => (sort === 'name' ? bytes(sortCopy(a.name), sortCopy(b.name)) || bytes(a.name, b.name) : sort === '-listedOn' ? bytes(b.listedOn, a.listedOn) : 0) || bytes(a.id, b.id));
    const [page, size] = [Number(given.get('page') ?? 1), Number(given.get('pageSize') ?? defaults.pageSize)];
    return { ids: hits.slice((page - 1) * size, page * size).map((r) => r.id), total: hits.length };
};
`;

// blueprint-test: R3-7.query-refusals-name-code-query-and-parameter
live('a refused query parameter is named with its code and its query', DIRECTORY, async (app) => {
    const got = await app.ask(`
await boot();
const seen = [];
for (const request of ['page=two', 'district=ML']) {
    const { status, body } = await get('/listing/find-companies?' + request);
    seen.push({ status, error: body.error, message: typeof body.message === 'string' && body.message !== '', details: body.details });
}
return seen;`);
    const refused = (errorCode: string, parameter: string) => ({
        status: 400,
        error: 'INVALID_INPUT',
        message: true,
        details: { errorCode, query: 'find-companies', parameter },
    });
    assertEquals(got, [refused('INVALID_PARAMETER', 'page'), refused('UNKNOWN_PARAMETER', 'district')]);
});

// blueprint-test: R10-23.parameter-name-is-plain-text
live('the name of a parameter is plain text, never a path, a list or a property', DIRECTORY, async (app) => {
    const names = ['__proto__', 'constructor', 'branch[]', 'branch[$ne]', 'branch.x', '$where', ''];
    const got = await app.ask(
        `
await boot();
const seen = [];
for (const name of input) {
    const { status, body } = await get('/listing/find-companies?' + encodeURIComponent(name) + '=x');
    seen.push([status, body.details?.errorCode, body.details?.parameter]);
}
return seen;`,
        names,
    );
    assertEquals(got, names.map((name) => [400, 'UNKNOWN_PARAMETER', name]));
});

// blueprint-test: S3-rows.list-is-filtered-and-cut-in-the-store
live('a list is filtered and cut in the store', DIRECTORY, async (app) => {
    const got = await app.ask(`${SCAN}${LIST}
await boot();
const rows = Array.from({ length: 200 }, (_, i) => company('c' + String(i).padStart(3, '0'), { district: ['ML', 'SP', 'OQ'][i % 3], branchCodes: i % 40 === 7 ? ['X', 'Y'] : i % 5 === 0 ? ['Y'] : ['Z'] }));
await fill(rows);
const reads = onReads();
const seen = [];
for (const request of ['branch=X', 'branches=X&branches=Y', 'branches=X&branches=Y&districts=ML&page=2', 'page=2']) {
    reads.length = 0;
    const answer = await ask('find-companies', request);
    const left = reads.flatMap((r) => r.docs.flatMap((d) => Array.isArray(d.total) ? d.items ?? [] : [d])).length;
    seen.push([request, JSON.stringify(answer) === JSON.stringify(scan(rows, request, { sort: 'name', pageSize: 15 })), answer.total, left]);
}
return seen;`);
    assertEquals(got, [
        ['branch=X', true, 5, 5],
        ['branches=X&branches=Y', true, 45, 15],
        ['branches=X&branches=Y&districts=ML&page=2', true, 15, 0],
        ['page=2', true, 200, 15],
    ]);
});

// blueprint-test: S3-rows.list-answers-like-a-scan-for-every-combination
for (const target of BOTH) {
    Deno.test({
        name: `${target}: every combination of filter, order and page answers like a scan`,
        ignore: !FULL,
        fn: () =>
            withApp(target, DIRECTORY, async (app) => {
                const { data } = vectors('list');
                const got = await app.ask(
                    `${SCAN}${LIST}
await boot();
const given = (name, values) => ['', ...values.map((v) => name + '=' + v)];
const differ = [];
let asked = 0;
for (const [name, rows] of Object.entries(input)) {
    await fill(rows);
    const requests = [];
    for (const d of given('districts', ['ML', 'SP&districts=OQ', 'XX'])) for (const b of given('branch', ['CT-1', 'CT-3', 'nothing'])) for (const bs of given('branches', ['CT-1', 'CT-2&branches=CT-3'])) {
        for (const s of given('sort', ['name', '-listedOn'])) for (const p of given('page', [1, 2, 5])) for (const n of given('pageSize', [1, 3, 50])) {
            requests.push(['find-companies', [d, b, bs, s, p, n], { sort: 'name', pageSize: 15 }]);
        }
    }
    for (const d of given('districts', ['ML', 'SP&districts=OQ', 'XX'])) for (const n of given('pageSize', [1, 7, 5000])) requests.push(['map-companies', [d, n], { sort: '', pageSize: 5000 }]);
    for (let i = 0; i < requests.length; i += 32) {
        await Promise.all(requests.slice(i, i + 32).map(async ([query, parts, defaults]) => {
            const request = parts.filter((p) => p !== '').join('&');
            const [answer, want] = [await ask(query, request), scan(rows, request, defaults)];
            asked++;
            if (JSON.stringify(answer) !== JSON.stringify(want)) differ.push({ name, query, request, answer, want });
        }));
    }
    for (const row of rows) {
        const { body } = await get('/listing/get-company-by-slug?slug=' + encodeURIComponent(row.slug));
        if (body.total !== 1 || JSON.stringify(body.items) !== JSON.stringify([row])) differ.push({ name, slug: row.slug, body });
    }
}
return { differ: differ.slice(0, 5), asked };`,
                    data,
                );
                assertEquals(got, { differ: [], asked: 3 * (4 * 4 * 3 * 3 * 4 * 4 + 4 * 4) });
            }),
    });
}

// blueprint-test: S3-rows.page-and-total-are-one-read
live('page and total fit together while rows arrive', DIRECTORY, async (app) => {
    const got = await app.ask(`${LIST}
await boot();
await fill(Array.from({ length: 5 }, (_, i) => company('c' + i)));
let n = 5;
let inserting = false;
const rows = await coll('rm_companies');
const insert = async () => { const row = company('c' + n++); await rows.insertOne({ ...row, ...companiesHiddenOf(row), _position: n }); };
const { Collection } = await import('mongodb');
for (const op of ['find', 'aggregate']) {
    const real = Collection.prototype[op];
    Collection.prototype[op] = function (...args) {
        const cursor = real.apply(this, args);
        const toArray = cursor.toArray.bind(cursor);
        cursor.toArray = async () => { const docs = await toArray(); await insert(); return docs; };
        return cursor;
    };
}
for (const op of ['countDocuments', 'estimatedDocumentCount']) {
    const real = Collection.prototype[op];
    Collection.prototype[op] = async function (...args) { const answer = await real.apply(this, args); await insert(); return answer; };
}
const seen = [];
for (let i = 0; i < 20; i++) { const a = await ask('find-companies', 'pageSize=50'); seen.push([a.ids.length, a.total]); }
return { fit: seen.every(([items, total]) => items === total), first: seen[0][1], grew: seen.at(-1)[1] >= 24, asked: seen.length };`);
    assertEquals(got, { fit: true, first: 5, grew: true, asked: 20 });
});

// blueprint-test: S3-rows.row-without-position-takes-the-next-event
live('a row without a position takes the next event', DIRECTORY, async (app) => {
    const got = await app.ask(`${LIST}
await boot();
const rows = await coll('rm_companies');
const planted = company('c1');
await rows.insertOne({ ...planted, ...companiesHiddenOf(planted) });
await applyRenamed(4, 'c1', 'Neu');
const row = await rows.findOne({ id: 'c1' });
return [row.name, row._position, await rows.countDocuments({})];`);
    assertEquals(got, ['Neu', 4, 1]);
});

const PRODUCT = vectors('list-product');

// blueprint-test: R7-17.absent-parameter-skips-the-literal-comparison
live(
    'an absent parameter skips its comparison with a literal',
    {
        example: PRODUCT.data.models.directory.example,
        edits: PRODUCT.data.models.directory.edits,
        events: false,
    },
    async (app) => {
        const got = await app.ask(
            `${LIST}
await boot();
await fill(input);
const { status, body } = await get('/listing/filter-companies?size=medium');
return { all: (await ask('filter-companies', 'pageSize=24')).ids.length, small: (await ask('filter-companies', 'pageSize=24&size=small')).ids.sort(), refused: [status, body.details.errorCode, body.details.parameter] };`,
            PRODUCT.data.rows,
        );
        const small = PRODUCT.data.rows.filter((r: Json) => r.staff < 50).map((r: Json) => r.id).sort();
        assertEquals(got, { all: 24, small, refused: [400, 'INVALID_PARAMETER', 'size'] });
        assertEquals(small.length > 0 && small.length < 24, true);
    },
);

// blueprint-test: P1001-2.row-keeps-its-newest-position
live('an older event handled again does not set a row back', DIRECTORY, async (app) => {
    const got = await app.ask(`import { delete as remove } from './src/shared/rows.ts';
${LIST}
await boot();
const rows = await coll('rm_companies');
await applyListed(5, 'c1', { name: 'Neu' });
const row = () => rows.findOne({ id: 'c1' });
const before = JSON.stringify(await row());
const seen = [];
await applyListed(3, 'c1', { name: 'Alt' });
seen.push(JSON.stringify(await row()) === before);
await applyRenamed(3, 'c1', 'Alt');
seen.push(JSON.stringify(await row()) === before);
await remove(rows, { id: 'c1' }, 3, await coll('rm_companies_deleted'));
seen.push(JSON.stringify(await row()) === before);
return [...seen, (await row())._position, (await row()).name, await rows.countDocuments({})];`);
    assertEquals(got, [true, true, true, 5, 'Neu', 1]);
});

const USERS: Options = { example: '0007-dynamic-consistency-boundary', events: false };
const USER = `import { projectUsers } from './src/read/identity/users/projections/users.projection.ts';
const registered = (n, email) => projectUsers(storeEvent('accounts.user.registered', '/user/u1', { id: 'u1', email, name: 'Uwe' }, n));
const removed = (n) => projectUsers(storeEvent('accounts.user.removed', '/user/u1', { id: 'u1', email: 'one@x' }, n));
const inStore = async () => {
    const all = [];
    for (const { name } of await (await db()).listCollections().toArray()) all.push(...await (await coll(name)).find({}).toArray());
    return all;
};
const row = async () => (await (await coll('rm_users')).findOne({ id: 'u1' }))?.email ?? null;
`;

// blueprint-test: R7-6.deleted-row-stays-deleted
live('a deleted row stays deleted when its insert is handled again', USERS, async (app) => {
    const got = await app.ask(`${USER}
await boot();
await registered(1, 'one@x');
const first = await row();
await removed(2);
const seen = [first, await row()];
await registered(1, 'one@x');
seen.push(await row());
await removed(2);
seen.push(await row());
const kept = await inStore();
const at = kept.filter((d) => d._id === 'u1').map((d) => Math.abs(Date.now() - Date.parse(d.at)) < 60_000);
return { seen, kept: kept.map(({ at: _at, ...rest }) => rest), at, email: JSON.stringify(kept).includes('one@x') };`);
    assertEquals(got, {
        seen: ['one@x', null, null, null],
        kept: [{ _id: 'u1', position: 2 }],
        at: [true],
        email: false,
    });
});

// blueprint-test: R7-6.newer-insert-writes-again
live('a newer insert writes a deleted row again', USERS, async (app) => {
    const got = await app.ask(`${USER}
await boot();
await registered(1, 'one@x');
await removed(2);
await registered(1, 'one@x');
await removed(2);
await registered(3, 'three@x');
const seen = [await row()];
await registered(1, 'one@x');
return [...seen, await row()];`);
    assertEquals(got, ['three@x', 'three@x']);
});

// blueprint-test: R7-6.racing-delete-wins
live('a delete handled while an older insert is written wins', USERS, async (app) => {
    const got = await app.ask(`${USER}
await boot();
const seen = [];
for (const at of ['replaceOne', 'updateOne']) {
    for (const name of ['rm_users', 'rm_users_deleted']) await (await coll(name)).deleteMany({});
    let raced = false;
    const heal = onMongo(async ({ op, collection }) => {
        if (raced || op !== at || collection !== 'rm_users') return;
        raced = true;
        await removed(2);
    });
    await registered(1, 'one@x');
    heal();
    seen.push([raced, await row()]);
}
return seen;`);
    assertEquals(got, [[true, null], [true, null]]);
});

// blueprint-test: R8-10.redelivered-insert-removes-a-leftover-row
live('a redelivered insert removes the row a crash left behind', USERS, async (app) => {
    const got = await app.ask(`${USER}
await boot();
await removed(2);
// A worker ended between its write of the insert and its second look at the deletes.
await (await coll('rm_users')).insertOne({ id: 'u1', email: 'one@x', name: 'Uwe', revision: '1', _position: 1 });
await registered(1, 'one@x');
return await row();`);
    assertEquals(got, null);
});

// blueprint-test: R8-10.old-deletes-are-forgotten
live('the worker forgets deletes older than a day and below the cursor', { ...USERS, events: true }, async (app) => {
    await app.ask(`await boot();
for (let n = 1; n <= 8; n++) await append('accounts.user.registered', '/user/w' + n, { id: 'w' + n, email: n + '@x', name: 'W' });
await started();
const done = Number((await events()).at(-3).id);
await (await coll('subscriptions')).updateOne({ _id: 'users_1' }, { $set: { position: done } });
const day = 86_400_000;
const at = (ago) => new Date(Date.now() - ago).toISOString();
await (await coll('rm_users_deleted')).insertMany([
    { _id: 'old', position: done - 1, at: at(day + 60_000) },
    { _id: 'young', position: done - 1, at: at(day - 600_000) },
    { _id: 'ahead', position: done + 100, at: at(day + 60_000) },
]);
return 0;`);
    const worker = app.start('worker');
    try {
        const got = await app.ask(`(await import('./src/mongodb.ts')).initMongoDB();
const left = async () => (await (await coll('rm_users_deleted')).find({}, { sort: { _id: 1 } }).toArray()).map((d) => d._id);
await until(async () => !(await left()).includes('old'));
await wait(300);
return await left();`);
        assertEquals(got, ['ahead', 'young'], worker.output());
    } finally {
        await worker.stop();
    }
});

// blueprint-test: R7-7.older-rows-are-upgraded-at-boot
live(
    'rows of an older release are upgraded at the first boot only',
    { example: '0009-search-index', events: false },
    async (app) => {
        const PRELUDE = `
const NAMES = ['rm_companies', 'rm_companies_tuned'];
const state = async () => {
    const all = {};
    for (const name of NAMES) {
        const c = await coll(name);
        all[name] = { rows: await c.find({}, { sort: { id: 1 } }).toArray(), indexes: (await c.indexes()).map((i) => JSON.stringify([i.key, i.unique ?? false])).sort(),
            words: (await (await coll(name + '_vocabulary')).find({ _id: { $type: 'string' } }).toArray()).map((d) => d._id).sort() };
    }
    all.answers = [];
    for (const r of ['find-companies?q=hammerwerk', 'find-companies?q=glasblaser', 'find-companies?q=ziegelei', 'find-companies?sort=name', 'find-companies-tuned?q=ziegeleien']) {
        all.answers.push((await get('/listing/' + r)).body);
    }
    return JSON.parse(JSON.stringify(all));
};
`;
        const before = await app.ask(
            `import { projectCompanies } from './src/read/listing/companies/projections/companies.projection.ts';
import { projectCompaniesTuned } from './src/read/listing/companies-tuned/projections/companiesTuned.projection.ts';
${PRELUDE}
await boot();
for (const [i, name] of ['Ziegelei', 'Hammerwerk', 'Glasbläser'].entries()) {
    const id = 'c' + i;
    const event = storeEvent('directory.company.listed', '/company/' + id, { id, slug: id, name, city: 'Olda', district: 'ML', branchCodes: ['25'],
        branchTitles: ['Lager'], description: 'Lohn', lat: 51, lng: 7, listedOn: '2026-01-01' }, i + 1);
    await projectCompanies(event);
    await projectCompaniesTuned(event);
}
const now = await state();
for (const name of NAMES) {
    const c = await coll(name);
    const hidden = [...new Set((await c.find({}).toArray()).flatMap(Object.keys))].filter((f) => f.startsWith('_') && f !== '_id' && f !== '_position');
    if (hidden.length < 3) throw new Error('no hidden fields: ' + hidden);
    await c.updateMany({}, { $unset: Object.fromEntries(hidden.map((f) => [f, ''])) });
    await c.dropIndexes();
    await (await coll(name + '_vocabulary')).drop();
}
await (await coll('derived_fields')).drop();
return now;`,
        );
        const first = await app.ask(`${PRELUDE}
await boot();
return await state();`);
        assertEquals(first, before);
        assertEquals(before.answers.map((a: Json) => a.items.length), [1, 1, 1, 3, 1]);
        const second = await app.ask(`${PRELUDE}
const { initMongoDB } = await import('./src/mongodb.ts');
initMongoDB();
const { Collection } = await import('mongodb');
const writes = [];
for (const op of ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'bulkWrite', 'findOneAndUpdate']) {
    const real = Collection.prototype[op];
    Collection.prototype[op] = function (...args) { if (NAMES.some((n) => this.collectionName.startsWith(n))) writes.push(op + ' ' + this.collectionName); return real.apply(this, args); };
}
await boot();
return { writes, state: await state() };`);
        assertEquals(second, { writes: [], state: before });
    },
);

// blueprint-test: R8-13.deep-near-page-answers
live('a deep page of the nearest rows answers', { example: '0009-search-index', events: false }, async (app) => {
    const got = await app.ask(`
await boot();
const rows = await coll('rm_companies');
const count = 210_000;
const name = 'x'.repeat(40);
for (let from = 0; from < count; from += 30_000) {
    await rows.insertMany(Array.from({ length: 30_000 }, (_, i) => ({ id: 'c' + name + String(from + i).padStart(6, '0'), name, lat: 51 + (from + i) / 1_000_000, lng: 7, city: 'Olda', district: 'ML', branchCodes: [], branchTitles: [], _position: 1 })));
}
const ask = async (page) => { const { status, body } = await get('/listing/find-companies?near=51,7&sort=distance&pageSize=50&page=' + page); return [status, body.total, body.items?.map((r) => Number(r.id.slice(41)))]; };
return [await ask(1), await ask(4000)];`);
    const ids = (first: number) => Array.from({ length: 50 }, (_, i) => first + i);
    assertEquals(got, [[200, 210_000, ids(0)], [200, 210_000, ids(199_950)]]);
});
