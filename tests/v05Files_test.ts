// Safe downloads and the upload scan without stores (R16-50 to R16-52): the download headers, the scan settings, the
// clamd frames and answers of the vector, and the exit of a bad setting.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { askApp, writeFiles } from './family.ts';
import { removeApp } from './removeApp.ts';
import { fileScanPart } from '../src/adapter/nimbus/v05/fileScan.ts';
import { PORTAL, portalApp, portalModel } from './v05FilesKit.ts';

const VECTOR = JSON.parse(await Deno.readTextFile(new URL('./v05/clamd.json', import.meta.url)));
const app = await portalApp('nimbus-esdb');

Deno.test('the part is on exactly in apps with an upload field', async () => {
    assert(fileScanPart.used(await portalModel()));
    const noUploads = PORTAL.replaceAll('esdm-extensions.io/upload', 'esdm-extensions.io/note');
    assert(!fileScanPart.used(await portalModel(noUploads)));
});

// blueprint-test: R16-50.download-headers
Deno.test('an image shows in place, any other file is an attachment named by its id; CORP only for public files', async () => {
    const answer = await askApp(
        app,
        `
import { fileHeaders } from './src/shared/fileScan.ts';
const base = { 'Content-Type': 'x', 'X-Content-Type-Options': 'nosniff' };
const of = (type, pub, corp) => fileHeaders(base, { id: 'file_01', type, public: pub }, corp);
return {
    png: of('image/png', true, 'same-origin'),
    webp: of('image/webp', true, 'cross-origin'),
    pdf: of('application/pdf', true, 'cross-origin'),
    text: of('text/plain; charset=utf-8', false, 'cross-origin'),
    odt: of('application/vnd.oasis.opendocument.text', false, 'same-origin'),
    docx: of('application/vnd.openxmlformats-officedocument.wordprocessingml.document', false, 'same-origin'),
    zip: of('application/zip', true, 'same-origin'),
    exe: of('application/x-msdownload', true, 'same-origin'),
};`,
    );
    const csp = "default-src 'none'; frame-ancestors 'none'; sandbox";
    for (const headers of Object.values(answer) as Record<string, string>[]) {
        assertEquals(headers['Content-Security-Policy'], csp);
        assertEquals(headers['X-Content-Type-Options'], 'nosniff');
    }
    assertEquals(answer.png['Content-Disposition'], undefined);
    assertEquals(answer.webp['Content-Disposition'], undefined);
    assertEquals(answer.pdf['Content-Disposition'], 'attachment; filename="file_01.pdf"');
    assertEquals(answer.text['Content-Disposition'], 'attachment; filename="file_01.txt"');
    assertEquals(answer.odt['Content-Disposition'], 'attachment; filename="file_01.odt"');
    assertEquals(answer.docx['Content-Disposition'], 'attachment; filename="file_01.docx"');
    assertEquals(answer.zip['Content-Disposition'], 'attachment; filename="file_01.bin"');
    assertEquals(answer.exe['Content-Disposition'], 'attachment; filename="file_01.bin"');
    // A public file with FILES_CORP=cross-origin; a private one never, whatever the setting.
    assertEquals(answer.webp['Cross-Origin-Resource-Policy'], 'cross-origin');
    assertEquals(answer.pdf['Cross-Origin-Resource-Policy'], 'cross-origin');
    assertEquals(answer.text['Cross-Origin-Resource-Policy'], 'same-origin');
    assertEquals(answer.png['Cross-Origin-Resource-Policy'], 'same-origin');
});

// blueprint-test: R16-51.scan-settings
Deno.test('UPLOAD_SCAN takes clamd://host:port or unix:///path, UPLOAD_SCAN_FAIL closed or open', async () => {
    const answer = await askApp(
        app,
        `
import { filesCorp, scanFail, scanTarget } from './src/shared/fileScan.ts';
const attempt = (read) => { try { return read(); } catch (error) { return 'refused: ' + error.message; } };
return {
    targets: input.targets.map((text) => attempt(() => scanTarget(text))),
    fails: input.fails.map((text) => attempt(() => scanFail(text))),
    corps: input.corps.map((text) => attempt(() => filesCorp(text))),
};`,
        {
            targets: [
                '',
                'clamd://clamd:3310',
                'clamd://10.0.0.5:3310',
                'clamd://[::1]:3310',
                'unix:///run/clamd/clamd.sock',
                'http://clamd:3310',
                'clamd://clamd',
                'clamd://clamd:70000',
                'unix://relative.sock',
            ],
            fails: ['', 'closed', 'open', 'maybe'],
            corps: ['', 'same-origin', 'cross-origin', 'anyone'],
        },
    );
    assertEquals(answer.targets.slice(0, 5), [
        null,
        { transport: 'tcp', hostname: 'clamd', port: 3310 },
        { transport: 'tcp', hostname: '10.0.0.5', port: 3310 },
        { transport: 'tcp', hostname: '::1', port: 3310 },
        { transport: 'unix', path: '/run/clamd/clamd.sock' },
    ]);
    for (const refused of answer.targets.slice(5)) assertStringIncludes(refused, 'refused: UPLOAD_SCAN ');
    assertEquals(answer.fails.slice(0, 3), ['closed', 'closed', 'open']);
    assertStringIncludes(answer.fails[3], 'refused: UPLOAD_SCAN_FAIL');
    assertEquals(answer.corps.slice(0, 3), ['same-origin', 'same-origin', 'cross-origin']);
    assertStringIncludes(answer.corps[3], 'refused: FILES_CORP');
});

// blueprint-test: R16-51.scan-settings
Deno.test('a bad UPLOAD_SCAN or UPLOAD_SCAN_FAIL ends the app with exit 78 before any store opens', async () => {
    const dir = await writeFiles(app);
    try {
        for (
            const [env, name] of [
                [{ UPLOAD_SCAN: 'http://clamd:3310' }, 'UPLOAD_SCAN'],
                [{ UPLOAD_SCAN: 'clamd://clamd:3310', UPLOAD_SCAN_FAIL: 'maybe' }, 'UPLOAD_SCAN_FAIL'],
                [{ FILES_CORP: 'anyone' }, 'FILES_CORP'],
            ] as const
        ) {
            const out = await new Deno.Command(Deno.execPath(), {
                args: ['run', '-A', '--no-check', 'src/main.ts'],
                cwd: dir,
                env: { LOG_LEVEL: 'info', OTEL_SDK_DISABLED: 'true', ...env },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            assertEquals(out.code, 78, new TextDecoder().decode(out.stderr));
            assertStringIncludes(new TextDecoder().decode(out.stderr), `configuration error: ${name} `);
        }
    } finally {
        await removeApp(dir);
    }
});

// blueprint-test: R16-52.clamd-protocol
Deno.test('zINSTREAM frames, zPING and the three answer kinds follow the vector', async () => {
    const answer = await askApp(
        app,
        `
import { instreamFrames, ping, scanBytes, verdictOf } from './src/shared/fileScan.ts';
const hex = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (text) => new Uint8Array(text.match(/../g)?.map((h) => parseInt(h, 16)) ?? []);
const joined = (parts) => {
    const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.byteLength; }
    return all;
};
const inputOf = (c) => c.inputHex !== undefined
    ? fromHex(c.inputHex)
    : Uint8Array.from({ length: c.inputLength }, (_, i) => (i * 7 + 3) % 256);
const sha = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const frames = [];
for (const c of input.instream) {
    const stream = joined([...instreamFrames(inputOf(c))]);
    frames.push({ name: c.name, length: stream.byteLength, sha: await sha(stream), hex: c.streamHex === undefined ? undefined : hex(stream) });
}
// A stand-in clamd on a socket: it keeps what it was sent and answers the vector's answers in turn.
const answers = [input.ping.answer, ...input.answers.map((a) => a.answer)];
const got = [];
const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
const served = (async () => {
    for (const text of answers) {
        const conn = await listener.accept();
        const parts = [];
        const buffer = new Uint8Array(65536);
        let ended = false;
        while (!ended) {
            const n = await conn.read(buffer);
            if (n === null) break;
            parts.push(buffer.slice(0, n));
            const all = joined(parts);
            ended = hex(all.subarray(0, 6)) === input.ping.requestHex ||
                (all.byteLength >= 14 && hex(all.subarray(all.byteLength - 4)) === '00000000' && got.length > 0 &&
                    all.byteLength === input.expectLength);
            if (got.length === 0 && all.byteLength >= 6) ended = true;
        }
        got.push(joined(parts));
        await conn.write(new TextEncoder().encode(text));
        conn.close();
    }
})();
const target = { transport: 'tcp', hostname: '127.0.0.1', port: listener.addr.port };
const pong = await ping(target);
const big = inputOf(input.instream.find((c) => c.name === 'three-chunks'));
const verdicts = [];
for (let i = 0; i < input.answers.length; i++) verdicts.push(await scanBytes(target, big, 5000));
await served;
listener.close();
return {
    frames,
    pong,
    pingSent: hex(got[0]),
    streamSent: await Promise.all(got.slice(1).map(async (b) => ({ length: b.byteLength, sha: await sha(b) }))),
    parsed: input.answers.map((a) => verdictOf(a.answer)),
    verdicts,
};`,
        {
            ...VECTOR,
            expectLength: VECTOR.instream.find((c: { name: string }) => c.name === 'three-chunks').streamLength,
        },
    );
    for (const c of VECTOR.instream) {
        const frame = answer.frames.find((f: { name: string }) => f.name === c.name);
        assertEquals([frame.length, frame.sha], [c.streamLength, c.streamSha256], c.name);
        if (c.streamHex !== undefined) assertEquals(frame.hex, c.streamHex, c.name);
    }
    assertEquals([answer.pong, answer.pingSent], [true, VECTOR.ping.requestHex]);
    const three = VECTOR.instream.find((c: { name: string }) => c.name === 'three-chunks');
    for (const sent of answer.streamSent) assertEquals(sent, { length: three.streamLength, sha: three.streamSha256 });
    const expected = VECTOR.answers.map((a: { verdict: string; signature?: string }) =>
        a.verdict === 'infected' ? { kind: 'infected', signature: a.signature } : { kind: a.verdict }
    );
    const kinds = (list: { kind: string; signature?: string }[]) =>
        list.map((v) => v.kind === 'error' ? { kind: 'error' } : v);
    assertEquals(kinds(answer.parsed), expected);
    assertEquals(kinds(answer.verdicts), expected);
});
