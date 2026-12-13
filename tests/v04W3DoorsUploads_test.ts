// Uploads in a running app (0012, R15-47 to R15-50): the limit while reading, the kind from the content, pending
// files that a refusal or a crash leaves, and who may read a kept file.

import { assert, assertEquals } from '@std/assert';
import { askApp } from './family.ts';
import { live } from './live.ts';
import { bearer, call, claims, replaceWith, serve, signer, v04App } from './v04DoorsKit.ts';
import { CREATING, exe, GATED, png, postParts, storedFiles } from './v04W3DoorsKit.ts';

const PG = { targets: ['nimbus-postgres' as const] };
const LIMIT = 5_000_000;
const uploads = await v04App('v04-uploads', 'nimbus-postgres', CREATING);

for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
    const files = target === 'nimbus-postgres' ? uploads : await v04App('v04-uploads', target, CREATING);
    // blueprint-test: R15-47.upload-size
    live('a file one byte above upload-max is 413 FILE_TOO_LARGE and no file is stored', {
        targets: [target],
        files: replaceWith(files),
    }, async (app) => {
        const api = await serve(app);
        try {
            const door = api.url + '/listing/set-company-logo';
            const above = await postParts(door, { id: 'c-1', logo: png(LIMIT + 1) });
            assertEquals([above.status, above.body.error, above.body.details], [413, 'BODY_TOO_LARGE', {
                errorCode: 'FILE_TOO_LARGE',
                field: 'logo',
                limit: LIMIT,
            }]);
            assertEquals(await storedFiles(app.dir), []);
            const at = await postParts(door, { id: 'c-1', logo: png(LIMIT) });
            assertEquals(at.status, 200, at.text);
            assertEquals((await storedFiles(app.dir)).length, 1);
        } finally {
            await api.stop();
        }
    });
}

// blueprint-test: R15-48.upload-kind
Deno.test('R15-48.upload-kind: the signatures of 0012 section 2 detect each kind from the first bytes only', async () => {
    const answer = await askApp(
        uploads,
        `
import { fitsKind, sniff, FILE_SNIFF_BYTES } from './src/shared/files.ts';
const bytes = (list) => new Uint8Array(list);
const text = (s) => new TextEncoder().encode(s);
const zip = (name, body) => {
    const n = text(name);
    const b = text(body);
    const h = new Uint8Array(30 + n.length + b.length);
    h.set([0x50, 0x4b, 0x03, 0x04]);
    h[18] = b.length & 0xff; h[19] = b.length >> 8; h[26] = n.length;
    h.set(n, 30); h.set(b, 30 + n.length);
    return h;
};
const late = new Uint8Array(FILE_SNIFF_BYTES + 10).fill(0x41);
late[FILE_SNIFF_BYTES + 2] = 0;
const cut = new Uint8Array(FILE_SNIFF_BYTES + 4).fill(0x41);
cut.set([0xe2, 0x82, 0xac], FILE_SNIFF_BYTES - 1);
const found = {
    png: sniff(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])),
    jpeg: sniff(bytes([0xff, 0xd8, 0xff, 0xe0])),
    gif: sniff(text('GIF89a....')),
    webp: sniff(text('RIFF....WEBPVP8 ')),
    pdf: sniff(text('%PDF-1.7\\n')),
    odt: sniff(zip('mimetype', 'application/vnd.oasis.opendocument.text')),
    docx: sniff(zip('[Content_Types].xml', '<Types/>')),
    zip: sniff(zip('a.txt', 'hello')),
    text: sniff(text('plain words, äöü')),
    exe: sniff(bytes([0x4d, 0x5a, 0x90, 0, 3])),
    nul: sniff(bytes([0x41, 0, 0x42])),
    lateNul: sniff(late),
    cutCharacter: sniff(cut),
};
return {
    found,
    image: Object.fromEntries(Object.entries(found).map(([k, t]) => [k, fitsKind('image', t)])),
    document: Object.fromEntries(Object.entries(found).map(([k, t]) => [k, fitsKind('document', t)])),
};`,
    );
    assertEquals(answer.found, {
        png: 'image/png',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        pdf: 'application/pdf',
        odt: 'application/vnd.oasis.opendocument.text',
        docx: 'application/vnd.openxmlformats-officedocument',
        zip: 'application/zip',
        text: 'text/plain; charset=utf-8',
        exe: 'application/x-msdownload',
        nul: 'application/octet-stream',
        // Only the first FILE_SNIFF_BYTES count: a NUL after them, or a character cut at their end, is still text.
        lateNul: 'text/plain; charset=utf-8',
        cutCharacter: 'text/plain; charset=utf-8',
    });
    const yes = (keys: string[]) => Object.fromEntries(Object.keys(answer.found).map((k) => [k, keys.includes(k)]));
    assertEquals(answer.image, yes(['png', 'jpeg', 'gif', 'webp']));
    assertEquals(answer.document, yes(['pdf', 'odt', 'docx', 'text', 'lateNul', 'cutCharacter']));
});

live('R15-48.upload-kind: a program named logo.png is 415 FILE_KIND and no file is stored', {
    ...PG,
    files: replaceWith(uploads),
}, async (app) => {
    const api = await serve(app);
    try {
        const answer = await postParts(api.url + '/listing/set-company-logo', { id: 'c-1', logo: exe() });
        assertEquals([answer.status, answer.body.error, answer.body.details], [415, 'UNSUPPORTED_MEDIA_TYPE', {
            errorCode: 'FILE_KIND',
            field: 'logo',
            found: 'application/x-msdownload',
        }]);
        assertEquals(await storedFiles(app.dir), []);
    } finally {
        await api.stop();
    }
});

live('a text part in an upload field is 400 with the issue rule upload', { ...PG, files: replaceWith(uploads) }, async (
    app,
) => {
    const api = await serve(app);
    try {
        const answer = await postParts(api.url + '/listing/set-company-logo', { id: 'c-1', logo: 'file_01JX' });
        assertEquals([answer.status, answer.body.error, answer.body.details.errorCode], [
            400,
            'INVALID_INPUT',
            'INVALID_INPUT',
        ]);
        assertEquals(answer.body.details.issues.map((i: { path: string[]; rule: string }) => [i.path, i.rule]), [
            [['data', 'logo'], 'upload'],
        ]);
        assertEquals(await storedFiles(app.dir), []);
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-49.pending-files
live('a refused command leaves no file, and a pending file of a crash is swept at boot', {
    ...PG,
    files: replaceWith(uploads),
}, async (app) => {
    // What a crash between the store and the keep leaves: bytes and a pending record, older than PENDING_FILE_MS.
    const id = 'file_01JA0000000000000000000000';
    await Deno.mkdir(`${app.dir}/files/.meta`, { recursive: true });
    await Deno.mkdir(`${app.dir}/files/_`, { recursive: true });
    await Deno.writeFile(`${app.dir}/files/_/${id}`, png());
    const meta = { path: `_/${id}`, type: 'image/png', size: 64, public: true, state: 'pending' };
    await Deno.writeTextFile(
        `${app.dir}/files/.meta/${id}.json`,
        JSON.stringify({ ...meta, at: Date.now() - 3_700_000 }),
    );
    const young = 'file_01JA0000000000000000000001';
    await Deno.writeFile(`${app.dir}/files/_/${young}`, png());
    await Deno.writeTextFile(
        `${app.dir}/files/.meta/${young}.json`,
        JSON.stringify({ ...meta, path: `_/${young}`, at: Date.now() }),
    );
    const api = await serve(app);
    try {
        assertEquals(await storedFiles(app.dir), [`_/${young}`]);
        const door = api.url + '/listing/set-company-logo';
        const first = await postParts(door, { id: 'c-1', logo: png() });
        assertEquals(first.status, 200, first.text);
        const kept = await storedFiles(app.dir);
        assertEquals(kept.length, 2);
        // The same company again: the create is refused, its file goes before the answer.
        const again = await postParts(door, { id: 'c-1', logo: png() });
        assertEquals([again.status, again.body.error], [409, 'CONFLICT']);
        assertEquals(await storedFiles(app.dir), kept);
    } finally {
        await api.stop();
    }
});

const key = await signer('EdDSA');
const gated = await v04App('v04-uploads', 'nimbus-postgres', GATED);

// blueprint-test: R15-50.file-read-access
live('another tenant reads the file 403, the own tenant reads it, a public file needs no token', {
    ...PG,
    files: replaceWith(gated),
    env: { AUTH_PUBLIC_KEY: key.publicPem },
}, async (app) => {
    const api = await serve(app);
    try {
        const own = bearer(await key.sign(claims({ tenant: 'c-1' })));
        const other = bearer(await key.sign(claims({ tenant: 'c-2' })));
        const stored = await postParts(api.url + '/listing/set-company-logo', { id: 'c-1', logo: png(100) }, own);
        assertEquals(stored.status, 200, stored.text);
        const fileId = (await app.ask(
            `const { MongoClient } = await import('mongodb');
const client = new MongoClient(Deno.env.get('MONGO_URL'));
try {
    for (let i = 0; i < 100; i++) {
        const row = await client.db(Deno.env.get('MONGO_DB')).collection('rm_companies').findOne({ id: 'c-1' });
        if (row?.logo) return row.logo;
        await new Promise((r) => setTimeout(r, 100));
    }
    return null;
} finally {
    await client.close();
}`,
        )) as string;
        assert(/^file_[0-9A-Z]{26}$/.test(fileId), `the row holds a file id: ${fileId}`);
        const mine = await call(`${api.url}/files/${fileId}`, { headers: own });
        assertEquals([mine.status, mine.headers.get('content-type'), mine.headers.get('cache-control')], [
            200,
            'image/png',
            'private, no-store',
        ]);
        const theirs = await call(`${api.url}/files/${fileId}`, { headers: other });
        assertEquals([theirs.status, theirs.body.details.errorCode], [403, 'ACCESS_DENIED']);
        const anonymous = await call(`${api.url}/files/${fileId}`);
        assertEquals(anonymous.status, 403);
        const unknown = await call(`${api.url}/files/file_01JA0000000000000000000009`, { headers: own });
        assertEquals(unknown.status, 404);
    } finally {
        await api.stop();
    }
});

live('R15-50.file-read-access: a file whose every setting command is public answers without a token', {
    ...PG,
    files: replaceWith(uploads),
}, async (app) => {
    const api = await serve(app);
    try {
        const stored = await postParts(api.url + '/listing/set-company-logo', { id: 'c-9', logo: png(80) });
        assertEquals(stored.status, 200, stored.text);
        const [path] = await storedFiles(app.dir);
        const fileId = path.split('/').at(-1)!;
        const read = await call(`${api.url}/files/${fileId}`);
        assertEquals([read.status, read.headers.get('content-type'), read.headers.get('cache-control')], [
            200,
            'image/png',
            'public, max-age=300',
        ]);
        assertEquals(read.text.length > 0, true);
    } finally {
        await api.stop();
    }
});
