import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { live, type Options } from './live.ts';

// Calls to and from external systems, on real stores and with a real HTTP receiver.

const EXTERNAL: Options = { example: '0010-external-systems' };
const NO_POSTBOX: Options = { ...EXTERNAL, edits: [{ file: 'external-systems/outbound/postbox.yaml', drop: true }] };

const MAIL = `
const ID = 'handler_send_welcome_mail_1';
const receiver = async (answer) => {
    const calls = [];
    const server = await standIn(async ({ headers }, wire) => { const call = { key: headers.get('idempotency-key'), }; calls.push(call); await answer(wire); });
    Deno.env.set('POSTBOX_BASE_URL', server.url);
    return calls;
};
const ready = async () => { await boot(); await started(); await feed(ID); };
const list = async (id) => (await post('/listing/list-company', { id, name: 'Firma', email: id + '@example.org' })).status;
`;

// blueprint-test: R4-4.cut-off-answer-retries-one-key-and-halts
live('a 2xx whose body is cut off is tried again under one key and halts', EXTERNAL, async (app) => {
    const got = await app.ask(`import { skip } from './src/shared/registry.ts';
import net from 'node:net';
${MAIL}
let cut = true;
const keys = [];
// The bytes of the answer arrive before the reset.
const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (part) => {
        keys.push(/idempotency-key: (\\S+)/i.exec(part.toString())[1]);
        if (!cut) return socket.end('HTTP/1.1 201 Created\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\n{}');
        socket.write('HTTP/1.1 201 Created\\r\\ncontent-length: 40\\r\\n\\r\\n{"trunca', () => setTimeout(() => socket.resetAndDestroy(), 50));
    });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + server.address().port);
await ready();
recordPauses();
await list('a');
await untilState('halted', ID);
const halted = await status(ID);
const first = [...new Set(keys)];
const tried = keys.length;
const event = halted.event.id;
const skipped = await ops('skip', ID, event);
cut = false;
await untilState('running', ID);
await list('b');
await settled(ID);
const [second] = (await events('storefront.company.listed')).slice(-1);
return { state: halted.state, attempts: halted.attempts, error: halted.error, tried, first: first.map((k) => k === ID + ':' + event + ':0'), skipped: skipped.code,
    after: (await status(ID)).state, later: keys.slice(tried).map((k) => k === ID + ':' + second.id + ':0') };`);
    const { error, tried, ...rest } = got;
    assertStringIncludes(error, 'POST /smtp/email: broken-answer');
    assert(tried >= 3, String(tried));
    assertEquals(rest, { state: 'halted', attempts: 3, first: [true], skipped: 0, after: 'running', later: [true] });
});

// blueprint-test: R4-4.cut-off-error-answer-counts
live('an error answer that is cut off counts', EXTERNAL, async (app) => {
    const got = await app.ask(`import net from 'node:net';
${MAIL}
let asked = 0;
const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => { asked++; socket.write('HTTP/1.1 500 Broken\\r\\ncontent-length: 40\\r\\n\\r\\n{"trunca', () => setTimeout(() => socket.resetAndDestroy(), 50)); });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + server.address().port);
await ready();
recordPauses();
await list('a');
await untilState('halted', ID);
const { state, attempts } = await status(ID);
return { state, attempts, asked: asked >= 3 };`);
    assertEquals(got, { state: 'halted', attempts: 3, asked: true });
});

// blueprint-test: R4-4.no-answer-is-transient
live('a receiver that refuses the connection never counts', EXTERNAL, async (app) => {
    const got = await app.ask(`import net from 'node:net';
${MAIL}
const closed = net.createServer();
await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
const { port } = closed.address();
await new Promise((resolve) => closed.close(resolve));
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + port);
await ready();
recordPauses();
await list('a');
await untilState('retrying', ID);
const states = new Set();
// More rounds than a failure that counts would have.
for (let i = 0; i < 50; i++) { const s = await status(ID); states.add(s.state + ' ' + s.attempts); await wait(100); }
let delivered = 0;
const open = net.createServer((socket) => { socket.on('error', () => {}); socket.once('data', () => { delivered++; socket.end('HTTP/1.1 201 Created\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\n{}'); }); });
await new Promise((resolve) => open.listen(port, '127.0.0.1', resolve));
await settled(ID);
await untilState('running', ID);
return { states: [...states], delivered, state: (await status(ID)).state };`);
    assertEquals(got, { states: ['retrying 0'], delivered: 1, state: 'running' });
});

// blueprint-test: R11-7.overloaded-receiver-is-transient
live('a receiver that answers 429, 502, 503 or 504 never counts', EXTERNAL, async (app) => {
    const got = await app.ask(`${MAIL}
import net from 'node:net';
const keys = [];
const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (part) => {
        keys.push(/idempotency-key: (\\S+)/i.exec(part.toString())[1]);
        if (keys.length > 12) return socket.end('HTTP/1.1 201 Created\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\n{}');
        const status = [429, 502, 503, 504][keys.length % 4];
        // The 503 is cut off.
        if (status === 503) return socket.write('HTTP/1.1 503 X\\r\\ncontent-length: 40\\r\\n\\r\\n<html', () => setTimeout(() => socket.resetAndDestroy(), 30));
        socket.end('HTTP/1.1 ' + status + ' X\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\n{}');
    });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + server.address().port);
await ready();
recordPauses();
const states = new Set();
onMongo(({ collection, args }) => { if (collection === 'subscriptions' && args[1]?.$set?.state) states.add(args[1].$set.state); });
await list('a');
await until(() => keys.length > 12, 60_000);
await settled(ID);
await untilState('running', ID);
const { state, attempts } = await status(ID);
return { state, attempts, calls: keys.length, keys: new Set(keys).size, halted: states.has('halted'), retried: states.has('retrying') };`);
    assertEquals(got, { state: 'running', attempts: 0, calls: 13, keys: 1, halted: false, retried: true });
});

// blueprint-test: R11-7.counting-answer-makes-the-call-count
live('one counting answer among transient ones makes the call count', { ...EXTERNAL, events: false }, async (app) => {
    const got = await app.ask(`
import { send } from './src/external/runtime.ts';
const run = async (...statuses) => {
    const server = await standIn((_, wire) => wire.send(statuses.shift(), {}));
    return await send({ system: 'shop', capability: 'call', method: 'POST', path: '/x', url: server.url + '/x', auth: null, times: 3, backoffMs: 0, logResponse: false }, {})
        .then(() => 'passed', (error) => error.transient);
};
return [await run(500, 503, 503), await run(503, 503, 301), await run(429, 502, 504), await run(503, 503, 200)];`);
    assertEquals(got, [false, false, true, 'passed']);
});

// blueprint-test: P0010.slow-answer-ends-after-10-seconds
live('an answer that trickles in ends after ten seconds and fails', { ...EXTERNAL, events: false }, async (app) => {
    const got = await app.ask(`import net from 'node:net';
import { sendTransactionalTemplate } from './src/external/calls.ts';
let sent = 0;
const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
        socket.write('HTTP/1.1 201 Created\\r\\ncontent-length: 1000\\r\\n\\r\\n');
        const timer = setInterval(() => { socket.write('x'); sent++; }, 1000);
        socket.on('close', () => clearInterval(timer));
    });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
Deno.env.set('POSTBOX_BASE_URL', 'http://127.0.0.1:' + server.address().port);
const from = performance.now();
const error = await sendTransactionalTemplate({ event: { email: 'a@x' }, key: 'k' }).then(() => null, (e) => e);
return { ms: performance.now() - from, sent: sent >= 5, error: String(error), transient: error?.transient };`);
    assert(got.ms >= 9_900 && got.ms < 19_000, String(got.ms));
    assertStringIncludes(got.error, ': broken-answer');
    assertEquals([got.sent, got.transient], [true, false]);
});

// blueprint-test: P0010.answer-after-6-seconds-is-one-call
live('an answer after six seconds is one call', EXTERNAL, async (app) => {
    const got = await app.ask(`${MAIL}
const calls = await receiver(async (wire) => { await wait(6000); await wire.send(201, {}); });
await ready();
await list('a');
await settled(ID);
await wait(1500);
return { calls: calls.length, state: (await status(ID)).state };`);
    assertEquals(got, { calls: 1, state: 'running' });
});

// blueprint-test: P0010.unwired-capability-fails-by-name
live('a capability without a call fails by its name', { ...NO_POSTBOX, events: false }, async (app) => {
    const got = await app.ask(`import { sendTransactionalTemplate } from './src/external/calls.ts';
try { await sendTransactionalTemplate({ event: { email: 'a@x' } }); return 'passed'; } catch (error) { return String(error); }`);
    assertStringIncludes(got, 'not wired');
    assertStringIncludes(got, 'postbox');
    assertStringIncludes(got, 'send-transactional-template');
});

// blueprint-test: R7-11.unwired-handler-halts
live('a handler whose call is not wired halts and is named by /health', NO_POSTBOX, async (app) => {
    const got = await app.ask(`${MAIL}
await ready();
recordPauses();
const before = await cursor(ID);
await list('a');
await untilState('halted', ID);
await wait(300);
const { state, attempts, error } = await status(ID);
const health = await get('/health');
return { state, attempts, error, passed: await cursor(ID) === before, health: [health.status, health.body.status.subscriptions, health.body.haltedSubscriptions.map((s) => s.id)] };`);
    assertStringIncludes(got.error, 'postbox');
    assertStringIncludes(got.error, 'send-transactional-template');
    assertEquals({ ...got, error: null }, {
        state: 'halted',
        attempts: 3,
        error: null,
        passed: true,
        health: [200, 'HALTED', ['handler_send_welcome_mail_1']],
    });
});

// blueprint-test: P1002-16.at-most-once-follows-the-rule
for (const guarantee of ['at-most-once', 'at-least-once']) {
    live(`a handler declared ${guarantee} halts at the third failure`, {
        ...EXTERNAL,
        edits: guarantee === 'at-most-once' ? [] : [{
            file: 'model/storefront.esdm.yaml',
            from: 'deliveryGuarantee: at-most-once',
            to: `deliveryGuarantee: ${guarantee}`,
        }],
    }, async (app) => {
        const got = await app.ask(`${MAIL}
const calls = await receiver((wire) => wire.send(500, 'broken'));
await ready();
recordPauses();
await list('a');
await untilState('halted', ID);
const { state, attempts } = await status(ID);
return { state, attempts, calls: calls.length };`);
        assertEquals(got, { state: 'halted', attempts: 3, calls: 6 });
    });
}

// blueprint-test: R7-11.inbound-mutate-answers-the-id
live('an inbound route onto a mutate answers the id', {
    ...EXTERNAL,
    env: { PSP_WEBHOOK_SECRET: 'it-secret' },
    edits: [{
        file: 'model/storefront.esdm.yaml',
        from: 'its stream.\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: create',
        to: 'its stream.\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: mutate',
    }],
}, async (app) => {
    const got = await app.ask(`import { createHmac } from 'node:crypto';
await boot();
await started();
await append('storefront.payment.settled', '/payment/p1', { id: 'p1', amount: 1 });
const body = JSON.stringify({ paymentId: 'p1', amount: 5 });
const answer = await post('/hooks/psp/payment-settled', body, { 'x-signature': createHmac('sha256', 'it-secret').update(body).digest('hex') });
return { status: answer.status, body: answer.body, stored: (await events('storefront.payment.settled')).map((e) => [e.subject, e.data.amount]) };`);
    assertEquals(got, { status: 200, body: { id: 'p1' }, stored: [['/payment/p1', 1], ['/payment/p1', 5]] });
});

// blueprint-test: P1003.external-systems-have-one-shape
live('the catalog says what each capability of an external system is wired to', {
    example: 'external-systems',
    events: false,
    env: { DEV_CONSOLE: 'true' },
}, async (app) => {
    const got = await app.ask(`
await boot();
await started();
return (await get('/_dev/catalog')).body.externalSystems;`);
    const path = '/hooks/psp/payment-settled';
    assertEquals(got, [
        {
            name: 'psp',
            direction: 'bidirectional',
            category: 'payment',
            capabilities: [
                { name: 'create-charge', wired: 'call', method: 'POST', path: '/charges' },
                { name: 'receive-payment-settled', wired: 'route', method: 'POST', path },
            ],
            routes: [{ capability: 'receive-payment-settled', path, command: 'settle-payment' }],
        },
        {
            name: 'postbox',
            direction: 'outbound',
            category: 'mail',
            capabilities: [{ name: 'send-transactional-template', wired: 'call', method: 'POST', path: '/smtp/email' }],
            routes: [],
        },
    ]);
});
