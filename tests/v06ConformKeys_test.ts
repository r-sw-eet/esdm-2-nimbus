import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { parse } from '@std/yaml';
import { createHash, createPublicKey, createSign, generateKeyPairSync, verify } from 'node:crypto';
import { b64url, fromB64url, issuerKey } from '../scripts/conformanceAuth.ts';
import { csvMisses, hasBom, parseCsv, pdfText, unzip, zipMisses } from '../scripts/conformanceBodies.ts';
import {
    copyModel,
    customArgs,
    emptyOutput,
    genArgs,
    type GenSpec,
    isRunnerFile,
    markerId,
    optionsFile,
    stubFile,
    withMarker,
} from '../scripts/conformanceGenerate.ts';
import { HOST_SOURCE, hostClaims, hostIssuer, hostKeys, hostsOf, withHosts } from '../scripts/conformanceHosts.ts';
import { mcpBody, mcpHeaders, mcpPath, mcpRequest, McpState, resourceMetadataUrl } from '../scripts/conformanceMcp.ts';
import {
    collectorConfig,
    OTEL_ENV,
    OTEL_IMAGE,
    parseMetrics,
    parseSpans,
    sameTrace,
    seriesKey,
    withCollector,
} from '../scripts/conformanceOtel.ts';
import { MOCK_SOURCE, outboundRoutes, runCompose, SIDE_SOURCE } from '../scripts/conformanceParts.ts';
import {
    decryptPush,
    encryptPush,
    hasPushChannel,
    pushKeys,
    vapidSettings,
    vapidValid,
} from '../scripts/conformancePush.ts';
import { receiverUrl, resolveReceivers, usesReceivers } from '../scripts/conformanceRecorder.ts';
import {
    type Answer,
    expectationMisses,
    isSequential,
    type Json,
    pathValue,
    rawText,
    resolvePlaceholders,
    usesV05Keys,
    usesV06Keys,
    withRepetition,
} from '../scripts/conformanceRules.ts';
import { feedSse } from '../scripts/conformanceStream.ts';
import { exec, readyWithin, runOne, testRun, useScenario } from '../scripts/conformance.ts';
import { freePort } from './live.ts';

// The 0.6 runner keys of the C4 runner ("Runner step keys needed (0.6)" of the 0.6 draft): unit tests, fake HTTP
// servers where a key talks to the app, the side service and the mock as real processes. Vectors: RFC 8291 checked
// with Python's cryptography (tests/v06/push-client.json), the ZIP, HMAC and SHA-256 values below with Python's
// zipfile, hmac and hashlib, never with the code under test.

const serve = (handler: (req: Request) => Response | Promise<Response>) =>
    Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, handler);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const answer = (body: Json, extra: Partial<Answer> = {}): Answer => ({ status: 200, body, ...extra });
const misses = (expect: Json, a: Answer) => expectationMisses({ name: 'x', expect }, a);

/** Runs a runner source (side service or mock) as its own process, on a free port. */
async function runSource(source: string, args: (port: number) => string[]) {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-' });
    await Deno.writeTextFile(`${dir}/source.ts`, source);
    const port = freePort();
    const child = new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', `${dir}/source.ts`, ...args(port)],
        stdout: 'null',
        stderr: 'null',
    }).spawn();
    for (let tries = 0;; tries++) {
        const up = await fetch(`http://127.0.0.1:${port}/nothing`).then((r) => r.body?.cancel()).then(() => true)
            .catch(() => false);
        if (up) break;
        if (tries > 150) throw new Error('the source did not start');
        await sleep(100);
    }
    return {
        port,
        stop: async () => {
            child.kill();
            await child.status;
            await Deno.remove(dir, { recursive: true });
        },
    };
}

// ---- scenarios: the 13 private ones parse and dispatch, the 32 public ones keep their runner ----------------

const UNPUBLISHED = Deno.env.get('ESDM_UNPUBLISHED');

/** Every step key the runner knows (0.4, 0.5, 0.6). */
const KNOWN_STEP_KEYS = new Set([
    'name',
    'post',
    'get',
    'put',
    'delete',
    'body',
    'expect',
    'capture',
    'capture_field',
    'as',
    'bearer',
    'tenant',
    'headers',
    'within',
    'repeat',
    'poll',
    'min_rows',
    'row_has',
    'poll_timeout',
    'absent',
    'dev',
    'multipart',
    'files',
    'boot',
    'ops',
    'ops-service',
    'service',
    'snapshot',
    'restore',
    'port-open',
    'store-open',
    'passkey',
    'logout-token',
    'challenge',
    'capture-challenge',
    'x-challenge',
    'capture-passkey',
    'log-contains',
    'flags',
    'wait',
    'contains',
    'count',
    'field-is-id',
    'signed',
    'normalise',
    'text',
    'content-type',
    'bom',
    'body-from',
    'received',
    'receiver',
    'push-subscribe',
    'push-received',
    'stream',
    'telemetry',
    'mcp',
    'contexts',
    'generate',
    'stub-file',
    'custom',
    'actor',
    'at',
    'seconds',
    'minutes',
    'days',
    'account',
    'purpose',
]); // deno-fmt-ignore

/** Checks that a 0.6 step's value has a form the runner dispatches; throws on one it does not. */
const dispatches = (step: Json): void => {
    if (step.mcp !== undefined) mcpRequest(new McpState(), step.mcp);
    if (step.stream !== undefined) {
        const keys = Object.keys(step.stream).sort().join(',');
        assert(['get,open', 'read', 'close'].includes(keys), `stream ${keys}`);
    }
    if (step.telemetry !== undefined) assert(['spans', 'metrics'].includes(step.telemetry));
    if (step.custom !== undefined) customArgs(GEN, step.custom, '/m');
    if (step.generate !== undefined) {
        assert(Object.keys(step.generate).every((k) => ['model', 'wiring', 'build', 'fresh'].includes(k)));
    }
    if (step['stub-file'] !== undefined) {
        assert(typeof step['stub-file'].stub === 'string');
        assert(Object.keys(step['stub-file']).every((k) => ['stub', 'write', 'delete'].includes(k)));
    }
    if (step.receiver !== undefined) assert(typeof step.receiver.name === 'string');
    if (step.received !== undefined) assert(typeof step.received === 'string' || step.received.outbound);
    if (step['push-subscribe'] !== undefined) assert(typeof step['push-subscribe'].receiver === 'string');
    if (step['push-received'] !== undefined) assert(typeof step['push-received'].key === 'string');
    if (step.boot?.['not-ready'] !== undefined) assert(typeof step.boot['not-ready'] === 'string');
};

const GEN: GenSpec = {
    repo: '/repo',
    appDir: '/work/app',
    stack: '/work/app/generated/nimbus-esdb',
    target: 'nimbus-eventsourcingdb',
    model: '/ws/model',
    out: '/work/app/generated',
    wiring: null,
};

Deno.test({
    name: 'scenarios: the 13 private 0.6 scenarios parse, each step has known keys and a form the runner dispatches',
    ignore: UNPUBLISHED === undefined,
    fn: async () => {
        const dir = `${UNPUBLISHED}/conformance/scenarios`;
        const seen: string[] = [];
        for await (const entry of Deno.readDir(dir)) {
            if (!entry.name.endsWith('.yaml')) continue;
            const name = entry.name.slice(0, -5);
            seen.push(name);
            const s = parse(await Deno.readTextFile(`${dir}/${entry.name}`)) as Json;
            // Every scenario but the schedule one (dev keys only) runs as a 0.6 scenario.
            assertEquals(usesV06Keys(s), name !== 'recurring-jobs', name);
            for (const step of [...(s.steps ?? []), ...(s.checkpoints ?? [])]) {
                const unknown = Object.keys(step).filter((k) => !KNOWN_STEP_KEYS.has(k));
                assertEquals(unknown, [], `${name}/${step.name}`);
                dispatches(step);
            }
            // A model path of the private tree falls back to <extra>/../examples.
            assert(String(s.model).startsWith('esdm-extensions/examples/'), name);
            const rest = String(s.model).split('/').slice(1).join('/');
            assert(Deno.statSync(`${UNPUBLISHED}/${rest}`).isDirectory, `${name}: ${rest}`);
        }
        assertEquals(seen.length, 13);
    },
});

Deno.test('scenarios: no public scenario uses a 0.6 key, so the 32 keep the runner they had', async () => {
    const dir = new URL('../../esdm-extensions/conformance/scenarios/', import.meta.url).pathname;
    let count = 0;
    for await (const entry of Deno.readDir(dir)) {
        if (!entry.name.endsWith('.yaml')) continue;
        count++;
        const s = parse(await Deno.readTextFile(dir + entry.name)) as Json;
        assertEquals(usesV06Keys(s), false, entry.name);
        assertEquals(usesReceivers(s), false, entry.name);
    }
    assertEquals(count, 32);
    for (const key of ['put', 'delete', 'received', 'receiver', 'stream', 'telemetry', 'mcp', 'generate', 'custom']) {
        assert(isSequential({ [key]: 'x' }), key);
    }
    assert(usesV06Keys({ receivers: ['a'] }) && usesV06Keys({ steps: [{ repeat: 2, body: { id: 'A-$i' } }] }));
    assert(!usesV06Keys({ steps: [{ repeat: 2, body: { id: '$id' } }] }));
    assert(usesV06Keys({ steps: [{ boot: { 'not-ready': '20s' } }] }) && !usesV06Keys({ steps: [{ boot: {} }] }));
    assert(!usesV05Keys({ steps: [{ mcp: 'ping' }] }));
});

// ---- repeats, captures, raw bodies ------------------------------------------------------------------------

Deno.test('$i and captures: $i is the repetition, never part of a longer name; negative indexes count from the end', () => {
    assertEquals(withRepetition({ externalId: 'A-$i', name: 'Firma $i', id: '$id', list: ['$i'] }, 7), {
        externalId: 'A-7',
        name: 'Firma 7',
        id: '$id',
        list: ['7'],
    });
    const body = { items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
    assertEquals(pathValue(body, 'items.-1.id'), 'c');
    assertEquals(pathValue(body, 'items.-3.id'), 'a');
    assertEquals(pathValue(body, 'items.-4.id'), undefined);
    assertEquals(rawText(['Nr\n', { repeat: 'X,1\n', times: 3 }]), 'Nr\nX,1\nX,1\nX,1\n');
    assertEquals(rawText('a;b'), 'a;b');
});

Deno.test('requests: put, delete, text with content-type and bom, list bodies, body-from, $i in repeats', async () => {
    const seen: { method: string; path: string; type: string | null; bytes: number[] }[] = [];
    const server = serve(async (req) => {
        const url = new URL(req.url);
        seen.push({
            method: req.method,
            path: url.pathname + url.search,
            type: req.headers.get('content-type'),
            bytes: [...new Uint8Array(await req.arrayBuffer())],
        });
        if (url.pathname === '/export') {
            return new Response('﻿id,Ort\nc-1,Musterstadt\n', {
                headers: { 'content-type': 'text/csv; charset=utf-8' },
            });
        }
        return Response.json({ id: `r-${seen.length}`, items: [{ id: 'x' }, { id: 'last' }] });
    });
    try {
        useScenario({ steps: [{ repeat: 1 }] });
        const run = testRun(server.addr.port, { captures: { C1: 'c-9' } });
        const enc = (t: string) => [...new TextEncoder().encode(t)];
        await runOne(run, { name: 'p', put: 'things/$C1', body: { on: true }, expect: 200 });
        await runOne(run, { name: 'd', delete: 'things/$C1', expect: 200 });
        await runOne(run, {
            name: 't',
            post: 'imp',
            text: ['a,b\n', { repeat: '$C1\n', times: 2 }],
            'content-type': 'text/csv',
            bom: true,
        });
        await runOne(run, { name: 'l', post: 'imp', body: [{ id: 1 }] });
        await runOne(run, { name: 'r', post: 'reg', repeat: 2, body: { externalId: 'A-$i' } });
        await runOne(run, { name: 'export', get: 'export' });
        await runOne(run, { name: 'again', post: 'imp', 'body-from': 'export' });
        await runOne(run, { name: 'again-typed', post: 'imp', 'body-from': 'export', 'content-type': 'text/csv' });
        await runOne(run, { name: 'last', get: 'list', capture: { LAST: 'items.-1.id' } });
        assertEquals(run.misses, []);
        assertEquals(seen[0], {
            method: 'PUT',
            path: '/things/c-9',
            type: 'application/json',
            bytes: enc('{"on":true}'),
        });
        assertEquals(seen[1], { method: 'DELETE', path: '/things/c-9', type: null, bytes: [] });
        assertEquals(seen[2].type, 'text/csv');
        assertEquals(seen[2].bytes, [0xef, 0xbb, 0xbf, ...enc('a,b\nc-9\nc-9\n')]);
        assertEquals(seen[3].bytes, enc('[{"id":1}]'));
        assertEquals([seen[4].bytes, seen[5].bytes], [enc('{"externalId":"A-1"}'), enc('{"externalId":"A-2"}')]);
        // The exact bytes the earlier answer received, its byte order mark included, with its content type.
        assertEquals(seen[7].bytes, [0xef, 0xbb, 0xbf, ...enc('id,Ort\nc-1,Musterstadt\n')]);
        assertEquals([seen[7].type, seen[8].type], ['text/csv; charset=utf-8', 'text/csv']);
        assertEquals(run.captures.LAST, 'last');
    } finally {
        await server.shutdown();
    }
});

// ---- expectations ----------------------------------------------------------------------------------------

Deno.test('expect: some-items, list-has as a subsequence, distinct, items-count, header-contains', () => {
    const body = {
        total: 3,
        items: [
            { method: 'POST', path: '/smtp/email', headers: { 'idempotency-key': 'k1' }, body: { to: 'a@x', n: 1 } },
            { method: 'POST', path: '/smtp/email', headers: { 'idempotency-key': 'k1' }, body: { to: 'a@x', n: 2 } },
            { method: 'POST', path: '/smtp/email', headers: { 'idempotency-key': 'k2' }, body: { to: 'b@x', n: 3 } },
        ],
        results: [{ row: 1, status: 'stored' }, { row: 2, status: 'refused' }, { row: 3, status: 'stored' }],
    };
    const a = answer(body, {
        headers: { 'www-authenticate': 'Bearer resource_metadata="https://x/m", error="invalid_token"' },
    });
    assertEquals(misses({ 'some-items': [{ body: { to: 'b@x' } }, { path: '/smtp/email' }] }, a), []);
    assertEquals(misses({ 'some-items': [{ body: { to: 'c@x' } }] }, a).length, 1);
    assertEquals(misses({ 'list-has': { results: [{ row: 1 }, { row: 3, status: 'stored' }] } }, a), []);
    assertEquals(misses({ 'list-has': { results: [{ row: 3 }, { row: 1 }] } }, a).length, 1, 'order counts');
    assertEquals(misses({ 'list-has': { results: [{ status: 'stored' }, { status: 'stored' }] } }, a), []);
    assertEquals(misses({ 'list-has': { results: [{ status: 'refused' }, { status: 'refused' }] } }, a).length, 1);
    assertEquals(misses({ distinct: { at: 'headers.idempotency-key', count: 2 } }, a), []);
    assertEquals(misses({ distinct: { at: 'path', count: 1 } }, a), []);
    assertEquals(misses({ distinct: { at: 'body.to', count: 3 } }, a).length, 1);
    assertEquals(misses({ 'items-count': 3 }, a), []);
    assertEquals(misses({ 'items-count': 2 }, a).length, 1);
    assertEquals(misses({ 'header-contains': { 'WWW-Authenticate': 'resource_metadata=' } }, a), []);
    assertEquals(misses({ 'header-contains': { 'WWW-Authenticate': 'error="invalid_token"' } }, a), []);
    assertEquals(misses({ 'header-contains': { 'WWW-Authenticate': 'Resource_metadata=' } }, a).length, 1);
    assertEquals(misses({ 'header-contains': { Location: '/x' } }, a).length, 1);
    // An envelope of an MCP tool result is read by `code`; a list of texts by output-contains.
    assertEquals(
        misses({ code: 'ACCESS_DENIED' }, answer({ envelope: { details: { errorCode: 'ACCESS_DENIED' } } })),
        [],
    );
    assertEquals(
        misses({ 'output-contains': ['1005-E3', 'custom adopt'] }, answer(null, { output: 'x 1005-E3 custom adopt' })),
        [],
    );
    assertEquals(misses({ 'output-contains': ['1005-E3', 'nope'] }, answer(null, { output: '1005-E3' })).length, 1);
});

Deno.test('expect: signed is the hex HMAC-SHA256 of each raw body; the Location header after $NAME', () => {
    const raw = '{"type":"orders.order.placed","subject":"o-1"}';
    const secret = 'a secret of thirty-two characters';
    const good = 'caf2ca224ba872ef1aad42510ee9781325092e66d4f35b9c95ae5ab5ad2c6714'; // Python hmac
    const a = answer({ total: 1, items: [{ raw, headers: { 'x-signature': good } }] });
    assertEquals(misses({ signed: { header: 'X-Signature', secret } }, a), []);
    assertEquals(misses({ signed: { header: 'x-signature', secret: 'another' } }, a).length, 1);
    const cp = { name: 'j', expect: { headers: { Location: '/exports/$JOB' } } };
    const located = answer({}, { headers: { location: '/exports/job_1' } });
    assertEquals(expectationMisses(resolvePlaceholders(cp, { JOB: 'job_1' }), located), []);
    assertEquals(expectationMisses(resolvePlaceholders(cp, { JOB: 'job_2' }), located).length, 1);
});

Deno.test('expect: csv parses RFC 4180 with a delimiter and a byte order mark; rows count after the header', () => {
    assertEquals(parseCsv('a,"b ""q""","c\nd"\r\n1,2,3\n'), [['a', 'b "q"', 'c\nd'], ['1', '2', '3']]);
    assertEquals(parseCsv('x;"y; z"\n', ';'), [['x', 'y; z']]);
    const text = "id,Nr,Firma,Telefon\nc-1,A-0,'=Acme Fräsen,+495550\nc-2,B-1,Beta,\n";
    const bytes = new TextEncoder().encode(text);
    const want = {
        header: ['id', 'Nr', 'Firma', 'Telefon'],
        rows: 2,
        lines: [{ line: 2, Firma: "'=Acme Fräsen" }, { line: 3, Telefon: '' }],
    };
    assertEquals(csvMisses(bytes, want), []);
    assertEquals(csvMisses(bytes, { ...want, rows: 3 }).length, 1);
    assertEquals(csvMisses(bytes, { lines: [{ line: 2, Firma: 'Acme' }] }).length, 1);
    assertEquals(csvMisses(bytes, { bom: true }).length, 1);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('Nr;Firma\nA-0;X\n')]);
    assert(hasBom(bom));
    assertEquals(csvMisses(bom, { delimiter: ';', bom: true, header: ['Nr', 'Firma'], rows: 1 }), []);
    assertEquals(misses({ csv: { rows: 1, delimiter: ';' } }, answer('Nr;Firma\nA-0;X\n', { bytes: bom })), []);
});

// Written by Python's zipfile: personal-data.json deflated, files/file_a1 stored.
const ZIP_B64 =
    'UEsDBBQAAAAIAAAAIQDfxOw7agAAAH8AAAASAAAAcGVyc29uYWwtZGF0YS5qc29uFcxBCgIxDEDRqwxZK6RJO028ioikbYoj7qqrYe7udPs+/B3Gr7y9fuG2QL1GgssCffv4OOG+w9ZmmPC0MNt4GaV1onLU7B4FxXJqKBWrd0rCJViWFAIltlw6rqaovURRQ2Nq6hzPx/E4/lBLAwQUAAAAAAAAACEAWszXczAAAAAwAAAADQAAAGZpbGVzL2ZpbGVfYTGJUE5HDQoaCgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQSwECFAMUAAAACAAAACEA38TsO2oAAAB/AAAAEgAAAAAAAAAAAAAAgAEAAAAAcGVyc29uYWwtZGF0YS5qc29uUEsBAhQDFAAAAAAAAAAhAFrM13MwAAAAMAAAAA0AAAAAAAAAAAAAAIABmgAAAGZpbGVzL2ZpbGVfYTFQSwUGAAAAAAIAAgB7AAAA9QAAAAAA';

Deno.test('expect: zip holds exactly the entries, and each files[] entry has the sha256 of its bytes', () => {
    const bytes = Uint8Array.from(atob(ZIP_B64), (c) => c.charCodeAt(0));
    const entries = unzip(bytes);
    assertEquals([...entries.keys()].sort(), ['files/file_a1', 'personal-data.json']);
    assertEquals(
        createHash('sha256').update(entries.get('files/file_a1')!).digest('hex'),
        '93497ee4808a75d08c0cef2583b1a78511253a7bf06a909fb489a0a32d9e3456', // Python hashlib
    );
    const want = { entries: ['personal-data.json', 'files/file_a1'], 'files-match': 'personal-data.json' };
    assertEquals(zipMisses(bytes, want), []);
    assertEquals(zipMisses(bytes, { entries: ['personal-data.json'] }).length, 1);
    const broken = bytes.slice();
    broken[broken.indexOf(0x89)] = 0x88; // one byte of the stored PNG
    assertEquals(zipMisses(broken, want), ['zip: files/file_a1 has another sha256']);
    assertEquals(misses({ zip: want }, answer('', { bytes })), []);
});

const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 66>>stream
BT /F1 12 Tf 20 200 Td (Companies in the) Tj 0 -14 Td (directory) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
6 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 7 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
7 0 obj<</Length 36>>stream
BT /F1 12 Tf 20 200 Td (Page 2) Tj ET
endstream endobj
trailer<</Root 1 0 R>>
%%EOF`;

Deno.test('expect: pdf-text reads every page with the pinned extractor; an answer that is no PDF misses', async () => {
    const bytes = new TextEncoder().encode(PDF);
    assertEquals(await pdfText(bytes), 'Companies in the directory Page 2');
    assertEquals(await pdfText(new TextEncoder().encode('{"no":"pdf"}')), null);
    const server = serve((req) =>
        new URL(req.url).pathname === '/pdf'
            ? new Response(bytes, { headers: { 'content-type': 'application/pdf' } })
            : Response.json({ no: 'pdf' })
    );
    try {
        useScenario({ steps: [{ repeat: 1 }] });
        const run = testRun(server.addr.port);
        await runOne(run, {
            name: 'p',
            get: 'pdf',
            expect: { status: 200, 'pdf-text': ['Companies in the directory', 'Page 2'] },
        });
        await runOne(run, { name: 'q', get: 'pdf', expect: { 'pdf-text': ['Page 3'] } });
        await runOne(run, { name: 'r', get: 'json', expect: { 'pdf-text': ['x'] } });
        assertEquals(run.misses.map((m) => m.split(':')[0]), ['q', 'r']);
    } finally {
        await server.shutdown();
    }
});

Deno.test('expect: pages-equal reads every page at the declared maximum with the step token', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ id: `c-${i + 1}` }));
    const exported = [...rows];
    const asked: string[] = [];
    const server = serve((req) => {
        const url = new URL(req.url);
        asked.push(`${url.search} ${req.headers.get('authorization') === null ? 'anon' : 'token'}`);
        if (url.pathname.endsWith('/export')) return Response.json({ items: exported, total: 7, complete: true });
        const page = Number(url.searchParams.get('page'));
        const size = Number(url.searchParams.get('pageSize'));
        return Response.json({ items: rows.slice((page - 1) * size, page * size), total: 7 });
    });
    try {
        const query = {
            kind: 'query',
            name: 'find-companies',
            scope: { boundedContext: 'companies' },
            parameters: { properties: { pageSize: { maximum: 3 } } },
        };
        useScenario({ tokens: { pa: { sub: 'u-pa', roles: ['platform-admin'] } } }, { docs: [query] });
        const key = (await import('../scripts/conformanceParts.ts')).tokenKey;
        const run = testRun(server.addr.port, { key: (await key()).privateKey });
        const step = {
            name: 'all',
            get: 'companies/find-companies/export?format=json&sort=name',
            as: 'pa',
            expect: { 'items-count': 7, 'pages-equal': 'companies/find-companies?sort=name' },
        };
        await runOne(run, step);
        assertEquals(run.misses, []);
        assertEquals(asked.slice(1), [
            '?sort=name&page=1&pageSize=3 token',
            '?sort=name&page=2&pageSize=3 token',
            '?sort=name&page=3&pageSize=3 token',
        ]);
        rows.reverse(); // the pages now answer another order than the export
        await runOne(run, { ...step, name: 'other' });
        assertEquals(run.misses.length, 1);
    } finally {
        await server.shutdown();
    }
});

// ---- the recorder: receivers of the side service, the outbound mock --------------------------------------

Deno.test('recorder: receivers record every request in the item shape and answer as told, a 302 with its Location', async () => {
    const side = await runSource(SIDE_SOURCE, (port) => [String(port)]);
    try {
        const run = testRun(1, { sidePort: side.port });
        const post = (name: string, body: string, headers: Record<string, string> = {}) =>
            fetch(`http://127.0.0.1:${side.port}/receivers/${name}?x=1`, {
                method: 'POST',
                body,
                headers,
                redirect: 'manual',
            });
        await exec(run, { name: 'plan', receiver: { name: 'shop-a', answers: [500, 302], then: 410 } });
        const statuses = [];
        for (const body of ['{"n":1}', '{"n":2}', 'not json', '{"n":4}']) {
            const res = await post('shop-a', body, { 'X-Signature': 'abc' });
            statuses.push([res.status, res.headers.get('location')]);
            await res.body?.cancel();
        }
        assertEquals(statuses, [
            [500, null],
            [302, `http://c4side:${side.port}/receivers/shop-a-redirected`],
            [410, null],
            [410, null],
        ]);
        const got = await exec(run, { name: 'got', received: 'shop-a' });
        assertEquals(got.answer.body.total, 4);
        const first = got.answer.body.items[0];
        assertEquals(Object.keys(first).sort(), ['answered', 'body', 'headers', 'method', 'path', 'raw']);
        assertEquals([first.method, first.path, first.answered, first.body, first.raw], [
            'POST',
            '/receivers/shop-a?x=1',
            500,
            { n: 1 },
            '{"n":1}',
        ]);
        assertEquals(first.headers['x-signature'], 'abc');
        assertEquals(got.answer.body.items[2].body, null);
        assertEquals((await exec(run, { name: 'none', received: 'shop-b' })).answer.body, { total: 0, items: [] });
        // The flag and token routes of 0.5 still answer.
        assertEquals((await fetch(`http://127.0.0.1:${side.port}/last-token?account=a&purpose=p`)).status, 404);
    } finally {
        await side.stop();
    }
});

Deno.test('recorder: the outbound mock keeps the 0.4 answers, records every attempt, and matches {param} segments', async () => {
    const outbound = [{
        system: 'teamfeed',
        calls: { 'post-activity': { method: 'POST', path: '/organisations/{organisation}/users/{user}/activity' } },
    }];
    const mock = await runSource(
        MOCK_SOURCE,
        (port) => [JSON.stringify(outboundRoutes({ outbound, inbound: [] })), String(port)],
    );
    try {
        const send = async (path: string) => {
            const res = await fetch(`http://127.0.0.1:${mock.port}/teamfeed${path}`, {
                method: 'POST',
                body: '{"title":"t"}',
                headers: { 'Idempotency-Key': 'k-1' },
            });
            await res.body?.cancel();
            return res.status;
        };
        const statuses = [
            await send('/organisations/org-7/users/h-1/activity'),
            await send('/organisations/org-7/users/h-1/activity'),
            await send('/organisations/org-7/activity'),
        ];
        assertEquals(statuses, [500, 200, 404]);
        const run = testRun(1, { mockPort: mock.port });
        const got = await exec(run, {
            name: 'feed',
            received: { outbound: 'teamfeed' },
            expect: {
                total: 3,
                'some-items': [{ path: '/organisations/org-7/users/h-1/activity', body: { title: 't' } }],
                distinct: { at: 'headers.idempotency-key', count: 1 },
            },
        });
        assertEquals(got.answer.body.items.map((i: Json) => i.answered), [500, 200, 404]);
        assertEquals(
            expectationMisses({ name: 'feed', expect: { total: 3, distinct: { at: 'path', count: 2 } } }, got.answer),
            [],
        );
        const calls = await fetch(`http://127.0.0.1:${mock.port}/mock/teamfeed/calls`).then((r) => r.json());
        assertEquals(calls, { capability: 'post-activity', attempts: 2 });
    } finally {
        await mock.stop();
    }
});

Deno.test('recorder: $receiver:NAME resolves to the side service inside the network; receivers pass the URL check', () => {
    assertEquals(resolveReceivers({ url: '$receiver:shop-a', list: ['x $receiver:slack-t7'] }, 9001), {
        url: 'http://c4side:9001/receivers/shop-a',
        list: ['x http://c4side:9001/receivers/slack-t7'],
    });
    assertEquals(receiverUrl('push-a1', 9001), 'http://c4side:9001/receivers/push-a1');
    assert(usesReceivers({ steps: [{ body: { url: '$receiver:a' } }] }) && usesReceivers({ receivers: ['a'] }));
    const compose = runCompose(
        { services: { api: { environment: {} }, worker: { environment: {} } } },
        { api: 1, mock: 2, side: 3 },
        null,
        '/m.ts',
        { file: '/s.ts', flags: false, deliveries: false, receivers: true },
    );
    assertEquals(compose.services.api.environment.WEBHOOK_PRIVATE_HOSTS, 'c4side');
    assertEquals(compose.services.worker.environment.WEBHOOK_PRIVATE_HOSTS, 'c4side');
});

// ---- Web Push --------------------------------------------------------------------------------------------

const PUSH = JSON.parse(await Deno.readTextFile(new URL('./v06/push-client.json', import.meta.url)));

Deno.test('push: the RFC 8291 example decrypts, and encrypts to the same bytes in the other direction', async () => {
    const ua = await pushKeys({
        privateRaw: fromB64url(PUSH.ua_private),
        publicRaw: fromB64url(PUSH.ua_public),
        auth: fromB64url(PUSH.auth_secret),
    });
    assertEquals(new TextDecoder().decode(await decryptPush(fromB64url(PUSH.body), ua)), PUSH.plaintext);
    const sealed = await encryptPush(
        new TextEncoder().encode(PUSH.plaintext),
        { publicRaw: fromB64url(PUSH.ua_public), auth: fromB64url(PUSH.auth_secret) },
        { privateRaw: fromB64url(PUSH.as_private), publicRaw: fromB64url(PUSH.as_public) },
        fromB64url(PUSH.salt),
        PUSH.record_size,
    );
    assertEquals(b64url(sealed), PUSH.body);
    const other = await pushKeys();
    await assertRejects(() => decryptPush(fromB64url(PUSH.body), other));
});

/** A VAPID header signed with node:crypto, the key as the app answers it (base64url uncompressed point). */
const vapidHeader = (aud: string, exp: number) => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const point = new Uint8Array([4, ...fromB64url(jwk.x!), ...fromB64url(jwk.y!)]);
    const part = (v: Json) => b64url(new TextEncoder().encode(JSON.stringify(v)));
    const input = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud, exp, sub: 'mailto:c4@example.test' })}`;
    const sig = createSign('SHA256').update(input).sign({ key: privateKey, dsaEncoding: 'ieee-p1363' });
    return { key: b64url(point), header: `vapid t=${input}.${b64url(new Uint8Array(sig))}, k=${b64url(point)}` };
};

Deno.test('push: a VAPID token verifies under the app key with aud the endpoint origin and exp ahead', async () => {
    const now = 1_800_000_000;
    const endpoint = 'http://c4side:9001/receivers/push-a1';
    const good = vapidHeader('http://c4side:9001', now + 3600);
    assert(await vapidValid(good.header, good.key, endpoint, now));
    assert(!await vapidValid(good.header, vapidHeader('x', 0).key, endpoint, now), 'another key');
    assert(!await vapidValid(good.header, good.key, endpoint, now + 7200), 'expired');
    const wrongAud = vapidHeader('http://c4side', now + 3600);
    assert(!await vapidValid(wrongAud.header, wrongAud.key, endpoint, now));
    assert(!await vapidValid(undefined, good.key, endpoint, now));
    const settings = await vapidSettings();
    assertEquals(fromB64url(settings.PUSH_VAPID_PRIVATE_KEY).length, 32);
    assertEquals(settings.PUSH_VAPID_SUBJECT, 'mailto:c4@example.test');
    assert(hasPushChannel([{ kind: 'notification', channels: { push: { default: 'off' } } }]));
    assert(!hasPushChannel([{ kind: 'notification', channels: { inbox: {} } }]));
});

Deno.test('push: push-subscribe posts fresh keys for the receiver; push-received decrypts and checks what arrived', async () => {
    const side = await runSource(SIDE_SOURCE, (port) => [String(port)]);
    const vapid = vapidHeader(`http://c4side:9001`, Math.floor(Date.now() / 1000) + 3600);
    let subscription: Json = null;
    const app = serve(async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/notifications/push-key') return Response.json({ key: vapid.key });
        subscription = await req.json();
        return Response.json({ id: 'ps-1' });
    });
    try {
        useScenario({ steps: [{ repeat: 1 }] });
        const run = testRun(app.addr.port, { sidePort: side.port });
        await runOne(run, { name: 'sub', 'push-subscribe': { receiver: 'push-a1' }, capture: 'PA1', expect: 200 });
        assertEquals(subscription.endpoint, 'http://c4side:9001/receivers/push-a1');
        assertEquals(fromB64url(subscription.keys.auth).length, 16);
        // The app's part, done by hand: encrypt to the subscription and post to the receiver.
        const payload = { id: 'n-1', title: 'Neue Anfrage', body: 'Preisanfrage', url: null };
        const sealed = await encryptPush(
            new TextEncoder().encode(JSON.stringify(payload)),
            { publicRaw: fromB64url(subscription.keys.p256dh), auth: fromB64url(subscription.keys.auth) },
            { privateRaw: fromB64url(PUSH.as_private), publicRaw: fromB64url(PUSH.as_public) },
            crypto.getRandomValues(new Uint8Array(16)),
        );
        const res = await fetch(`http://127.0.0.1:${side.port}/receivers/push-a1`, {
            method: 'POST',
            body: sealed,
            headers: { TTL: '86400', Urgency: 'normal', 'Content-Encoding': 'aes128gcm', Authorization: vapid.header },
        });
        await res.body?.cancel();
        await runOne(run, {
            name: 'got',
            'push-received': { receiver: 'push-a1', key: 'PA1' },
            expect: { total: 1, items: [{ payload, ttl: '86400', urgency: 'normal', vapid: true }] },
        });
        assertEquals(run.misses, []);
    } finally {
        await app.shutdown();
        await side.stop();
    }
});

// ---- the stream client -------------------------------------------------------------------------------------

Deno.test('stream: SSE fields, comments, retry, the last event id as a browser keeps it, partial lines', () => {
    const state = { retry: null, lastId: null, items: [], comments: 0, pending: {} };
    let rest = feedSse(state, ': hello\nretry: 3000\n\nid: 7\nevent: notification\ndata: {"a":');
    rest = feedSse(
        state,
        rest + '1}\n\ndata: plain\ndata: two\n\n: ping\nid: 9\nevent: end\ndata: {"reason":"token"}\n',
    );
    rest = feedSse(state, rest + '\n');
    assertEquals(rest, '');
    assertEquals(state.retry, 3000);
    assertEquals(state.comments, 2);
    assertEquals(state.items, [
        { id: '7', event: 'notification', data: { a: 1 } },
        { id: '7', data: 'plain\ntwo' },
        { id: '9', event: 'end', data: { reason: 'token' } },
    ]);
});

Deno.test('stream: open keeps a 200 event stream, a refusal answers its JSON; read, close, and within re-opens', async () => {
    let slots = 1;
    let opened = 0;
    const server = serve((req) => {
        if (req.headers.get('authorization') === null) {
            return Response.json({ error: 'UNAUTHORIZED', details: { errorCode: 'TOKEN_MISSING' } }, { status: 401 });
        }
        if (slots === 0) {
            return Response.json({ details: { errorCode: 'TOO_MANY_STREAMS' } }, {
                status: 429,
                headers: { 'retry-after': '1' },
            });
        }
        slots--;
        opened++;
        const n = opened;
        const body = new ReadableStream({
            start(c) {
                c.enqueue(new TextEncoder().encode(`retry: 3000\n\nid: ${n}\ndata: {"n":${n}}\n\n`));
            },
            cancel() {
                slots++;
            },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    });
    useScenario({ tokens: { ann: { sub: 'p-ann', roles: ['member'] } }, steps: [{ repeat: 1 }] });
    const key = (await import('../scripts/conformanceParts.ts')).tokenKey;
    const run = testRun(server.addr.port, { key: (await key()).privateKey });
    try {
        await runOne(run, {
            name: 'anon',
            stream: { open: 's0', get: 'events/stream' },
            expect: { status: 401, code: 'TOKEN_MISSING' },
        });
        await runOne(run, {
            name: 'open',
            stream: { open: 's1', get: 'events/stream' },
            as: 'ann',
            expect: { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
        });
        await runOne(run, {
            name: 'full',
            stream: { open: 's2', get: 'events/stream' },
            as: 'ann',
            expect: { status: 429, header: 'Retry-After' },
        });
        await runOne(run, {
            name: 'read',
            stream: { read: 's1' },
            within: '5s',
            expect: { open: true, retry: 3000, total: 1, items: [{ id: '1', data: { n: 1 } }] },
            capture: { LAST: 'items.-1.id' },
        });
        assertEquals(run.captures.LAST, '1');
        await runOne(run, { name: 'free', stream: { close: 's1' } });
        await runOne(run, {
            name: 'again',
            stream: { open: 's2', get: 'events/stream' },
            as: 'ann',
            within: '5s',
            expect: 200,
        });
        await runOne(run, { name: 'read-2', stream: { read: 's2' }, within: '5s', expect: { total: 1 } });
        assertEquals(run.misses, []);
        run.streams.closeAll();
        assertEquals(run.streams.read('s2').body.open, false);
    } finally {
        run.streams.closeAll();
        await server.shutdown();
    }
});

// ---- the collector -------------------------------------------------------------------------------------------

const OTLP_SPANS = [
    { name: 'HTTP POST /support/open-ticket', spanId: 'a1', parent: '', start: '100' },
    { name: 'router.route', spanId: 'a2', parent: 'a1', start: '110' },
    { name: 'subscription.handle', spanId: 'a3', parent: 'a2', start: '120' },
    { name: 'router.route', spanId: 'a4', parent: 'a3', start: '130' },
    { name: 'subscription.handle', spanId: 'a5', parent: 'a4', start: '140' },
    { name: 'router.route', spanId: 'b1', parent: '', start: '105', trace: 'tB' },
];
const tracesFile = (spans = OTLP_SPANS) =>
    spans.map((s) =>
        JSON.stringify({
            resourceSpans: [{
                scopeSpans: [{
                    spans: [{
                        traceId: s.trace ?? 'tA',
                        spanId: s.spanId,
                        parentSpanId: s.parent,
                        name: s.name,
                        kind: 2,
                        startTimeUnixNano: s.start,
                        attributes: [{ key: 'http.route', value: { stringValue: '/x' } }, {
                            key: 'n',
                            value: { intValue: '3' },
                        }],
                    }],
                }],
            }],
        })
    ).join('\n');

Deno.test('collector: spans in start order with their attributes; same-trace finds a chain with repeated names', () => {
    const { total, items } = parseSpans(tracesFile([...OTLP_SPANS].reverse()));
    assertEquals(total, 6);
    assertEquals(items.map((s: Json) => s.spanId), ['a1', 'b1', 'a2', 'a3', 'a4', 'a5']);
    assertEquals(items[0], {
        name: 'HTTP POST /support/open-ticket',
        kind: 2,
        traceId: 'tA',
        spanId: 'a1',
        parentSpanId: null,
        attributes: { 'http.route': '/x', n: 3 },
    });
    const chain = [
        'HTTP POST /support/open-ticket',
        'router.route',
        'subscription.handle',
        'router.route',
        'subscription.handle',
    ];
    assert(sameTrace(items, chain));
    assert(!sameTrace(items, [...chain, 'router.route']));
    assert(!sameTrace(items.filter((s: Json) => s.spanId !== 'a3'), chain), 'a broken link breaks the chain');
    assertEquals(misses({ 'same-trace': chain }, answer({ total, items })), []);
    assertEquals(
        misses({ 'same-trace': ['router.route', 'HTTP POST /support/open-ticket'] }, answer({ items })).length,
        1,
    );
});

Deno.test('collector: metrics keep the newest value per series, labels sorted, a histogram its count', () => {
    const point = (labels: Record<string, string>, value: Json, time: string) => ({
        attributes: Object.entries(labels).map(([key, v]) => ({ key, value: { stringValue: v } })),
        ...value,
        timeUnixNano: time,
    });
    const line = (metrics: Json[]) => JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ metrics }] }] });
    const text = [
        line([
            { name: 'esdm_sign_in_total', sum: { dataPoints: [point({ outcome: 'failed' }, { asInt: '1' }, '10')] } },
            { name: 'esdm_refresh_reuse_total', sum: { dataPoints: [point({}, { asInt: '0' }, '10')] } },
        ]),
        line([
            { name: 'esdm_sign_in_total', sum: { dataPoints: [point({ outcome: 'failed' }, { asInt: '2' }, '20')] } },
            {
                name: 'esdm_access_refused_total',
                sum: { dataPoints: [point({ door: 'close-ticket', code: 'FORBIDDEN' }, { asInt: '1' }, '20')] },
            },
            { name: 'esdm_halted', gauge: { dataPoints: [point({ kind: 'subscription' }, { asDouble: 0 }, '20')] } },
            { name: 'http_duration', histogram: { dataPoints: [point({}, { count: '4', sum: 1.5 }, '20')] } },
        ]),
        '',
    ].join('\n');
    assertEquals(parseMetrics(text).series, {
        'esdm_access_refused_total{code="FORBIDDEN",door="close-ticket"}': 1,
        'esdm_halted{kind="subscription"}': 0,
        'esdm_refresh_reuse_total': 0,
        'esdm_sign_in_total{outcome="failed"}': 2,
        'http_duration': 4,
    });
    assertEquals(seriesKey('x', { b: 1, a: 'y' }), 'x{a="y",b="1"}');
});

Deno.test('collector: c4otel pinned by digest, never published, both roles export to it; the file exporter per signal', async () => {
    assert(/@sha256:[0-9a-f]{64}$/.test(OTEL_IMAGE));
    const out = withCollector(
        { services: { api: { environment: { A: '1' } }, worker: {} } },
        '/c.yaml',
        '/out',
        '1000:1000',
    );
    assertEquals(out.services.c4otel.ports, undefined);
    assertEquals(out.services.c4otel.user, '1000:1000');
    assertEquals(out.services.api.environment, { A: '1', ...OTEL_ENV });
    assertEquals(out.services.worker.environment.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://c4otel:4318');
    assertEquals(OTEL_ENV.OTEL_METRIC_EXPORT_INTERVAL, '1000');
    const config = parse(collectorConfig()) as Json;
    assertEquals(config.receivers.otlp.protocols.http.endpoint, '0.0.0.0:4318');
    assertEquals(config.service.pipelines.traces.exporters, ['file/traces']);
    assertEquals(config.service.pipelines.metrics.exporters, ['file/metrics']);
    // A dry run of the telemetry step: what the collector wrote is read from the run's folder.
    const dir = await Deno.makeTempDir({ prefix: 'esdm-otel-' });
    try {
        await Deno.writeTextFile(`${dir}/traces.jsonl`, tracesFile());
        const run = testRun(1, { otelDir: dir });
        const spans = await exec(run, { name: 's', telemetry: 'spans' });
        assertEquals(spans.answer.body.total, 6);
        const metrics = await exec(run, { name: 'm', telemetry: 'metrics' });
        assertEquals(metrics.answer.body, { series: {} });
        await assertRejects(() => exec(testRun(1), { name: 'x', telemetry: 'spans' }));
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

// ---- host issuers ----------------------------------------------------------------------------------------------

const HOST_AUTH = {
    issuer: '${AUTH_ISSUER}',
    audience: 'directory',
    hosts: [
        {
            name: 'chat',
            issuer: '${HOST_CHAT_ISSUER}',
            discovery: '${HOST_CHAT_DISCOVERY}',
            audience: 'directory-in-chat',
            'tenant-claim': 'tid',
            organisations: '${HOST_CHAT_ORGANISATIONS}',
        },
        { name: 'team', issuer: '${HOST_TEAM_ISSUER}', audience: '${TEAM_AUD}', organisations: '${HOST_TEAM_ORGS}' },
    ],
};

Deno.test('hosts: one container per host, the variables of auth.yaml set, organisations only when given', async () => {
    const hosts = hostsOf(HOST_AUTH);
    assertEquals(hosts.map((h) => [h.name, h.audience, h.tenantClaim]), [
        ['chat', 'directory-in-chat', 'tid'],
        ['team', 'c4-team-audience', 'tid'],
    ]);
    const keys = await hostKeys(hosts);
    const base = { services: { api: { environment: { HOST_TEAM_ORGS: '' } }, worker: { depends_on: ['db'] } } };
    const out = withHosts(base, '/h.ts', hosts, keys, { chat: 'org-a,org-b' });
    const chat = out.services['c4host-chat'];
    assert(/^denoland\/deno@sha256:[0-9a-f]{64}$/.test(chat.image));
    assertEquals(chat.ports, ['127.0.0.1::9003']);
    assertEquals(out.services.api.environment, {
        AUTH_ISSUER_INSECURE: 'true',
        HOST_CHAT_ISSUER: 'http://c4host-chat:9003/{tenant}/v2.0',
        HOST_CHAT_DISCOVERY: 'http://c4host-chat:9003/common/v2.0/.well-known/openid-configuration',
        HOST_CHAT_ORGANISATIONS: 'org-a,org-b',
        HOST_TEAM_ISSUER: 'http://c4host-team:9003/{tenant}/v2.0',
    });
    assertEquals(Object.keys(out.services.worker.depends_on).sort(), ['c4host-chat', 'c4host-team', 'db']);
});

Deno.test('hosts: a via token carries the filled issuer, the host audience, iss-org for the mismatch; signed with kid', async () => {
    const [chat] = hostsOf(HOST_AUTH);
    assertEquals(hostClaims({ via: 'chat', tid: 'org-a', oid: 'h-1' }, chat, 1000), {
        aud: 'directory-in-chat',
        tid: 'org-a',
        oid: 'h-1',
        iss: 'http://c4host-chat:9003/org-a/v2.0',
        iat: 1000,
        exp: 4600,
    });
    assertEquals(
        hostClaims({ via: 'chat', tid: 'org-b', 'iss-org': 'org-a' }, chat, 0).iss,
        hostIssuer('chat').replace('{tenant}', 'org-a'),
    );
    assertEquals(hostClaims({ via: 'chat', tid: 'org-a', aud: 'directory' }, chat, 0).aud, 'directory');
    // Through exec: the claim `$RES` resolves when the step is sent; the token verifies under the host's key set.
    const keys = await hostKeys([chat]);
    let auth = '';
    const server = serve((req) => {
        auth = req.headers.get('authorization') ?? '';
        return Response.json({});
    });
    try {
        useScenario({ tokens: { u: { via: 'chat', tid: 'org-a', oid: 'h-2', aud: '$RES' }, own: { sub: 'x' } } });
        const run = testRun(server.addr.port, { hosts: [chat], hostKeys: keys, captures: { RES: 'https://app/mcp' } });
        await exec(run, { name: 'a', get: 'x', as: 'u' });
        const [head, body, sig] = auth.slice('Bearer '.length).split('.');
        const jwk = keys.get('chat')!.jwks.keys[0];
        assertEquals(JSON.parse(new TextDecoder().decode(fromB64url(head))).kid, jwk.kid);
        const claims = JSON.parse(new TextDecoder().decode(fromB64url(body)));
        assertEquals([claims.iss, claims.aud, claims.via, claims['iss-org']], [
            'http://c4host-chat:9003/org-a/v2.0',
            'https://app/mcp',
            undefined,
            undefined,
        ]);
        const ok = verify('sha256', new TextEncoder().encode(`${head}.${body}`), {
            key: createPublicKey({ key: jwk, format: 'jwk' }),
            dsaEncoding: 'ieee-p1363',
        }, fromB64url(sig));
        assert(ok);
    } finally {
        await server.shutdown();
    }
});

Deno.test('hosts: the host container serves discovery with {tenantid} and its key set', async () => {
    const key = await issuerKey();
    const host = await runSource(
        HOST_SOURCE,
        (port) => [JSON.stringify({ origin: 'http://c4host-chat:9003', jwks: key.jwks }), String(port)],
    );
    try {
        const disco = await fetch(`http://127.0.0.1:${host.port}/common/v2.0/.well-known/openid-configuration`).then((
            r,
        ) => r.json());
        assertEquals(disco, {
            issuer: 'http://c4host-chat:9003/{tenantid}/v2.0',
            jwks_uri: 'http://c4host-chat:9003/keys',
        });
        assertEquals(await fetch(`http://127.0.0.1:${host.port}/keys`).then((r) => r.json()), key.jwks);
    } finally {
        await host.stop();
    }
});

// ---- readiness -----------------------------------------------------------------------------------------------

Deno.test('boot not-ready: any 200 of /health/ready within the duration counts as ready', async () => {
    let readyFrom = Date.now() + 1500;
    const server = serve(() => Response.json({}, { status: Date.now() >= readyFrom ? 200 : 503 }));
    try {
        const run = testRun(server.addr.port);
        assertEquals(await readyWithin(run, 1000), false);
        readyFrom = Date.now() + 800;
        assertEquals(await readyWithin(run, 3000), true);
    } finally {
        await server.shutdown();
    }
});

// ---- the MCP client ------------------------------------------------------------------------------------------

Deno.test('mcp: every form, ids from 1 per run, contexts, headers; the version an initialize answered is sent after', () => {
    const state = new McpState();
    const body = (spec: Json) => {
        const r = mcpRequest(state, spec);
        return r.kind === 'rpc' ? JSON.parse(r.body) : r;
    };
    assertEquals(body('initialize'), {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c4', version: '1' } },
    });
    assertEquals(body('ping'), { jsonrpc: '2.0', id: 2, method: 'ping' });
    assertEquals(body({ list: 'tools' }).method, 'tools/list');
    assertEquals(body({ list: 'resources' }).id, 4);
    assertEquals(body({ call: 'place-order', arguments: { id: 'o-1' } }).params, {
        name: 'place-order',
        arguments: { id: 'o-1' },
    });
    assertEquals(body({ read: 'esdm://openapi' }).params, { uri: 'esdm://openapi' });
    assertEquals(body({ method: 'prompts/list', params: {} }), {
        jsonrpc: '2.0',
        id: 7,
        method: 'prompts/list',
        params: {},
    });
    assertEquals(mcpRequest(state, { raw: '[1]' }), { kind: 'raw', body: '[1]' });
    assertEquals(mcpRequest(state, { http: 'get' }), { kind: 'http', method: 'GET' });
    assertEquals(mcpRequest(state, 'discover'), { kind: 'discover' });
    assertEquals(mcpPath(['support', 'billing']), 'mcp?contexts=support,billing');
    assertEquals(mcpPath(undefined), 'mcp');
    assertEquals(mcpHeaders(state), {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
    });
    state.protocolVersion = '2025-06-18';
    assertEquals(mcpHeaders(state)['MCP-Protocol-Version'], '2025-06-18');
    assertEquals(
        resourceMetadataUrl('Bearer resource_metadata="http://x/.well-known/oauth-protected-resource/mcp"'),
        'http://x/.well-known/oauth-protected-resource/mcp',
    );
});

Deno.test('mcp: the recorded body is the result with names, uris, envelope or json; rpcError; or the HTTP body', () => {
    const rpc = (result: Json, status = 200) => ({ status, body: { jsonrpc: '2.0', id: 1, result }, headers: {} });
    assertEquals(mcpBody('tools/list', rpc({ tools: [{ name: 'b' }, { name: 'a' }] })).names, ['a', 'b']);
    assertEquals(
        mcpBody('resources/list', rpc({ resources: [{ uri: 'esdm://openapi' }, { uri: 'esdm://catalog' }] })).uris,
        [
            'esdm://catalog',
            'esdm://openapi',
        ],
    );
    const call = mcpBody(
        'tools/call',
        rpc({ isError: true, content: [{ type: 'text', text: '{"details":{"errorCode":"X"}}' }] }),
    );
    assertEquals(call.envelope, { details: { errorCode: 'X' } });
    assertEquals(mcpBody('resources/read', rpc({ contents: [{ uri: 'u', text: '{"openapi":"3.1.0"}' }] })).json, {
        openapi: '3.1.0',
    });
    const error = {
        status: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error', data: 1 } },
    };
    assertEquals(mcpBody(null, error), { rpcError: { code: -32700, message: 'Parse error' } });
    assertEquals(mcpBody('initialize', { status: 401, body: { details: { errorCode: 'TOKEN_MISSING' } } }), {
        details: { errorCode: 'TOKEN_MISSING' },
    });
    assertEquals(mcpBody(null, { status: 202, body: null, raw: '' }), null);
    const sse = {
        status: 200,
        body: 'x',
        raw: 'event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{}}\n\n',
        headers: { 'content-type': 'text/event-stream' },
    };
    assertEquals(mcpBody('ping', sse), {});
});

Deno.test('mcp: a run initializes, sends the answered version, notifies once; discover follows 401 to the issuer', async () => {
    const seen: { method: string; version: string | null; auth: boolean; path: string }[] = [];
    const issuer = serve((req) => {
        const path = new URL(req.url).pathname;
        if (path === '/.well-known/openid-configuration') return Response.json({ issuer: 'http://c4issuer:9002' });
        return Response.json({}, { status: 404 });
    });
    const app = serve(async (req) => {
        const url = new URL(req.url);
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
            return Response.json({ resource: 'http://localhost/mcp', authorization_servers: ['http://c4issuer:9002'] });
        }
        if (req.method === 'GET') return new Response(null, { status: 405, headers: { allow: 'POST' } });
        const msg = JSON.parse(await req.text());
        seen.push({
            method: msg.method,
            version: req.headers.get('mcp-protocol-version'),
            auth: req.headers.has('authorization'),
            path: url.pathname + url.search,
        });
        if (!req.headers.has('authorization')) {
            return Response.json({ details: { errorCode: 'TOKEN_MISSING' } }, {
                status: 401,
                headers: {
                    'www-authenticate':
                        `Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"`,
                },
            });
        }
        if (msg.id === undefined) return new Response(null, { status: 202 });
        const result = msg.method === 'initialize'
            ? { protocolVersion: '2026-07-28' }
            : { tools: [{ name: 'z' }, { name: 'a' }] };
        return Response.json({ jsonrpc: '2.0', id: msg.id, result });
    });
    try {
        useScenario({ issuer: 'runner', tokens: { ann: { sub: 'c-1' } } });
        const run = testRun(app.addr.port, { issuer: await issuerKey(), issuerPort: issuer.addr.port });
        const disco = await exec(run, { name: 'd', mcp: 'discover', capture: { RES: 'metadata.resource' } });
        assertEquals(disco.answer.status, 200);
        assertEquals(disco.answer.body.authorizationServer, { issuer: 'http://c4issuer:9002' });
        assertEquals(disco.answer.body.metadataUrl, 'http://localhost/.well-known/oauth-protected-resource/mcp');
        await runOne(run, { name: 'cap', mcp: 'discover', capture: { RES: 'metadata.resource' } });
        assertEquals(run.captures.RES, 'http://localhost/mcp');
        const init = await exec(run, { name: 'i', mcp: 'initialize', as: 'ann' });
        assertEquals(init.answer.body, { protocolVersion: '2026-07-28' });
        const tools = await exec(run, { name: 't', mcp: { list: 'tools' }, contexts: ['support'], as: 'ann' });
        assertEquals(tools.answer.body.names, ['a', 'z']);
        const own = await exec(run, {
            name: 'h',
            mcp: { list: 'tools' },
            as: 'ann',
            headers: { 'MCP-Protocol-Version': '1999-01-01' },
        });
        assertEquals(own.answer.status, 200);
        const get = await exec(run, { name: 'g', mcp: { http: 'GET' }, as: 'ann' });
        assertEquals([get.answer.status, get.answer.headers?.allow], [405, 'POST']);
        const rpcs = seen.filter((s) => s.auth);
        assertEquals(rpcs.map((s) => [s.method, s.version, s.path]), [
            ['initialize', null, '/mcp'],
            ['notifications/initialized', '2026-07-28', '/mcp'],
            ['tools/list', '2026-07-28', '/mcp?contexts=support'],
            ['tools/list', '1999-01-01', '/mcp'],
        ]);
    } finally {
        await app.shutdown();
        await issuer.shutdown();
    }
});

// ---- the generator -------------------------------------------------------------------------------------------

Deno.test('generate: the options file, the generator arguments, the custom verbs, the runner files a fresh run keeps', async () => {
    assertEquals(optionsFile({}), null);
    assertEquals(parse(optionsFile({ flags: 'url' })!), { options: { flags: 'url' } });
    assertEquals(parse(optionsFile({ 'generator-options': { mcp: true, telemetry: 'signals' } })!), {
        options: { mcp: true, telemetry: 'signals' },
    });
    assertEquals(genArgs(GEN, '/m2').slice(-8), [
        'generate',
        '/work/app',
        '--target',
        'nimbus-eventsourcingdb',
        '--model',
        '/m2',
        '--out',
        '/work/app/generated',
    ]);
    assertEquals(genArgs({ ...GEN, wiring: '/w' }).slice(-2), ['--wiring', '/w']);
    assertEquals(customArgs(GEN, ['status', 'order-limit'], '/m').slice(5, 10), [
        '/repo/src/main.ts',
        'custom',
        'status',
        '/work/app',
        'order-limit',
    ]);
    assertEquals(customArgs(GEN, 'status', '/m').slice(6, 9), ['custom', 'status', '/work/app']);
    let threw = false;
    try {
        customArgs(GEN, ['adopt'], '/m');
    } catch {
        threw = true;
    }
    assert(threw);
    for (
        const kept of ['c4side.ts', 'c4mock.ts', 'c4host.ts', 'c4otel.yaml', 'compose.c4.json', 'compose.c4run.json']
    ) {
        assert(isRunnerFile(kept), kept);
    }
    for (const gone of ['compose.yaml', 'deno.lock', '.custom-stubs.json', 'src']) assert(!isRunnerFile(gone), gone);
    const dir = await Deno.makeTempDir({ prefix: 'esdm-gen-' });
    try {
        await Deno.mkdir(`${dir}/out/src`, { recursive: true });
        for (const f of ['c4side.ts', 'compose.c4run.json', 'compose.yaml', '.custom-stubs.json', 'src/main.ts']) {
            await Deno.writeTextFile(`${dir}/out/${f}`, 'x');
        }
        await emptyOutput(`${dir}/out`);
        assertEquals([...Deno.readDirSync(`${dir}/out`)].map((e) => e.name).sort(), [
            'c4side.ts',
            'compose.c4run.json',
        ]);
        await Deno.mkdir(`${dir}/ex/model`, { recursive: true });
        await Deno.mkdir(`${dir}/ex/wiring`, { recursive: true });
        await Deno.writeTextFile(`${dir}/ex/model/a.esdm.yaml`, 'a');
        await Deno.writeTextFile(`${dir}/ex/wiring/auth.yaml`, 'b');
        const copy = await copyModel(`${dir}/ex/model`, `${dir}/copy`);
        assertEquals(copy, `${dir}/copy/model`);
        assertEquals(await Deno.readTextFile(`${copy}/../wiring/auth.yaml`), 'b');
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

Deno.test('stub-file: reads, writes with $marker and deletes through the ledger; fresh is the ledger hash', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-stub-' });
    try {
        const fresh = '// esdm-stub: order-limit 0123456789abcdef\nexport const orderLimit = notImplemented;\n';
        await Deno.mkdir(`${dir}/custom`);
        await Deno.writeTextFile(`${dir}/custom/orderLimit.ts`, fresh);
        const sha = createHash('sha256').update(fresh).digest('hex');
        await Deno.writeTextFile(
            `${dir}/.custom-stubs.json`,
            JSON.stringify({
                version: 1,
                stubs: {
                    'order-limit': {
                        seat: 'command',
                        body: 'custom/orderLimit.ts',
                        sha256: sha,
                        signature: '0123456789abcdef',
                    },
                },
            }),
        );
        const id = (t: string) => t;
        assertEquals((await stubFile(dir, { stub: 'order-limit' }, 'typescript', id)).body, {
            exists: true,
            sha256: sha,
            marker: '0123456789abcdef',
            ledger: sha,
            fresh: true,
        });
        const text = '// $marker\nexport const orderLimit = async () => "ok"; // $B1\n';
        const written = await stubFile(
            dir,
            { stub: 'order-limit', write: { typescript: text } },
            'typescript',
            (t) => t.replace('$B1', 'v'),
        );
        const expected =
            '// esdm-stub: order-limit 0123456789abcdef\nexport const orderLimit = async () => "ok"; // v\n';
        assertEquals(await Deno.readTextFile(`${dir}/custom/orderLimit.ts`), expected);
        assertEquals(written.body.sha256, createHash('sha256').update(expected).digest('hex'));
        assertEquals([written.body.fresh, written.body.marker], [false, '0123456789abcdef']);
        await assertRejects(() => stubFile(dir, { stub: 'order-limit', write: { php: 'x' } }, 'typescript', id));
        await assertRejects(() => stubFile(dir, { stub: 'nope' }, 'typescript', id));
        const deleted = await stubFile(dir, { stub: 'order-limit', delete: true }, 'typescript', id);
        assertEquals(deleted.body, { exists: false, sha256: null, marker: null, ledger: sha, fresh: false });
        assertEquals(
            markerId('x\n// esdm-stub: other 1111111111111111\n// esdm-stub: a 2222222222222222', 'a'),
            '2222222222222222',
        );
        assertEquals(markerId('// esdm-stub: a 12', 'a'), null);
        assertEquals(withMarker('// $marker', 'a', 'f'.repeat(16)), `// esdm-stub: a ${'f'.repeat(16)}`);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

Deno.test('generate, custom: a run without its own generation refuses the keys instead of guessing', async () => {
    const run = testRun(1);
    for (
        const step of [{ name: 'g', generate: {} }, { name: 'c', custom: 'status' }, {
            name: 's',
            'stub-file': { stub: 'x' },
        }]
    ) {
        useScenario({ steps: [{ repeat: 1 }] });
        await runOne(run, step);
    }
    assertEquals(run.misses.map((m) => m.split(':')[0]), ['g', 'c', 's']);
    assertStringIncludes(run.misses[0], 'did not generate');
});

Deno.test('call: the answer keeps the bytes as they came, its text decoded as before (no byte order mark)', async () => {
    const server = serve(() =>
        new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), { headers: { 'content-type': 'text/csv' } })
    );
    try {
        const run = testRun(server.addr.port);
        const { answer: a } = await exec(run, { name: 'x', get: 'x' });
        assertEquals([a.raw, [...a.bytes!]], ['a', [0xef, 0xbb, 0xbf, 0x61]]);
    } finally {
        await server.shutdown();
    }
});
