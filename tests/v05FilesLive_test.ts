// Safe downloads and the upload scan in a running app (R16-1, R16-50 to R16-52), on real stores, with a stand-in clamd.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { live } from './live.ts';
import { type Answer, call, replaceWith, serve } from './v04DoorsKit.ts';
import { fakeClamd, INFECTED_MARK, portalApp, SIGNATURE } from './v05FilesKit.ts';

const apps = { 'nimbus-esdb': await portalApp('nimbus-esdb'), 'nimbus-postgres': await portalApp('nimbus-postgres') };
const both = (name: string, test: Parameters<typeof live>[2]) => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        // The live kit fills every compose variable with a dummy; these take their real defaults here.
        const env = { UPLOAD_SCAN: '', UPLOAD_SCAN_FAIL: '', FILES_CORP: '', FRAME_ANCESTORS: '', DEV_CONSOLE: 'true' };
        live(name, { targets: [target], files: replaceWith(apps[target]), env }, test);
    }
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Uint8Array(64)]);
const PDF = new TextEncoder().encode('%PDF-1.4\n% a small document\n%%EOF\n');
const text = (value: string) => new TextEncoder().encode(value);

const upload = (url: string, command: string, fields: Record<string, string>, file: [string, Uint8Array]) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, JSON.stringify(value));
    form.append(file[0], new Blob([file[1] as Uint8Array<ArrayBuffer>]), 'upload.bin');
    return call(`${url}/listing/${command}`, { method: 'POST', body: form });
};

/** The pending files under UPLOAD_ENDPOINT (R15-49). */
const pending = async (root: string): Promise<number> => {
    let count = 0;
    try {
        for await (const entry of Deno.readDir(`${root}/.meta`)) {
            const meta = JSON.parse(await Deno.readTextFile(`${root}/.meta/${entry.name}`));
            if (meta.state === 'pending') count++;
        }
    } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return count;
};

/** The file id a row of list-companies holds once the projection caught up. */
const fileId = async (url: string, id: string, field: string): Promise<string> => {
    const deadline = Date.now() + 20_000;
    for (;;) {
        const rows = (await call(`${url}/listing/list-companies`)).body;
        const row = (Array.isArray(rows) ? rows : rows?.items ?? []).find((r: Record<string, unknown>) => r.id === id);
        if (typeof row?.[field] === 'string') return row[field];
        assert(Date.now() < deadline, `no ${field} for ${id}: ${JSON.stringify(rows)}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};

const listed = async (url: string, ...ids: string[]): Promise<void> => {
    for (const id of ids) {
        const answer = await call(`${url}/listing/list-company`, {
            method: 'POST',
            body: JSON.stringify({ id, name: `Company ${id}` }),
            headers: { 'content-type': 'application/json' },
        });
        assertEquals(answer.status, 200, answer.text);
    }
};

const uploadsHealth = async (url: string): Promise<string> => (await call(`${url}/health`)).body.status.uploads;

const FILE_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

// blueprint-test: R16-50.download-headers
both(
    'an image shows in place, a PDF and a text download as attachments; CORP cross-origin only on request',
    async (app) => {
        const root = await Deno.makeTempDir({ prefix: 'esdm-files-' });
        let api = await serve(app, { UPLOAD_ENDPOINT: root });
        try {
            await listed(api.url, 'com-1', 'com-2');
            assertEquals((await upload(api.url, 'set-company-logo', { id: 'com-1' }, ['logo', PNG])).status, 200);
            assertEquals(
                (await upload(api.url, 'set-company-brochure', { id: 'com-1' }, ['brochure', PDF])).status,
                200,
            );
            assertEquals(
                (await upload(api.url, 'set-company-brochure', { id: 'com-2' }, ['brochure', text('notes')])).status,
                200,
            );
            const [logo, pdf, txt] = [
                await fileId(api.url, 'com-1', 'logo'),
                await fileId(api.url, 'com-1', 'brochure'),
                await fileId(api.url, 'com-2', 'brochure'),
            ];
            const get = (id: string) => call(`${api.url}/files/${id}`);
            const head = (answer: Answer, name: string) => answer.headers.get(name);
            const png = await get(logo);
            assertEquals(
                [
                    png.status,
                    head(png, 'Content-Type'),
                    head(png, 'Content-Disposition'),
                    head(png, 'Content-Security-Policy'),
                ],
                [200, 'image/png', null, FILE_CSP],
            );
            assertEquals([head(png, 'X-Content-Type-Options'), head(png, 'Cross-Origin-Resource-Policy')], [
                'nosniff',
                'same-origin',
            ]);
            const doc = await get(pdf);
            assertEquals([doc.status, head(doc, 'Content-Type'), head(doc, 'Content-Disposition')], [
                200,
                'application/pdf',
                `attachment; filename="${pdf}.pdf"`,
            ]);
            assertEquals([head(doc, 'Content-Security-Policy'), head(doc, 'X-Content-Type-Options')], [
                FILE_CSP,
                'nosniff',
            ]);
            assertEquals(head(await get(txt), 'Content-Disposition'), `attachment; filename="${txt}.txt"`);
            // Every answer of /files carries the file policy, a refusal too.
            const missing = await get('file_00000000000000000000000000');
            assertEquals([missing.status, head(missing, 'Content-Security-Policy')], [404, FILE_CSP]);
            await api.stop();
            api = await serve(app, { UPLOAD_ENDPOINT: root, FILES_CORP: 'cross-origin' });
            assertEquals(head(await get(logo), 'Cross-Origin-Resource-Policy'), 'cross-origin');
            const crossPdf = await get(pdf);
            assertEquals([head(crossPdf, 'Cross-Origin-Resource-Policy'), head(crossPdf, 'Content-Disposition')], [
                'cross-origin',
                `attachment; filename="${pdf}.pdf"`,
            ]);
        } finally {
            await api.stop();
            await Deno.remove(root, { recursive: true });
        }
    },
);

// blueprint-test: R16-51.scan-verdicts
// blueprint-test: R16-1.scan-before-id
// blueprint-test: R16-52.degraded-until-ping
both(
    'an infected file is 422, a bad field 400 before the scan, a down scanner 503 or open; degraded until a PONG',
    async (app) => {
        const root = await Deno.makeTempDir({ prefix: 'esdm-files-' });
        const clamd = fakeClamd();
        const scan = { UPLOAD_ENDPOINT: root, UPLOAD_SCAN: `clamd://127.0.0.1:${clamd.port}` };
        let api = await serve(app, scan);
        try {
            await listed(api.url, 'com-1', 'com-2');
            const infected = text(`a readme\n${INFECTED_MARK}\n`);
            const refused = await upload(api.url, 'set-company-brochure', { id: 'com-1' }, ['brochure', infected]);
            assertEquals([refused.status, refused.body], [422, {
                error: 'UNPROCESSABLE',
                message: 'brochure: the file is infected',
                details: { errorCode: 'FILE_INFECTED', field: 'brochure', signature: SIGNATURE },
            }]);
            assertEquals(await pending(root), 0);
            const line = api.output().split('\n').find((l) => l.includes('an infected upload was refused')) ?? '';
            for (const part of ['brochure', SIGNATURE, 'anonymous']) assertStringIncludes(line, part);
            assert(!api.output().includes(INFECTED_MARK), 'the log holds the bytes of the file');

            // R16-1: the field check comes before the scan; the scanner never sees the file.
            const scans = clamd.seen.scans;
            const badField = await upload(api.url, 'set-company-brochure', {}, ['brochure', infected]);
            assertEquals([badField.status, badField.body.details.errorCode], [400, 'INVALID_INPUT']);
            assertEquals(badField.body.details.issues.map((issue: { path: string[] }) => issue.path), [['data', 'id']]);
            assertEquals([clamd.seen.scans, await pending(root)], [scans, 0]);

            const clean = await upload(api.url, 'set-company-brochure', { id: 'com-1' }, ['brochure', PDF]);
            assertEquals([clean.status, clamd.seen.scans], [200, scans + 1]);
            assertEquals((await call(`${api.url}/files/${await fileId(api.url, 'com-1', 'brochure')}`)).status, 200);
            assertEquals(await uploadsHealth(api.url), 'ok');

            clamd.stop();
            const closed = await upload(api.url, 'set-company-brochure', { id: 'com-2' }, ['brochure', PDF]);
            assertEquals([closed.status, closed.body.details.errorCode, closed.headers.get('Retry-After')], [
                503,
                'SCAN_UNAVAILABLE',
                '5',
            ]);
            assertEquals(await pending(root), 0);

            // R16-52: the app starts while the scanner is down and says so; R16-51: open keeps the file with a warning.
            await api.stop();
            api = await serve(app, { ...scan, UPLOAD_SCAN_FAIL: 'open' });
            assertEquals(await uploadsHealth(api.url), 'degraded');
            const open = await upload(api.url, 'set-company-brochure', { id: 'com-2' }, ['brochure', PDF]);
            assertEquals(open.status, 200);
            const warning = api.output().split('\n').find((l) => l.includes('UPLOAD_SCAN_FAIL=open')) ?? '';
            assertStringIncludes(warning.toLowerCase(), 'warn');
            clamd.start();
            const deadline = Date.now() + 25_000;
            while (await uploadsHealth(api.url) !== 'ok') {
                assert(Date.now() < deadline, 'the uploads stay degraded after the scanner came back');
                await new Promise((resolve) => setTimeout(resolve, 500));
            }
        } finally {
            clamd.stop();
            await api.stop();
            await Deno.remove(root, { recursive: true });
        }
    },
);
