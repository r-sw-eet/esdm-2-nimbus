// The fixups of nimbus 0.6 that came out of the lane reports (lane G06): the rate of the host link doors, the app
// role script of every PostgreSQL service, one write of the calls module, the files volume of the production stack,
// the font in the SBOM, the `custom` task, the earlier type names in `ops`, an app with both exports, and the shared
// dev clock of the worker role.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import denoJson from '../deno.json' with { type: 'json' };
import { GeneratedProject } from '../src/adapter/adapter.ts';
import { EXTERNAL_CALLS_PATH } from '../src/adapter/nimbus/externalEmitter.ts';
import { type Part05, PARTS, setPartsOverride } from '../src/adapter/nimbus/parts.ts';
import { PDF_FONT } from '../src/adapter/nimbus/v06/exportPdf.ts';
import { withApp } from './live.ts';
import { removeApp } from './removeApp.ts';
import { writeFiles } from './family.ts';
import { bearer, call, claims, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { auditApp, MODEL as AUDIT_MODEL } from './v05AuditKit.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

const ROOT = new URL('../', import.meta.url).pathname;

/** The files of a private example, changed by `edit` before it generates. */
const exampleFiles = async (
    example: string,
    target: string,
    edit: (dir: string) => Promise<void> = () => Promise.resolve(),
): Promise<Map<string, string>> => {
    const dir = await privateApp(example);
    try {
        await edit(dir);
        const out = await generateApp(dir, target);
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

// ---- HOST-3: the complete doors answer 429 past HOST_LINK_RATE ----

// blueprint-test: R17-148.link-rate
privateTest('the complete doors of a host app take 10 per hour per caller, the other link doors no limit', async () => {
    const files = await exampleFiles('0011-host-platforms', 'nimbus-postgres');
    await withApp('nimbus-postgres', { files: replaceWith(files) }, async (app) => {
        const taken = await app.ask(`import { LIMITS } from './src/limits.ts';
import { bucketSpecs, installLimits, rateSettings, takeTokens } from './src/shared/rateLimit.ts';
import { limitOf } from './src/shared/rateSettings.ts';
installLimits(LIMITS);
const caller = { subject: 'chat:u1', tenant: 't1' };
const out = {};
for (const door of ['access/complete-host-link', 'access/complete-account-link', 'access/start-host-link']) {
    const limit = limitOf(door, LIMITS, rateSettings());
    if (limit === null) {
        out[door] = null;
        continue;
    }
    let passed = 0;
    for (let i = 0; i < 11; i++) if (takeTokens(bucketSpecs(door, limit, caller, '127.0.0.1', rateSettings())).passed) passed++;
    out[door] = passed;
}
return out;`);
        assertEquals(taken, {
            'access/complete-host-link': 10,
            'access/complete-account-link': 10,
            'access/start-host-link': null,
        });
    });
});

// ---- HOST-4: every PostgreSQL service of an EventSourcingDB app gets its app role ----

Deno.test('an EventSourcingDB app that needs PostgreSQL only through a part ships the app role script', async () => {
    const part: Part05 = { release: '0.6', moduleNames: [], used: () => true, needsPostgres: () => true };
    setPartsOverride([...PARTS, part]);
    try {
        const out = await generateApp(`${ROOT}examples/todo`, 'nimbus-eventsourcingdb');
        assertEquals(out.code, 0, out.log.join('\n'));
        assertStringIncludes(out.files.get('compose.yaml')!, './postgres/app-role.sh:/docker-entrypoint-initdb.d/');
        assert(out.files.has('postgres/app-role.sh'), 'the service mounts a script the app does not ship');
    } finally {
        setPartsOverride(null);
    }
});

// ---- MAIL: the calls module is written once, with the templates ----

privateTest('a model with mail templates writes the calls module once, and that one renders the mail', async () => {
    const adds = new Map<string, number>();
    const add = GeneratedProject.prototype.add;
    GeneratedProject.prototype.add = function (path: string, text: string): void {
        adds.set(path, (adds.get(path) ?? 0) + 1);
        add.call(this, path, text);
    };
    let files: Map<string, string>;
    try {
        files = await exampleFiles('0014-mail-content', 'nimbus-eventsourcingdb');
    } finally {
        GeneratedProject.prototype.add = add;
    }
    assertEquals(adds.get(EXTERNAL_CALLS_PATH), 1);
    assertStringIncludes(files.get(EXTERNAL_CALLS_PATH)!, 'renderMail(');
});

// ---- EXP: the production stack mounts the files volume of the exports ----

privateTest('an app with exports and no uploads mounts the files volume in compose.prod.yaml too', async () => {
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
        const files = await exampleFiles('0008-export-import', target);
        assert(!files.has('src/files.ts'), 'the example has no uploads');
        assertStringIncludes(files.get('compose.yaml')!, 'files-data:/app/files');
        const prod = files.get('compose.prod.yaml')!;
        assertStringIncludes(prod, 'files-data:/app/files', target);
        assertStringIncludes(prod, '\n  files-data:', target);
    }
});

// ---- PDF: the font the app ships outside deno.lock is in the SBOM with its licence ----

const sha256 = async (path: string): Promise<string> => {
    const out = await new Deno.Command('openssl', { args: ['dgst', '-sha256', '-r', path], stdout: 'piped' }).output();
    return new TextDecoder().decode(out.stdout).split(' ')[0];
};

privateTest('the SBOM lists the embedded font as a file with its hash and the OFL licence', async () => {
    const files = await exampleFiles('0008-export-import', 'nimbus-postgres');
    const listed = JSON.parse(files.get('ops/sbom-files.json')!);
    const font = `${ROOT}src/adapter/nimbus/runtime/fonts/${PDF_FONT}`;
    assertEquals(listed, [{
        path: 'src/shared/pdfFont.ts',
        name: 'Noto Sans Regular',
        version: '2.015',
        licence: 'OFL-1.1',
        sha256: await sha256(font),
    }]);
    assertStringIncludes(files.get('Dockerfile')!, 'COPY ops/sbom-files.json ops/sbom-files.json');
    const dir = await writeFiles(new Map([['ops/sbom.ts', files.get('ops/sbom.ts')!]]), {});
    try {
        const sbom = await import(`file://${dir}/ops/sbom.ts`);
        assertEquals(sbom.fileComponents(listed), [{
            type: 'file',
            'bom-ref': 'file:src/shared/pdfFont.ts',
            name: 'Noto Sans Regular',
            version: '2.015',
            hashes: [{ alg: 'SHA-256', content: listed[0].sha256 }],
            licenses: [{ license: { id: 'OFL-1.1' } }],
        }]);
    } finally {
        await removeApp(dir);
    }
});

// ---- STUB: `deno task custom` ----

Deno.test('the generator has the task custom, and its usage names it', async () => {
    assertStringIncludes((denoJson.tasks as Record<string, string>).custom, 'src/main.ts custom');
    const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '--allow-read', `${ROOT}src/main.ts`, 'help'],
        stdout: 'piped',
    }).output();
    const usage = new TextDecoder().decode(out.stdout);
    assertStringIncludes(usage, 'deno task custom status <app-dir>');
    assertStringIncludes(usage, 'deno task custom adopt <app-dir> <name>');
});

// ---- VER2: an ops verb that filters by type reads the earlier names too (R17-96) ----

/** `profile-changed` is version 2, stored as `profile-edited` before. */
const AUDIT_VERSIONS = `${AUDIT_MODEL}---
apiVersion: schema.esdm.io/versions/v1
kind: versions
name: profile-changed-versions
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
event: profile-changed
current: 2
steps:
  2:
    - was: { type: profile-edited }
`;

// blueprint-test: R17-96.was-names
Deno.test('nimbus-postgres: ops rebuild-audit-index indexes an event stored under an earlier type name', async () => {
    const key = await signer('EdDSA');
    const support = await key.sign(claims({ sub: 'u-sup', tenant: undefined, roles: ['support-agent'] }));
    const admin = await key.sign(claims({ sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] }));
    const generated = await auditApp('nimbus-postgres', AUDIT_VERSIONS);
    await withApp('nimbus-postgres', {
        files: replaceWith(generated),
        env: { AUTH_PUBLIC_KEY: key.publicPem, SECRETS_KEY: '01'.repeat(32), SECRETS_KEYS_OLD: '' },
    }, async (app) => {
        const api = await serve(app);
        try {
            const writes: [string, unknown, string][] = [
                ['companies/list-company', { id: 'c-a', name: 'Alpha', phone: '+4955501' }, support],
                [
                    'companies/change-company-profile',
                    { id: 'c-a', name: 'Alpha 2', phone: '+4955502', iban: 'DE02120300000000202051' },
                    admin,
                ],
            ];
            for (const [path, body, as] of writes) {
                const answer = await postJson(`${api.url}/${path}`, body, bearer(as));
                assertEquals(answer.status, 200, `${path}: ${answer.text}`);
            }
            const record = await call(`${api.url}/audit/companies/company/c-a`, { headers: bearer(admin) });
            assertEquals(record.body.total, 2, record.text);
        } finally {
            await api.stop();
        }
        const rebuilt = await app.ask(`import postgres from 'postgres';
const sql = postgres(Deno.env.get('POSTGRES_URL'), { max: 1, onnotice: () => {} });
// The event as an earlier release stored it: under the name of version 1.
const moved = await sql.unsafe(
    "UPDATE eventstore SET event = 'directory.company.profile-edited', event_version = 1 " +
        "WHERE event = 'directory.company.profile-changed'",
);
await sql.end();
return { moved: moved.count, rebuilt: (await ops('rebuild-audit-index')).answer };`);
        assertEquals(rebuilt.moved, 1);
        assertEquals(rebuilt.rebuilt, { rebuilt: 'audit-index', rows: 2 });
    });
});

// ---- PDE: an app with both `export` and `personal-export` ----

privateTest('a model with both export and personal-export generates and type-checks on both targets', async () => {
    const edit = async (dir: string) => {
        const path = `${dir}/model/shop.esdm.yaml`;
        const text = await Deno.readTextFile(path);
        const marked = text.replace(
            '    esdm-extensions.io/rows: row.customerId = caller.subject\n',
            '    esdm-extensions.io/rows: row.customerId = caller.subject\n    esdm-extensions.io/export: csv, json\n',
        );
        assert(marked !== text, 'the query my-inquiries moved');
        await Deno.writeTextFile(path, marked);
    };
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
        const files = await exampleFiles('0019-personal-data-export', target, edit);
        assert(files.has('src/exports.ts') && files.has('src/personalExport.ts'), [...files.keys()].join(' '));
        const modules = JSON.parse(files.get('modules.json')!).modules;
        for (const id of ['jobs', 'cells', 'exports', 'personalExport']) assert(modules[id] !== false, id);
        const dir = await writeFiles(files, {});
        try {
            const out = await new Deno.Command(Deno.execPath(), {
                args: ['check', 'src/main.ts', 'src/worker.ts', 'src/ops.ts'],
                cwd: dir,
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            assert(out.success, `${target}: ${new TextDecoder().decode(out.stderr)}`);
        } finally {
            await removeApp(dir);
        }
    }
});

// ---- the dev clock of the worker role ----

privateTest(
    'nimbus-postgres: advance-clock in one process reaches the worker process through the lead it stored',
    async () => {
        const files = await exampleFiles('0016-live-app-events', 'nimbus-postgres');
        assertStringIncludes(files.get('src/main.ts')!, "await atBoot('app clock'");
        assertStringIncludes(files.get('src/main.ts')!, '[startClockFollow()');
        await withApp('nimbus-postgres', { files: replaceWith(files) }, async (app) => {
            const env = { DEV_CONSOLE: 'true' };
            const api = await app.ask(
                `import { initMongoDB } from './src/mongodb.ts';
import { advanceClock, clockAhead } from './src/shared/clock.ts';
initMongoDB();
await advanceClock(90_000);
return clockAhead();`,
                null,
                env,
            );
            assertEquals(api, 90_000);
            const worker = await app.ask(
                `import { initMongoDB } from './src/mongodb.ts';
import { clockAhead, followClock } from './src/shared/clock.ts';
initMongoDB();
const before = clockAhead();
await followClock();
return [before, clockAhead()];`,
                null,
                env,
            );
            assertEquals(worker, [0, 90_000]);
        });
    },
);

// ---- the 1003 catalog of a host app ----

// blueprint-test: R17-155.catalog-hosts
privateTest(
    'the 1003 catalog of a host app lists each host with its name, audience and the health of its keys',
    async () => {
        const files = await exampleFiles('0011-host-platforms', 'nimbus-postgres');
        assertStringIncludes(files.get('src/dev/catalog.ts')!, '"audience": "directory-in-chat"');
        const dev = files.get('src/dev/http.ts')!;
        assertStringIncludes(dev, "import { hostsHealth } from '../shared/hostTokens.ts';");
        assertStringIncludes(
            dev,
            'hosts: catalog.hosts.map((host) => ({ ...host, health: hostsHealth()[host.name] ?? null }))',
        );
    },
);
