import { assertEquals } from '@std/assert';
import { live, type Options, STORE_CALLS } from './live.ts';

// What the proposals promise beyond one event of one aggregate, on real stores: the example app `courses`.

const COURSES: Options = { example: 'courses' };
const MODEL = 'model/courses.esdm.yaml';
const edited = (...pairs: [from: string, to: string][]): Options => ({
    ...COURSES,
    edits: pairs.map(([from, to]) => ({ file: MODEL, from, to })),
});

const APP = `
const POLICY = 'policy_bill_and_tell_1';
const short = (type) => type.split('.').pop();
const types = async () => (await events()).map((e) => short(e.type));
const open = async (data = {}) => (await post('/enrolment/open-course', { title: 'Yoga', seats: 5, minimum: 1, ...data }));
const book = (course, student, price = 10) => post('/enrolment/book-seat', { course, student, price });
const told = ({ status, body }) => [status, body.message, body.details];
const rows = async (path) => (await get(path)).body.items;
`;
const READY = APP + 'await boot();\nawait started();\n';

// blueprint-test: R9-1.several-events-are-one-write
live('a command stores all its events in one write, or none', { ...COURSES, files: STORE_CALLS }, async (app) => {
    const got = await app.ask(`${READY}
const { id } = (await open()).body;
const writes = [];
onStore({ append: (events) => writes.push(events.map((e) => short(e.type))) });
const refused = (await post('/enrolment/close-course', { id, minimum: 99 })).status;
const before = await types();
const closed = (await post('/enrolment/close-course', { id, minimum: 3 })).status;
return { refused, before, closed, after: (await events()).slice(1).map((e) => [short(e.type), e.data]), writes: writes.map((w) => w.join()), id };`);
    assertEquals(got, {
        refused: 409,
        before: ['course-opened'],
        closed: 200,
        after: [['minimum-changed', { id: got.id, minimum: 3 }], ['course-closed', { id: got.id, status: 'closed' }]],
        writes: ['minimum-changed,course-closed'],
        id: got.id,
    });
});

// blueprint-test: R9-1.only-the-last-event-deletes
live(
    'of the events of a delete only the last one deletes',
    edited(['esdm-extensions.io/lifecycle: mutate', 'esdm-extensions.io/lifecycle: delete']),
    async (app) => {
        const got = await app.ask(`${READY}
await feed('courses_1');
const { id } = (await open()).body;
await post('/enrolment/change-minimum', { id, minimum: 2 });
await settled('courses_1');
const changed = (await rows('/enrolment/list-courses')).map((r) => r.minimum);
await post('/enrolment/close-course', { id, minimum: 3 });
await settled('courses_1');
return { changed, closed: await rows('/enrolment/list-courses') };`);
        assertEquals(got, { changed: [2], closed: [] });
    },
);

// blueprint-test: R9-2.broken-invariant-stores-nothing
live('a command that breaks an invariant of its aggregate is refused', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const none = told(await open({ seats: 0, minimum: 0 }));
const both = told(await open({ seats: 0, minimum: 5 }));
const { id } = (await open()).body;
const changed = told(await post('/enrolment/change-minimum', { id, minimum: 6 }));
const edge = (await post('/enrolment/change-minimum', { id, minimum: 5 })).status;
return { none, both, changed, edge, types: await types() };`);
    const refusal = (command: string, invariant: string) => [
        409,
        `${command} breaks ${invariant}`,
        { errorCode: 'INVARIANT_VIOLATION', command, invariant },
    ];
    assertEquals(got, {
        none: refusal('open-course', 'a-course-has-seats'),
        both: refusal('open-course', 'a-course-has-seats'),
        changed: refusal('change-minimum', 'the-minimum-fits-the-seats'),
        edge: 200,
        types: ['course-opened', 'minimum-changed'],
    });
});

// blueprint-test: R9-2.null-does-not-hold
live(
    'an invariant that gives null is broken',
    edited(['rule: seats >= 1', 'rule: details.rooms >= 1']),
    async (app) => {
        const got = await app.ask(`${READY}
return [(await open()).body.details, (await open({ details: {} })).status, (await open({ details: { rooms: 1 } })).status];`);
        assertEquals(got, [
            { errorCode: 'INVARIANT_VIOLATION', command: 'open-course', invariant: 'a-course-has-seats' },
            409,
            200,
        ]);
    },
);

// blueprint-test: R9-2.lost-race-judges-again
live(
    'after a lost race the invariants are judged on the new state',
    { ...COURSES, files: STORE_CALLS },
    async (app) => {
        const got = await app.ask(`${READY}
const { id } = (await open()).body;
let rival = true;
onStore({ append: async () => {
    if (!rival) return;
    rival = false;
    await append('courses.course.course-opened', '/course/' + id, { id, title: 'Yoga', seats: 2, minimum: 0, status: 'open' });
} });
const answer = told(await post('/enrolment/change-minimum', { id, minimum: 4 }));
return { answer, types: await types() };`);
        assertEquals(got, {
            answer: [409, 'change-minimum breaks the-minimum-fits-the-seats', {
                errorCode: 'INVARIANT_VIOLATION',
                command: 'change-minimum',
                invariant: 'the-minimum-fits-the-seats',
            }],
            types: ['course-opened', 'course-opened'],
        });
    },
);

// blueprint-test: R9-2.stored-events-are-not-judged
live('events that break a newer invariant stay readable', COURSES, async (app) => {
    const got = await app.ask(`${READY}
await append('courses.course.course-opened', '/course/old', { id: 'old', title: 'Old', seats: 1, minimum: 9, status: 'open' });
await feed('courses_1');
await settled('courses_1');
const { state, attempts } = await status('courses_1');
const row = (await rows('/enrolment/list-courses')).map((r) => r.minimum);
const still = (await post('/enrolment/change-details', { id: 'old', details: {} })).body.details.invariant;
const mended = (await post('/enrolment/change-minimum', { id: 'old', minimum: 1 })).status;
return { state, attempts, row, still, mended };`);
    assertEquals(got, {
        state: 'running',
        attempts: 0,
        row: [9],
        still: 'the-minimum-fits-the-seats',
        mended: 200,
    });
});

// blueprint-test: R9-3.every-event-sends-every-command
live('each event of a policy sends each of its commands in order', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
await feed(POLICY);
await book(course, 's1', 10);
await post('/enrolment/book-guest', { course, student: 's2', price: 20 });
await until(async () => (await events()).length === 7);
await settled(POLICY);
const all = await events();
const ids = Object.fromEntries(all.filter((e) => e.type.endsWith('-booked')).map((e) => [e.data.student, e.id]));
return all.filter((e) => e.causation !== null).map((e) => [short(e.type), e.data.student, e.data.price ?? null, e.causation === POLICY + ':' + ids[e.data.student] + ':' + (e.type.endsWith('raised') ? 0 : 1)])
    .toSorted((a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);`);
    assertEquals(got, [
        ['invoice-raised', 's1', 10, true],
        ['notice-written', 's1', null, true],
        ['invoice-raised', 's2', 20, true],
        ['notice-written', 's2', null, true],
    ]);
});

const INVOICE = 'name: invoice\nscope: { domain: courses, boundedContext: office }\n';
const CHEAP: [string, string] = [
    INVOICE,
    'name: invoice\nmetadata: { annotations: { esdm-extensions.io/lang: feel } }\n' +
    'scope: { domain: courses, boundedContext: office }\ninvariants: [{ name: cheap, rule: price < 100 }]\n',
];

// blueprint-test: R9-3.refused-command-does-not-stop-the-next
live('a refused command of a policy does not stop the next one', edited(CHEAP), async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
await feed(POLICY);
await book(course, 's1', 500);
await settled(POLICY);
const { state, attempts } = await status(POLICY);
return { state, attempts, types: (await types()).slice(2), warned: logged('warn', 'refused, the reaction is done').length };`);
    assertEquals(got, { state: 'running', attempts: 0, types: ['notice-written'], warned: 1 });
});

// blueprint-test: R9-3.retry-sends-only-what-is-missing
live('a retry of a policy repeats no command that took effect', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
let failures = 2;
onCommand((c) => { if (c.type.endsWith('add-notice') && failures-- > 0) throw new Error('no'); });
recordPauses();
await feed(POLICY);
await book(course, 's1');
await until(async () => (await events()).length === 4);
await settled(POLICY);
return { types: (await types()).slice(2), state: (await status(POLICY)).state };`);
    assertEquals(got, {
        types: ['invoice-raised', 'notice-written'],
        state: 'running',
    });
});

// blueprint-test: R9-18.field-nothing-gives-has-its-default
live('a command field that nothing gives takes the default of its schema', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
await feed(POLICY);
await book(course, 's1');
await settled(POLICY);
return (await events('courses.notice.notice-written')).map((e) => e.data.text);`);
    assertEquals(got, ['Your seat is paid for.']);
});

// blueprint-test: P0005.omitted-field-is-not-filled-by-name
live('a field that the mapping omits is never filled by its name', {
    edits: [
        {
            file: 'model/circulation.esdm.yaml',
            from: 'lifecycle: create\ndata:\n  type: object\n  properties:\n    titleId: { type: string }\n',
            to: 'lifecycle: create\ndata:\n  type: object\n  properties:\n    id: { type: string }\n' +
                '    isbn: { type: string }\n    titleId: { type: string }\n',
        },
        {
            file: 'model/circulation.esdm.yaml',
            from: '    status: { type: string, default: available }\n  required: [id, titleId, title, authors',
            to: '    isbn: { type: string }\n    status: { type: string, default: available }\n' +
                '  required: [id, titleId, title, authors',
        },
    ],
}, async (app) => {
    const got = await app.ask(`
await boot();
await started();
const title = { id: 't1', title: 'T', authors: 'A', isbn: '978', genre: 'g', year: 2020, subjects: ['s'], branch: 'b', lat: 1, lng: 2, inventoryNumber: 'i', shelfMark: 'm' };
await append('library.title.title-cataloged', '/title/t1', title);
await feed('policy_stock_first_copy_1');
await settled('policy_stock_first_copy_1');
const copies = (await events()).filter((e) => e.type.endsWith('copy-added'));
return copies.map((e) => [e.data.titleId, e.data.id !== 't1' && e.data.id.length > 0, e.subject === '/copy/' + e.data.id, e.data.isbn ?? null]);`);
    assertEquals(got, [['t1', true, true, null]]);
});

const TWO_TARGETS = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: lab
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: desk
scope: { domain: lab }
${
    [['left', 'id', 'right'], ['right', 'right', 'note']].map(([name, id, other]) =>
        `---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: ${name}
scope: { domain: lab, boundedContext: desk }
identifiedBy: { source: state, field: ${id} }
state: { type: object, properties: { ${id}: { type: string }, ${other}: { type: string } }, required: [${id}] }
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: ${name}-opened
scope: { domain: lab, boundedContext: desk, aggregate: ${name} }
data: { type: object, properties: { ${id}: { type: string }, ${other}: { type: string } }, required: [${id}, ${other}] }
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: open-${name}
scope: { domain: lab, boundedContext: desk, aggregate: ${name} }
data: { type: object, properties: { ${other}: { type: string } }, required: [${other}] }
publishes: [${name}-opened]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: ${name}-marked
scope: { domain: lab, boundedContext: desk, aggregate: ${name} }
data: { type: object, properties: { ${id}: { type: string } }, required: [${id}] }
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: mark-${name}
scope: { domain: lab, boundedContext: desk, aggregate: ${name} }
data: { type: object, properties: { ${id}: { type: string } }, required: [${id}] }
publishes: [${name}-marked]
`
    ).join('')
}---
apiVersion: schema.esdm.io/core/v1
kind: policy
name: mark-both
scope: { domain: lab }
deliveryGuarantee: at-most-once
handles: [{ boundedContext: desk, aggregate: left, event: left-opened }]
emits:
  - { boundedContext: desk, aggregate: left, command: mark-left }
  - { boundedContext: desk, aggregate: right, command: mark-right }
`;

// blueprint-test: R9-17.several-targets-have-one-lane
live('a policy that acts on several aggregates takes its events one by one', { model: TWO_TARGETS }, async (app) => {
    const got = await app.ask(`
await boot();
await started();
let go;
const held = new Promise((r) => go = r);
const begun = [];
recordCommands(async (c) => { begun.push(c.data.id ?? c.data.right); if (begun.length === 1) await held; return {}; });
for (const n of [1, 2]) await append('lab.left.left-opened', '/left/l' + n, { id: 'l' + n, right: 'r' });
await feed('policy_mark_both_1');
await until(() => begun.length > 0);
await wait(300);
const before = [...begun];
go();
await until(() => begun.length === 4);
return { before, begun };`);
    assertEquals(got, { before: ['l1'], begun: ['l1', 'r', 'l2', 'r'] });
});

// blueprint-test: R9-4.false-constraint-ends-the-reaction
live('a policy does nothing for an event its constraint does not hold for', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
await feed(POLICY);
await book(course, 's1', 0);
await settled(POLICY);
await book(course, 's2', 1);
await until(async () => (await events()).length === 5);
await settled(POLICY);
const { state, attempts } = await status(POLICY);
const [free] = await events('courses.enrolment.seat-booked');
return { state, attempts, billed: (await events('courses.invoice.invoice-raised')).map((e) => e.data.student), lines: logged('info', 'only-paid-seats').map((l) => l.message.replace(free.id, 'N')) };`);
    assertEquals(got, {
        state: 'running',
        attempts: 0,
        billed: ['s2'],
        lines: ['event N skipped, only-paid-seats does not hold, the reaction is done'],
    });
});

// blueprint-test: R9-4.null-does-not-hold
live(
    'a constraint of a policy that gives null does not hold',
    edited([
        '    price: { type: number, default: 0 }\n  required: [booking, course, student, price]',
        '    price: { type: number }\n  required: [booking, course, student]',
    ]),
    async (app) => {
        const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
await feed(POLICY);
await post('/enrolment/book-guest', { course, student: 's1' });
await settled(POLICY);
const { state, attempts } = await status(POLICY);
return { state, attempts, types: await types(), lines: logged('info', 'only-paid-seats').length };`);
        assertEquals(got, { state: 'running', attempts: 0, types: ['course-opened', 'guest-booked'], lines: 1 });
    },
);

const MAILER: Options = {
    example: '0010-external-systems',
    edits: [{
        file: 'model/storefront.esdm.yaml',
        from: 'sideEffects:\n',
        to: 'metadata: { annotations: { esdm-extensions.io/lang: feel } }\n' +
            'constraints: [{ name: reachable, rule: email != "" }]\nsideEffects:\n',
    }],
};
const MAIL = 'handler_send_welcome_mail_1';
const LISTED = `
const ID = '${MAIL}';
const lines = [];
console.log = (line) => lines.push(line);
const server = await standIn(({ path }, wire) => wire.send(input?.status ?? 201, input?.answer ?? {}));
Deno.env.set('POSTBOX_BASE_URL', server.url);
Deno.env.set('POSTBOX_API_KEY', 'top-secret');
await boot();
await started();
await feed(ID);
const list = async (id, over = {}) => (await post('/listing/list-company', { id, name: 'Firma', email: id + '@example.org', ...over })).status;
`;

// blueprint-test: R9-4.handler-constraint-stops-the-call
live('an event handler makes no call for an event its constraint does not hold for', MAILER, async (app) => {
    const got = await app.ask(`${LISTED}
await list('a', { email: '' });
await list('b');
await settled(ID);
return { to: server.asked.map((a) => a.body.to), lines: lines.filter((l) => l.includes('reachable')).length, state: (await status(ID)).state };`);
    assertEquals(got, { to: ['b@example.org'], lines: 1, state: 'running' });
});

// blueprint-test: R9-5.bound-command-writes-its-own-stream
live('a command bound to a boundary writes a stream of its own', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
const { status, body } = await book(course, 's1');
const [event] = await events('courses.enrolment.seat-booked');
const unknown = told(await book('nobody', 's1'));
const twice = (await book(course, 's1')).body.details;
return { status, keys: Object.keys(body), subject: event.subject === '/enrolment/' + body.id, data: { ...event.data, booking: event.data.booking === body.id, course: event.data.course === course }, unknown, twice, stored: (await types()).length };`);
    assertEquals(got, {
        status: 200,
        keys: ['id'],
        subject: true,
        data: { booking: true, course: true, student: 's1', price: 10, channel: 'web' },
        unknown: [409, 'book-seat breaks the-course-exists of booking', {
            errorCode: 'INVARIANT_VIOLATION',
            command: 'book-seat',
            boundary: 'booking',
            invariant: 'the-course-exists',
        }],
        twice: {
            errorCode: 'INVARIANT_VIOLATION',
            command: 'book-seat',
            boundary: 'one-seat-per-student',
            invariant: 'one-seat-at-a-time',
        },
        stored: 2,
    });
});

// blueprint-test: R9-5.last-seat-goes-to-one-of-eight
live('eight bookings at once for the last seat: one is stored', { ...COURSES, files: STORE_CALLS }, async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open({ seats: 1 })).body;
// Nobody writes before all eight have read the boundary.
let waiting = 0;
onStore({ append: async () => { if (++waiting < 8) await until(() => waiting >= 8); } });
const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => i % 2 ? book(course, 's' + i) : post('/enrolment/book-guest', { course, student: 's' + i })));
const codes = answers.filter((a) => a.status !== 200).map((a) => a.status + ' ' + a.body.details.errorCode);
return { won: answers.filter((a) => a.status === 200).length, codes: [...new Set(codes)].filter((c) => !['409 INVARIANT_VIOLATION', '409 CONCURRENT_WRITE'].includes(c)), stored: (await types()).length, raced: waiting >= 8 };`);
    assertEquals(got, { won: 1, codes: [], stored: 2, raced: true });
});

// blueprint-test: R9-6.each-free-standing-event-inserts-its-row
live('every free-standing event inserts a row of its own', COURSES, async (app) => {
    const got = await app.ask(`${READY}
await feed('bookings_1');
const { id: course } = (await open()).body;
const guest = (await post('/enrolment/book-guest', { course, student: 's1' })).body.id;
const seat = (await book(course, 's2')).body.id;
await settled('bookings_1');
return (await rows('/enrolment/list-bookings')).map((r) => [r.student, r.booking === (r.student === 's1' ? guest : seat)]).toSorted();`);
    assertEquals(got, [['s1', true], ['s2', true]]);
});

// blueprint-test: R9-7.console-routes-need-the-switch
live('the console routes and their headers are there only with DEV_CONSOLE=true', COURSES, async (app) => {
    const body = `${READY}
const origin = { origin: 'https://console.example.org' };
const seen = [];
for (const path of ['/_dev/catalog', '/_dev/events', '/_dev/bpmn']) seen.push((await get(path, origin)).status);
const list = await get('/enrolment/list-courses', origin);
return { seen, open: list.headers.get('access-control-allow-origin'), list: list.status };`;
    const off = { seen: [404, 404, 404], open: null, list: 200 };
    for (const DEV_CONSOLE of [undefined, '', '1', 'TRUE', 'true ']) {
        assertEquals(await app.ask(body, null, DEV_CONSOLE === undefined ? {} : { DEV_CONSOLE }), off);
    }
    assertEquals(await app.ask(body, null, { DEV_CONSOLE: 'true' }), { seen: [200, 200, 200], open: '*', list: 200 });
});

// blueprint-test: R9-8.ready-once-the-worker-has-started
live('/health/ready answers 503 until the worker has started', COURSES, async (app) => {
    const got = await app.ask(`
const ready = async () => { const { status, body, headers } = await get('/health/ready'); return [status, body.details?.errorCode ?? body, headers.get('retry-after')]; };
await boot('api');
const first = await ready();
await (await import('./src/mongodb.ts')).upgradeReadModels();
const second = await ready();
await started();
return [first, second, await ready()];`);
    assertEquals(got, [[503, 'STARTING', '1'], [503, 'STARTING', '1'], [200, { ready: true }, null]]);
});

const POSTBOX = 'external-systems/outbound/postbox.yaml';
const HOLE: Options = {
    example: '0010-external-systems',
    edits: [
        { file: POSTBOX, from: 'path: /smtp/email', to: 'path: /smtp/{list}/mails' },
        {
            file: POSTBOX,
            from: '    body:\n',
            to: '    params:\n      list: { type: string, from: event.name }\n    body:\n',
        },
    ],
};

// blueprint-test: R9-9.path-value-is-one-segment
live('a value in the path of a call is one encoded segment', HOLE, async (app) => {
    const got = await app.ask(`${LISTED}
await list('a', { name: 'a/b?c=1#d ü%' });
await settled(ID);
return server.asked.map((a) => a.path);`);
    assertEquals(got, ['/smtp/a%2Fb%3Fc%3D1%23d%20%C3%BC%25/mails']);
});

// blueprint-test: R9-9.path-value-that-leaves-the-path-counts
live('a value that would leave the path is never sent and counts', HOLE, async (app) => {
    for (const name of ['', '.', '..']) {
        const got = await app.ask(
            `${LISTED}
recordPauses();
await list('a' + crypto.randomUUID(), { name: input.name });
await untilState('halted', ID);
const { state, attempts } = await status(ID);
const [last] = (await events()).slice(-1);
await ops('skip', ID, last.id);
return { state, attempts, asked: server.asked.length };`,
            { name },
        );
        assertEquals(got, { state: 'halted', attempts: 3, asked: 0 }, JSON.stringify(name));
    }
});

const ANSWER = { note: 'x'.repeat(5000), mail: 'a@example.org' };
const MAIL_LOG = `${LISTED}
await list('a');
await settled(ID);
const text = [...lines, ...logs.map((l) => l.message)].join('\\n');
return { status: text.includes('201'), secret: text.includes('top-secret'), mail: text.includes('a@example.org'), answer: (/x{3,}/.exec(text) ?? [''])[0].length };`;

// blueprint-test: R9-20.answer-is-not-logged
live(
    'the log of a call has its status and nothing of the bodies',
    { example: '0010-external-systems' },
    async (app) => {
        assertEquals(await app.ask(MAIL_LOG, { answer: ANSWER }), {
            status: true,
            secret: false,
            mail: false,
            answer: 0,
        });
    },
);

// blueprint-test: R9-20.logged-answer-is-cut
live('a call with response.log logs the first 2000 characters of the answer', {
    example: '0010-external-systems',
    edits: [{ file: POSTBOX, from: '    body:\n', to: '    response: { log: true }\n    body:\n' }],
}, async (app) => {
    assertEquals(await app.ask(MAIL_LOG, { answer: ANSWER }), {
        status: true,
        secret: false,
        mail: false,
        answer: 2000 - '{"note":"'.length,
    });
});

// blueprint-test: R9-10.catalog-has-the-shape-of-the-proposal
live('the catalog has the search part of a query, the row key and the first free list', {
    example: '0009-search-index',
    env: { DEV_CONSOLE: 'true' },
}, async (app) => {
    const got = await app.ask(`
await boot();
await started();
const { contexts: [{ queries, readModels }] } = (await get('/_dev/catalog')).body;
return { search: queries[0].search, tuned: queries[1].search.settings, lists: readModels.map((m) => [m.listPath, m.columns.filter((c) => c.identity).map((c) => c.name)]) };`);
    assertEquals(got, {
        search: {
            fields: [
                { name: 'name', weight: 3 },
                { name: 'branchTitles', weight: 1.5 },
                { name: 'city', weight: 1 },
                { name: 'description', weight: 1 },
            ],
            settings: {
                'search-prefix': 3,
                'search-typos': [5, 9],
                'search-second-spelling': true,
                'search-synonyms': [],
                'search-stemming': 'off',
                'search-prefixes': null,
            },
            facets: ['district', 'branchCodes'],
            near: true,
        },
        tuned: {
            'search-prefix': 4,
            'search-typos': [4, 8],
            'search-second-spelling': false,
            'search-synonyms': [['zerspanung', ['fraesen', 'drehen']]],
            'search-stemming': 'light',
            'search-prefixes': ['branchTitles'],
        },
        lists: [['/listing/find-companies', ['id']], ['/listing/find-companies-tuned', ['id']]],
    });
});

const OPEN: unknown[] = [
    {},
    { a: { b: { c: [1, [2, [3]], { d: null }] } }, e: [], f: '' },
    { whole: [0, -5, 2147483648, 9007199254740991], decimal: [1.5, 0.1, 1e-7, 12345.678901] },
    { 'a.b': 1, 'c': { 'd.e': { f: 2 } }, '.': 3, '': 4, 'x$y': 5 },
    { _id: 1, _position: 5, revision: 'x', snake_case: 1, camelCase: 2, n: { _id: 2 } },
    { text: '$title', list: ['$$ROOT'], date: '2020-01-01T00:00:00Z', 'ü\n': '😀' },
    { 10: 'a', 2: 'b', constructor: 1, toString: 2, length: 3 },
];

// blueprint-test: R9-12.open-value-travels-unchanged
live('an open value comes back as it was sent', { ...COURSES, env: { DEV_CONSOLE: 'true' } }, async (app) => {
    const got = await app.ask(
        `${READY}
await feed('courses_1');
const seen = [];
for (const details of input) {
    const { id } = (await open({ details })).body;
    await settled('courses_1');
    const row = async () => (await rows('/enrolment/list-courses?pageSize=200')).find((r) => r.id === id).details;
    const inserted = await row();
    const other = (await open({ details: { old: { left: 1 } } })).body.id;
    await post('/enrolment/change-details', { id: other, details });
    await settled('courses_1');
    const updated = (await rows('/enrolment/list-courses?pageSize=200')).find((r) => r.id === other).details;
    const logged = (await get('/_dev/events')).body.filter((e) => [id, other].includes(e.aggregate_id) && e.payload.details.old === undefined).map((e) => e.payload.details);
    seen.push([inserted, updated, ...logged]);
}
return seen;`,
        OPEN,
    );
    assertEquals(got, OPEN.map((value) => [value, value, value, value]));
});

// blueprint-test: R9-12.open-value-that-cannot-be-kept-is-refused
live('a key or a number the family cannot keep is refused at the command', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id } = (await open()).body;
const seen = [];
for (const details of ['{"$set":{"a":1}}', '{"a":[{"$ref":"x"}]}', '{"a":{"__proto__":{"b":1}}}', '{"_bsontype":"ObjectId"}', '{"n":9007199254740993}', '{"n":[1e300]}']) {
    for (const [path, rest] of [['open-course', '"title":"T","seats":5,"minimum":1'], ['change-details', '"id":"' + id + '"']]) {
        const { status, body } = await post('/enrolment/' + path, '{' + rest + ',"details":' + details + '}');
        seen.push([status, body.details.errorCode, body.details.issues?.length, body.details.issues?.[0].path].join());
    }
}
return { seen: [...new Set(seen)], stored: (await types()).length };`);
    assertEquals(got, { seen: ['400,INVALID_INPUT,1,data,details'], stored: 1 });
});

// blueprint-test: R9-12.stored-open-value-is-not-refused
live('a stored event with such a key is projected', COURSES, async (app) => {
    const got = await app.ask(`${READY}
await append('courses.course.course-opened', '/course/old', { id: 'old', title: 'Old', seats: 5, minimum: 1, status: 'open', details: { '$kind': 'x' } });
await feed('courses_1');
await settled('courses_1');
const { state, attempts } = await status('courses_1');
return { state, attempts, row: (await rows('/enrolment/list-courses')).map((r) => [r.id, r.details]), next: (await post('/enrolment/change-minimum', { id: 'old', minimum: 2 })).status };`);
    assertEquals(got, { state: 'running', attempts: 0, row: [['old', { $kind: 'x' }]], next: 200 });
});

// blueprint-test: R9-13.half-a-character-is-refused
live('half a character in a body is refused', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id } = (await open()).body;
const seen = [];
for (const body of ['{"title":"\\\\ud800","seats":5}', '{"title":"T","seats":5,"details":{"a":["\\\\udc00x"]}}', '{"title":"T","seats":5,"details":{"\\\\ud800":1}}']) {
    const { status, body: { details } } = await post('/enrolment/open-course', body);
    seen.push([status, details.errorCode]);
}
const whole = (await post('/enrolment/open-course', '{"title":"\\\\ud83d\\\\ude00","seats":5}')).status;
return { seen, whole, titles: (await events()).map((e) => e.data.title) };`);
    assertEquals(got, {
        seen: Array(3).fill([400, 'INVALID_INPUT']),
        whole: 200,
        titles: ['Yoga', '😀'],
    });
});

// blueprint-test: R9-15.event-default-stands-in
live('an event field takes its default where the command leaves the field out', COURSES, async (app) => {
    const got = await app.ask(`${READY}
const { id: course } = (await open()).body;
const codes = [(await post('/enrolment/book-guest', { course, student: 's1' })).status, (await post('/enrolment/book-guest', { course, student: 's2', price: 7 })).status];
return { codes, prices: (await events('courses.enrolment.guest-booked')).map((e) => e.data.price) };`);
    assertEquals(got, { codes: [200, 200], prices: [0, 7] });
});

// blueprint-test: R9-15.event-takes-a-field-of-the-state
live(
    'an event field the command has not comes from the state',
    edited([
        '    status: { type: string, default: closed }\n  required: [id, status]',
        '    status: { type: string, default: closed }\n    title: { type: string }\n    details: { type: object }\n  required: [id, status, title]',
    ]),
    async (app) => {
        const got = await app.ask(`${READY}
const { id } = (await open()).body;
await post('/enrolment/close-course', { id, minimum: 1 });
const { id: _, ...data } = (await events('courses.course.course-closed'))[0].data;
return data;`);
        assertEquals(got, { status: 'closed', title: 'Yoga' });
    },
);

const ONE_INVOICE = `kind: dynamic-consistency-boundary
name: one-invoice-per-student
metadata: { annotations: { esdm-extensions.io/lang: feel } }
scope: { domain: courses, boundedContext: office }
identifiedBy:
  - { name: student, source: command-payload, field: student }
consults:
  - { boundedContext: office, aggregate: invoice, event: invoice-raised, criteria: event.student = student }
invariants:
  - { name: only-one, rule: count(events) <= 1 }
---
apiVersion: schema.esdm.io/core/v1
kind: policy
name: bill-and-tell
`;

// blueprint-test: R9-16.repeated-create-is-recognised-first
live(
    'a create that a reaction repeats is recognised before its boundary is judged',
    edited(['kind: policy\nname: bill-and-tell\n', ONE_INVOICE]),
    async (app) => {
        const got = await app.ask(`import { load } from './src/eventstore/store.ts';
${READY}
const { id: course } = (await open()).body;
const { id } = (await book(course, 's1')).body;
const { subscriptions } = await import('./src/wiring.ts');
const { handle } = subscriptions.find((s) => s.id === POLICY);
for await (const event of load('/enrolment/' + id)) for (let n = 0; n < 2; n++) await handle(event);
const repeated = logged('warn', 'refused').length;
await post('/enrolment/release-seat', { course, student: 's1' });
const again = (await book(course, 's1')).body.id;
for await (const event of load('/enrolment/' + again)) await handle(event);
return { repeated, second: logged('warn', 'refused').length, invoices: (await events('courses.invoice.invoice-raised')).length, notices: (await events('courses.notice.notice-written')).length };`);
        assertEquals(got, { repeated: 0, second: 1, invoices: 1, notices: 2 });
    },
);
