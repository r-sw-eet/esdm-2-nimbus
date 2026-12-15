// The personal data export without stores (0019): the stored ZIP and its CRC-32 vector, the Accept rule, the subject
// bucket, the masking of an event, the source of a value, the generated door and the part's silence on other models.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import * as rules from '../src/adapter/nimbus/runtime/personalRules.ts';
import { bytesEntry, crc32, zipPieces } from '../src/adapter/nimbus/runtime/zip.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

const generatedRuntime = async () => {
    const dir = await privateApp('0019-personal-data-export');
    try {
        const out = await generateApp(dir, 'nimbus-postgres');
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const vector = JSON.parse(await Deno.readTextFile(new URL('./v06/zip-crc.json', import.meta.url))) as {
    crc32: { text: string; crc: number }[];
    archive: { at: string; entries: { name: string; text: string }[]; hex: string };
};

const collect = async (pieces: AsyncIterable<Uint8Array>): Promise<Uint8Array> => {
    const parts: Uint8Array[] = [];
    for await (const piece of pieces) parts.push(piece);
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.byteLength;
    }
    return out;
};

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

// blueprint-test: R17-125.zip
Deno.test('CRC-32 and the stored ZIP match the vector computed with Python zlib and zipfile', async () => {
    const encoder = new TextEncoder();
    for (const { text, crc } of vector.crc32) {
        assertEquals(crc32(encoder.encode(text)), crc, text);
        // In two pieces, as a file is read.
        const bytes = encoder.encode(text);
        const half = Math.floor(bytes.length / 2);
        assertEquals(crc32(bytes.subarray(half), crc32(bytes.subarray(0, half))), crc, text);
    }
    const { at, entries } = vector.archive;
    const zip = await collect(
        zipPieces(entries.map((e) => bytesEntry(e.name, encoder.encode(e.text))), Date.parse(at)),
    );
    assertEquals(hex(zip), vector.archive.hex);
});

// blueprint-test: R17-125.zip
Deno.test('an independent reader (Python zipfile) opens the archive and checks every CRC', async () => {
    const entries = [
        bytesEntry('personal-data.json', new TextEncoder().encode('{"subject":"c-42","complete":true}')),
        bytesEntry('files/file_01', Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7919) % 251)),
    ];
    const zip = await collect(zipPieces(entries, Date.UTC(2026, 11, 15, 8, 0, 0)));
    const path = await Deno.makeTempFile({ suffix: '.zip' });
    try {
        await Deno.writeFile(path, zip);
        const script = 'import sys, zipfile, hashlib\n' +
            'z = zipfile.ZipFile(sys.argv[1])\n' +
            'assert z.testzip() is None\n' +
            'for i in z.infolist(): print(i.filename, i.compress_type, i.file_size, ' +
            'hashlib.sha256(z.read(i)).hexdigest())\n';
        const out = await new Deno.Command('python3', { args: ['-I', '-c', script, path] }).output();
        assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
        const lines = new TextDecoder().decode(out.stdout).trim().split('\n');
        assertEquals(lines.length, 2);
        assertEquals(lines[0].split(' ').slice(0, 3), ['personal-data.json', '0', '34']);
        const sha = hex(
            new Uint8Array(
                await crypto.subtle.digest(
                    'SHA-256',
                    await entries[1].bytes()
                        [Symbol.asyncIterator]().next().then((r) => r.value as BufferSource),
                ),
            ),
        );
        assertEquals(lines[1].split(' '), ['files/file_01', '0', '70000', sha]);
    } finally {
        await Deno.remove(path);
    }
});

// blueprint-test: R17-122.acting-refused
Deno.test('Accept: JSON when absent or any, ZIP when asked, anything else is no format (406)', () => {
    const { formatOf } = rules;
    assertEquals(formatOf(null), 'json');
    assertEquals(formatOf('*/*'), 'json');
    assertEquals(formatOf('application/json'), 'json');
    assertEquals(formatOf('application/zip'), 'zip');
    assertEquals(formatOf('application/json;q=0.5, application/zip'), 'zip');
    assertEquals(formatOf('text/html'), null);
    assertEquals(formatOf('application/zip;q=0'), null);
});

// blueprint-test: R17-129.rate-per-subject-and-caller
Deno.test('three exports per hour per subject and caller; another caller has its own bucket', () => {
    const { takeSubjectToken } = rules;
    const t0 = 1_000_000_000_000;
    const key = (caller: string) => `personal-data|subject|s-1|${caller}`;
    for (let i = 0; i < 3; i++) assertEquals(takeSubjectToken(key('a'), t0), 0);
    const wait = takeSubjectToken(key('a'), t0);
    assertEquals(wait, 1200);
    assertEquals(takeSubjectToken(key('b'), t0), 0);
    assertEquals(takeSubjectToken('personal-data|subject|s-2|a', t0), 0);
    assertEquals(takeSubjectToken(key('a'), t0 + 1_200_000), 0);
    assert(takeSubjectToken(key('a'), t0 + 1_200_000) > 0);
});

const TYPE = {
    name: 'inquiry-sent',
    context: 'customers',
    aggregate: 'inquiry',
    fields: [
        ['id', 'none'],
        ['message', 'personal'],
        ['contactName', 'personal'],
        ['secret', 'secret'],
    ],
} as const;
const EVENT = {
    id: '7',
    time: '2026-12-15T08:00:00.000Z',
    type: 'shop.customers.inquiry.inquiry-sent',
    subject: '/inquiry/q-1',
    data: {
        id: 'q-1',
        message: { $personal: 'c-42' },
        contactName: { $personal: 'c-77' },
        secret: { $secret: 'inquiry/q-1/secret' },
    },
    caller: { subject: 'c-42', tenant: 't-1' },
    key: '7',
    version: 1,
};
const ROWS = [
    { key: '7', subject: 'c-42', type: EVENT.type, data: { message: 'Where?' } },
    { key: '7', subject: 'c-77', type: EVENT.type, data: { contactName: 'Cy' } },
];

// blueprint-test: R17-126.other-person-masked
Deno.test(
    'an event shows the subject its own value and masks the other person, the same for every reader',
    () => {
        const { eventData } = rules;
        assertEquals(eventData(EVENT, TYPE, ROWS, 'c-42'), {
            id: 'q-1',
            message: 'Where?',
            contactName: { masked: true },
            secret: { secret: true },
        });
        assertEquals(eventData(EVENT, TYPE, ROWS, 'c-77'), {
            id: 'q-1',
            message: { masked: true },
            contactName: 'Cy',
            secret: { secret: true },
        });
        // After forget the row is gone: the subject's own value is erased, never shown.
        assertEquals(eventData(EVENT, TYPE, ROWS.slice(1), 'c-42').message, { erased: true });
    },
);

// blueprint-test: R17-124.history-and-source
Deno.test('a value is self, system or other by the caller of its event', () => {
    const { sourceOf } = rules;
    assertEquals(sourceOf({ subject: 'c-42' }, 'c-42'), 'self');
    assertEquals(sourceOf({ subject: null, system: 'custom-fields' }, 'c-42'), 'system');
    assertEquals(sourceOf({ subject: 'po-1' }, 'c-42'), 'other');
    assertEquals(sourceOf(null, 'c-42'), 'other');
});

// blueprint-test: R17-121.access-rule
privateTest(
    'the example gets the door, its rule, the record context and the audit index without an audit door',
    async () => {
        const files = await generatedRuntime();
        const model = files.get('src/personalExport.ts')!;
        assertStringIncludes(model, "actors: ['customer', 'privacy-officer'],");
        assertStringIncludes(model, 'refusesActingAs: true,');
        assertStringIncludes(model, 'rule: (subject, caller) =>');
        assertStringIncludes(files.get('src/http.ts')!, 'personalExportRoutes(app, PERSONAL_EXPORT);');
        assertStringIncludes(files.get('src/http.ts')!, 'jobRoutes(app);');
        assertStringIncludes(files.get('src/main.ts')!, "await atBoot('audit index', prepareAuditIndex);");
        assert(files.has('src/auditModel.ts') && files.has('src/eventstore/jobs.ts') && files.has('src/shared/zip.ts'));
        const openapi = JSON.parse(files.get('openapi.json')!);
        assert(
            openapi.paths['/personal-data/{subject}'] !== undefined && openapi.paths['/personal-data/me'] !== undefined,
        );
        assert(openapi.components.schemas.PersonalDataExport !== undefined);
    },
);
