/**
 * C4 conformance runner for the nimbus targets — implements the runner contract in
 * ../esdm-extensions/conformance/README.md: generate own targets from the canonical
 * model, boot, execute the scenario, normalize, compare against the golden answers.
 *
 * Usage: deno run -A scripts/conformance.ts <scenario> [--keep] [--skip-gen] [--record] [--only=<target>] [--extra=<dir>]
 *
 * --record (oracle mode): write the nimbus-postgres observations to the golden file, then compare nimbus-esdb.
 * --extra (or C4_EXTRA_DIR): a further conformance folder (scenarios/, golden/) searched after the public one.
 */
import { parse as parseYaml, parseAll as parseYamlAll } from '@std/yaml';
import {
    type Answer,
    canonical,
    capture,
    captureFields,
    caseMisses,
    caseOutcome,
    caseRequest,
    type ClaimNames,
    compare,
    DEFAULT_CLAIMS,
    devCapture,
    devRequest,
    expectationMisses,
    hasRows,
    isFlagsOnly,
    isSequential,
    type Json,
    locate,
    multipartParts,
    normalize,
    type Observation,
    type Part,
    resolvePlaceholders,
    rowsOf,
    runsOf,
    stepFlags,
    tenantClaims,
    tokenChoice,
    tokenClaims,
    uploadDoors,
} from './conformanceRules.ts';
import {
    converge,
    FLAG_ROLES,
    mergedCompose,
    MOCK_SOURCE,
    pendingFiles,
    runCompose,
    SIDE_SOURCE,
    signToken,
    tokenKey,
    UPLOAD_TARGET,
    WEBHOOK_SECRET,
    type Wiring,
    withRunExtras,
} from './conformanceParts.ts';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const WS = REPO.split('/').slice(0, -1).join('/');
// A test gives a directory of its own.
const EXT = Deno.env.get('C4_DIR') ?? `${WS}/esdm-extensions/conformance`;
const WORK = Deno.env.get('C4_WORK') ?? `${REPO}/.c4work`;

// C4_PORT_OFFSET moves every host port, so two runs on one machine do not meet.
const OFFSET = Number(Deno.env.get('C4_PORT_OFFSET') ?? 0);
const TARGETS: Record<string, { target: string; slug: string; port: number; mock: number; side: number }> = {
    'nimbus-esdb': {
        target: 'nimbus-eventsourcingdb',
        slug: 'nimbus-esdb',
        port: 18110 + OFFSET,
        mock: 18114 + OFFSET,
        side: 18116 + OFFSET,
    },
    'nimbus-postgres': {
        target: 'nimbus-postgres',
        slug: 'nimbus-postgres',
        port: 18111 + OFFSET,
        mock: 18115 + OFFSET,
        side: 18117 + OFFSET,
    },
};
const FLAGS_TIMEOUT = 60_000;
const READY_TIMEOUT = 300_000;
const CONVERGE_TIMEOUT = 90_000;
const READ_TIMEOUT = 45_000;

const log = (msg: string) => console.log(`[c4:esdm-2-nimbus] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const exists = (path: string): boolean => {
    try {
        Deno.statSync(path);
        return true;
    } catch {
        return false;
    }
};

async function sh(args: string[], cwd?: string): Promise<string> {
    const out = await new Deno.Command(args[0], { args: args.slice(1), cwd, stdout: 'piped', stderr: 'piped' })
        .output();
    if (!out.success) {
        throw new Error(`command failed: ${args.join(' ')}\n${new TextDecoder().decode(out.stderr).slice(-800)}`);
    }
    return new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
}

async function call(
    port: number,
    method: string,
    path: string,
    opts: { json?: unknown; parts?: Part[]; headers?: Record<string, string> } = {},
): Promise<Answer> {
    const headers: Record<string, string> = { ...opts.headers };
    let body: BodyInit | undefined;
    if (opts.parts !== undefined) {
        const form = new FormData();
        for (const part of opts.parts) {
            if ('text' in part) form.append(part.name, part.text);
            else form.append(part.name, new Blob([part.bytes as BlobPart], { type: part.type }), part.filename);
        }
        body = form;
    } else {
        headers['Content-Type'] = 'application/json';
        body = opts.json === undefined ? undefined : JSON.stringify(opts.json);
    }
    let res: Response;
    try {
        res = await fetch(`http://127.0.0.1:${port}/${path}`, {
            method,
            headers,
            body,
            signal: AbortSignal.timeout(30_000),
        });
    } catch (error) {
        // A server that stops reading an oversized body may close the connection before it answers.
        return { status: 0, body: `no answer: ${(error as Error).message}` };
    }
    const raw = await res.text();
    const answerHeaders = Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));
    try {
        return { status: res.status, body: raw ? JSON.parse(raw) : null, headers: answerHeaders };
    } catch {
        return { status: res.status, body: raw, headers: answerHeaders };
    }
}

interface Record_ {
    step?: string;
    checkpoint?: string;
    endpoint: string;
    status: number;
    body: Json;
}

/** What one target run knows beside the scenario: ports, captures, the token key, the upload store. */
interface Run {
    port: number;
    mockPort: number | null;
    captures: Record<string, string>;
    key: CryptoKey | null;
    audience: string;
    claims: ClaimNames;
    roleAdmins: string[];
    uploadDir: string | null;
    logs: () => Promise<string>;
    misses: string[];
    /** The port of the runner's side service (flag values, delivered tokens), and the flag values served now. */
    sidePort: number | null;
    flags: Record<string, boolean>;
}

/**
 * `flags:` on a step: once the app is at rest (the reactions of earlier steps ran on the old values), the runner
 * serves the new values and waits until every role has read them. Unchanged values need no wait.
 */
async function applyFlags(run: Run, step: Json): Promise<void> {
    const next = stepFlags(step);
    if (!flagsByUrl || run.sidePort === null) {
        if (next !== null || step.wait !== undefined) throw new Error(`${step.name}: flags need \`flags: url\``);
        return;
    }
    if (next !== null && canonical(next) !== canonical(run.flags)) {
        await converge(async () => [(await call(run.port, 'GET', '_dev/events')).body], {
            timeoutMs: CONVERGE_TIMEOUT,
        });
        const put = await fetch(`http://127.0.0.1:${run.sidePort}/values`, {
            method: 'PUT',
            body: JSON.stringify(next),
        });
        await put.body?.cancel();
        run.flags = next;
    } else if (step.wait !== 'flags-refreshed') return;
    const deadline = Date.now() + FLAGS_TIMEOUT;
    while (true) {
        const reads = await fetch(`http://127.0.0.1:${run.sidePort}/reads`).then((r) => r.json());
        if (FLAG_ROLES.every((role) => reads[role] !== false)) return;
        if (Date.now() > deadline) throw new Error(`${step.name}: the roles did not read the flags in time`);
        await sleep(500);
    }
}

async function authHeaders(run: Run, step: Json, defaultTenant: boolean): Promise<Record<string, string>> {
    const choice = tokenChoice(step, defaultTenant);
    if (choice.kind === 'none') return {};
    if (choice.kind === 'bearer') {
        return { Authorization: `Bearer ${resolvePlaceholders(choice.token, run.captures)}` };
    }
    if (run.key === null) throw new Error(`${step.name}: a token is asked for, and the run has no key`);
    const now = Math.floor(Date.now() / 1000);
    const claims = choice.kind === 'as'
        ? tokenClaims(scenario.tokens, choice.name, run.audience, now)
        : tenantClaims(choice.tenant, run.roleAdmins, run.claims, run.audience, now);
    return { Authorization: `Bearer ${await signToken(claims, run.key)}` };
}

/** `dev: last-token`: the newest token the app delivered for the account and purpose; it may still be on its way. */
async function lastToken(run: Run, step: Json): Promise<{ endpoint: string; answer: Answer }> {
    const query = new URLSearchParams({ account: String(step.account), purpose: String(step.purpose) });
    const deadline = Date.now() + 15_000;
    while (true) {
        const answer = await call(run.sidePort!, 'GET', `last-token?${query}`);
        if (answer.status === 200 || Date.now() > deadline) return { endpoint: 'DEV last-token', answer };
        await sleep(250);
    }
}

/** One step or checkpoint against the app (or the mock, the logs, the upload store). */
async function exec(run: Run, step: Json, defaultTenant = false): Promise<{ endpoint: string; answer: Answer }> {
    if (isFlagsOnly(step)) return { endpoint: 'FLAGS', answer: { status: 200, body: run.flags } };
    const headers = await authHeaders(run, step, defaultTenant);
    if (step.dev === 'last-token' && run.sidePort !== null) return lastToken(run, step);
    if (step.dev !== undefined) {
        const dev = devRequest(step);
        if (dev.path === null) {
            return { endpoint: `DEV ${dev.action}`, answer: { status: 200, body: await run.logs() } };
        }
        const answer = await call(run.port, 'POST', dev.path, {
            json: resolvePlaceholders(dev.body, run.captures),
            headers,
        });
        return { endpoint: `DEV ${dev.action}`, answer };
    }
    if (step.files !== undefined) {
        if (run.uploadDir === null) throw new Error(`${step.name}: the app has no local upload store`);
        return { endpoint: `FILES ${step.files}`, answer: { status: 200, body: await pendingFiles(run.uploadDir) } };
    }
    if (step.post !== undefined) {
        // A command with an upload field takes multipart only, so its plain body goes as JSON text parts.
        const multipart = step.multipart ?? (uploads.has(step.post) ? step.body ?? {} : undefined);
        if (multipart !== undefined) {
            const parts = multipartParts(resolvePlaceholders(multipart, run.captures));
            return {
                endpoint: `POST ${step.post}`,
                answer: await call(run.port, 'POST', step.post, { parts, headers }),
            };
        }
        const body = resolvePlaceholders(step.body ?? null, run.captures);
        if (step.signed === true) {
            headers[await signatureHeader(step.post)] = await hmacHex(WEBHOOK_SECRET, JSON.stringify(body));
        }
        return {
            endpoint: `POST ${step.post}`,
            answer: await call(run.port, 'POST', step.post, { json: body, headers }),
        };
    }
    const path = resolvePlaceholders(step.get, run.captures);
    const port = path.startsWith('mock/') && run.mockPort !== null ? run.mockPort : run.port;
    return { endpoint: `GET ${step.get}`, answer: await call(port, 'GET', path, { headers }) };
}

const isSortedPath = (endpoint: string): boolean =>
    !unsortedQueries.has(endpoint.replace(/^[A-Z]+ /, '').split('?')[0]);

function keepCaptures(run: Run, step: Json, answer: Json): void {
    if (step.dev !== undefined) run.captures = devCapture(run.captures, step, answer);
    else if (step.capture !== null && typeof step.capture === 'object') {
        run.captures = captureFields(run.captures, step, answer);
    } else run.captures = capture(run.captures, step, answer);
}

const missesOf = (run: Run, cp: Json, endpoint: string, answer: Answer): string[] =>
    expectationMisses(resolvePlaceholders(cp, run.captures), answer, isSortedPath(endpoint));

function check(run: Run, cp: Json, endpoint: string, answer: Answer): void {
    for (const miss of missesOf(run, cp, endpoint, answer)) run.misses.push(`${cp.name}: ${miss}`);
}

async function runSteps(run: Run, steps: Json[]): Promise<Record_[]> {
    const out: Record_[] = [];
    for (const step of steps) {
        await applyFlags(run, step);
        let result: { endpoint: string; answer: Answer };
        if (step.get !== undefined) {
            const deadline = Date.now() + (step.poll_timeout ?? 45) * 1000;
            while (true) {
                result = await exec(run, step);
                if (!step.poll || hasRows(step, result.answer.body) || Date.now() > deadline) break;
                await sleep(1000);
            }
        } else result = await exec(run, step);
        keepCaptures(run, step, result.answer.body);
        check(run, step, result.endpoint, result.answer);
        out.push({
            step: step.name,
            endpoint: result.endpoint,
            status: result.answer.status,
            body: result.answer.body,
        });
    }
    return out;
}

async function readCheckpoints(run: Run, checkpoints: Json[]): Promise<Record_[]> {
    const out: Record_[] = [];
    for (const cp of checkpoints) {
        const { endpoint, answer } = await exec(run, cp);
        out.push({ checkpoint: cp.name, endpoint, status: answer.status, body: answer.body });
    }
    return out;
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

/** Checkpoints that write run once, in order; each GET is re-read until it is stable and meets its expectation
 * (or the converge timeout passes). */
async function runSequential(run: Run, checkpoints: Json[]): Promise<Record_[]> {
    const out: Record_[] = [];
    for (const cp of checkpoints) {
        let result: { endpoint: string; answer: Answer };
        if (isSequential(cp)) result = await exec(run, cp);
        else {
            const deadline = Date.now() + CONVERGE_TIMEOUT;
            let last: string | null = null;
            while (true) {
                result = await exec(run, cp);
                const snap = canonical(result.answer.status) + canonical(result.answer.body);
                const met = missesOf(run, cp, result.endpoint, result.answer).length === 0;
                if ((snap === last && met) || Date.now() > deadline) break;
                last = snap;
                await sleep(1000);
            }
        }
        keepCaptures(run, cp, result.answer.body);
        check(run, cp, result.endpoint, result.answer);
        out.push({
            checkpoint: cp.name,
            endpoint: result.endpoint,
            status: result.answer.status,
            body: result.answer.body,
        });
    }
    return out;
}

/** `normalise: true`: the document is compared parsed (key order free), and its served bytes are the file the
 * generator wrote under the same path (1004 section 4). */
async function checkServedFiles(run: Run, stack: string, checkpoints: Json[]): Promise<void> {
    for (const cp of checkpoints.filter((c) => c.normalise === true && c.get !== undefined)) {
        const path = String(cp.get).split('?')[0];
        const served = await fetch(`http://127.0.0.1:${run.port}/${path}`).then((r) => r.text());
        const written = await Deno.readTextFile(`${stack}/${path}`).catch(() => null);
        if (written === null) run.misses.push(`${cp.name}: the generator wrote no ${path}`);
        else if (served !== written) run.misses.push(`${cp.name}: the served ${path} is not the generated file`);
    }
}

/** The query a case reads its stored value from: `read:`, else the first GET checkpoint of the app. */
const readPathOf = (s: Json): string | null =>
    s.read ??
        (s.checkpoints ?? []).map((cp: Json) => String(cp.get ?? '').split('?')[0])
            .find((p: string) => p !== '' && !p.startsWith('_dev/') && !p.startsWith('mock/')) ??
        null;

async function storedValue(run: Run, readPath: string, id: string, at: string[], custom: boolean): Promise<Json> {
    const deadline = Date.now() + READ_TIMEOUT;
    while (true) {
        const { answer } = await exec(run, { name: 'read', get: readPath }, custom);
        const row = rowsOf(answer.body).find((r) => r?.id === id);
        if (row !== undefined) return at.reduce((v: Json, k) => v?.[k], row);
        if (Date.now() > deadline) return undefined;
        await sleep(1000);
    }
}

/** `runs:` x `cases:`: each row once per run; the custom run first defines the tenant's types and fields. */
async function runCases(run: Run): Promise<Record_[]> {
    const out: Record_[] = [];
    if (!Array.isArray(scenario.cases) || scenario.cases.length === 0) return out;
    const readPath = readPathOf(scenario);
    const outcomes = new Map<number, Map<string, string>>();
    for (const r of runsOf(scenario)) {
        const custom = r === 'custom';
        if (custom) {
            const setup = [
                ...(scenario['custom-types'] ?? []).map((t: Json) => ({
                    name: `define-type-${t.name}`,
                    post: 'custom-fields/define-type',
                    body: t,
                })),
                ...(scenario['custom-definitions'] ?? []).map((d: Json) => ({
                    name: `define-field-${d.name}`,
                    post: 'custom-fields/define-field',
                    body: d,
                })),
            ];
            for (const step of setup) {
                const { endpoint, answer } = await exec(run, step, true);
                if (answer.status < 200 || answer.status >= 300) {
                    run.misses.push(`${step.name}: status ${answer.status} ${canonical(answer.body).slice(0, 200)}`);
                }
                out.push({ checkpoint: step.name, endpoint, status: answer.status, body: answer.body });
            }
        }
        for (const [index, row] of scenario.cases.entries()) {
            const req = caseRequest(scenario, r, row, index);
            const { endpoint, answer } = await exec(run, req, custom);
            const stored = answer.status === 200 && readPath !== null
                ? await storedValue(run, readPath, req.id, req.at, custom)
                : undefined;
            for (const miss of caseMisses(row, req.at, answer, stored)) run.misses.push(`${req.name}: ${miss}`);
            if (!outcomes.has(index)) outcomes.set(index, new Map());
            outcomes.get(index)!.set(r, caseOutcome(req.at, answer, stored));
            out.push({ checkpoint: req.name, endpoint, status: answer.status, body: answer.body });
        }
    }
    for (const [index, byRun] of outcomes) {
        if (new Set(byRun.values()).size > 1) {
            run.misses.push(`case ${index + 1}: the runs answer differently ${canonical(Object.fromEntries(byRun))}`);
        }
    }
    return out;
}

async function wiringDocs(side: 'inbound' | 'outbound'): Promise<Json[]> {
    if (scenario.wiring === undefined) return [];
    const dir = `${at(scenario.wiring)}/${side}`;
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

async function modelDocs(modelDir: string): Promise<Json[]> {
    const docs: Json[] = [];
    for await (const entry of Deno.readDir(modelDir)) {
        if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
        docs.push(...(parseYamlAll(await Deno.readTextFile(`${modelDir}/${entry.name}`)) as Json[]));
    }
    return docs;
}

function loadUnsortedQueries(docs: Json[]): Set<string> {
    const out = new Set<string>();
    for (const doc of docs) {
        if (doc?.kind !== 'query') continue;
        if (doc.parameters?.properties?.sort === undefined) out.add(`${doc.scope?.boundedContext}/${doc.name}`);
    }
    return out;
}

/** The audience and claim names of the app's auth.yaml (0004 section 2), beside the wiring or the model, and the
 * variable of the private key when the app issues its own tokens (0004 section 10). */
function authConfig(): { audience: string; claims: ClaimNames; issueKeyVar: string | null } {
    const model = at(scenario.model);
    const candidates = [
        ...(scenario.wiring === undefined ? [] : [`${at(scenario.wiring)}/auth.yaml`]),
        `${model}/../auth.yaml`,
        `${model}/../wiring/auth.yaml`,
    ];
    for (const file of candidates.filter(exists)) {
        const auth = (parseYaml(Deno.readTextFileSync(file)) as Json)?.auth ?? {};
        const issueKeyVar = /^\$\{([A-Z0-9_]+)\}$/.exec(String(auth.issue?.privateKey ?? ''))?.[1] ?? null;
        return {
            audience: String(auth.audience ?? 'c4'),
            claims: { ...DEFAULT_CLAIMS, ...(auth.claims ?? {}) },
            issueKeyVar,
        };
    }
    return { audience: 'c4', claims: DEFAULT_CLAIMS, issueKeyVar: null };
}

/** The model's role-admins actors (0004 section 6), the roles of a `tenant:` token. */
const roleAdminsOf = (docs: Json[]): string[] =>
    docs.filter((d) => d?.kind === 'domain')
        .flatMap((d) => String(d.metadata?.annotations?.['esdm-extensions.io/role-admins'] ?? '').split(/[\s,]+/))
        .filter((a) => a !== '');

const usesTokens = (s: Json): boolean =>
    s.tokens !== undefined || runsOf(s).includes('custom') ||
    [...(s.steps ?? []), ...(s.checkpoints ?? [])].some((c: Json) =>
        c.as !== undefined || c.tenant !== undefined || String(c.post ?? c.get ?? '').startsWith('custom-fields/')
    );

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
const name = args[0];
if (!name) {
    console.error('usage: deno run -A scripts/conformance.ts <scenario> [--keep] [--skip-gen] [--extra=<dir>]');
    Deno.exit(2);
}
const extraArg = [...flags].find((f) => f.startsWith('--extra='))?.slice('--extra='.length) ??
    Deno.env.get('C4_EXTRA_DIR') ?? '';
const EXTRA = extraArg === ''
    ? null
    : (extraArg.startsWith('/') ? extraArg : `${Deno.cwd()}/${extraArg}`).replace(/\/+$/, '');
// The public folder wins: an extra scenario never shadows a public one.
const SOURCE = !exists(`${EXT}/scenarios/${name}.yaml`) && EXTRA !== null && exists(`${EXTRA}/scenarios/${name}.yaml`)
    ? EXTRA
    : EXT;
const EXTRA_ROOT = SOURCE === EXTRA ? EXTRA.split('/').slice(0, -1).join('/') : null;
const at = (rel: string): string => locate(rel, WS, EXTRA_ROOT, exists);

const scenario = parseYaml(await Deno.readTextFile(`${SOURCE}/scenarios/${name}.yaml`)) as Json;
const registryFile = exists(`${SOURCE}/registry.yaml`) ? `${SOURCE}/registry.yaml` : `${EXT}/registry.yaml`;
const registry = ((parseYaml(await Deno.readTextFile(registryFile)) as Json)?.divergences ?? []) as Json[];
const record = flags.has('--record');
const goldenPath = `${SOURCE}/golden/${name}.observations.json`;
let golden = record ? null : await Deno.readTextFile(goldenPath).then(JSON.parse).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
});
// A scenario of the extra folder that has no golden answers yet is judged by its own expectations.
const expectOnly = !record && golden === null && SOURCE !== EXT;
if (!record && golden === null && !expectOnly) {
    log(`FAIL no golden file ${goldenPath}: nothing to compare with (--record writes it)`);
    Deno.exit(1);
}
if (expectOnly) log(`no golden file for ${name}: judged by its expectations alone`);
// The registry masks `playhead` on EventSourcingDB targets only, so the golden is recorded from the
// Postgres target; the ESDB target is then compared against it in the same run.
const only = [...flags].find((f) => f.startsWith('--only='))?.slice('--only='.length);
const order = (record ? ['nimbus-postgres', 'nimbus-esdb'] : Object.keys(TARGETS)).filter((t) => !only || t === only);
const docs = (scenario.targets ?? []).length === 0 ? [] : await modelDocs(at(scenario.model));
unsortedQueries = loadUnsortedQueries(docs);
const uploads = uploadDoors(docs);
// Only 0010 wiring goes to the generator; an auth.yaml beside it is found from the model.
const wired = scenario.wiring !== undefined &&
    (exists(`${at(scenario.wiring)}/outbound`) || exists(`${at(scenario.wiring)}/inbound`));
// `flags: url` (0002 flags): the app polls FLAGS_URL, which the runner serves and changes between steps.
const flagsByUrl = scenario.flags === 'url';
// An app that issues its own tokens delivers its sign-in tokens to the runner (`dev: last-token`).
const issues = scenario.targets?.length > 0 && authConfig().issueKeyVar !== null;
const sideNeeded = flagsByUrl || issues;

let exitCode = 0;
for (const tname of order) {
    const tcfg = TARGETS[tname];
    if (!scenario.targets.includes(tname)) {
        log(`${tname}: not in scenario targets — skipped`);
        continue;
    }
    const appdir = `${WORK}/${name}/${tname}`;
    const stack = `${appdir}/generated/${tcfg.slug}`;
    const project = `${Deno.env.get('C4_PREFIX') ?? 'c4-esdm-2-nimbus'}-${name}-${tname}`;
    const port = tcfg.port;
    const files = ['-f', `${stack}/compose.c4.json`];
    const { issueKeyVar } = authConfig();
    const key = usesTokens(scenario) || issueKeyVar !== null ? await tokenKey() : null;
    const uploadDir = `${appdir}/uploads`;

    if (!flags.has('--skip-gen')) {
        await Deno.remove(appdir, { recursive: true }).catch(() => {});
        await Deno.mkdir(appdir, { recursive: true });
        if (flagsByUrl) await Deno.writeTextFile(`${appdir}/esdmgen.yaml`, 'options:\n  flags: url\n');
        log(`${tname}: generating`);
        const wiring = wired ? ['--wiring', at(scenario.wiring)] : [];
        await sh([
            'deno',
            'task',
            'gen',
            appdir,
            '--target',
            tcfg.target,
            '--model',
            at(scenario.model),
            '--out',
            `${appdir}/generated`,
            ...wiring,
        ], REPO);
        // The image builds from deno.lock with --frozen, and the generator leaves writing it to the app's owner.
        if (!exists(`${stack}/deno.lock`)) {
            const entries = ['src/main.ts', 'src/worker.ts', 'src/ops.ts'].filter((f) => exists(`${stack}/${f}`));
            await sh(['deno', 'install', '--entrypoint', ...entries], stack);
        }
        const wiringOf: Wiring | null = wired
            ? { outbound: await wiringDocs('outbound'), inbound: await wiringDocs('inbound') }
            : null;
        if (wiringOf !== null) await Deno.writeTextFile(`${stack}/c4mock.ts`, MOCK_SOURCE);
        if (sideNeeded) await Deno.writeTextFile(`${stack}/c4side.ts`, SIDE_SOURCE);
        // The override file has the local secrets and switches the console routes on that a scenario reads.
        const emitted = await mergedCompose(stack, project);
        const compose = runCompose(
            emitted,
            { api: port, mock: tcfg.mock, side: tcfg.side },
            wiringOf,
            `${stack}/c4mock.ts`,
            sideNeeded ? { file: `${stack}/c4side.ts`, flags: flagsByUrl, deliveries: issues } : null,
        );
        await Deno.writeTextFile(`${stack}/compose.c4.json`, JSON.stringify(compose, null, 4));
    }
    // A fresh token key per run, and a fresh upload folder the runner can count.
    const base = JSON.parse(await Deno.readTextFile(`${stack}/compose.c4.json`));
    const hasStore = ['api', 'worker'].some((r) =>
        (base.services?.[r]?.volumes ?? []).some((v: Json) => v?.target === UPLOAD_TARGET)
    );
    if (hasStore) {
        await Deno.remove(uploadDir, { recursive: true }).catch(() => {});
        await Deno.mkdir(uploadDir, { recursive: true });
        await Deno.chmod(uploadDir, 0o777);
    }
    // An app that issues its own tokens signs them with the private half of the run's key pair.
    const env: Record<string, string> = key === null ? {} : {
        AUTH_PUBLIC_KEY: key.publicPem,
        ...(issueKeyVar === null ? {} : { [issueKeyVar]: key.privatePem }),
    };
    const runFile = `${stack}/compose.c4run.json`;
    await Deno.writeTextFile(runFile, JSON.stringify(withRunExtras(base, env, hasStore ? uploadDir : null), null, 4));
    const runFiles = ['-f', runFile];

    try {
        log(`${tname}: booting on :${port}`);
        await sh(['docker', 'compose', '-p', project, ...files, 'down', '-v', '--remove-orphans']);
        await sh(['docker', 'compose', '-p', project, ...runFiles, 'up', '-d', '--build', '--quiet-pull']);
        const deadline = Date.now() + READY_TIMEOUT;
        let ready = false;
        while (Date.now() < deadline) {
            if ((await call(port, 'GET', 'health/ready')).status === 200) {
                ready = true;
                break;
            }
            await sleep(2000);
        }
        if (!ready) throw new Error(`${tname}: api not ready in ${READY_TIMEOUT / 1000}s`);
        log(`${tname}: running scenario`);
        const { audience, claims } = authConfig();
        const run: Run = {
            port,
            mockPort: wired ? tcfg.mock : null,
            captures: {},
            key: key?.privateKey ?? null,
            audience,
            claims,
            roleAdmins: roleAdminsOf(docs),
            uploadDir: hasStore ? uploadDir : null,
            logs: () => sh(['docker', 'compose', '-p', project, ...runFiles, 'logs', '--no-color', 'api', 'worker']),
            misses: [],
            sidePort: sideNeeded ? tcfg.side : null,
            flags: {},
        };
        const steps = await runSteps(run, scenario.steps ?? []);
        const cases = await runCases(run);
        let cps: Record_[];
        const checkpoints: Json[] = scenario.checkpoints ?? [];
        if (checkpoints.some((cp) => isSequential(cp) || cp.as !== undefined || cp.tenant !== undefined)) {
            cps = await runSequential(run, checkpoints);
        } else {
            const rest = await converge(() => readCheckpoints(run, checkpoints), { timeoutMs: CONVERGE_TIMEOUT });
            if (!rest.settled) log(`WARN: checkpoints did not stabilize in ${CONVERGE_TIMEOUT / 1000}s`);
            cps = rest.records;
            for (const [i, cp] of checkpoints.entries()) {
                check(run, cp, cps[i].endpoint, { status: cps[i].status, body: cps[i].body });
            }
        }
        cps = [...cases, ...cps];
        await checkServedFiles(run, stack, checkpoints);
        for (const miss of run.misses) log(`${tname}: FAIL expectation of ${miss}`);
        if (run.misses.length > 0) exitCode = 1;
        const mine = normalizeAll(steps, cps, run.captures);
        await Deno.writeTextFile(`${appdir}/observations.json`, JSON.stringify(mine, null, 2));
        if (expectOnly) {
            log(`${tname}: ${run.misses.length === 0 ? 'PASS' : `FAIL (${run.misses.length} missed expectations)`}`);
            continue;
        }
        if (record && golden === null) {
            // Same bytes as the existing goldens: non-ASCII escaped, no trailing newline.
            const ascii = JSON.stringify(mine, null, 2)
                .replace(/[\u0080-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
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
            // Files the app wrote belong to its user; opened up, the next run can remove the folder.
            if (hasStore) {
                await sh([
                    'docker',
                    'compose',
                    '-p',
                    project,
                    ...runFiles,
                    'exec',
                    '-T',
                    'api',
                    'chmod',
                    '-R',
                    'a+rwX',
                    UPLOAD_TARGET,
                ]).catch(() => {});
            }
            await sh([
                'docker',
                'compose',
                '-p',
                project,
                ...runFiles,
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
