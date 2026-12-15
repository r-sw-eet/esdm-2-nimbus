// The pure parts of the 1008 security runner (R16-55): the check list, the report and its exit code, the 95th
// percentile, the reasons a check is skipped, the waivers of the audit, the SBOM and the runtime flags.

import { assert, assertEquals, assertThrows } from '@std/assert';
import {
    baseDigest,
    criticalLines,
    exitCode,
    fail,
    flagMisses,
    judged,
    lockPackages,
    openPorts,
    p95,
    parseChecks,
    pass,
    report,
    reportLine,
    type Row,
    sbomMisses,
    selectChecks,
    skip,
    skipReason,
    statusCounts,
    thrown,
    waiverIssues,
} from '../scripts/securityChecks.ts';
import { memBytes, personalMutate, rawHead, RUN_ORDER } from '../scripts/securityChecksApp.ts';
import { APP_CHECKS } from '../scripts/securityChecksApp.ts';
import { GEN_CHECKS, SETUP_CHECKS } from '../scripts/securityChecksSetup.ts';

const CHECKS = `
probes:
  issue: probe-model
  key: probe-model-key
waivers: security-waivers.yaml
checks:
  - { id: R15-68.crafted-field-name, group: names, rule: R15-68, probe: generator, what: "x" }
  - { id: body.deep, group: requests, rule: R4-5, probe: issue, what: "y" }
  - { id: token.bad, group: requests, rule: "R15-3, R15-6", probe: key, what: "z" }
  - { id: R16-11.rate-limited, group: abuse, rule: R16-11, probe: issue, dev: true, what: "w" }
`;

const row = (status: Row['status'], reason = ''): Row => ({
    target: 'nimbus-esdb',
    group: 'requests',
    id: 'body.deep',
    rule: 'R4-5',
    status,
    reason,
    ms: 12,
});

Deno.test('the check list: probes, dev marks and rules are read; a broken list is refused', () => {
    const set = parseChecks(CHECKS);
    assertEquals(set.probes, { issue: 'probe-model', key: 'probe-model-key' });
    assertEquals(set.waivers, 'security-waivers.yaml');
    assertEquals(set.checks.map((c) => [c.id, c.probe, c.dev]), [
        ['R15-68.crafted-field-name', 'generator', false],
        ['body.deep', 'issue', false],
        ['token.bad', 'key', false],
        ['R16-11.rate-limited', 'issue', true],
    ]);
    assertEquals(set.checks[2].rule, 'R15-3, R15-6');
    assertThrows(() => parseChecks('checks: 3'), Error, 'no list');
    assertThrows(() => parseChecks(CHECKS.replace('probe: key', 'probe: other')), Error, 'probe "other"');
    assertThrows(() => parseChecks(CHECKS.replace('  key: probe-model-key\n', '')), Error, 'no folder');
    assertThrows(() => parseChecks(CHECKS.replace('token.bad', 'body.deep')), Error, 'listed twice');
    assertThrows(() => parseChecks(CHECKS.replace('group: names, ', '')), Error, 'group');
});

Deno.test('--only keeps list order and refuses an unknown id', () => {
    const { checks } = parseChecks(CHECKS);
    assertEquals(selectChecks(checks, 'token.bad,body.deep').map((c) => c.id), ['body.deep', 'token.bad']);
    assertEquals(selectChecks(checks, null).length, 4);
    assertThrows(() => selectChecks(checks, 'body.deep,body.depe'), Error, 'body.depe');
});

Deno.test('skip reasons: generate mode skips nothing; attach mode names why', () => {
    const { checks } = parseChecks(CHECKS);
    assertEquals(checks.map((c) => skipReason(c, 'generate')), [null, null, null, null]);
    const reasons = checks.map((c) => skipReason(c, 'attach')!);
    assert(reasons[0].includes('generate mode'));
    assert(reasons[3].includes('test clock'));
    assert(reasons.every((r) => r.trim() !== ''));
});

Deno.test('p95 is the nearest rank; no values is an error', () => {
    assertEquals(p95([5]), 5);
    assertEquals(p95([3, 1, 2]), 3);
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    assertEquals(p95(hundred), 95);
    assertEquals(p95([...hundred, 10_000]), 96);
    assertEquals(p95(Array.from({ length: 20 }, (_, i) => (i === 19 ? 5000 : 10))), 10);
    assertThrows(() => p95([]));
});

Deno.test('exit 0 only when every check passed or was skipped with a reason', () => {
    assertEquals(exitCode([row('pass'), row('skip', 'attach mode')]), 0);
    assertEquals(exitCode([row('pass'), row('fail', 'x')]), 1);
    assertEquals(exitCode([row('pass'), row('skip', '  ')]), 1);
    assertEquals(exitCode([]), 1);
});

Deno.test('the report: one line per check and the same rows as JSON', () => {
    const rows = [row('pass', '400 INVALID_INPUT'), { ...row('fail', 'p95 1200 ms > 1000 ms'), id: 'body.too-large' }];
    const line = reportLine(rows[0]);
    assert(/^nimbus-esdb\s+requests\s+body\.deep\s+pass\s+400 INVALID_INPUT$/.test(line), line);
    const json = report(rows, { mode: 'generate' });
    assertEquals(json.exit, 1);
    assertEquals(json.mode, 'generate');
    assertEquals(json.summary, '2 checks: 1 passed, 1 failed, 0 skipped');
    assertEquals(json.rows[1], {
        target: 'nimbus-esdb',
        group: 'requests',
        id: 'body.too-large',
        rule: 'R4-5',
        status: 'fail',
        reason: 'p95 1200 ms > 1000 ms',
        ms: 12,
    });
    assertEquals(statusCounts([200, 409, 409]), { 200: 1, 409: 2 });
});

Deno.test('a 500 or a CRITICAL line fails a check that passed; a skip stays a skip', () => {
    assertEquals(judged(pass('ok'), [], []), pass('ok'));
    assertEquals(judged(pass('ok'), ['POST work/start-project 500'], []).status, 'fail');
    assertEquals(
        judged(fail('x'), [], ['CRITICAL HttpApi boom']).reason,
        'x; CRITICAL in the log: CRITICAL HttpApi boom',
    );
    assertEquals(judged(skip('n/a'), ['GET x 500'], []), skip('n/a'));
    const logs =
        'INFO ok\n2026-12-15 CRITICAL [HttpApi] An unhandled error\n{"level":"critical","m":1}\nwarn critical path';
    assertEquals(criticalLines(logs).length, 2);
    assertEquals(thrown(new Error('first\nsecond')), fail('first'));
});

Deno.test('waivers: a reason and a date that is not past; an expired one is an issue', () => {
    const ok = waiverIssues('waivers: []', '2026-12-15');
    assertEquals(ok, { waivers: [], issues: [] });
    const text = `waivers:
  - { id: GHSA-aaaa, reason: "not reachable", until: 2027-01-31 }
  - { id: GHSA-bbbb, reason: "old", until: 2026-12-14 }
  - { id: GHSA-cccc, until: 2027-01-01 }
  - { reason: "x", until: soon }
`;
    const { waivers, issues } = waiverIssues(text, '2026-12-15');
    assertEquals(waivers[0], { id: 'GHSA-aaaa', reason: 'not reachable', until: '2027-01-31' });
    assertEquals(issues, [
        'GHSA-bbbb: expired on 2026-12-14',
        'GHSA-cccc: no reason',
        'waivers[3]: no id',
        'waivers[3]: until is no date (YYYY-MM-DD)',
    ]);
    assertEquals(waiverIssues('waivers: {}', '2026-12-15').issues, ['waivers is no list']);
});

const LOCK = {
    version: '5',
    jsr: { '@std/yaml@1.1.2': {} },
    npm: { '@nimbus-cqrs/mongodb@3.0.0_mongodb@7.10.0': {}, 'hono@4.12.23': {}, 'zod@4.3.6_peer@1.0.0': {} },
};
const DIGEST = 'sha256:' + 'a'.repeat(64);
const SBOM = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    components: [
        { type: 'library', name: '@std/yaml', version: '1.1.2', purl: 'pkg:jsr/%40std/yaml@1.1.2' },
        {
            type: 'library',
            name: '@nimbus-cqrs/mongodb',
            version: '3.0.0',
            purl: 'pkg:npm/%40nimbus-cqrs/mongodb@3.0.0',
        },
        { type: 'library', name: 'hono', version: '4.12.23', purl: 'pkg:npm/hono@4.12.23' },
        { type: 'library', name: 'zod', version: '4.3.6', purl: 'pkg:npm/zod@4.3.6' },
        { type: 'container', name: 'denoland/deno', version: DIGEST },
    ],
};

Deno.test('the SBOM against deno.lock and the base digest (R16-53 contract)', () => {
    assertEquals(lockPackages(LOCK).length, 4);
    assertEquals(sbomMisses(SBOM, LOCK, DIGEST), []);
    assertEquals(sbomMisses({ ...SBOM, specVersion: '1.5' }, LOCK, DIGEST), ['specVersion "1.5", not "1.6"']);
    const fewer = { ...SBOM, components: SBOM.components.filter((c) => c.name !== 'hono') };
    assertEquals(sbomMisses(fewer, LOCK, DIGEST), ['1 lock packages without a component (npm:hono@4.12.23)']);
    const noImage = { ...SBOM, components: SBOM.components.filter((c) => c.type !== 'container') };
    assert(sbomMisses(noImage, LOCK, DIGEST)[0].startsWith('no container component'));
    const hashed = {
        ...SBOM,
        components: [...noImage.components, {
            type: 'container',
            hashes: [{ alg: 'SHA-256', content: 'a'.repeat(64) }],
        }],
    };
    assertEquals(sbomMisses(hashed, LOCK, DIGEST), []);
    assertEquals(baseDigest(`# x\nFROM denoland/deno:2.9.2@${DIGEST}\nRUN x`), DIGEST);
    assertEquals(baseDigest('FROM denoland/deno:2.9.2\n'), null);
});

Deno.test('runtime flags beyond R15-76 and ports beyond 127.0.0.1 are named', () => {
    const fine = [
        'deno',
        'run',
        '--allow-net',
        '--allow-env',
        '--allow-sys=osRelease',
        '--allow-read=/app,/tmp/esdm-worker.alive',
        '--allow-write=/app/files,/tmp/esdm-worker.alive',
        'src/main.ts',
    ];
    assertEquals(flagMisses(fine), []);
    assertEquals(flagMisses(['deno', 'run', '-A', 'x.ts']), ['-A grants all']);
    assertEquals(flagMisses(['deno', 'run', '--allow-run', 'x.ts']), ['--allow-run is not in R15-76']);
    assertEquals(flagMisses(['deno', 'run', '--allow-write=/app', 'x.ts']), ['writes /app outside the file store']);
    assertEquals(flagMisses(['deno', 'run', '--allow-read=/etc', 'x.ts']), ['reads /etc outside /app']);
    assertEquals(flagMisses(['deno', 'eval', 'x']), ['no `deno run` in the command line']);
    assertEquals(openPorts({ services: { api: { ports: ['127.0.0.1:8080:3100'] }, db: { ports: ['5432:5432'] } } }), [
        'db: 5432:5432',
    ]);
    assertEquals(openPorts({ services: { api: { ports: [{ host_ip: '127.0.0.1', target: 3100 }] } } }), []);
});

Deno.test('small helpers: memory sizes, raw answer heads, the door for many personal writes', () => {
    assertEquals(memBytes('573.2MiB '), 573.2 * 2 ** 20);
    assertEquals(memBytes('1GiB'), 2 ** 30);
    assertEquals(rawHead('HTTP/1.1 413 Payload Too Large\r\nA: b\r\n\r\n{}'), {
        status: 413,
        head: 'HTTP/1.1 413 Payload Too Large\r\nA: b',
    });
    assertEquals(rawHead('HTTP/1.1 413 Pay'), null);
    const event = { kind: 'event', name: 'c', data: { properties: { mail: { 'x-data-class': 'personal' } } } };
    const create = {
        kind: 'command',
        name: 'make',
        publishes: ['c'],
        scope: { boundedContext: 'b' },
        metadata: { annotations: { 'esdm-extensions.io/lifecycle': 'create' } },
    };
    assertEquals(personalMutate([event, create]), null);
    const change = {
        ...create,
        name: 'change',
        metadata: { annotations: { 'esdm-extensions.io/lifecycle': 'mutate' } },
    };
    assertEquals(personalMutate([event, create, change]), 'b/change');
});

Deno.test('every check id of the run order has a check, and every check runs in order', () => {
    for (const id of RUN_ORDER) assert(APP_CHECKS[id] !== undefined, id);
    for (const id of Object.keys(APP_CHECKS)) assert(RUN_ORDER.includes(id), id);
    const all = new Set([...Object.keys(APP_CHECKS), ...Object.keys(GEN_CHECKS), ...Object.keys(SETUP_CHECKS)]);
    assertEquals(
        all.size,
        Object.keys(APP_CHECKS).length + Object.keys(GEN_CHECKS).length + Object.keys(SETUP_CHECKS).length,
    );
});

// The one live smoke: two generation-time checks through the runner itself, when a check folder is given.
const SET = Deno.env.get('SECURITY_SET');
Deno.test({
    name: 'the runner generates, checks and reports (generation-time checks, SECURITY_SET)',
    ignore: SET === undefined,
    fn: async () => {
        const work = await Deno.makeTempDir({ prefix: 'security-smoke-' });
        try {
            const out = await new Deno.Command('deno', {
                args: [
                    'run',
                    '-A',
                    new URL('../scripts/security.ts', import.meta.url).pathname,
                    '--set',
                    SET!,
                    '--target',
                    'nimbus-esdb',
                    '--only',
                    'R15-68.crafted-field-name,R15-68.write-stays-inside',
                    '--report',
                    `${work}/report.json`,
                ],
                env: { SECURITY_WORK: work },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            const text = new TextDecoder().decode(out.stdout);
            assertEquals(out.code, 0, text + new TextDecoder().decode(out.stderr));
            const json = JSON.parse(await Deno.readTextFile(`${work}/report.json`));
            assertEquals(json.rows.map((r: { id: string; status: string }) => [r.id, r.status]), [
                ['R15-68.crafted-field-name', 'pass'],
                ['R15-68.write-stays-inside', 'pass'],
            ]);
            assert(/nimbus-esdb\s+names\s+R15-68\.crafted-field-name\s+pass/.test(text), text);
        } finally {
            await Deno.remove(work, { recursive: true });
        }
    },
});
