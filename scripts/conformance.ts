/**
 * C4 conformance runner for the nimbus targets — implements the runner contract in
 * ../esdm-extensions/conformance/README.md: generate own targets from the canonical
 * model, boot, execute the scenario, normalize, compare against the golden answers.
 *
 * Usage: deno run -A scripts/conformance.ts <app> [--keep] [--skip-gen] [--record] [--only=<target>]
 *
 * --record (oracle mode): write the nimbus-postgres observations to the golden file, then compare nimbus.
 */
import { parse as parseYaml, parseAll as parseYamlAll, stringify as stringifyYaml } from '@std/yaml';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const WS = REPO.split('/').slice(0, -1).join('/');
const EXT = `${WS}/esdm-extensions/conformance`;
const WORK = `${REPO}/.c4work`;

const TARGETS: Record<string, { target: string; slug: string; port: number; mock: number }> = {
    'nimbus': { target: 'nimbus-eventsourcingdb', slug: 'nimbus', port: 18110, mock: 18114 },
    'nimbus-postgres': { target: 'nimbus-postgres', slug: 'nimbus-postgres', port: 18111, mock: 18115 },
};
const WEBHOOK_SECRET = 'c4-webhook-secret';
const MOCK_INTERNAL = 9000;
// The outbound mock (0010 §5): every first call to a path answers 500, later ones 200.
const MOCK_SOURCE = `const routes = JSON.parse(Deno.args[0]);
const calls = new Map();
let order = 0;
Deno.serve({ hostname: '0.0.0.0', port: ${MOCK_INTERNAL} }, async (req) => {
    const [system, ...rest] = new URL(req.url).pathname.replace(/^\\/+|\\/+$/g, '').split('/');
    const path = rest.join('/');
    if (req.method === 'GET') {
        if (path !== 'calls') return Response.json({}, { status: 404 });
        const seen = [...calls.values()].filter((c) => c.system === system).sort((a, b) => b.order - a.order);
        return Response.json({ capability: seen[0]?.capability ?? null, attempts: seen[0]?.attempts ?? 0 });
    }
    await req.text();
    const capability = (routes[system] ?? []).find((r) => r.method === req.method && r.path.replace(/^\\/+|\\/+$/g, '') === path)?.capability ?? path;
    const entry = calls.get(system + ' ' + capability) ?? { system, capability, attempts: 0, order: 0 };
    entry.attempts += 1;
    entry.order = ++order;
    calls.set(system + ' ' + capability, entry);
    return Response.json({ ok: entry.attempts > 1 }, { status: entry.attempts === 1 ? 500 : 200 });
});
`;
const API_INTERNAL = 3100;
const READY_TIMEOUT = 600_000;
const CONVERGE_TIMEOUT = 90_000;

const log = (msg: string) => console.log(`[c4:esdm-2-nimbus] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sh(args: string[], cwd?: string): Promise<void> {
    const out = await new Deno.Command(args[0], { args: args.slice(1), cwd, stdout: 'piped', stderr: 'piped' }).output();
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

// deno-lint-ignore no-explicit-any
type Json = any;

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

/** Canonical JSON: lexicographically sorted object keys (the comparison base). */
function canonical(value: Json): string {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value !== null && typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    }
    return JSON.stringify(value) ?? 'null';
}

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const canonEvent = (n: string) => (n.split('.').pop() ?? '').replaceAll('_', '-').toLowerCase();

function normalize(value: Json, idmap: Record<string, string>): Json {
    if (typeof value === 'string') return idmap[value] ?? value;
    if (Array.isArray(value)) return value.map((v) => normalize(v, idmap));
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [camel(k), normalize(v, idmap)]));
    }
    return value;
}

const sortRows = (rows: Json[]) => [...rows].sort((a, b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0);

interface Record_ {
    step?: string;
    checkpoint?: string;
    endpoint: string;
    status: number;
    body: Json;
}

/** The rows of a query answer: the 0008 envelope's `items`, or a bare list. */
const rowsOf = (resp: Json): Json[] => Array.isArray(resp) ? resp : Array.isArray(resp?.items) ? resp.items : [];

async function runSteps(port: number, steps: Json[]): Promise<[Record_[], Record<string, string>]> {
    const captures: Record<string, string> = {};
    const out: Record_[] = [];
    for (const step of steps) {
        if (step.get !== undefined) {
            const deadline = Date.now() + (step.poll_timeout ?? 45) * 1000;
            let status = 0, resp: Json = null;
            while (true) {
                [status, resp] = await http(port, 'GET', resolve(step.get, captures));
                const ok = rowsOf(resp).length >= (step.min_rows ?? 1);
                if (!step.poll || ok || Date.now() > deadline) break;
                await sleep(1000);
            }
            if (step.capture !== undefined && rowsOf(resp).length > 0) {
                const field = step.capture_field ?? 'id';
                const rows = sortRows(rowsOf(resp).filter((r) => r !== null && typeof r === 'object'));
                const taken = new Set(Object.values(captures));
                const fresh = rows.filter((r) => !taken.has(r[field]));
                const val = (fresh.length ? fresh : rows)[0][field];
                if (typeof val === 'string') captures[step.capture] = val;
            }
            out.push({ step: step.name, endpoint: `GET ${step.get}`, status, body: resp });
            continue;
        }
        const body = resolve(step.body ?? null, captures);
        const [status, resp]: [number, Json] = await http(port, 'POST', step.post, body);
        // A create step without `capture` still mints a target-specific id; it is masked under the
        // step's own name, or no golden could hold it.
        if (resp !== null && typeof resp === 'object' && typeof resp.id === 'string') {
            const name = step.capture ?? step.name;
            if (step.capture !== undefined || !Object.values(captures).includes(resp.id)) captures[name] = resp.id;
        }
        out.push({ step: step.name, endpoint: `POST ${step.post}`, status, body: resp });
    }
    return [out, captures];
}

let mockPort: number | null = null;

async function readCheckpoints(port: number, checkpoints: Json[], captures: Record<string, string>): Promise<Record_[]> {
    const out: Record_[] = [];
    for (const cp of checkpoints) {
        const path = resolve(cp.get, captures);
        const [status, resp] = path.startsWith('mock/') && mockPort !== null
            ? await http(mockPort, 'GET', path.slice('mock/'.length))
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
            if (String(route.path ?? '').replace(/^\/+/, '') === path.replace(/^\/+/, '')) return route.token?.header ?? 'Authorization';
        }
    }
    return 'X-Signature';
}

async function hmacHex(secret: string, raw: string): Promise<string> {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
    return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Checkpoints that POST change state, so they run once, in order; each GET is re-read until it is
 * stable and meets its expectation (or the converge timeout passes). */
async function runSequential(port: number, checkpoints: Json[], captures: Record<string, string>): Promise<[Record_[], string[]]> {
    const out: Record_[] = [];
    const misses: string[] = [];
    for (const cp of checkpoints) {
        if (cp.post !== undefined) {
            const body = resolve(cp.body ?? null, captures);
            const headers: Record<string, string> = {};
            if (cp.signed === true) headers[await signatureHeader(cp.post)] = await hmacHex(WEBHOOK_SECRET, JSON.stringify(body));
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
                docs.push({ system: entry.name.replace(/\.ya?ml$/, ''), ...(parseYaml(await Deno.readTextFile(`${dir}/${entry.name}`)) as Json) });
            }
        }
    } catch { /* no wiring on this side */ }
    return docs.sort((a, b) => (a.system < b.system ? -1 : 1));
}

/** system -> [{method, path, capability}] of the outbound calls, for the mock. */
async function outboundRoutes(): Promise<Record<string, Json[]>> {
    const out: Record<string, Json[]> = {};
    for (const doc of await wiringDocs('outbound')) {
        out[doc.system] = Object.entries<Json>(doc.calls ?? {}).map(([capability, c]) => ({
            method: String(c.method ?? 'POST').toUpperCase(),
            path: String(c.path ?? '/'),
            capability,
        }));
    }
    return out;
}

/** Points every outbound system at the mock and gives every inbound token the harness secret. */
async function mockEnv(): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    for (const doc of await wiringDocs('outbound')) {
        const url = `http://mock:${MOCK_INTERNAL}/${doc.system}`;
        env[`${String(doc.system).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BASE_URL`] = url;
        const declared = /^\$\{([A-Z0-9_]+)\}$/.exec(String(doc['base-url'] ?? ''));
        if (declared !== null) env[declared[1]] = url;
    }
    for (const doc of await wiringDocs('inbound')) {
        for (const route of Object.values<Json>(doc.routes ?? {})) {
            if (route.token?.env) env[route.token.env] = WEBHOOK_SECRET;
        }
    }
    return env;
}

async function converge(port: number, checkpoints: Json[], captures: Record<string, string>): Promise<Record_[]> {
    let stable = 0, last: string | null = null;
    const deadline = Date.now() + CONVERGE_TIMEOUT;
    while (Date.now() < deadline) {
        const snap = canonical(await readCheckpoints(port, checkpoints, captures));
        if (snap === last) {
            if (++stable >= 2) return await readCheckpoints(port, checkpoints, captures);
        } else {
            stable = 0;
            last = snap;
        }
        await sleep(1000);
    }
    log(`WARN: checkpoints did not stabilize in ${CONVERGE_TIMEOUT / 1000}s`);
    return await readCheckpoints(port, checkpoints, captures);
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

function setItems(endpoint: string, body: Json): Json {
    const path = endpoint.replace(/^[A-Z]+ /, '').split('?')[0];
    if (body !== null && typeof body === 'object' && Array.isArray(body.items) && unsortedQueries.has(path)) {
        return { ...body, items: sortRows(body.items) };
    }
    return body;
}

function normalizeAll(steps: Record_[], checkpoints: Record_[], captures: Record<string, string>) {
    const idmap: Record<string, string> = {};
    for (const [k, v] of Object.entries(captures)) idmap[v] = `«${k}»`;
    const nsteps = steps.map((o) => {
        let body = setItems(o.endpoint, normalize(o.body, idmap));
        if (Array.isArray(body)) body = sortRows(body);
        return { ...o, body };
    });
    const ncps = checkpoints.map((o) => {
        let body = o.body;
        if (o.checkpoint === 'events' || o.endpoint === 'GET _dev/events') {
            body = (Array.isArray(body) ? body : []).map((r: Json) => ({
                aggregate: String(r.aggregate ?? '').toLowerCase(),
                aggregateId: idmap[r.aggregate_id] ?? r.aggregate_id ?? null,
                event: canonEvent(String(r.event ?? '')),
                playhead: r.playhead ?? null,
                payload: normalize(r.payload ?? null, idmap),
            }));
        } else {
            body = setItems(o.endpoint, normalize(body, idmap));
            if (Array.isArray(body)) body = sortRows(body);
        }
        return { ...o, body };
    });
    return { steps: nsteps, checkpoints: ncps };
}

function flatten(prefix: string, value: Json, out: Record<string, string>): void {
    if (Array.isArray(value)) {
        if (value.length === 0) {
            out[prefix] = '[]';
            return;
        }
        value.forEach((v, i) => flatten(`${prefix}[${i}]`, v, out));
        return;
    }
    if (value !== null && typeof value === 'object') {
        const keys = Object.keys(value);
        if (keys.length === 0) {
            out[prefix] = '{}';
            return;
        }
        for (const k of keys) flatten(prefix === '' ? k : `${prefix}.${k}`, value[k], out);
        return;
    }
    out[prefix] = canonical(value);
}

function fnmatch(pattern: string, s: string): boolean {
    const rx = '^' + pattern.replace(/[.+^${}()|\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.') + '$';
    return new RegExp(rx).test(s);
}

function compare(mine: Json, golden: Json, registry: Json[], target: string) {
    const failures: Json[] = [];
    const accepted: Json[] = [];
    for (const [kind, nameKey] of [['steps', 'step'], ['checkpoints', 'checkpoint']] as const) {
        golden[kind].forEach((g: Json, i: number) => {
            const m = mine[kind][i] ?? { status: null, body: null };
            const endpoint = `${g.endpoint}#${g[nameKey]}`;
            const fg: Record<string, string> = {};
            const fm: Record<string, string> = {};
            flatten('', { status: g.status, body: g.body }, fg);
            flatten('', { status: m.status, body: m.body }, fm);
            for (const field of [...new Set([...Object.keys(fg), ...Object.keys(fm)])].sort()) {
                const a = field in fg ? fg[field] : '<absent>';
                const b = field in fm ? fm[field] : '<absent>';
                if (a === b) continue;
                const entry = { endpoint, field, golden: a, got: b };
                const reg = registry.find((r: Json) =>
                    (!r.targets || r.targets.includes(target)) && fnmatch(r.endpoint, endpoint) && fnmatch(r.field, field)
                );
                (reg ? accepted : failures).push(entry);
            }
        });
    }
    return { failures, accepted };
}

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
let golden = record ? null : await Deno.readTextFile(goldenPath).then(JSON.parse).catch(() => null);
// The registry masks `playhead` on EventSourcingDB targets only, so the golden is recorded from the
// Postgres target; the ESDB target is then compared against it in the same run.
const only = [...flags].find((f) => f.startsWith('--only='))?.slice('--only='.length);
const order = (record ? ['nimbus-postgres', 'nimbus'] : Object.keys(TARGETS)).filter((t) => !only || t === only);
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
    const project = `c4-esdm-2-nimbus-${app}-${tname}`;
    const port = tcfg.port;

    if (!flags.has('--skip-gen')) {
        await Deno.remove(appdir, { recursive: true }).catch(() => {});
        await Deno.mkdir(appdir, { recursive: true });
        log(`${tname}: generating`);
        const wiring = scenario.wiring === undefined ? [] : ['--wiring', `${WS}/${scenario.wiring}`];
        await sh(['deno', 'task', 'gen', appdir, '--target', tcfg.target, '--model', `${WS}/${scenario.model}`, '--out', `${appdir}/generated`, ...wiring], REPO);
        const compose = parseYaml(await Deno.readTextFile(`${stack}/compose.yaml`)) as Json;
        for (const [name, svc] of Object.entries<Json>(compose.services ?? {})) {
            if (name === 'api') svc.ports = [`127.0.0.1:${port}:${API_INTERNAL}`];
            else delete svc.ports;
        }
        if (scenario.wiring !== undefined) {
            // Outbound calls run in the worker, inbound tokens are checked in the api.
            for (const role of ['api', 'worker']) {
                if (compose.services[role] !== undefined) Object.assign(compose.services[role].environment, await mockEnv());
            }
            await Deno.writeTextFile(`${stack}/c4mock.ts`, MOCK_SOURCE);
            compose.services.mock = {
                image: 'denoland/deno:2.9.2',
                command: ['run', '-A', '/c4/c4mock.ts', JSON.stringify(await outboundRoutes())],
                volumes: [`${stack}/c4mock.ts:/c4/c4mock.ts:ro`],
                ports: [`127.0.0.1:${tcfg.mock}:${MOCK_INTERNAL}`],
            };
        }
        await Deno.writeTextFile(`${stack}/compose.yaml`, stringifyYaml(compose));
    }

    try {
        log(`${tname}: booting on :${port}`);
        await sh(['docker', 'compose', '-p', project, '-f', `${stack}/compose.yaml`, 'up', '-d', '--build', '--quiet-pull']);
        const deadline = Date.now() + READY_TIMEOUT;
        let ready = false;
        while (Date.now() < deadline) {
            try {
                if ((await http(port, 'GET', '_dev/catalog'))[0] === 200) {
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
            cps = await converge(port, scenario.checkpoints, captures);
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
        if (golden === null) {
            log(`${tname}: recorded, not compared: no golden (observations in ${appdir}/observations.json)`);
            continue;
        }
        const { failures, accepted } = compare(mine, golden, registry, tname);
        for (const d of accepted) log(`${tname}: registered divergence ${d.endpoint} ${d.field}`);
        for (const d of failures) log(`${tname}: FAIL ${d.endpoint} ${d.field}: golden=${d.golden} got=${d.got}`);
        log(`${tname}: ${failures.length === 0 ? 'PASS' : `FAIL (${failures.length} unregistered divergences)`}`);
        if (failures.length > 0) exitCode = 1;
    } finally {
        if (!flags.has('--keep')) {
            await sh(['docker', 'compose', '-p', project, '-f', `${stack}/compose.yaml`, 'down', '-v', '--remove-orphans', '--rmi', 'local']).catch((e) => log(`WARN teardown: ${e}`));
            // `--rmi local` keeps tagged images, and both roles share the tag `<project>-app`.
            await sh(['docker', 'image', 'rm', '-f', `${project}-app`]).catch((e) => log(`WARN image teardown: ${e}`));
        }
    }
}
Deno.exit(exitCode);
