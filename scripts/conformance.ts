/**
 * C4 conformance runner for the nimbus targets — implements the runner contract in
 * ../esdm-extensions/conformance/README.md: generate own targets from the canonical
 * model, boot, execute the scenario, normalize, compare against the golden answers.
 *
 * Usage: deno run -A scripts/conformance.ts <app> [--keep] [--skip-gen] [--record] [--only=<target>]
 *
 * --record (oracle mode): write the nimbus-postgres observations to the golden file, then compare nimbus-esdb.
 */
import { parse as parseYaml, parseAll as parseYamlAll } from '@std/yaml';
import { canonical, capture, compare, hasRows, type Json, normalize, type Observation } from './conformanceRules.ts';
import { converge, mergedCompose, MOCK_SOURCE, runCompose, WEBHOOK_SECRET, type Wiring } from './conformanceParts.ts';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const WS = REPO.split('/').slice(0, -1).join('/');
// A test gives a directory of its own.
const EXT = Deno.env.get('C4_DIR') ?? `${WS}/esdm-extensions/conformance`;
const WORK = `${REPO}/.c4work`;

const TARGETS: Record<string, { target: string; slug: string; port: number; mock: number }> = {
    'nimbus-esdb': { target: 'nimbus-eventsourcingdb', slug: 'nimbus-esdb', port: 18110, mock: 18114 },
    'nimbus-postgres': { target: 'nimbus-postgres', slug: 'nimbus-postgres', port: 18111, mock: 18115 },
};
const READY_TIMEOUT = 300_000;
const CONVERGE_TIMEOUT = 90_000;

const log = (msg: string) => console.log(`[c4:esdm-2-nimbus] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sh(args: string[], cwd?: string): Promise<void> {
    const out = await new Deno.Command(args[0], { args: args.slice(1), cwd, stdout: 'piped', stderr: 'piped' })
        .output();
    if (!out.success) {
        throw new Error(`command failed: ${args.join(' ')}\n${new TextDecoder().decode(out.stderr).slice(-800)}`);
    }
}

async function http(
    port: number,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
): Promise<[number, unknown]> {
    const res = await fetch(`http://127.0.0.1:${port}/${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
    });
    const raw = await res.text();
    try {
        return [res.status, raw ? JSON.parse(raw) : null];
    } catch {
        return [res.status, raw];
    }
}

function resolve(value: Json, captures: Record<string, string>): Json {
    if (typeof value === 'string') {
        let v = value;
        for (const [k, val] of Object.entries(captures)) v = v.replaceAll(`$${k}`, val);
        return v;
    }
    if (Array.isArray(value)) return value.map((v) => resolve(v, captures));
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, captures)]));
    }
    return value;
}

interface Record_ {
    step?: string;
    checkpoint?: string;
    endpoint: string;
    status: number;
    body: Json;
}

async function runSteps(port: number, steps: Json[]): Promise<[Record_[], Record<string, string>]> {
    let captures: Record<string, string> = {};
    const out: Record_[] = [];
    for (const step of steps) {
        if (step.get !== undefined) {
            const deadline = Date.now() + (step.poll_timeout ?? 45) * 1000;
            let status = 0, resp: Json = null;
            while (true) {
                [status, resp] = await http(port, 'GET', resolve(step.get, captures));
                if (!step.poll || hasRows(step, resp) || Date.now() > deadline) break;
                await sleep(1000);
            }
            captures = capture(captures, step, resp);
            out.push({ step: step.name, endpoint: `GET ${step.get}`, status, body: resp });
            continue;
        }
        const body = resolve(step.body ?? null, captures);
        const [status, resp]: [number, Json] = await http(port, 'POST', step.post, body);
        captures = capture(captures, step, resp);
        out.push({ step: step.name, endpoint: `POST ${step.post}`, status, body: resp });
    }
    return [out, captures];
}

let mockPort: number | null = null;

async function readCheckpoints(
    port: number,
    checkpoints: Json[],
    captures: Record<string, string>,
): Promise<Record_[]> {
    const out: Record_[] = [];
    for (const cp of checkpoints) {
        const path = resolve(cp.get, captures);
        const [status, resp] = path.startsWith('mock/') && mockPort !== null
            ? await http(mockPort, 'GET', path)
            : await http(port, 'GET', path);
        out.push({ checkpoint: cp.name, endpoint: `GET ${cp.get}`, status, body: resp });
    }
    return out;
}

/** The scenario's own expectation of a checkpoint (expect / contains / count), if it has one. */
function satisfied(cp: Json, status: number, body: Json): boolean {
    if (cp.expect !== undefined) {
        if (typeof cp.expect === 'number') return status === cp.expect;
        return body !== null && typeof body === 'object' &&
            Object.entries(cp.expect).every(([k, v]) => canonical(body[k]) === canonical(v as Json));
    }
    if (cp.contains !== undefined) return JSON.stringify(body).includes(String(cp.contains));
    if (cp.count !== undefined) return Array.isArray(body) && body.length === cp.count;
    return true;
}

/** The header an inbound route checks, from the scenario's wiring files. */
async function signatureHeader(path: string): Promise<string> {
    for (const doc of await wiringDocs('inbound')) {
        for (const route of Object.values<Json>(doc.routes ?? {})) {
            if (String(route.path ?? '').replace(/^\/+/, '') === path.replace(/^\/+/, '')) {
                return route.token?.header ?? 'Authorization';
            }
        }
    }
    return 'X-Signature';
}

async function hmacHex(secret: string, raw: string): Promise<string> {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
    return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Checkpoints that POST change state, so they run once, in order; each GET is re-read until it is
 * stable and meets its expectation (or the converge timeout passes). */
async function runSequential(
    port: number,
    checkpoints: Json[],
    captures: Record<string, string>,
): Promise<[Record_[], string[]]> {
    const out: Record_[] = [];
    const misses: string[] = [];
    for (const cp of checkpoints) {
        if (cp.post !== undefined) {
            const body = resolve(cp.body ?? null, captures);
            const headers: Record<string, string> = {};
            if (cp.signed === true) {
                headers[await signatureHeader(cp.post)] = await hmacHex(WEBHOOK_SECRET, JSON.stringify(body));
            }
            const [status, resp] = await http(port, 'POST', cp.post, body, headers);
            out.push({ checkpoint: cp.name, endpoint: `POST ${cp.post}`, status, body: resp });
        } else {
            const deadline = Date.now() + CONVERGE_TIMEOUT;
            let last: string | null = null;
            let rec: Record_;
            while (true) {
                rec = (await readCheckpoints(port, [cp], captures))[0];
                const snap = canonical(rec);
                if ((snap === last && satisfied(cp, rec.status as number, rec.body)) || Date.now() > deadline) break;
                last = snap;
                await sleep(1000);
            }
            out.push(rec);
        }
        const done = out[out.length - 1];
        if (!satisfied(cp, done.status as number, done.body)) misses.push(cp.name);
    }
    return [out, misses];
}

async function wiringDocs(side: 'inbound' | 'outbound'): Promise<Json[]> {
    if (scenario.wiring === undefined) return [];
    const dir = `${WS}/${scenario.wiring}/${side}`;
    const docs: Json[] = [];
    try {
        for await (const entry of Deno.readDir(dir)) {
            if (/\.ya?ml$/.test(entry.name) && entry.name.split('.').length === 2) {
                docs.push({
                    system: entry.name.replace(/\.ya?ml$/, ''),
                    ...(parseYaml(await Deno.readTextFile(`${dir}/${entry.name}`)) as Json),
                });
            }
        }
    } catch { /* no wiring on this side */ }
    return docs.sort((a, b) => (a.system < b.system ? -1 : 1));
}

// 0008 §7: `items` of a query that declares no `sort` are a set, so they are compared sorted.
let unsortedQueries = new Set<string>();

async function loadUnsortedQueries(modelDir: string): Promise<Set<string>> {
    const out = new Set<string>();
    for await (const entry of Deno.readDir(modelDir)) {
        if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
        for (const doc of parseYamlAll(await Deno.readTextFile(`${modelDir}/${entry.name}`)) as Json[]) {
            if (doc?.kind !== 'query') continue;
            if (doc.parameters?.properties?.sort === undefined) out.add(`${doc.scope?.boundedContext}/${doc.name}`);
        }
    }
    return out;
}

function normalizeAll(steps: Record_[], checkpoints: Record_[], captures: Record<string, string>) {
    const one = (o: Record_): Record_ => {
        const path = o.endpoint.replace(/^[A-Z]+ /, '').split('?')[0];
        return { ...o, body: normalize(o.endpoint, !unsortedQueries.has(path), captures, o.body) };
    };
    return { steps: steps.map(one), checkpoints: checkpoints.map(one) };
}

const observations = (run: { steps: Record_[]; checkpoints: Record_[] }): Observation[] =>
    [...run.steps, ...run.checkpoints].map((r) => ({
        kind: r.step !== undefined ? 'step' : 'checkpoint',
        key: `${r.endpoint}#${r.step ?? r.checkpoint}`,
        status: r.status,
        body: r.body,
    }));

// ---------------------------------------------------------------- main

const args = Deno.args.filter((a) => !a.startsWith('--'));
const flags = new Set(Deno.args.filter((a) => a.startsWith('--')));
const app = args[0];
if (!app) {
    console.error('usage: deno run -A scripts/conformance.ts <app> [--keep] [--skip-gen]');
    Deno.exit(2);
}

const scenario = parseYaml(await Deno.readTextFile(`${EXT}/scenarios/${app}.yaml`)) as Json;
const registry = ((parseYaml(await Deno.readTextFile(`${EXT}/registry.yaml`)) as Json)?.divergences ?? []) as Json[];
const record = flags.has('--record');
const goldenPath = `${EXT}/golden/${app}.observations.json`;
let golden = record ? null : await Deno.readTextFile(goldenPath).then(JSON.parse).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
});
if (!record && golden === null) {
    log(`FAIL no golden file ${goldenPath}: nothing to compare with (--record writes it)`);
    Deno.exit(1);
}
// The registry masks `playhead` on EventSourcingDB targets only, so the golden is recorded from the
// Postgres target; the ESDB target is then compared against it in the same run.
const only = [...flags].find((f) => f.startsWith('--only='))?.slice('--only='.length);
const order = (record ? ['nimbus-postgres', 'nimbus-esdb'] : Object.keys(TARGETS)).filter((t) => !only || t === only);
unsortedQueries = await loadUnsortedQueries(`${WS}/${scenario.model}`);

let exitCode = 0;
for (const tname of order) {
    const tcfg = TARGETS[tname];
    if (!scenario.targets.includes(tname)) {
        log(`${tname}: not in scenario targets — skipped`);
        continue;
    }
    const appdir = `${WORK}/${app}/${tname}`;
    const stack = `${appdir}/generated/${tcfg.slug}`;
    const project = `${Deno.env.get('C4_PREFIX') ?? 'c4-esdm-2-nimbus'}-${app}-${tname}`;
    const port = tcfg.port;
    const files = ['-f', `${stack}/compose.c4.json`];

    if (!flags.has('--skip-gen')) {
        await Deno.remove(appdir, { recursive: true }).catch(() => {});
        await Deno.mkdir(appdir, { recursive: true });
        log(`${tname}: generating`);
        const wiring = scenario.wiring === undefined ? [] : ['--wiring', `${WS}/${scenario.wiring}`];
        await sh([
            'deno',
            'task',
            'gen',
            appdir,
            '--target',
            tcfg.target,
            '--model',
            `${WS}/${scenario.model}`,
            '--out',
            `${appdir}/generated`,
            ...wiring,
        ], REPO);
        const wiringOf: Wiring | null = scenario.wiring === undefined
            ? null
            : { outbound: await wiringDocs('outbound'), inbound: await wiringDocs('inbound') };
        if (wiringOf !== null) await Deno.writeTextFile(`${stack}/c4mock.ts`, MOCK_SOURCE);
        // The override file has the local secrets and switches the console routes on that a scenario reads.
        const emitted = await mergedCompose(stack, project);
        const compose = runCompose(emitted, { api: port, mock: tcfg.mock }, wiringOf, `${stack}/c4mock.ts`);
        await Deno.writeTextFile(`${stack}/compose.c4.json`, JSON.stringify(compose, null, 4));
    }

    try {
        log(`${tname}: booting on :${port}`);
        await sh(['docker', 'compose', '-p', project, ...files, 'down', '-v', '--remove-orphans']);
        await sh([
            'docker',
            'compose',
            '-p',
            project,
            ...files,
            'up',
            '-d',
            '--build',
            '--quiet-pull',
        ]);
        const deadline = Date.now() + READY_TIMEOUT;
        let ready = false;
        while (Date.now() < deadline) {
            try {
                if ((await http(port, 'GET', 'health/ready'))[0] === 200) {
                    ready = true;
                    break;
                }
            } catch { /* not up yet */ }
            await sleep(2000);
        }
        if (!ready) throw new Error(`${tname}: api not ready in ${READY_TIMEOUT / 1000}s`);
        log(`${tname}: running scenario`);
        mockPort = scenario.wiring === undefined ? null : tcfg.mock;
        const [steps, captures] = await runSteps(port, scenario.steps);
        let cps: Record_[];
        let misses: string[] = [];
        if (scenario.checkpoints.some((cp: Json) => cp.post !== undefined)) {
            [cps, misses] = await runSequential(port, scenario.checkpoints, captures);
        } else {
            const rest = await converge(
                () => readCheckpoints(port, scenario.checkpoints, captures),
                { timeoutMs: CONVERGE_TIMEOUT },
            );
            if (!rest.settled) log(`WARN: checkpoints did not stabilize in ${CONVERGE_TIMEOUT / 1000}s`);
            cps = rest.records;
        }
        for (const miss of misses) log(`${tname}: FAIL expectation of checkpoint ${miss}`);
        if (misses.length > 0) exitCode = 1;
        const mine = normalizeAll(steps, cps, captures);
        await Deno.writeTextFile(`${appdir}/observations.json`, JSON.stringify(mine, null, 2));
        if (record && golden === null) {
            // Same bytes as the existing goldens: non-ASCII escaped, no trailing newline.
            const ascii = JSON.stringify(mine, null, 2)
                .replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
            await Deno.writeTextFile(goldenPath, ascii);
            log(`${tname}: RECORDED ${goldenPath}`);
            golden = mine;
            continue;
        }
        if (golden === null) throw new Error(`${tname}: nothing to compare with`);
        const { passed, divergences } = compare(observations(golden), observations(mine), registry, tname);
        for (const d of divergences) {
            log(
                d.masked
                    ? `${tname}: registered divergence ${d.record} ${d.field}`
                    : `${tname}: FAIL ${d.record} ${d.field}: golden=${d.golden} got=${d.got}`,
            );
        }
        const open = divergences.filter((d) => !d.masked).length;
        log(`${tname}: ${passed ? 'PASS' : `FAIL (${open} unregistered divergences)`}`);
        if (!passed) exitCode = 1;
    } finally {
        if (!flags.has('--keep')) {
            await sh([
                'docker',
                'compose',
                '-p',
                project,
                ...files,
                'down',
                '-v',
                '--remove-orphans',
                '--rmi',
                'local',
            ]).catch((e) => log(`WARN teardown: ${e}`));
            // `--rmi local` keeps tagged images, and both roles share the tag `<project>-app`.
            await sh(['docker', 'image', 'rm', '-f', `${project}-app`]).catch((e) => log(`WARN image teardown: ${e}`));
        }
    }
}
Deno.exit(exitCode);
