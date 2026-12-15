/**
 * The 1008 Security Test Set runner for the nimbus targets (blueprint 0.5, R16-55), mode `generate`: for each probe
 * model of the set it generates the app, writes its deno.lock, starts it with its dev compose file and throwaway
 * secrets, runs the checks named for that probe and removes everything. `probe: generator` checks run on a copy of
 * the issue probe through the generator only.
 *
 * Usage: deno run -A scripts/security.ts --set <dir of checks.yaml> [--target nimbus-esdb|nimbus-postgres]
 *        [--only <id,...>] [--keep] [--report <file>]
 *        deno run -A scripts/security.ts --set <dir> --attach <base url> --compose <file>   (a stub in 0.5)
 *
 * Environment: SECURITY_PREFIX (compose project prefix, default esdm-xsec), SECURITY_PORT_OFFSET (host ports,
 * default 1500 above the C4 ports), SECURITY_WORK (work folder, default $TMPDIR/esdm-security).
 */
import { parseArgs } from '@std/cli/parse-args';
import { mergedCompose, runCompose, tokenKey, withRunExtras } from './conformanceParts.ts';
import { dc, type Stack } from './conformanceStores.ts';
import { type App, APP_CHECKS, probeDocs, RUN_BODY_READ_TIMEOUT_MS, RUN_ORDER } from './securityChecksApp.ts';
import { GEN_CHECKS, SETUP_CHECKS } from './securityChecksSetup.ts';
import {
    type Check,
    criticalLines,
    exitCode,
    fail,
    judged,
    type Outcome,
    parseChecks,
    report,
    reportLine,
    type Row,
    SECURITY_CHECK_MS,
    selectChecks,
    skipReason,
    summary,
    thrown,
} from './securityChecks.ts';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const PREFIX = Deno.env.get('SECURITY_PREFIX') ?? 'esdm-xsec';
const OFFSET = Number(Deno.env.get('SECURITY_PORT_OFFSET') ?? 1500);
const WORK = Deno.env.get('SECURITY_WORK') ?? `${Deno.env.get('TMPDIR') ?? '/tmp'}/esdm-security`;
const READY_TIMEOUT_MS = 300_000;

const TARGETS: Record<string, { target: string; slug: string; api: number; side: number }> = {
    'nimbus-esdb': { target: 'nimbus-eventsourcingdb', slug: 'nimbus-esdb', api: 18110 + OFFSET, side: 18116 + OFFSET },
    'nimbus-postgres': {
        target: 'nimbus-postgres',
        slug: 'nimbus-postgres',
        api: 18111 + OFFSET,
        side: 18117 + OFFSET,
    },
};

/** The runner's delivery stub: every sign-in token the app posts, kept in order (GET /all lists them). */
const SIDE_SOURCE = `const got = [];
Deno.serve({ hostname: '0.0.0.0', port: Number(Deno.args[0] ?? 9001) }, async (req) => {
    const path = new URL(req.url).pathname.replace(/^\\/+|\\/+$/g, '');
    if (req.method === 'POST' && path === 'deliveries') {
        const { account, purpose, token } = await req.json();
        got.push({ account, purpose, token });
        return Response.json({ ok: true });
    }
    if (req.method === 'GET' && path === 'all') return Response.json(got);
    return Response.json({}, { status: 404 });
});
`;

const log = (msg: string) => console.error(`[security] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sh(args: string[], cwd?: string): Promise<string> {
    const out = await new Deno.Command(args[0], { args: args.slice(1), cwd, stdout: 'piped', stderr: 'piped' })
        .output();
    const dec = new TextDecoder();
    if (!out.success) {
        const text = (dec.decode(out.stdout) + dec.decode(out.stderr)).split('\n').filter((l) => /error/i.test(l));
        throw new Error(`${args.slice(0, 3).join(' ')} failed: ${text.join(' ').slice(-600)}`);
    }
    return dec.decode(out.stdout);
}

const exists = (path: string): boolean => {
    try {
        Deno.statSync(path);
        return true;
    } catch {
        return false;
    }
};

/** A check under the limits of 1008: SECURITY_CHECK_MS, then the 500s and CRITICAL lines it caused. */
async function timed(
    check: Check,
    target: string,
    body: () => Promise<Outcome>,
    after: () => Promise<{ five: string[]; critical: string[] }>,
): Promise<Row> {
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<Outcome>((resolve) => {
        timer = setTimeout(() => resolve(fail(`took longer than ${SECURITY_CHECK_MS / 1000} s`)), SECURITY_CHECK_MS);
    });
    let outcome: Outcome;
    try {
        outcome = await Promise.race([body().catch(thrown), limit]);
    } finally {
        clearTimeout(timer);
    }
    const seen = await after().catch((error) => ({ five: [], critical: [`logs not read: ${error}`] }));
    outcome = judged(outcome, seen.five, seen.critical);
    const row: Row = {
        target,
        group: check.group,
        id: check.id,
        rule: check.rule,
        ...outcome,
        ms: Math.round(performance.now() - started),
    };
    console.log(reportLine(row));
    return row;
}

/** Generates a probe for a target, writes its lock and the run's compose file; the stack and its file. */
async function prepare(
    probe: 'issue' | 'key',
    probeDir: string,
    tname: string,
    key: Awaited<ReturnType<typeof tokenKey>>,
): Promise<{ dir: string; stack: Stack; compose: Record<string, unknown> }> {
    const cfg = TARGETS[tname];
    const appdir = `${WORK}/${probe}/${tname}`;
    await Deno.remove(appdir, { recursive: true }).catch(() => {});
    await Deno.mkdir(appdir, { recursive: true });
    log(`${tname} ${probe}: generating`);
    await sh([
        'deno',
        'task',
        'gen',
        appdir,
        '--target',
        cfg.target,
        '--model',
        `${probeDir}/model`,
        '--out',
        `${appdir}/generated`,
    ], REPO);
    const dir = `${appdir}/generated/${cfg.slug}`;
    if (!exists(`${dir}/deno.lock`)) {
        const entries = ['src/main.ts', 'src/worker.ts', 'src/ops.ts'].filter((f) => exists(`${dir}/${f}`));
        await sh(['deno', 'install', '--entrypoint', ...entries], dir);
    }
    const project = `${PREFIX}-${probe}-${tname}`;
    const sideFile = `${dir}/c4side.ts`;
    await Deno.writeTextFile(sideFile, SIDE_SOURCE);
    const emitted = await mergedCompose(dir, project);
    const issues = probe === 'issue';
    let compose = runCompose(
        emitted,
        { api: cfg.api, mock: cfg.api + 2, side: cfg.side },
        null,
        `${dir}/c4mock.ts`,
        issues ? { file: sideFile, flags: false, deliveries: true } : null,
    );
    const env: Record<string, string> = issues
        ? { AUTH_PRIVATE_KEY: key.privatePem, BODY_READ_TIMEOUT_MS: String(RUN_BODY_READ_TIMEOUT_MS) }
        : { AUTH_PUBLIC_KEY: key.publicPem, BODY_READ_TIMEOUT_MS: String(RUN_BODY_READ_TIMEOUT_MS) };
    compose = withRunExtras(compose, env, null);
    const file = `${dir}/compose.security.json`;
    await Deno.writeTextFile(file, JSON.stringify(compose, null, 4));
    return { dir, stack: { project, file }, compose };
}

async function boot(stack: Stack, port: number): Promise<void> {
    await dc(stack, ['down', '-v', '--remove-orphans']);
    const up = await dc(stack, ['up', '-d', '--build', '--quiet-pull']);
    if (up.code !== 0) throw new Error(`compose up: ${up.stderr.slice(-800)}`);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const ok = await fetch(`http://127.0.0.1:${port}/health/ready`).then(async (r) => {
            await r.body?.cancel();
            return r.status === 200;
        }).catch(() => false);
        if (ok) return;
        await sleep(2000);
    }
    throw new Error(`the api is not ready in ${READY_TIMEOUT_MS / 1000} s`);
}

async function teardown(stack: Stack): Promise<void> {
    await dc(stack, ['down', '-v', '--remove-orphans', '--rmi', 'local']);
    await new Deno.Command('docker', {
        args: ['image', 'rm', '-f', `${stack.project}-app`],
        stdout: 'null',
        stderr: 'null',
    })
        .output();
}

/** The checks of one live probe on one target, in RUN_ORDER, then the setup and supply checks. */
async function runProbe(
    probe: 'issue' | 'key',
    probeDir: string,
    setDir: string,
    tname: string,
    checks: Check[],
    keep: boolean,
): Promise<Row[]> {
    const key = await tokenKey();
    const cfg = TARGETS[tname];
    let prepared: Awaited<ReturnType<typeof prepare>>;
    try {
        prepared = await prepare(probe, probeDir, tname, key);
    } catch (error) {
        return checks.map((c) => failedRow(c, tname, `generation: ${thrown(error).reason}`));
    }
    const { dir, stack, compose } = prepared;
    const rows: Row[] = [];
    try {
        log(`${tname} ${probe}: booting on :${cfg.api}`);
        try {
            await boot(stack, cfg.api);
        } catch (error) {
            const logs = (await dc(stack, ['logs', '--no-color', '--tail', '40', 'api'])).stdout;
            log(logs);
            return checks.map((c) => failedRow(c, tname, `boot: ${thrown(error).reason}`));
        }
        const app: App = {
            target: tname,
            probe,
            port: cfg.api,
            base: `http://127.0.0.1:${cfg.api}`,
            stack,
            dir,
            compose,
            image: `${stack.project}-app`,
            sidePort: probe === 'issue' ? cfg.side : null,
            key,
            audience: probe === 'issue' ? 'probe' : await audienceOf(`${probeDir}/wiring/auth.yaml`),
            docs: await probeDocs(`${probeDir}/model`),
            setDir,
            clockAheadMs: 0,
            five: [],
            memo: new Map(),
        };
        const ordered = [...checks].sort((a, b) => rank(a.id) - rank(b.id));
        for (const check of ordered) {
            app.five = [];
            const since = new Date(Date.now() - 1000).toISOString();
            const body = APP_CHECKS[check.id] ?? SETUP_CHECKS[check.id];
            rows.push(
                await timed(
                    check,
                    tname,
                    body === undefined ? () => Promise.resolve(fail('the runner has no such check')) : () => body(app),
                    async () => {
                        const logs = await dc(stack, ['logs', '--no-color', '--since', since, 'api', 'worker']);
                        return { five: app.five, critical: criticalLines(logs.stdout + logs.stderr) };
                    },
                ),
            );
        }
    } finally {
        if (!keep) await teardown(stack);
    }
    return rows;
}

const rank = (id: string): number => {
    const at = RUN_ORDER.indexOf(id);
    return at < 0 ? RUN_ORDER.length + 1 : at;
};

const failedRow = (c: Check, target: string, reason: string): Row => {
    const row: Row = { target, group: c.group, id: c.id, rule: c.rule, status: 'fail', reason, ms: 0 };
    console.log(reportLine(row));
    return row;
};

async function audienceOf(authFile: string): Promise<string> {
    const text = await Deno.readTextFile(authFile);
    return /^\s*audience:\s*(\S+)/m.exec(text)?.[1] ?? 'members-test';
}

async function main(): Promise<number> {
    const args = parseArgs(Deno.args, {
        string: ['set', 'target', 'only', 'report', 'attach', 'compose'],
        boolean: ['keep'],
    });
    if (typeof args.set !== 'string') {
        console.error(
            'usage: deno run -A scripts/security.ts --set <dir> [--target t] [--only ids] [--keep] [--report file]',
        );
        return 2;
    }
    const setDir = (await Deno.realPath(args.set)).replace(/\/+$/, '');
    const set = parseChecks(await Deno.readTextFile(`${setDir}/checks.yaml`));
    const checks = selectChecks(set.checks, args.only ?? null);
    const mode = args.attach === undefined ? 'generate' : 'attach';
    const targets = args.target === undefined ? Object.keys(TARGETS) : [args.target];
    for (const t of targets) if (TARGETS[t] === undefined) throw new Error(`unknown target ${t}`);
    const rows: Row[] = [];
    if (mode === 'attach') {
        for (const c of checks) {
            const row: Row = {
                target: 'attach',
                group: c.group,
                id: c.id,
                rule: c.rule,
                status: 'skip',
                reason: skipReason(c, 'attach')!,
                ms: 0,
            };
            console.log(reportLine(row));
            rows.push(row);
        }
    } else {
        await Deno.mkdir(WORK, { recursive: true });
        for (const tname of targets) {
            const gen = checks.filter((c) => c.probe === 'generator');
            if (gen.length > 0) {
                const work = `${WORK}/generator/${tname}`;
                await Deno.remove(work, { recursive: true }).catch(() => {});
                await Deno.mkdir(work, { recursive: true });
                const ctx = { target: TARGETS[tname].target, probeDir: `${setDir}/${set.probes.issue}`, work };
                for (const c of gen) {
                    const body = GEN_CHECKS[c.id];
                    rows.push(
                        await timed(
                            c,
                            tname,
                            body === undefined
                                ? () => Promise.resolve(fail('the runner has no such check'))
                                : () => body(ctx),
                            () => Promise.resolve({ five: [], critical: [] }),
                        ),
                    );
                }
            }
            for (const probe of ['issue', 'key'] as const) {
                const mine = checks.filter((c) => c.probe === probe);
                if (mine.length === 0) continue;
                rows.push(...await runProbe(probe, `${setDir}/${set.probes[probe]}`, setDir, tname, mine, args.keep));
            }
        }
    }
    console.log(summary(rows));
    for (const t of new Set(rows.map((r) => r.target))) {
        console.log(`${t}: ${summary(rows.filter((r) => r.target === t))}`);
    }
    if (typeof args.report === 'string') {
        const meta = { mode, generated: new Date().toISOString(), targets };
        await Deno.writeTextFile(args.report, JSON.stringify(report(rows, meta), null, 2) + '\n');
    }
    return exitCode(rows);
}

if (import.meta.main) Deno.exit(await main());
