// The SBOM and its audit (R16-53, R16-54): the app's `deno task sbom` against its own deno.lock, checked with the
// CycloneDX tool, and the audit verdict on a recorded osv-scanner answer.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { runGenerate } from '../src/cli/generate.ts';
import { judge, readWaivers, scanArgs } from '../src/adapter/nimbus/prod/audit.ts';
import { WAIVERS } from '../src/adapter/nimbus/v05/sbom.ts';

const ROOT = new URL('../', import.meta.url).pathname;
const decoder = new TextDecoder();
/** The validator of the CycloneDX project, pinned: an independent reader of the format. */
const CYCLONEDX_CLI =
    'cyclonedx/cyclonedx-cli:0.29.1@sha256:f025573a1dcc12971d711badf32bff1e030192a051a3a4987204fc6b79f91b6c';

const sh = async (cmd: string[], cwd: string) => {
    const out = await new Deno.Command(cmd[0], { args: cmd.slice(1), cwd, stdout: 'piped', stderr: 'piped' })
        .output();
    return { code: out.code, stdout: decoder.decode(out.stdout), stderr: decoder.decode(out.stderr) };
};

const generated = async (app: string, target: string): Promise<string> => {
    const out = await Deno.makeTempDir({ prefix: 'esdm-v05sbom-' });
    const log = console.log;
    console.log = () => {};
    try {
        assertEquals(await runGenerate([`${ROOT}examples/${app}`, '-o', out, '--skip-lint', '--target', target]), 0);
    } finally {
        console.log = log;
    }
    return `${out}/${[...Deno.readDirSync(out)][0].name}`;
};

// blueprint-test: R16-53.sbom
Deno.test('deno task sbom lists every package of deno.lock with its purl and the base image with its digest', async () => {
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
        const dir = await generated('v04-uploads', target);
        try {
            const entries = /^RUN deno cache --frozen (.+)$/m.exec(await Deno.readTextFile(`${dir}/Dockerfile`))![1];
            const install = await sh(['deno', 'install', '--entrypoint', ...entries.split(' ')], dir);
            assertEquals(install.code, 0, install.stderr);
            const from = /^FROM (\S+) AS sbom$/m.exec(await Deno.readTextFile(`${dir}/Dockerfile`))![1];
            const run = await new Deno.Command('deno', {
                args: ['task', 'sbom'],
                cwd: dir,
                env: { SBOM_BASE_IMAGE: from, SBOM_APP: 'portal', SBOM_ENTRIES: entries },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            assertEquals(run.code, 0, decoder.decode(run.stderr));
            const sbom = JSON.parse(await Deno.readTextFile(`${dir}/sbom.cdx.json`));
            assertEquals([sbom.bomFormat, sbom.specVersion], ['CycloneDX', '1.6']);
            // The lock read here by its own rules: every jsr and npm key is one package.
            const lock = JSON.parse(await Deno.readTextFile(`${dir}/deno.lock`));
            const purls = new Set(sbom.components.map((c: { purl: string }) => c.purl));
            for (const kind of ['jsr', 'npm']) {
                for (const key of Object.keys(lock[kind] ?? {})) {
                    const at = key.lastIndexOf('@', key.indexOf('_') < 0 ? key.length : key.indexOf('_'));
                    const purl = `pkg:${kind}/${key.slice(0, at).replace('@', '%40')}@${
                        key.slice(at + 1).split('_')[0]
                    }`;
                    assert(purls.has(purl), `${target}: ${purl} of deno.lock is not in the SBOM`);
                }
            }
            const image = sbom.components.find((c: { type: string }) => c.type === 'container');
            assertEquals(image.hashes[0].content, from.split('@sha256:')[1]);
            assert(
                sbom.components.some((c: { licenses?: unknown }) => c.licenses !== undefined),
                'npm packages carry their licence',
            );
            const check = await sh(
                [
                    'docker',
                    'run',
                    '--rm',
                    '-v',
                    `${dir}:/w:ro`,
                    CYCLONEDX_CLI,
                    'validate',
                    '--input-file',
                    '/w/sbom.cdx.json',
                    '--input-version',
                    'v1_6',
                    '--fail-on-errors',
                ],
                dir,
            );
            assertEquals(check.code, 0, check.stdout + check.stderr);
        } finally {
            await Deno.remove(dir.slice(0, dir.lastIndexOf('/')), { recursive: true });
        }
    }
});

const RECORDED = JSON.parse(await Deno.readTextFile(new URL('./v05/osv-findings.json', import.meta.url)));
/** The scanner's answer for v04-uploads with @nimbus-cqrs 3.0.0 and mongodb 7.10.0, recorded 2026-12-15. */
const CURRENT = JSON.parse(await Deno.readTextFile(new URL('./v05/osv-findings-driver-7.10.json', import.meta.url)));
const TODAY = '2026-12-15';

// blueprint-test: R16-54.audit-and-waivers
Deno.test('a high finding fails, a waived one passes, an expired waiver fails, a finding without a score fails', () => {
    // The recorded answer: mongodb 7.1.1 with 8.3, 6.5 and 9.1, @opentelemetry/core with 5.3.
    const plain = judge(RECORDED, [], TODAY);
    assertEquals(plain.ok, false);
    assertEquals(plain.failed.map((f) => f.ids[0]).sort(), ['GHSA-77w5-j825-v4qm', 'GHSA-qmhq-mh7j-xr7c']);
    assertEquals(plain.below.map((f) => f.score).sort(), [5.3, 6.5]);
    const both = readWaivers(
        'waivers:\n' +
            '  - { id: GHSA-77w5-j825-v4qm, reason: "the driver path is not used", until: 2027-01-31 }\n' +
            '  - { id: CVE-2026-119179, reason: "same advisory by its alias", until: 2027-01-31 }\n' +
            '  - { id: GHSA-qmhq-mh7j-xr7c, reason: "not reached", until: 2027-01-31 }\n',
    );
    const waived = judge(RECORDED, both, TODAY);
    assertEquals(waived.ok, true);
    assertEquals(waived.waived.length, 2);
    const expired = judge(RECORDED, [{ ...both[0] }, { ...both[2], until: '2026-12-14' }], TODAY);
    assertEquals(expired.ok, false);
    assertEquals(expired.failed.map((f) => f.why), ['waiver expired on 2026-12-14']);
    // The same answer with the score of one group taken away: unknown counts as high.
    const unscored = structuredClone(RECORDED);
    unscored.results[0].packages[0].groups[0].max_severity = '';
    const blind = judge(unscored, [], TODAY);
    assert(blind.failed.some((f) => f.package === '@opentelemetry/core' && f.why === 'no score counts as high'));
    // Every app ships an empty waiver list: the old driver's findings fail, the scan of a 3.0 app passes as it is.
    assertEquals(readWaivers(WAIVERS), []);
    assertEquals(judge(RECORDED, readWaivers(WAIVERS), TODAY).ok, false);
    const current = judge(CURRENT, readWaivers(WAIVERS), TODAY);
    assertEquals([current.ok, current.failed, current.waived], [true, [], []]);
    // A waiver needs a reason and a date.
    let refused = 0;
    for (const bad of ['waivers: [{ id: X, until: 2027-01-01 }]', 'waivers: [{ id: X, reason: r }]']) {
        try {
            readWaivers(bad);
        } catch {
            refused++;
        }
    }
    assertEquals(refused, 2);
});

Deno.test('the audit runs the pinned scanner, offline without network when OSV_OFFLINE_DB is set', () => {
    const online = scanArgs('/app/sbom.cdx.json', null, false, null);
    assert(online.some((a) => a.startsWith('ghcr.io/google/osv-scanner:v2.3.2@sha256:')));
    assertEquals(online.slice(-6), ['scan', 'source', '-L', '/sbom/sbom.cdx.json', '--format', 'json']);
    const offline = scanArgs('/app/sbom.cdx.json', '/db', false, '1000:1000').join(' ');
    assertStringIncludes(offline, '--network none');
    assertStringIncludes(offline, '-v /db:/osv-db:ro -e OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=/osv-db');
    assert(offline.endsWith('--offline'));
    const fill = scanArgs('/app/sbom.cdx.json', '/db', true, null).join(' ');
    assert(fill.endsWith('--offline-vulnerabilities --download-offline-databases') && !fill.includes('--network'));
});
