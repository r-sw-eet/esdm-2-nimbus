import { assert, assertEquals } from '@std/assert';
import { freePort, live, type Options } from './live.ts';

// The rows of an older release: how the worker gives them the derived fields of this one, and what the api does meanwhile.

const SEARCH: Options = { example: '0009-search-index', events: false };
const ROWS = 1_250;

const PRELUDE = `
const { DERIVED_FIELDS } = await import('./src/names.ts');
const marks = () => coll('derived_fields');
const mark = async (name = 'rm_companies') => await (await marks()).findOne({ _id: name });
/** Rows as an older release left them: the columns, a position, and none of the derived fields. */
const older = (count, from = 0) => Array.from({ length: count }, (_, i) => {
    const id = 'c' + String(from + i).padStart(6, '0');
    return { revision: '1', id, slug: id, name: 'Ziegelei ' + id, city: 'Olda', district: 'ML', branchCodes: ['25'], branchTitles: ['Lager'],
        description: 'Lohn', lat: 51, lng: 7, listedOn: '2026-01-01', _position: 1 };
});
const lacking = async () => await (await coll('rm_companies')).countDocuments({ '_sort.name': { $exists: false } });
const rowReads = (reads) => reads.filter((r) => /^rm_companies(_tuned)?$/.test(r.collection) && r.op.startsWith('find')).reduce((n, r) => n + r.docs.length, 0);
`;

// blueprint-test: R8-2.matching-mark-reads-no-rows
live('a start whose mark matches reads no row', SEARCH, async (app) => {
    const got = await app.ask(
        `${PRELUDE}
await boot('api');
await (await coll('rm_companies')).insertMany(older(input));
const { upgradeReadModels } = await import('./src/mongodb.ts');
const reads = onReads();
await upgradeReadModels();
const first = rowReads(reads);
const left = await lacking();
reads.length = 0;
await upgradeReadModels();
return { first, left, second: rowReads(reads), definition: (await mark()).definition === DERIVED_FIELDS.rm_companies, open: 'upgrading' in (await mark()) };`,
        ROWS,
    );
    assertEquals(got, { first: ROWS, left: 0, second: 0, definition: true, open: false });
});

// blueprint-test: R8-2.interrupted-upgrade-goes-on
live('an upgrade that broke off goes on where it stopped', SEARCH, async (app) => {
    const got = await app.ask(
        `${PRELUDE}
await boot('api');
await (await coll('rm_companies')).insertMany(older(input));
const { upgradeReadModels } = await import('./src/mongodb.ts');
let writes = 0;
const heal = onMongo(({ op, collection }) => { if (op === 'bulkWrite' && collection === 'rm_companies' && ++writes === 3) throw lostReadStore(); });
const broke = await upgradeReadModels().then(() => false, () => true);
heal();
const left = await lacking();
const open = (await mark()).definition === undefined;
const reads = onReads();
await upgradeReadModels();
return { broke, left, open, again: rowReads(reads), end: await lacking(), logs: logged('info', 'rm_companies').length > 1 };`,
        ROWS,
    );
    assertEquals(got, { broke: true, left: 250, open: true, again: 250, end: 0, logs: true });
});

// blueprint-test: R8-2.other-definition-is-upgraded
live('rows of another definition are upgraded from the first one on', SEARCH, async (app) => {
    const got = await app.ask(`${PRELUDE}
await boot('api');
const rows = await coll('rm_companies');
await rows.insertMany(older(3).map((r) => ({ ...r, _sort: { name: 'other' }, _words: { name: ['other'], branchTitles: [], city: [], description: [] }, _second: {} })));
const after = (await rows.findOne({ id: 'c000002' }))._id;
await (await marks()).insertOne({ _id: 'rm_companies', definition: 'older', upgrading: { definition: 'another', after } });
const { upgradeReadModels } = await import('./src/mongodb.ts');
await upgradeReadModels();
const stale = await rows.countDocuments({ '_sort.name': 'other' });
const { body } = await get('/listing/find-companies?q=ziegelei');
return { stale, found: body.items?.length, definition: (await mark()).definition === DERIVED_FIELDS.rm_companies };`);
    assertEquals(got, { stale: 0, found: 3, definition: true });
});

// blueprint-test: R8-2.row-written-meanwhile-is-kept
live('a row that a projection writes during the upgrade is kept', SEARCH, async (app) => {
    const got = await app.ask(`${PRELUDE}
import { projectCompanies } from './src/read/listing/companies/projections/companies.projection.ts';
await boot('api');
const rows = await coll('rm_companies');
await rows.insertMany(older(3));
const [old] = older(1);
const { revision: _r, _position: _p, ...data } = old;
const { upgradeReadModels } = await import('./src/mongodb.ts');
let done = false;
onMongo(async ({ op, collection }) => {
    if (done || op !== 'bulkWrite' || collection !== 'rm_companies') return;
    done = true;
    await projectCompanies(storeEvent('directory.company.listed', '/company/' + data.id, { ...data, name: 'Hammerwerk' }, 9));
});
await upgradeReadModels();
const row = await rows.findOne({ id: data.id });
return { done, name: row.name, position: row._position, words: row._words.name, sort: row._sort.name.includes('hammerwerk'), left: await lacking() };`);
    assertEquals(got, { done: true, name: 'Hammerwerk', position: 9, words: ['hammerwerk'], sort: true, left: 0 });
});

// blueprint-test: R8-2.two-workers-upgrade-at-once
live('two workers may upgrade the same rows at once', SEARCH, async (app) => {
    await app.ask(
        `${PRELUDE}
await boot('api');
await (await coll('rm_companies')).insertMany(older(input));
return 0;`,
        ROWS,
    );
    const one = () =>
        app.ask(`${PRELUDE}
await boot();
return { left: await lacking(), definition: (await mark()).definition === DERIVED_FIELDS.rm_companies, open: 'upgrading' in (await mark()) };`);
    assertEquals(await Promise.all([one(), one()]), Array(2).fill({ left: 0, definition: true, open: false }));
});

// blueprint-test: R12-2.upgrade-of-large-rows-ends
live('an upgrade ends although the derived fields of one batch are above 16 MB', SEARCH, async (app) => {
    const got = await app.ask(`${PRELUDE}
await boot('api');
const rows = await coll('rm_companies');
const large = Array.from({ length: 25_000 }, (_, i) => 'lagerplatz' + String(i).padStart(5, '0')).join(' ');
await rows.insertMany(older(60).map((row, i) => ({ ...row, description: large.slice(0, 399_980) + ' kennwort' + i })));
const { upgradeReadModels } = await import('./src/mongodb.ts');
const reads = onReads();
let readBeforeWrite = null;
onMongo(({ op, collection }) => { if (op === 'bulkWrite' && collection === 'rm_companies') readBeforeWrite ??= rowReads(reads); });
await upgradeReadModels();
const [{ bytes }] = await rows.aggregate([{ $group: { _id: null, bytes: { $sum: { $bsonSize: '$_words' } } } }]).toArray();
const { status, body } = await get('/listing/find-companies?q=kennwort59');
return { inParts: readBeforeWrite > 0 && readBeforeWrite < 60, large: bytes > 16 * 1024 * 1024, left: await rows.countDocuments({ $or: [{ _words: { $exists: false } }, { '_sort.name': { $exists: false } }] }),
    definition: (await mark()).definition === DERIVED_FIELDS.rm_companies, open: 'upgrading' in (await mark()), status, first: body.items?.[0]?.id };`);
    assertEquals(got, {
        inParts: true,
        large: true,
        left: 0,
        definition: true,
        open: false,
        status: 200,
        first: 'c000059',
    });
});

// blueprint-test: R8-2.api-waits-for-the-mark
live('the api answers STARTING until the worker has upgraded the rows', SEARCH, async (app) => {
    const port = freePort();
    const api = app.start('api', { HTTP_PORT: String(port) });
    const ask = async (path: string, init?: RequestInit) => {
        for (let i = 0; i < 600; i++) {
            const response = await fetch(`http://127.0.0.1:${port}${path}`, init).catch(() => null);
            if (response !== null) {
                const text = await response.text();
                return [response.status, text.startsWith('{') ? JSON.parse(text).details?.errorCode ?? null : text];
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return ['no answer', api.output()];
    };
    const POST = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
    const PATHS: [string, RequestInit?][] = [
        ['/health'],
        ['/listing/find-companies?q=x'],
        ['/listing/no-such-query'],
        ['/directory/list-company', POST],
        ['/_dev/catalog'],
    ];
    try {
        const before = [];
        for (const [path, init] of PATHS) before.push(await ask(path, init));
        assertEquals(before, [[200, null], ...Array(4).fill([503, 'STARTING'])]);
        await app.ask('await boot();\nawait started();\nreturn 0;');
        const after = [];
        for (const [path, init] of PATHS) after.push((await ask(path, init))[0]);
        assertEquals(after.slice(0, 2), [200, 200]);
        assert(!after.includes(503), String(after));
    } finally {
        await api.stop();
    }
});
