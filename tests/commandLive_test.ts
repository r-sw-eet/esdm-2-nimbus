import { assert, assertEquals, assertMatch } from '@std/assert';
import { live, type Options, STORE_CALLS } from './live.ts';

// The command routes of a generated app: ids, bodies, correlation, races and telemetry, on real stores.

const EXTERNAL: Options = { example: 'external-systems' };
const ORDERS: Options = { example: 'orders' };
const DIRECTORY: Options = { example: 'directory' };
const LIBRARY: Options = { example: 'library' };

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const LIST = `
await boot();
await started();
const list = async (body, headers) => {
    const { status, body: b } = await post('/listing/list-company', body, headers);
    return { status, error: b.error, code: b.details?.errorCode, id: b.id, message: b.message, issues: b.details?.issues?.map((i) => i.path) };
};
const firm = { name: 'Firma', email: 'firma@example.org' };
`;

// blueprint-test: R3-1.unsafe-create-id-never-reaches-the-store
live(
    'an unsafe id on a create is refused before the store is asked',
    { ...EXTERNAL, files: STORE_CALLS },
    async (app) => {
        const got = await app.ask(`${LIST}
let calls = 0;
onStore({ append: () => calls++, load: () => calls++ });
const seen = [];
for (const id of ['a.1', 'a~1', '..', 'a:1']) { const { status, code } = await list({ id, ...firm }); seen.push([status, code, calls]); }
const { status, id } = await list({ id: 'A-b_9', ...firm });
return { seen, good: [status, id, calls > 0] };`);
        assertEquals(got, { seen: Array(4).fill([400, 'INVALID_ID', 0]), good: [200, 'A-b_9', true] });
    },
);

// blueprint-test: R3-1.unsafe-mutate-id-is-an-unknown-subject
live('an unsafe id on a mutate is an unknown subject', ORDERS, async (app) => {
    const got = await app.ask(`
await boot();
await started();
const { status, body } = await post('/orders/pay-order', { id: 'a.1', paidAmount: 5 });
return [status, body.details.errorCode, (await events()).length];`);
    assertEquals(got, [409, 'ILLEGAL_TRANSITION', 0]);
});

// blueprint-test: R4-2.wrong-typed-id-on-a-create-is-invalid-id
live('an id that is no text is INVALID_ID on a create', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const seen = [];
for (const id of [7, true, { x: 1 }, null]) { const { status, code } = await list({ id, name: 'Firma', email: 'f@example.org' }); seen.push([status, code]); }
return { seen, stored: (await events()).length };`);
    assertEquals(got, { seen: Array(4).fill([400, 'INVALID_ID']), stored: 0 });
});

// blueprint-test: R4-2.absent-required-id-names-its-field
live('an absent id that the model requires names its field', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const { status, code, issues } = await list(firm);
return { status, code, named: issues.some((p) => JSON.stringify(p) === '["data","id"]'), stored: (await events()).length };`);
    assertEquals(got, { status: 400, code: 'INVALID_INPUT', named: true, stored: 0 });
});

// blueprint-test: R4-2.absent-optional-id-is-minted
live('an absent id that the model leaves open is minted, a null is refused', {
    ...EXTERNAL,
    edits: [{
        file: 'model/storefront.esdm.yaml',
        from: 'required: [id, name, email]\npublishes: [listed]',
        to: 'required: [name, email]\npublishes: [listed]',
    }],
}, async (app) => {
    const got = await app.ask(`${LIST}
const minted = await list(firm);
const refused = await list({ ...firm, id: null });
return { status: minted.status, id: minted.id, refused: [refused.status, refused.code] };`);
    assertMatch(got.id, UUID_V7);
    assertEquals([got.status, got.refused], [200, [400, 'INVALID_ID']]);
});

// blueprint-test: R4-2.wrong-typed-id-on-a-mutate-is-an-unknown-subject
live('an id that is no text is an unknown subject on a mutate', ORDERS, async (app) => {
    const got = await app.ask(`
await boot();
await started();
const seen = [];
for (const id of [7, null, undefined, 'gone-1']) {
    const { status, body } = await post('/orders/pay-order', { id, paidAmount: 5 });
    seen.push([status, body.details.errorCode]);
}
return seen;`);
    const unknown = [409, 'ILLEGAL_TRANSITION'];
    assertEquals(got, [unknown, unknown, [400, 'INVALID_INPUT'], unknown]);
});

// blueprint-test: R4-3.invalid-id-message-names-the-alphabet
live('the INVALID_ID message names the alphabet', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const { status, message } = await list({ id: 'a.1', ...firm });
return { status, message };`);
    assertEquals(got, {
        status: 400,
        message: 'The id may only hold ASCII letters, digits, underscore and hyphen',
    });
});

// blueprint-test: R4-5.empty-or-non-json-body-is-invalid-body
live('an empty or broken body is INVALID_BODY', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const seen = [];
for (const body of ['', 'firm(']) { const { status, error, code, issues } = await list(body); seen.push([status, error, code, issues === undefined]); }
return { seen, stored: (await events()).length };`);
    assertEquals(got, { seen: Array(2).fill([400, 'INVALID_INPUT', 'INVALID_BODY', true]), stored: 0 });
});

// blueprint-test: R7-4.nul-in-a-text-is-refused-before-the-store
live('a text with U+0000 is a 400 wherever it stands in the body', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const seen = [];
for (const extra of [{ name: 'a\\u0000b' }, { branchCodes: ['x', 'a\\u0000b'] }]) {
    const { status, error, code } = await list({ id: 'n1', ...firm, ...extra });
    seen.push([status, error, code]);
}
return { seen, stored: (await events()).length };`);
    assertEquals(got, { seen: Array(2).fill([400, 'INVALID_INPUT', 'INVALID_INPUT']), stored: 0 });
});

// blueprint-test: R8-8.deep-body-is-invalid-input
live('a body nested too deep is INVALID_INPUT', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const nested = (levels, field = 'extra') => '{"id":"d-' + levels + '","name":"n","email":"e@x","' + field + '":' + '['.repeat(levels - 1) + ']'.repeat(levels - 1) + '}';
const seen = [];
for (const body of [nested(100), nested(101), nested(50_000), nested(50_000, 'id'), '['.repeat(50_000) + ']'.repeat(50_000)]) {
    const { status, code } = await list(body);
    seen.push([status < 300, code ?? null]);
}
return { seen, stored: (await events()).length };`);
    assertEquals(got, { seen: [[true, null], ...Array(4).fill([false, 'INVALID_INPUT'])], stored: 1 });
});

// blueprint-test: R4-5.field-issues-name-their-path
live('each missing or mistyped field is named by its path', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const seen = [];
for (const body of [{ id: 'm-1', email: 'f@example.org' }, {}, { id: 'w-1', name: 7, email: 'f@example.org' }]) {
    const { status, error, code, issues } = await list(body);
    seen.push([status, error, code, issues]);
}
return { seen, stored: (await events()).length };`);
    const refused = (...fields: string[]) => [400, 'INVALID_INPUT', 'INVALID_INPUT', fields.map((f) => ['data', f])];
    assertEquals(got, { seen: [refused('name'), refused('id', 'name', 'email'), refused('name')], stored: 0 });
});

// blueprint-test: R4-6.correlation-header-order
live('the correlation id comes from the first of three headers, or is a new ULID', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const all = { 'x-correlation-id': 'a', 'x-request-id': 'b', 'request-id': 'c' };
const { 'x-correlation-id': _a, ...two } = all;
const seen = [];
for (const headers of [all, two, { 'request-id': 'c' }, {}]) {
    seen.push((await post('/listing/list-company', {}, headers)).headers.get('x-correlation-id'));
}
return seen;`);
    assertEquals(got.slice(0, 3), ['a', 'b', 'c']);
    assertMatch(got[3], /^[0-9A-HJKMNP-TV-Z]{26}$/);
});

// blueprint-test: R4-6.http-command-events-keep-the-correlation
live('the event of a command has the correlation id of the request', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const { status } = await list({ id: 'c1', ...firm }, { 'x-correlation-id': 'corr-1' });
return [status, (await events()).map((e) => e.correlation)];`);
    assertEquals(got, [200, ['corr-1']]);
});

// blueprint-test: R4-6.webhook-command-carries-the-request-correlation
live('the event of a webhook call has the correlation id of the request', {
    ...EXTERNAL,
    env: { PSP_WEBHOOK_SECRET: 'it-secret' },
}, async (app) => {
    const got = await app.ask(`import { createHmac } from 'node:crypto';
await boot();
await started();
const body = JSON.stringify({ paymentId: 'p1', amount: 5 });
const signature = createHmac('sha256', 'it-secret').update(body).digest('hex');
const { status } = await post('/hooks/psp/payment-settled', body, { 'x-signature': signature, 'x-correlation-id': 'hook-1' });
const stored = await events();
return { status, last: stored.at(-1)?.correlation, type: stored.at(-1)?.type };`);
    assertEquals([got.status, got.last], [200, 'hook-1'], JSON.stringify(got));
});

// blueprint-test: R3-8.minted-ids-are-uuidv7
live('minted ids are UUIDv7 and sort by time', DIRECTORY, async (app) => {
    const got = await app.ask(`
await boot();
await started();
const ids = [];
for (const slug of ['a', 'b']) {
    ids.push((await post('/listing/list-company', { slug, name: 'Firma', district: 'ML', branchCodes: [], listedOn: '2026-01-01' })).body.id);
    await wait(6);
}
return ids;`);
    for (const id of got) assertMatch(id, UUID_V7);
    assert(got[0] < got[1], `${got[0]} does not sort before ${got[1]}`);
});

const TRACED = `
await boot();
await started();
const company = (slug, name = 'Firma') => ({ slug, name, district: 'ML', branchCodes: [], listedOn: '2026-01-01' });
`;

const SIX = `${TRACED}
const answers = [];
for (const body of [company('a'), company('b'), company('c', 7), 'not json']) answers.push((await post('/listing/list-company', body)).status);
for (const query of ['page=two', 'district=ML']) answers.push((await get('/listing/find-companies?' + query)).status);
`;

const storeOf = (target: string) => target === 'nimbus-esdb' ? 'eventsourcingdb' : 'postgresql';
const COMMAND = 'directory.company.list-company';
const QUERY = 'directory.listing.find-companies';

// blueprint-test: R3-5.spans-are-the-contract
live('the spans are those of the contract', DIRECTORY, async (app) => {
    const got = await app.ask(`${SIX}
return { answers, spans: spans() };`);
    const store = storeOf(app.target);
    assertEquals(got.answers, [200, 200, 400, 400, 400, 400]);
    type Span = { name: string; kind: string; error: boolean; attributes: Record<string, unknown> };
    const named = (name: string): Span[] => got.spans.filter((s: Span) => s.name === name);
    assertEquals(
        [...new Set(got.spans.map((s: Span) => s.name))].sort(),
        ['HTTP GET /listing/find-companies', 'HTTP POST /listing/list-company', `${store}.writeEvents`, 'router.route']
            .sort(),
    );
    const posts = named('HTTP POST /listing/list-company');
    assertEquals(posts.map((s) => [s.kind, s.error, s.attributes['http.status_code']]), [
        ['SERVER', false, 200],
        ['SERVER', false, 200],
        ['SERVER', true, 400],
        ['SERVER', true, 400],
    ]);
    for (const { attributes } of posts) {
        assertEquals([attributes['http.method'], attributes['url.path']], ['POST', '/listing/list-company']);
        assertEquals([typeof attributes['http.target'], typeof attributes.correlation_id], ['string', 'string']);
    }
    const routed = named('router.route');
    assertEquals(
        routed.map(({ kind, error, attributes: a }) => [
            kind,
            error,
            a['messaging.router_name'],
            a['messaging.destination'],
            a['messaging.system'],
            a['messaging.operation'],
            typeof a.correlation_id,
        ]),
        [
            ...[false, false, true].map((
                e,
            ) => ['INTERNAL', e, 'commandRouter', COMMAND, 'nimbusRouter', 'route', 'string']),
            ...[true, true].map((e) => ['INTERNAL', e, 'queryRouter', QUERY, 'nimbusRouter', 'route', 'string']),
        ],
    );
    assertEquals(
        named(`${store}.writeEvents`).map((
            s,
        ) => [s.kind, s.error, s.attributes['db.system'], s.attributes['db.operation']]),
        Array(2).fill(['CLIENT', false, store, 'writeEvents']),
    );
});

// blueprint-test: R3-5.metrics-are-the-contract
live('the metrics are those of the contract', DIRECTORY, async (app) => {
    const got = await app.ask(`${SIX}
return await measured();`);
    const store = storeOf(app.target);
    type Metric = { name: string; unit: string; points: { labels: Record<string, string>; value: number }[] };
    const byName = new Map((got as Metric[]).map((m) => [m.name, m]));
    const routed = (router_name: string, message_type: string, status: string, value: number) => ({
        labels: { router_name, message_type, status },
        value,
    });
    assertEquals(
        [...byName.keys()].sort(),
        [
            `${store}_event_size_bytes`,
            `${store}_operation_duration_seconds`,
            `${store}_operation_total`,
            'router_messages_routed_total',
            'router_routing_duration_seconds',
        ].sort(),
    );
    assertEquals(byName.get('router_messages_routed_total')!.points, [
        routed('commandRouter', COMMAND, 'error', 1),
        routed('commandRouter', COMMAND, 'success', 2),
        routed('queryRouter', QUERY, 'error', 2),
    ]);
    const duration = byName.get('router_routing_duration_seconds')!;
    assertEquals([duration.unit, duration.points.map((p) => Object.keys(p.labels).sort())], [
        's',
        Array(2).fill(['message_type', 'router_name']),
    ]);
    assertEquals(byName.get(`${store}_operation_total`)!.points, [
        { labels: { operation: 'writeEvents', status: 'success' }, value: 2 },
    ]);
    const writes = byName.get(`${store}_operation_duration_seconds`)!;
    assertEquals([writes.unit, writes.points.map((p) => p.labels)], ['s', [{ operation: 'writeEvents' }]]);
    const size = byName.get(`${store}_event_size_bytes`)!;
    assertEquals([size.unit, size.points], ['By', [{ labels: {}, value: 2 }]]);
});

// blueprint-test: R3-5.failed-append-is-an-error-span
live('an append that fails its precondition is an error span and count', EXTERNAL, async (app) => {
    const got = await app.ask(`${LIST}
const first = await list({ id: 'd1', ...firm });
const second = await list({ id: 'd1', ...firm });
const store = storeName;
return { answers: [first.status, second.status, second.code], spans: spans(store + '.writeEvents').map((s) => s.error),
    total: (await measured()).find((m) => m.name === store + '_operation_total').points };`);
    assertEquals(got, {
        answers: [200, 409, 'SUBJECT_NOT_PRISTINE'],
        spans: [false, true],
        total: [
            { labels: { operation: 'writeEvents', status: 'error' }, value: 1 },
            { labels: { operation: 'writeEvents', status: 'success' }, value: 1 },
        ],
    });
});

const ROUTED = `(await measured()).find((m) => m.name === 'router_messages_routed_total')?.points ?? []`;

// blueprint-test: R3-6.refused-field-is-a-router-error
live('a refused field is an error of the router', DIRECTORY, async (app) => {
    const got = await app.ask(`${TRACED}
const { status, body } = await post('/listing/list-company', company('a', 7));
return { status, error: body.error, spans: spans('router.route').map((s) => s.error), routed: ${ROUTED} };`);
    assertEquals(got, {
        status: 400,
        error: 'INVALID_INPUT',
        spans: [true],
        routed: [{ labels: { router_name: 'commandRouter', message_type: COMMAND, status: 'error' }, value: 1 }],
    });
});

// blueprint-test: R3-6.not-json-never-reaches-the-router
live('a body that is not JSON never reaches the router', DIRECTORY, async (app) => {
    const got = await app.ask(`${TRACED}
const { status, body } = await post('/listing/list-company', 'not json');
return { status, code: body.details.errorCode, spans: spans().map((s) => [s.name, s.error]), routed: ${ROUTED} };`);
    assertEquals(got, {
        status: 400,
        code: 'INVALID_BODY',
        spans: [['HTTP POST /listing/list-company', true]],
        routed: [],
    });
});

// blueprint-test: P1002-5.appends-carry-their-precondition
live('an append on an old version or a taken subject stores nothing', LIBRARY, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
const added = 'library.copy.copy-added';
await append(added, '/copy/c1', { id: 'c1', titleId: 't1' });
let read;
for await (const e of store.load('/copy/c1')) read = e;
await append('library.copy.copy-withdrawn', '/copy/c1', { id: 'c1' });
const onVersion = pg ? store.isSubjectOnPlayhead('/copy/c1', 1) : store.isSubjectOnEventId('/copy/c1', read.id);
const tries = [
    ['/copy/c1', [onVersion]],
    ['/copy/c1', [store.isSubjectPristine('/copy/c1')]],
    ['/copy/c2', [store.isSubjectPristine('/copy/c2'), store.isSubjectPopulated('/copy/c2')]],
];
const seen = [];
for (const [subject, preconditions] of tries) {
    const error = await append(added, subject, {}, {}, preconditions).then(() => null, (e) => e);
    seen.push({ race: pg ? error?.statusCode === 409 : error?.kind === 'conflict', text: String(error?.message) });
}
return { seen, stored: (await events()).length };`);
    const broken = app.target === 'nimbus-esdb'
        ? [/isSubjectOnEventId/, /isSubjectPristine/, /isSubjectPopulated/]
        : [/c1 moved on since it was read/, /c1 already has events/, /c2 has no events/];
    assertEquals(got.stored, 2);
    got.seen.forEach((s: { race: boolean; text: string }, i: number) => {
        assertEquals(s.race, true, s.text);
        assertMatch(s.text, broken[i]);
    });
});

// blueprint-test: P1002-5.lost-race-decides-again
live('a command that lost its race is decided again', { ...ORDERS, files: STORE_CALLS }, async (app) => {
    const got = await app.ask(
        `
await boot();
await started();
const id = (await post('/orders/place-order', input.place)).body.id;
const paid = (await post('/orders/pay-order', { id, paidAmount: input.place.amount ?? 5 })).status;
let rival = true;
onStore({ append: async () => { if (rival) { rival = false; await append('orders.order.order-shipped', '/order/' + id, { id }); } } });
const { status, body } = await post('/orders/ship-order', { id });
return { paid, status, code: body.details.errorCode, message: body.message, shipped: (await events('orders.order.order-shipped')).length };`,
        {
            place: { customerName: 'c1', total: 5 },
        },
    );
    assertEquals(got, {
        paid: 200,
        status: 409,
        code: 'ILLEGAL_TRANSITION',
        message: 'ship-order is not allowed while "shipped"',
        shipped: 1,
    });
});

// blueprint-test: P1002-5.three-lost-races-answer-conflict
live('three lost races are answered as a conflict', { ...LIBRARY, files: STORE_CALLS }, async (app) => {
    const got = await app.ask(`
await boot();
await started();
await append('library.copy.copy-added', '/copy/c1', { id: 'c1', titleId: 't1' });
const times = [];
let mine = false;
onStore({ append: async () => {
    if (mine) return;
    times.push(performance.now());
    mine = true;
    await append('library.copy.copy-shelved', '/copy/c1', { id: 'c1' });
    mine = false;
} });
const { status, body } = await post('/circulation/withdraw-copy', { id: 'c1', reason: 'worn' });
return { status, body, pauses: times.slice(1).map((t, i) => t - times[i]), withdrawn: (await events('library.copy.copy-withdrawn')).length };`);
    assertEquals([got.status, got.body.error, got.body.message, got.body.details, got.withdrawn], [
        409,
        'CONFLICT',
        'withdraw-copy lost 3 concurrent writes',
        { errorCode: 'CONCURRENCY_CONFLICT', command: 'withdraw-copy' },
        0,
    ]);
    assertEquals(got.pauses.length, 2);
    assert(got.pauses[0] >= 5 && got.pauses[1] >= 10, String(got.pauses));
});

// blueprint-test: S2-errors.unexpected-error-is-the-fixed-500
live('an unexpected error is the fixed 500', LIBRARY, async (app) => {
    const got = await app.ask(`await boot();
await started();
onCommand(() => { throw new Error('secret-text'); });
const { status, body } = await post('/circulation/withdraw-copy', { id: 'c1' });
return { status, body, critical: logged('critical', 'secret-text').length };`);
    assertEquals(got, {
        status: 500,
        body: {
            error: 'INTERNAL_SERVER_ERROR',
            message: 'Internal server error',
            details: { errorCode: 'INTERNAL_SERVER_ERROR' },
        },
        critical: 1,
    });
});

// blueprint-test: S3-write.event-that-breaks-its-schema-is-not-stored
live('an event that breaks its schema is not stored', DIRECTORY, async (app) => {
    const got = await app.ask(`import { writeEvents } from './src/write/decide.ts';
await boot();
await started();
const data = { slug: 'a', name: 'Firma', district: 'ML', branchCodes: ['CT-1', 7], listedOn: '2026-01-01' };
// The path of a decided command: the check of the writer stands before the append.
const inside = await Promise.resolve().then(() => writeEvents([{ source: 's', subject: '/company/c1', type: 'directory.company.listed', correlationid: 'c', data: { id: 'c1', ...data } }], []))
    .then(() => null, (e) => ({ error: e.name, code: e.details?.errorCode, text: e.message + JSON.stringify(e.details) }));
const { status } = await post('/listing/list-company', data);
return { inside, status, stored: (await events()).length };`);
    assertEquals([got.inside.code, got.status, got.stored], ['SCHEMA_MISMATCH', 400, 0]);
    assert(got.inside.text.includes('branchCodes[1]'), got.inside.text);
});
