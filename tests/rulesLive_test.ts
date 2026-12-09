import { assert, assertEquals } from '@std/assert';
import { live, type Options, STORE_CALLS } from './live.ts';

// What a generated app refuses, lets through, stores and tells, on real stores.

const MODEL = 'model/courses.esdm.yaml';
const COURSES: Options = { example: 'courses' };
const edited = (...pairs: [from: string, to: string][]): Options => ({
    ...COURSES,
    edits: pairs.map(([from, to]) => ({ file: MODEL, from, to })),
});

const APP = `
const POLICY = 'policy_bill_and_tell_1';
const OPENED = 'courses.course.course-opened';
const BOOKED = 'courses.enrolment.seat-booked';
const open = (data = {}) => post('/enrolment/open-course', { title: 'Yoga', seats: 5, minimum: 1, ...data });
const book = (course, student, price = 10) => post('/enrolment/book-seat', { course, student, price });
const code = ({ status, body }) => status === 200 ? 200 : [status, body.details.errorCode, body.details.invariant].filter((v) => v !== undefined).join(' ');
const send = async (path, data) => code(await post('/enrolment/' + path, data));
const booked = (course, student) => append(BOOKED, '/enrolment/' + course + '-' + student, { booking: course + '-' + student, course, student, price: 1, channel: 'web' });
await boot();
await started();
`;

const NOTE: [string, string][] = [
    [
        "    details: { type: object, description: 'Open: whatever the school writes down, kept as it is.' }\n  required: [id, title, seats, minimum]\ninvariants:\n",
        "    details: { type: object, description: 'Open: whatever the school writes down, kept as it is.' }\n    note: { type: string }\n    rooms: { type: integer, default: 3 }\n  required: [id, title, seats, minimum]\ninvariants:\n" +
        '  - { name: no-empty-note, rule: \'note = null or note != ""\' }\n  - { name: rooms-by-default, rule: rooms = 3 }\n',
    ],
    [
        '    id: { type: string }\n    minimum: { type: integer }\n  required: [id, minimum]\n---',
        '    id: { type: string }\n    minimum: { type: integer }\n    note: { type: string }\n  required: [id, minimum]\n---',
    ],
    [
        '    id: { type: string }\n    minimum: { type: integer }\n  required: [id, minimum]\npublishes: [minimum-changed]\n',
        '    id: { type: string }\n    minimum: { type: integer }\n    note: { type: string }\n  required: [id, minimum]\npublishes: [minimum-changed]\n',
    ],
];

// blueprint-test: R10-1.unset-state-field-is-null
live('a state field no event has set is null, or its default', {
    ...COURSES,
    edits: [
        ...edited(...NOTE).edits!,
        {
            file: 'model/course.statemachine.yaml',
            from: '{ command: change-minimum, from: [open] }',
            to: '{ command: change-minimum, from: [open], when: "note = null" }',
        },
    ],
}, async (app) => {
    const got = await app.ask(`${APP}
const opened = await open();
const { id } = opened.body;
return { opened: code(opened), unset: await send('change-minimum', { id, minimum: 2 }), set: await send('change-minimum', { id, minimum: 3, note: 'x' }), after: await send('change-minimum', { id, minimum: 4 }) };`);
    assertEquals(got, { opened: 200, unset: 200, set: 200, after: '409 GUARD_VIOLATION' });
});

const DELETE: [string, string] = [
    'esdm-extensions.io/lifecycle: mutate',
    'esdm-extensions.io/lifecycle: delete',
];

// blueprint-test: R10-2.delete-is-not-judged-by-its-aggregate
live('a command that ends an aggregate is not judged by its invariants', edited(DELETE), async (app) => {
    const got = await app.ask(`${APP}
await append(OPENED, '/course/old', { id: 'old', title: 'Old', seats: 0, minimum: 5, status: 'open' });
return { changed: await send('change-minimum', { id: 'old', minimum: 0 }), closed: await send('close-course', { id: 'old', minimum: 7 }), events: (await events()).length };`);
    assertEquals(got, { changed: '409 INVARIANT_VIOLATION a-course-has-seats', closed: 200, events: 3 });
});

// blueprint-test: R10-2.boundary-judges-a-delete
live(
    'a command that ends an aggregate is judged by every boundary',
    edited(DELETE, [
        '  - name: no-more-students-than-seats\n',
        '  - name: nobody-is-left-behind\n    rule: >-\n      count(events[type = "course-closed"]) = 0 or\n' +
        '      count(events[type in ["seat-booked", "guest-booked"]]) = count(events[type = "seat-released"])\n' +
        '  - name: no-more-students-than-seats\n',
    ], [
        'consults:\n  - boundedContext: enrolment\n    aggregate: course\n    event: course-opened\n    criteria: event.id = course\n  - boundedContext: enrolment\n    event: seat-booked\n',
        'consults:\n  - boundedContext: enrolment\n    aggregate: course\n    event: course-closed\n    criteria: event.id = course\n  - boundedContext: enrolment\n    aggregate: course\n    event: course-opened\n    criteria: event.id = course\n  - boundedContext: enrolment\n    event: seat-booked\n',
    ]),
    async (app) => {
        const got = await app.ask(`${APP}
const { id } = (await open()).body;
await book(id, 's1');
const before = await send('close-course', { id, minimum: 1 });
await send('release-seat', { course: id, student: 's1' });
return { before, after: await send('close-course', { id, minimum: 1 }) };`);
        assertEquals(got, { before: '409 INVARIANT_VIOLATION nobody-is-left-behind', after: 200 });
    },
);

// blueprint-test: R10-2.allowed-command-repairs-a-boundary
live('a command passes a rule of a boundary that is broken already when the model allows it', COURSES, async (app) => {
    const got = await app.ask(`${APP}
const { id: course } = (await open({ seats: 1, minimum: 1 })).body;
for (const student of ['s1', 's2', 's3']) await booked(course, student);
const release = (student) => send('release-seat', { course, student });
const first = await release('s1');
const full = code(await book(course, 's4'));
const unknown = await release('s9');
return { first, full, unknown, second: await release('s2'), third: await release('s3') };`);
    assertEquals(got, {
        first: 200,
        full: '409 INVARIANT_VIOLATION no-more-students-than-seats',
        unknown: '409 INVARIANT_VIOLATION only-a-booked-seat-is-released',
        second: 200,
        third: 200,
    });
});

// blueprint-test: R10-2.allowed-command-repairs-an-aggregate
live(
    'a command passes a rule of its aggregate that is broken already when the model allows it',
    edited([
        'kind: command\nname: change-minimum\n',
        'kind: command\nname: change-minimum\nmetadata: { annotations: { esdm-extensions.io/allowed-while-broken: the-minimum-fits-the-seats } }\n',
    ]),
    async (app) => {
        const got = await app.ask(`${APP}
await append(OPENED, '/course/old', { id: 'old', title: 'Old', seats: 5, minimum: 9, status: 'open' });
const change = (minimum) => send('change-minimum', { id: 'old', minimum });
return [await change(8), await change(3), await change(6), await change(5)];`);
        assertEquals(got, [200, 200, '409 INVARIANT_VIOLATION the-minimum-fits-the-seats', 200]);
    },
);

const LIMITED = edited(
    [
        'name: raise-invoice\nscope: { domain: courses, boundedContext: office, aggregate: invoice }\ndata:\n  type: object\n  properties:\n    course: { type: string }\n    student: { type: string }\n    price: { type: number }\n',
        'name: raise-invoice\nscope: { domain: courses, boundedContext: office, aggregate: invoice }\ndata:\n  type: object\n  properties:\n    course: { type: string }\n    student: { type: string, maxLength: 3 }\n    price: { type: number, maximum: 5 }\n    lines: { type: array, items: { type: object, properties: { text: { type: string, enum: [a, b] } } } }\n',
    ],
);

// blueprint-test: R10-3.values-are-checked-at-the-door
live('the value words of a command are checked for a caller and not for a policy', LIMITED, async (app) => {
    const got = await app.ask(`${APP}
const raise = async (data) => {
    const { status, body } = await post('/office/raise-invoice', { course: 'c', student: 's', price: 5, ...data });
    return status === 200 ? 200 : [status, body.details.errorCode, body.details.issues.map((i) => i.path.join('.')).join()].join(' ');
};
const seen = [await raise({}), await raise({ price: 6 }), await raise({ student: '😀😀😀' }), await raise({ student: '😀😀😀😀' }), await raise({ lines: [{ text: 'a' }, { text: 'c' }] })];
const title = (await open({ title: '' })).status;
const { id: course } = (await open()).body;
await feed(POLICY);
await book(course, 'student', 10);
await settled(POLICY);
const { state, attempts } = await status(POLICY);
return { seen, title, state, attempts, invoices: (await events('courses.invoice.invoice-raised')).map((e) => [e.data.student, e.data.price]) };`);
    assertEquals(got, {
        seen: [
            200,
            '400 INVALID_INPUT data.price',
            200,
            '400 INVALID_INPUT data.student',
            '400 INVALID_INPUT data.lines.1.text',
        ],
        title: 400,
        state: 'running',
        attempts: 0,
        invoices: [['s', 5], ['😀😀😀', 5], ['student', 10]],
    });
});

const HOOK = `import { createHmac } from 'node:crypto';
const settle = (data) => {
    const raw = JSON.stringify(data);
    return post('/hooks/psp/payment-settled', raw, { 'x-signature': createHmac('sha256', 'it-secret').update(raw).digest('hex') });
};
const PAID = 'storefront.payment.settled';
await boot();
await started();
`;
const PAYMENT = 'model/storefront.esdm.yaml';
const PSP: Options = { example: '0010-external-systems', env: { PSP_WEBHOOK_SECRET: 'it-secret' } };

// blueprint-test: R10-3.webhook-values-are-checked
live('the value words of a command are checked for a webhook', {
    ...PSP,
    edits: [{
        file: PAYMENT,
        from: '    amount: { type: integer }\n  required: [id, amount]\npublishes',
        to: '    amount: { type: integer, minimum: 1 }\n  required: [id, amount]\npublishes',
    }],
}, async (app) => {
    const got = await app.ask(`${HOOK}
const low = await settle({ paymentId: 'p1', amount: 0 });
return { low: [low.status, low.body.details.errorCode], fits: (await settle({ paymentId: 'p1', amount: 1 })).status, stored: (await events(PAID)).map((e) => e.data.amount) };`);
    assertEquals(got, { low: [400, 'INVALID_INPUT'], fits: 200, stored: [1] });
});

const EXTRA: [string, string][] = [
    [
        '    channel: { type: string }\n  required: [booking, course, student, price, channel]\n',
        '    channel: { type: string }\n    details: { type: object }\n  required: [booking, course, student, price, channel]\n',
    ],
    [
        '    price: { type: number }\n  required: [course, student, price]\npublishes: [invoice-raised]\n',
        '    price: { type: number }\n    details: { type: object }\n  required: [course, student, price]\npublishes: [invoice-raised]\n',
    ],
    [
        '    price: { type: number }\n  required: [id, course, student, price]\n---\napiVersion: schema.esdm.io/core/v1\nkind: command\nname: raise-invoice\n',
        '    price: { type: number }\n    details: { type: object }\n  required: [id, course, student, price]\n---\napiVersion: schema.esdm.io/core/v1\nkind: command\nname: raise-invoice\n',
    ],
];

// blueprint-test: R10-9.stored-open-value-passes-a-policy
live('a policy passes on an open value that no caller could send today', edited(...EXTRA), async (app) => {
    const got = await app.ask(`${APP}
await append(BOOKED, '/enrolment/b1', { booking: 'b1', course: 'c1', student: 's1', price: 5, channel: 'web', details: { '$kind': 'x', n: 2 } });
await feed(POLICY);
await settled(POLICY);
const { state, attempts } = await status(POLICY);
return { state, attempts, invoices: (await events('courses.invoice.invoice-raised')).map((e) => e.data.details) };`);
    assertEquals(got, { state: 'running', attempts: 0, invoices: [{ $kind: 'x', n: 2 }] });
});

const head = (kind: string, name: string) => `---\napiVersion: schema.esdm.io/core/v1\nkind: ${kind}\nname: ${name}\n`;
const aggregate = (name: string, fields: string) =>
    head('aggregate', name) + `scope: { domain: lab, boundedContext: desk }
identifiedBy: { source: state, field: ${name} }
state: { type: object, properties: { ${fields} }, required: [${name}] }
` + head('event', `${name}-opened`) + `scope: { domain: lab, boundedContext: desk, aggregate: ${name} }
data: { type: object, properties: { ${fields} }, required: [${name}] }
` + head('command', `open-${name}`) + `metadata: { annotations: { esdm-extensions.io/lifecycle: create } }
scope: { domain: lab, boundedContext: desk, aggregate: ${name} }
data: { type: object, properties: { ${fields} }, required: [${name}] }
publishes: [${name}-opened]
`;
const PAIR = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: lab
` + head('bounded-context', 'desk') + 'scope: { domain: lab }\n' +
    aggregate('left', 'left: { type: string }, right: { type: string }') +
    aggregate('right', 'right: { type: string }') + head('policy', 'open-the-right') + `scope: { domain: lab }
deliveryGuarantee: at-most-once
handles: [{ boundedContext: desk, aggregate: left, event: left-opened }]
emits: [{ boundedContext: desk, aggregate: right, command: open-right }]
`;

// blueprint-test: R10-4.taken-subject-is-final-for-a-policy
live('a create of a policy on a subject of somebody else is refused once', { model: PAIR }, async (app) => {
    const got = await app.ask(`import { load } from './src/eventstore/store.ts';
await boot();
await started();
const POLICY = 'policy_open_the_right_1';
const lefts = async (left, right) => await append('lab.left.left-opened', '/left/' + left, { left, right });
await lefts('l1', 'r1');
await feed(POLICY);
await settled(POLICY);
const { subscriptions } = await import('./src/wiring.ts');
const { handle } = subscriptions.find((s) => s.id === POLICY);
for await (const event of load('/left/l1')) await handle(event);
const own = logged('warn', 'open-right').length;
await lefts('l2', 'r1');
await lefts('l3', 'r3');
await settled(POLICY);
const { state, attempts } = await status(POLICY);
return { own, taken: logged('warn', 'open-right').length, state, attempts, rights: (await events('lab.right.right-opened')).map((e) => e.data.right) };`);
    assertEquals(got, { own: 0, taken: 1, state: 'running', attempts: 0, rights: ['r1', 'r3'] });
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
const MAIL = `
const ID = 'handler_send_welcome_mail_1';
const lines = [];
console.log = (line) => lines.push(line);
Deno.env.set('POSTBOX_API_KEY', 'top-secret');
const halts = async () => {
    await boot();
    await started();
    recordPauses();
    await feed(ID);
    await post('/listing/list-company', { id: 'a', name: 'Secret Name', email: 'a@example.org' });
    await untilState('halted', ID, 60_000);
    const { attempts, error } = await status(ID);
    const told = [error, ...lines, ...logs.flatMap((l) => [l.message, l.error?.message, l.error?.stack])].join('\\n');
    // The class of the error may stand before its text.
    return { attempts, error: error.replace(/^CallFailed: /, ''), leaks: ['Secret', 'top-secret', 'a@example.org'].filter((text) => told.includes(text)) };
};
`;

// blueprint-test: R10-5.redirect-is-not-followed
live('a redirect of an external system is an answer that counts', { example: '0010-external-systems' }, async (app) => {
    const got = await app.ask(`${MAIL}
import { send } from './src/external/runtime.ts';
const other = await standIn((_, wire) => wire.send(200, {}));
let given = 301;
const server = await standIn((_, wire) => wire.send(given, {}, { location: other.url + '/caught' }));
const single = [];
for (given of [301, 302, 303, 307, 308]) {
    await send({ system: 'shop', capability: 'call', method: 'POST', path: '/x', url: server.url + '/x', auth: null, times: 1, backoffMs: 0, logResponse: false }, {})
        .then(() => single.push('passed'), (error) => single.push(error.message.split(': ')[1] + ' ' + error.transient));
}
Deno.env.set('POSTBOX_BASE_URL', server.url);
return { single, halted: await halts(), asked: server.asked.length, caught: other.asked.length };`);
    assertEquals(got, {
        single: ['HTTP 301 false', 'HTTP 302 false', 'HTTP 303 false', 'HTTP 307 false', 'HTTP 308 false'],
        halted: { attempts: 3, error: 'postbox.send-transactional-template POST /smtp/email: HTTP 308', leaks: [] },
        asked: 11,
        caught: 0,
    });
});

// blueprint-test: R10-6.failed-call-names-one-word
live('the error of a failed call has one word and nothing of the event', HOLE, async (app) => {
    const got = await app.ask(`import net from 'node:net';
${MAIL}
import { send } from './src/external/runtime.ts';
const server = async (act) => {
    const s = net.createServer((socket) => { socket.on('error', () => {}); socket.once('data', () => act(socket)); });
    await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + s.address().port;
};
const probe = net.createServer();
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
const closed = 'http://127.0.0.1:' + probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const broken = await server((socket) => socket.write('HTTP/1.1 201 Created\\r\\ncontent-length: 40\\r\\n\\r\\n{"trunca', () => setTimeout(() => socket.resetAndDestroy(), 50)));
const reset = await server((socket) => socket.resetAndDestroy());
const plain = await server((socket) => socket.end());
const failing = await server((socket) => socket.end('HTTP/1.1 500 X\\r\\ncontent-length: 0\\r\\nconnection: close\\r\\n\\r\\n'));
const words = {};
for (const [name, url] of Object.entries({ refused: closed, dns: 'http://no-such-host.invalid', tls: plain.replace('http:', 'https:'), reset, broken, failing })) {
    try {
        await send({ system: 'shop', capability: 'call', method: 'POST', path: '/x/{id}', url: url + '/x/Secret', auth: null, times: 1, backoffMs: 0, logResponse: false }, {});
    } catch (error) {
        words[name] = [error.message, error.transient];
    }
}
Deno.env.set('POSTBOX_BASE_URL', failing);
return { words, halted: await halts() };`);
    const told = (word: string) => `shop.call POST /x/{id}: ${word}`;
    assertEquals(got, {
        words: {
            refused: [told('refused'), true],
            dns: [told('dns'), true],
            tls: [told('tls'), true],
            reset: [told('reset'), true],
            broken: [told('broken-answer'), false],
            failing: [told('HTTP 500'), false],
        },
        halted: {
            attempts: 3,
            error: 'postbox.send-transactional-template POST /smtp/{list}/mails: HTTP 500',
            leaks: [],
        },
    });
});

const CHEAP: [string, string] = [
    'name: invoice\nscope: { domain: courses, boundedContext: office }\n',
    'name: invoice\nmetadata: { annotations: { esdm-extensions.io/lang: feel } }\n' +
    'scope: { domain: courses, boundedContext: office }\ninvariants: [{ name: cheap, rule: price < 100 }]\n',
];

// blueprint-test: R10-7.refused-command-before-a-failing-one
live('a policy whose second command fails passes the refused first one again', edited(CHEAP), async (app) => {
    const got = await app.ask(`${APP}
const { id: course } = (await open()).body;
let failures = 2;
onCommand((c) => { if (c.type.endsWith('add-notice') && failures-- > 0) throw new Error('no'); });
recordPauses();
await feed(POLICY);
await book(course, 's1', 500);
await until(async () => (await events('courses.notice.notice-written')).length === 1);
await settled(POLICY);
const { state, attempts } = await status(POLICY);
return { state, attempts, invoices: (await events('courses.invoice.invoice-raised')).length, notices: (await events('courses.notice.notice-written')).length };`);
    assertEquals(got, { state: 'running', attempts: 0, invoices: 0, notices: 1 });
});

const MUTATE = {
    file: PAYMENT,
    from: 'its stream.\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: create',
    to: 'its stream.\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: mutate',
};

// blueprint-test: R10-8.webhook-repeat-is-known-to-the-event-store
for (const lifecycle of ['create', 'mutate']) {
    live(
        `a webhook that comes twice writes once, at the same time and after a crash (${lifecycle})`,
        { ...PSP, edits: lifecycle === 'mutate' ? [MUTATE] : [] },
        async (app) => {
            const got = await app.ask(
                `${HOOK}
if (input === 'mutate') await append(PAID, '/payment/p1', { id: 'p1', amount: 1, status: 'settled' });
const before = (await events(PAID)).length;
const answers = await Promise.all(Array.from({ length: 8 }, () => settle({ paymentId: 'p1', amount: 5 })));
const parallel = (await events(PAID)).length - before;
// A crash between the event and the mark: every note of the read store about the call is gone.
for (const { name } of await (await db()).listCollections().toArray()) if (/inbound/.test(name)) await (await coll(name)).deleteMany({});
const late = await settle({ paymentId: 'p1', amount: 5 });
return { codes: [...new Set([...answers, late].map((a) => a.status))], parallel, late: (await events(PAID)).length - before };`,
                lifecycle,
            );
            assertEquals(got, { codes: [200], parallel: 1, late: 1 });
        },
    );
}

const STARTS: [string, string][] = [
    [
        '    minimum: { type: integer, default: 0 }\n',
        '    minimum: { type: integer, default: 0 }\n    starts: { type: string, format: date-time }\n    breaks: { type: array, items: { type: string, format: date-time } }\n',
    ],
    [
        '    status: { type: string, default: open }\n',
        '    status: { type: string, default: open }\n    starts: { type: string, format: date-time }\n    breaks: { type: array, items: { type: string, format: date-time } }\n',
    ],
];

// blueprint-test: R10-10.date-time-is-stored-in-utc
live('a date-time of a caller is stored in UTC with milliseconds', edited(...STARTS), async (app) => {
    const got = await app.ask(`${APP}
const codes = [];
for (const [starts, ...breaks] of [['2026-01-01T00:30:00+02:00', '2026-06-01T12:00:00.1239Z'], ['2026-01-01T00:30:00'], ['2026-02-30T00:30:00Z']]) codes.push(code(await open({ starts, breaks })));
return { codes, stored: (await events()).map((e) => [e.data.starts, e.data.breaks]) };`);
    assertEquals(got, {
        codes: [200, '400 INVALID_INPUT', '400 INVALID_INPUT'],
        stored: [['2025-12-31T22:30:00.000Z', ['2026-06-01T12:00:00.123Z']]],
    });
});

// blueprint-test: R10-11.twenty-bookings-on-twenty-seats
live('twenty bookings at once on twenty free seats are all accepted', COURSES, async (app) => {
    const got = await app.ask(`${APP}
const { id: course } = (await open({ seats: 20 })).body;
const codes = (await Promise.all(Array.from({ length: 20 }, (_, i) => book(course, 's' + i)))).map(code);
return { codes: [...new Set(codes)], stored: (await events(BOOKED)).length, next: code(await book(course, 'late')) };`);
    assertEquals(got, { codes: [200], stored: 20, next: '409 INVARIANT_VIOLATION no-more-students-than-seats' });
});

const READS: Options = {
    ...COURSES,
    files: (files) => {
        STORE_CALLS(files);
        const path = 'src/write/boundaryStore.ts';
        const text = files.get(path)!;
        const counted = text.replace(/\bawait head\(\)/g, '(count("head"), await head())')
            .replace(/\bawait query\(/g, '(count("query"), undefined) ?? await query(')
            .replace(/of query\(/g, 'of (count("query"), undefined) ?? query(');
        assert(counted !== text);
        files.set(
            path,
            counted + '\nconst count = (what: string) => {\n' +
                '    const all = (globalThis as any).reads ??= {};\n    all[what] = (all[what] ?? 0) + 1;\n};\n',
        );
    },
};

// blueprint-test: R10-12.one-read-for-all-boundaries
live('a command that touches three boundaries reads the event store once', READS, async (app) => {
    const got = await app.ask(`${APP}
const { id: course } = (await open()).body;
globalThis.reads = {};
const first = code(await book(course, 's1'));
return { first, reads: globalThis.reads };`);
    assertEquals(got, { first: 200, reads: { head: 1, query: 1 } });
});

// blueprint-test: R10-15.every-character-of-a-key-is-data
live('a key with a quote, a backslash or a control character is data', {
    example: '0007-dynamic-consistency-boundary',
}, async (app) => {
    const keys = [
        'a" || true || "@x',
        'a\\@x',
        'a\\"@x',
        'a\\\\"@x',
        "a'@x",
        'a\n@x',
        'a\r@x',
        'a\t@x',
        'a\u0001@x',
        'a\b\f@x',
        'a\\n@x',
        'a\\u0041@x',
        'aA@x',
        'a${x}%_@x',
        'ü@x',
        'ü@x',
        '😀@x',
        'a @x',
    ];
    const got = await app.ask(
        `
await boot();
await started();
const register = async (email) => { const { status, body } = await post('/identity/register-user', { email, name: 'N' }); return status === 200 ? 200 : body.details.errorCode; };
await register('first@x');
const seen = [];
for (const email of input) seen.push([await register(email), await register(email)].join());
return { seen: [...new Set(seen)], stored: (await events('accounts.user.registered')).slice(1).map((e) => e.data.email) };`,
        keys,
    );
    assertEquals(got, { seen: ['200,INVARIANT_VIOLATION'], stored: keys });
});

// blueprint-test: R10-16.unknown-path-has-the-envelope
live(
    'an unknown path and a route that is switched off answer NOT_FOUND',
    COURSES,
    async (app) => {
        const got = await app.ask(`
await boot();
await started();
const answers = [await get('/'), await get('/no/such'), await post('/enrolment/no-such', {}), await get('/_dev/catalog'), await get('/_dev/events'), await get('/enrolment/open-course')];
return answers.map(({ status, body, headers }) => [status, body, headers.get('content-type')?.split(';')[0]]);`);
        assertEquals(
            got,
            Array(6).fill([404, {
                error: 'NOT_FOUND',
                message: 'There is nothing at this path',
                details: { errorCode: 'NOT_FOUND' },
            }, 'application/json']),
        );
    },
);
