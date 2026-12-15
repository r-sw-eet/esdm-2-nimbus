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
    durationMs,
    expandValue,
    expectationMisses,
    hasRows,
    isFlagsOnly,
    isSequential,
    type Json,
    locate,
    multipartParts,
    normalize,
    type Observation,
    parseSize,
    type Part,
    resolvePlaceholders,
    rowsOf,
    runsOf,
    stepFlags,
    tenantClaims,
    tokenChoice,
    tokenClaims,
    uploadDoors,
    usesV05Keys,
} from './conformanceRules.ts';
import {
    converge,
    FLAG_ROLES,
    ISSUER_URL,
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
    withIssuer,
    withOpsFolder,
    withRunExtras,
} from './conformanceParts.ts';
import {
    Authenticator,
    challengeHeader,
    ISSUER_SOURCE,
    type IssuerKey,
    issuerKey,
    logoutClaims,
    passkeyOptions,
    passkeyPaths,
    passkeyStep,
    resolveTotp,
    signEs256,
    solveChallenge,
} from './conformanceAuth.ts';
import {
    bootCompose,
    clamdConf,
    dc,
    lastJsonLine,
    logMisses,
    logsOf,
    openValue,
    opsArgs,
    opsExec,
    opsService,
    ownerEnvOf,
    portAnswers,
    portOf,
    prodEnv,
    proxyCa,
    restore,
    serviceStep,
    snapshot,
    type Stack,
    storeOpen,
    waitExit,
    waitPong,
    withClamd,
} from './conformanceStores.ts';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const WS = REPO.split('/').slice(0, -1).join('/');
// A test gives a directory of its own.
const EXT = Deno.env.get('C4_DIR') ?? `${WS}/esdm-extensions/conformance`;
const WORK = Deno.env.get('C4_WORK') ?? `${REPO}/.c4work`;

// C4_PORT_OFFSET moves every host port, so two runs on one machine do not meet.
const OFFSET = Number(Deno.env.get('C4_PORT_OFFSET') ?? 0);
const TARGETS: Record<
    string,
    { target: string; slug: string; port: number; mock: number; side: number; issuer: number }
> = {
    'nimbus-esdb': {
        target: 'nimbus-eventsourcingdb',
        slug: 'nimbus-esdb',
        port: 18110 + OFFSET,
        mock: 18114 + OFFSET,
        side: 18116 + OFFSET,
        issuer: 18118 + OFFSET,
    },
    'nimbus-postgres': {
        target: 'nimbus-postgres',
        slug: 'nimbus-postgres',
        port: 18111 + OFFSET,
        mock: 18115 + OFFSET,
        side: 18117 + OFFSET,
        issuer: 18119 + OFFSET,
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

/** Where requests go: the published api port, or the proxy of a production stack with its own CA. */
export type Endpoint = { base: string; client?: Deno.HttpClient };

const endpointOf = (port: number | Endpoint): Endpoint =>
    typeof port === 'number' ? { base: `http://127.0.0.1:${port}` } : port;

/** Header names compared without case: a name the step gives replaces one the runner set. */
const withHeaders = (base: Record<string, string>, extra: Record<string, string>): Record<string, string> => {
    const out = Object.fromEntries(
        Object.entries(base).filter(([k]) => !Object.keys(extra).some((e) => e.toLowerCase() === k.toLowerCase())),
    );
    return { ...out, ...extra };
};

export async function call(
    port: number | Endpoint,
    method: string,
    path: string,
    opts: { json?: unknown; parts?: Part[]; form?: Record<string, string>; headers?: Record<string, string> } = {},
): Promise<Answer> {
    const endpoint = endpointOf(port);
    let headers: Record<string, string> = { ...opts.headers };
    let body: BodyInit | undefined;
    if (opts.form !== undefined) {
        headers = withHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }, headers);
        body = new URLSearchParams(opts.form).toString();
    } else if (opts.parts !== undefined) {
        const form = new FormData();
        for (const part of opts.parts) {
            if ('text' in part) form.append(part.name, part.text);
            else form.append(part.name, new Blob([part.bytes as BlobPart], { type: part.type }), part.filename);
        }
        body = form;
    } else {
        headers = withHeaders({ 'Content-Type': 'application/json' }, headers);
        body = opts.json === undefined ? undefined : JSON.stringify(opts.json);
    }
    // A full URL (`http://localhost/...`) is sent as it is; a redirect is an answer, never followed.
    const url = /^https?:\/\//.test(path) ? path : `${endpoint.base}/${path}`;
    let res: Response;
    try {
        res = await fetch(url, {
            method,
            headers,
            body,
            redirect: 'manual',
            client: endpoint.client,
            signal: AbortSignal.timeout(30_000),
        });
    } catch (error) {
        // A server that stops reading an oversized body may close the connection before it answers.
        return { status: 0, body: `no answer: ${(error as Error).message}` };
    }
    const raw = await res.text();
    const answerHeaders = Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));
    try {
        return { status: res.status, body: raw ? JSON.parse(raw) : null, headers: answerHeaders, raw };
    } catch {
        return { status: res.status, body: raw, headers: answerHeaders, raw };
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
export interface Run {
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
    /** Where requests go (the api port, or the proxy of `compose: prod`). */
    endpoint: Endpoint;
    /** The sum of every advance-clock sent since the app last booted (the runner's copy of the app clock). */
    clockAheadMs: number;
    /** The raw body of each step and checkpoint so far, by name (`same-as`). */
    raws: Map<string, string>;
    authenticator: Authenticator;
    passkeys: Map<string, { options: Json; answer: Json | null }>;
    issuer: IssuerKey | null;
    logoutClientId: string | null;
    passkeyOrigin: string | null;
    /** The compose project and file of the running roles (a `boot:` changes the file). */
    stack: Stack;
    /** The run's compose file as JSON, the base every `boot:` starts from. */
    file: Json;
    workDir: string;
    ownerEnv: Record<string, string>;
    prod: boolean;
    expandBodies: boolean;
    boots: number;
}

/** The runner's copy of the app clock in milliseconds. */
const clockNow = (run: Run): number => Date.now() + run.clockAheadMs;

/** `$NAME` and `$totp:NAME` in a value, at the moment the step is sent. */
const resolveStep = (run: Run, value: Json): Json =>
    resolvePlaceholders(resolveTotp(value, run.captures, clockNow(run)), run.captures);

/** Waits for the readiness of the api (300 s). */
async function waitReady(run: Run): Promise<boolean> {
    const deadline = Date.now() + READY_TIMEOUT;
    while (Date.now() < deadline) {
        if ((await call(run.endpoint, 'GET', 'health/ready')).status === 200) return true;
        await sleep(2000);
    }
    return false;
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
    const now = Math.floor(clockNow(run) / 1000);
    const claims = choice.kind === 'as'
        ? tokenClaims(scenario.tokens, choice.name, run.audience, now)
        : tenantClaims(choice.tenant, run.roleAdmins, run.claims, run.audience, now);
    if (run.issuer !== null) {
        return { Authorization: `Bearer ${await signEs256({ iss: ISSUER_URL, ...claims }, run.issuer)}` };
    }
    if (run.key === null) throw new Error(`${step.name}: a token is asked for, and the run has no key`);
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

/** The kept `X-Challenge` of a solved challenge of `door` (step-keys-0.5 section 5). */
async function solvedChallenge(run: Run, door: string): Promise<{ header: string; answer: Answer }> {
    const answer = await call(run.endpoint, 'GET', `challenge?door=${encodeURIComponent(door)}`);
    if (answer.status !== 200) throw new Error(`challenge for ${door}: status ${answer.status} ${answer.raw ?? ''}`);
    return { header: challengeHeader(answer.body, solveChallenge(answer.body)), answer };
}

/** The headers of a request step: the token, the challenge, then the step's own `headers:` on top. */
async function requestHeaders(run: Run, step: Json, defaultTenant: boolean): Promise<Record<string, string>> {
    let headers = await authHeaders(run, step, defaultTenant);
    if (typeof step.challenge === 'string') {
        const { header } = await solvedChallenge(run, step.challenge);
        if (typeof step['capture-challenge'] === 'string') run.captures[step['capture-challenge']] = header;
        headers = withHeaders(headers, { 'X-Challenge': header });
    }
    if (step['x-challenge'] !== undefined) {
        headers = withHeaders(headers, { 'X-Challenge': String(resolveStep(run, step['x-challenge'])) });
    }
    if (step.headers !== undefined) {
        const own = resolveStep(run, step.headers) as Record<string, Json>;
        headers = withHeaders(headers, Object.fromEntries(Object.entries(own).map(([k, v]) => [k, String(v)])));
    }
    return headers;
}

/** `boot:` (section 3): restarts both roles with `env` and `files` on top of the run's compose file. */
async function bootStep(run: Run, step: Json): Promise<{ endpoint: string; answer: Answer }> {
    const spec = resolveStep(run, step.boot ?? {});
    run.boots += 1;
    const dir = `${run.workDir}/boot-${run.boots}`;
    const mounts: Record<string, string> = {};
    for (const [rel, text] of Object.entries<Json>(spec.files ?? {})) {
        const host = `${dir}/${rel.replace(/^\/+/, '')}`;
        await Deno.mkdir(host.split('/').slice(0, -1).join('/'), { recursive: true });
        await Deno.writeTextFile(host, String(text));
        await Deno.chmod(host, 0o644);
        mounts[rel] = host;
    }
    const expectExit = spec['expect-exit'] !== undefined;
    const file = `${run.stack.file.replace(/\/[^/]+$/, '')}/compose.c4boot.json`;
    await Deno.writeTextFile(file, JSON.stringify(bootCompose(run.file, spec.env ?? {}, mounts, expectExit), null, 4));
    run.stack = { ...run.stack, file };
    const roles = ['api', 'worker'].filter((r) => run.file.services?.[r] !== undefined);
    const up = await dc(run.stack, ['up', '-d', '--no-deps', '--force-recreate', ...roles]);
    if (up.code !== 0) throw new Error(`boot: ${up.stderr.slice(-600)}`);
    // The app clock lives in the process: a boot sets it back to the system clock.
    run.clockAheadMs = 0;
    const misses: string[] = [];
    let body: Json;
    if (expectExit) {
        const code = await waitExit(run.stack, 'api', READY_TIMEOUT);
        if (code !== Number(spec['expect-exit'])) misses.push(`exit ${code} instead of ${spec['expect-exit']}`);
        body = { exit: code };
    } else {
        const ready = await waitReady(run);
        if (!ready) misses.push(`not ready in ${READY_TIMEOUT / 1000}s`);
        body = { ready };
    }
    misses.push(...logMisses(await logsOf(run.stack, 'api'), spec['log-contains'], spec['log-absent']));
    for (const miss of misses) run.misses.push(`${step.name}: boot ${miss}`);
    return { endpoint: 'BOOT', answer: { status: misses.length === 0 ? 200 : 500, body } };
}

/** An ops verb or ops service as an answer: the JSON of its last JSON line, its exit code and its output. */
const opsAnswer = (out: { code: number; stdout: string; stderr: string }): Answer => ({
    status: out.code === 0 ? 200 : 500,
    body: lastJsonLine(out.stdout),
    raw: out.stdout,
    exit: out.code,
    output: out.stdout + out.stderr,
});

/** `passkey:` (section 7): one ceremony of the run's software authenticator. */
async function passkeyCall(run: Run, step: Json): Promise<{ endpoint: string; answer: Answer }> {
    const p = passkeyStep(step.passkey);
    const paths = passkeyPaths(p.ceremony);
    const endpoint = `PASSKEY ${p.ceremony}`;
    const headers = p.ceremony === 'register' ? await authHeaders(run, step, false) : {};
    const keep = typeof step['capture-passkey'] === 'string' ? step['capture-passkey'] : null;
    if (p.resend !== null) {
        const kept = run.passkeys.get(p.resend);
        if (kept?.answer == null) throw new Error(`passkey: nothing kept as ${p.resend}`);
        return { endpoint, answer: await call(run.endpoint, 'POST', paths.finish, { json: kept.answer, headers }) };
    }
    let options: Json;
    if (p.answer !== null) {
        const kept = run.passkeys.get(p.answer);
        if (kept === undefined) throw new Error(`passkey: no options kept as ${p.answer}`);
        options = kept.options;
    } else {
        const answer = await call(run.endpoint, 'POST', paths.options, { json: {}, headers });
        if (p.optionsOnly || answer.status !== 200) {
            if (keep !== null) run.passkeys.set(keep, { options: passkeyOptions(answer.body), answer: null });
            return { endpoint, answer };
        }
        options = passkeyOptions(answer.body);
    }
    const origin = p.origin ?? run.passkeyOrigin ?? `https://${options?.rp?.id ?? options?.rpId ?? 'localhost'}`;
    let json: Json;
    let adopt = () => {};
    if (p.ceremony === 'register') {
        const made = await run.authenticator.register(options, origin);
        json = made.json;
        adopt = made.keep;
    } else json = await run.authenticator.sign(options, origin);
    const answer = await call(run.endpoint, 'POST', paths.finish, { json, headers });
    if (answer.status >= 200 && answer.status < 300) adopt();
    if (keep !== null) run.passkeys.set(keep, { options, answer: json });
    return { endpoint, answer };
}

/** The 0.5 keys that make their own call, or null for a plain request step. */
async function action(run: Run, step: Json): Promise<{ endpoint: string; answer: Answer } | null> {
    const done = (endpoint: string, body: Json = { ok: true }) => ({ endpoint, answer: { status: 200, body } });
    if (step.boot !== undefined) return await bootStep(run, step);
    if (step.ops !== undefined) {
        const args = opsArgs(resolveStep(run, step.ops));
        return { endpoint: `OPS ${args[0]}`, answer: opsAnswer(await opsExec(run.stack, args, run.ownerEnv)) };
    }
    if (step['ops-service'] !== undefined) {
        const name = String(step['ops-service']);
        return { endpoint: `OPS-SERVICE ${name}`, answer: opsAnswer(await opsService(run.stack, name)) };
    }
    if (step.snapshot !== undefined) {
        await snapshot(run.stack, run.file, `${run.workDir}/snapshots/${step.snapshot}`, run.uploadDir);
        return done(`SNAPSHOT ${step.snapshot}`);
    }
    if (step.restore !== undefined) {
        const parts = Array.isArray(step.restore.parts) && step.restore.parts.includes('personal') &&
                !step.restore.parts.includes('all')
            ? 'personal'
            : 'all';
        const dir = `${run.workDir}/snapshots/${step.restore.name}`;
        await restore(run.stack, run.file, dir, parts, run.uploadDir);
        run.clockAheadMs = 0;
        if (!await waitReady(run)) throw new Error(`restore: not ready in ${READY_TIMEOUT / 1000}s`);
        return done(`RESTORE ${step.restore.name}`);
    }
    if (step.service !== undefined) {
        await serviceStep(run.stack, step.service);
        if (step.service.start === 'api') run.clockAheadMs = 0;
        return done(`SERVICE ${step.service.stop !== undefined ? 'stop' : 'start'}`);
    }
    if (step['port-open'] !== undefined) {
        const { port, proto } = portOf(run.file, step['port-open']);
        const seen = await portAnswers(port, proto);
        return done(`PORT ${proto}/${port}`, { value: openValue(seen), ...seen });
    }
    if (step['store-open'] !== undefined) {
        const name = String(step['store-open']);
        return done(`STORE ${name}`, { value: await storeOpen(run.stack, run.file, name) });
    }
    if (step.passkey !== undefined) return await passkeyCall(run, step);
    if (step['logout-token'] !== undefined) {
        if (run.issuer === null) throw new Error('logout-token: needs `issuer: runner`');
        const spec = resolveStep(run, step['logout-token']);
        const claims = logoutClaims(spec, ISSUER_URL, run.logoutClientId ?? '', Math.floor(clockNow(run) / 1000));
        const token = await signEs256(claims, run.issuer);
        const answer = await call(run.endpoint, 'POST', 'auth/backchannel-logout', { form: { logout_token: token } });
        return { endpoint: 'POST auth/backchannel-logout', answer };
    }
    if (typeof step.challenge === 'string' && step.post === undefined && step.get === undefined) {
        const { header, answer } = await solvedChallenge(run, step.challenge);
        if (typeof step['capture-challenge'] === 'string') run.captures[step['capture-challenge']] = header;
        return { endpoint: `CHALLENGE ${step.challenge}`, answer };
    }
    return null;
}

/** The milliseconds of an advance-clock step: `seconds`, or the older `minutes` and `days`. */
const clockStepMs = (step: Json): number =>
    Number(step.seconds ?? 0) * 1000 + Number(step.minutes ?? 0) * 60_000 + Number(step.days ?? 0) * 86_400_000;

/** One step or checkpoint against the app (or the mock, the logs, the upload store). */
export async function exec(run: Run, step: Json, defaultTenant = false): Promise<{ endpoint: string; answer: Answer }> {
    if (isFlagsOnly(step)) return { endpoint: 'FLAGS', answer: { status: 200, body: run.flags } };
    const acted = await action(run, step);
    if (acted !== null) return acted;
    if (step.dev !== undefined && run.prod) throw new Error('dev: there is no dev console in `compose: prod`');
    const headers = await requestHeaders(run, step, defaultTenant);
    if (step.dev === 'last-token' && run.sidePort !== null) return lastToken(run, step);
    if (step.dev !== undefined) {
        const dev = devRequest(step);
        if (dev.path === null) {
            return { endpoint: `DEV ${dev.action}`, answer: { status: 200, body: await run.logs() } };
        }
        const answer = await call(run.endpoint, 'POST', dev.path, {
            json: resolvePlaceholders(dev.body, run.captures),
            headers,
        });
        // The runner keeps its own copy of the app clock (section 6).
        if (dev.action === 'advance-clock' && answer.status === 200) run.clockAheadMs += clockStepMs(step);
        return { endpoint: `DEV ${dev.action}`, answer };
    }
    if (step.files !== undefined) {
        if (run.uploadDir === null) throw new Error(`${step.name}: the app has no local upload store`);
        return { endpoint: `FILES ${step.files}`, answer: { status: 200, body: await pendingFiles(run.uploadDir) } };
    }
    if (step.post !== undefined) {
        const path = String(resolveStep(run, step.post));
        // A command with an upload field takes multipart only, so its plain body goes as JSON text parts.
        const multipart = step.multipart ?? (uploads.has(path) ? step.body ?? {} : undefined);
        if (multipart !== undefined) {
            const parts = multipartParts(resolveStep(run, multipart));
            return {
                endpoint: `POST ${step.post}`,
                answer: await call(run.endpoint, 'POST', path, { parts, headers }),
            };
        }
        // 0.5 (section 21): `{ repeat, times }` anywhere in a body.
        const raw = resolveStep(run, step.body ?? null);
        const body = run.expandBodies ? expandValue(raw) : raw;
        if (step.signed === true) {
            headers[await signatureHeader(path)] = await hmacHex(WEBHOOK_SECRET, JSON.stringify(body));
        }
        return {
            endpoint: `POST ${step.post}`,
            answer: await call(run.endpoint, 'POST', path, { json: body, headers }),
        };
    }
    const path = String(resolveStep(run, step.get));
    const target = path.startsWith('mock/') && run.mockPort !== null ? run.mockPort : run.endpoint;
    return { endpoint: `GET ${step.get}`, answer: await call(target, 'GET', path, { headers }) };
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
    expectationMisses(resolvePlaceholders(cp, run.captures), answer, isSortedPath(endpoint), (n) => run.raws.get(n));

function check(run: Run, cp: Json, endpoint: string, answer: Answer): void {
    for (const miss of missesOf(run, cp, endpoint, answer)) run.misses.push(`${cp.name}: ${miss}`);
}

/**
 * One step as it runs once: `poll` re-reads until its row is there, `within` until the expectation holds,
 * `repeat: n` sends it n times (each answer checked). A step that cannot run is a miss, not a stop.
 */
export async function runOne(run: Run, step: Json): Promise<{ endpoint: string; answer: Answer }> {
    let result: { endpoint: string; answer: Answer };
    try {
        if (step.repeat !== undefined) {
            const times = Number(step.repeat);
            result = await exec(run, step);
            check(run, step, result.endpoint, result.answer);
            for (let i = 1; i < times; i++) {
                result = await exec(run, step);
                check(run, step, result.endpoint, result.answer);
            }
            keepCaptures(run, step, result.answer.body);
            run.raws.set(step.name, result.answer.raw ?? '');
            return result;
        }
        if (step.within !== undefined) {
            const deadline = Date.now() + durationMs(step.within);
            while (true) {
                result = await exec(run, step);
                if (missesOf(run, step, result.endpoint, result.answer).length === 0 || Date.now() > deadline) break;
                await sleep(1000);
            }
        } else if (step.get !== undefined) {
            const deadline = Date.now() + (step.poll_timeout ?? 45) * 1000;
            while (true) {
                result = await exec(run, step);
                if (!step.poll || hasRows(step, result.answer.body) || Date.now() > deadline) break;
                await sleep(1000);
            }
        } else result = await exec(run, step);
    } catch (error) {
        run.misses.push(`${step.name}: ${(error as Error).message}`);
        return { endpoint: 'ERROR', answer: { status: 0, body: null, raw: '' } };
    }
    keepCaptures(run, step, result.answer.body);
    check(run, step, result.endpoint, result.answer);
    run.raws.set(step.name, result.answer.raw ?? '');
    return result;
}

export async function runSteps(run: Run, steps: Json[], kind: 'step' | 'checkpoint' = 'step'): Promise<Record_[]> {
    const out: Record_[] = [];
    for (const step of steps) {
        await applyFlags(run, step);
        const { endpoint, answer } = await runOne(run, step);
        const record = { endpoint, status: answer.status, body: answer.body };
        out.push(kind === 'step' ? { step: step.name, ...record } : { checkpoint: step.name, ...record });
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
        run.raws.set(cp.name, result.answer.raw ?? '');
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

// The scenario of this run and what the runner reads from it; set by main (or by a test through useScenario).
let scenario: Json = {};
let uploads = new Set<string>();
let v05 = false;
let expandBodies = false;
let flagsByUrl = false;
let flags = new Set<string>();
let docs: Json[] = [];
let SOURCE = EXT;
let EXTRA_ROOT: string | null = null;
let at = (rel: string): string => locate(rel, WS, EXTRA_ROOT, exists);

/** For tests: a target run against a plain HTTP port, with no docker stack behind it. */
export function testRun(port: number, extra: Partial<Run> = {}): Run {
    const stack: Stack = { project: 'c4-test', file: '/dev/null' };
    const auth: AuthConfig = {
        audience: 'c4',
        claims: DEFAULT_CLAIMS,
        issueKeyVar: null,
        logoutClientId: null,
        passkeyOrigin: null,
    };
    return {
        port,
        mockPort: null,
        captures: {},
        key: null,
        audience: 'c4',
        claims: DEFAULT_CLAIMS,
        roleAdmins: [],
        uploadDir: null,
        logs: () => Promise.resolve(''),
        misses: [],
        sidePort: null,
        flags: {},
        ...v05Run(stack, { services: {} }, '/tmp', auth, null),
        endpoint: { base: `http://127.0.0.1:${port}` },
        ...extra,
    };
}

/** For tests: the runner reads this scenario (its 0.5 keys, its tokens, its upload doors). */
export function useScenario(s: Json, opts: { uploads?: Set<string>; expandBodies?: boolean } = {}): void {
    scenario = s;
    v05 = usesV05Keys(s);
    uploads = opts.uploads ?? new Set();
    expandBodies = opts.expandBodies ?? true;
}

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
type AuthConfig = {
    audience: string;
    claims: ClaimNames;
    issueKeyVar: string | null;
    logoutClientId: string | null;
    passkeyOrigin: string | null;
    /** auth.yaml reads its key from AUTH_PUBLIC_KEY: the app does not boot without one, token or not. */
    verifies?: boolean;
};

function authConfig(): AuthConfig {
    const model = at(scenario.model);
    const candidates = [
        ...(scenario.wiring === undefined ? [] : [`${at(scenario.wiring)}/auth.yaml`]),
        `${model}/../auth.yaml`,
        `${model}/../wiring/auth.yaml`,
    ];
    for (const file of candidates.filter(exists)) {
        const auth = (parseYaml(Deno.readTextFileSync(file)) as Json)?.auth ?? {};
        const issueKeyVar = /^\$\{([A-Z0-9_]+)\}$/.exec(String(auth.issue?.privateKey ?? ''))?.[1] ?? null;
        const origins = auth.issue?.passkeys?.origins;
        const { factor: _factor, ...claims } = auth.claims ?? {};
        return {
            audience: String(auth.audience ?? 'c4'),
            claims: { ...DEFAULT_CLAIMS, ...claims },
            issueKeyVar,
            logoutClientId: typeof auth.logout?.clientId === 'string' ? auth.logout.clientId : null,
            passkeyOrigin: Array.isArray(origins) && typeof origins[0] === 'string' ? origins[0] : null,
            verifies: String(auth.key ?? '').includes('${AUTH_PUBLIC_KEY}'),
        };
    }
    return { audience: 'c4', claims: DEFAULT_CLAIMS, issueKeyVar: null, logoutClientId: null, passkeyOrigin: null };
}

/** The largest `upload-max` of the model in bytes (10 MB when none is written), for the scanner's stream limit. */
const largestUpload = (docs: Json[]): number => {
    const sizes: number[] = [];
    const walk = (v: Json) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v !== null && typeof v === 'object') {
            for (const [k, x] of Object.entries<Json>(v)) {
                if (k === 'esdm-extensions.io/upload-max') sizes.push(parseSize(String(x)));
                else walk(x);
            }
        }
    };
    walk(docs);
    return sizes.length === 0 ? 10_000_000 : Math.max(...sizes);
};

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

/** The 0.5 part of a target run's state. */
export const v05Run = (stack: Stack, file: Json, workDir: string, auth: AuthConfig, issuer: IssuerKey | null) => ({
    clockAheadMs: 0,
    raws: new Map<string, string>(),
    authenticator: new Authenticator(),
    passkeys: new Map<string, { options: Json; answer: Json | null }>(),
    issuer,
    logoutClientId: auth.logoutClientId,
    passkeyOrigin: auth.passkeyOrigin,
    stack,
    file,
    workDir,
    ownerEnv: ownerEnvOf(file),
    prod: false,
    expandBodies,
    boots: 0,
});

/**
 * `compose: prod` (step-keys-0.5 section 13): compose.prod.yaml alone, with throwaway secrets, APP_DOMAIN=localhost
 * and a local restic repository; requests go to https://localhost through the proxy, whose own CA the runner trusts.
 * Judged by the scenario's expectations; true when every one holds.
 */
async function runProd(tname: string, appdir: string, stackDir: string, project: string): Promise<boolean> {
    const file = `${stackDir}/compose.prod.yaml`;
    if (!exists(file)) {
        log(`${tname}: FAIL compose: prod needs ${file}, which the generator did not write`);
        return false;
    }
    const restic = `${appdir}/restic`;
    await Deno.remove(restic, { recursive: true }).catch(() => {});
    await Deno.mkdir(restic, { recursive: true });
    await Deno.chmod(restic, 0o777);
    const stackP: Stack = { project, file, env: prodEnv(await Deno.readTextFile(file), restic) };
    try {
        log(`${tname}: booting the production stack on https://localhost`);
        await dc(stackP, ['down', '-v', '--remove-orphans']);
        const up = await dc(stackP, ['up', '-d', '--build', '--quiet-pull']);
        if (up.code !== 0) throw new Error(`${tname}: compose up: ${up.stderr.slice(-800)}`);
        const config = await dc(stackP, ['config', '--format', 'json']);
        const json = JSON.parse(config.stdout);
        const client = Deno.createHttpClient({ caCerts: [await proxyCa(stackP, json)] });
        const auth = authConfig();
        const run: Run = {
            port: 443,
            mockPort: null,
            captures: {},
            key: null,
            audience: auth.audience,
            claims: auth.claims,
            roleAdmins: roleAdminsOf(docs),
            uploadDir: null,
            logs: async () => (await dc(stackP, ['logs', '--no-color'])).stdout,
            misses: [],
            sidePort: null,
            flags: {},
            ...v05Run(stackP, json, appdir, auth, null),
            endpoint: { base: 'https://localhost', client },
            prod: true,
        };
        if (!await waitReady(run)) throw new Error(`${tname}: not ready through the proxy in ${READY_TIMEOUT / 1000}s`);
        log(`${tname}: running scenario`);
        const steps = await runSteps(run, scenario.steps ?? []);
        const cps = await runSteps(run, scenario.checkpoints ?? [], 'checkpoint');
        client.close();
        for (const miss of run.misses) log(`${tname}: FAIL expectation of ${miss}`);
        await Deno.writeTextFile(
            `${appdir}/observations.json`,
            JSON.stringify(normalizeAll(steps, cps, run.captures), null, 2),
        );
        log(`${tname}: ${run.misses.length === 0 ? 'PASS' : `FAIL (${run.misses.length} missed expectations)`}`);
        return run.misses.length === 0;
    } finally {
        if (!flags.has('--keep')) {
            await dc(stackP, ['down', '-v', '--remove-orphans', '--rmi', 'local']);
        }
    }
}

// ---------------------------------------------------------------- main

async function main(): Promise<never> {
    const args = Deno.args.filter((a) => !a.startsWith('--'));
    flags = new Set(Deno.args.filter((a) => a.startsWith('--')));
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
    SOURCE = !exists(`${EXT}/scenarios/${name}.yaml`) && EXTRA !== null && exists(`${EXTRA}/scenarios/${name}.yaml`)
        ? EXTRA
        : EXT;
    EXTRA_ROOT = SOURCE === EXTRA ? EXTRA.split('/').slice(0, -1).join('/') : null;
    at = (rel: string): string => locate(rel, WS, EXTRA_ROOT, exists);

    scenario = parseYaml(await Deno.readTextFile(`${SOURCE}/scenarios/${name}.yaml`)) as Json;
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
    const order = (record ? ['nimbus-postgres', 'nimbus-esdb'] : Object.keys(TARGETS)).filter((t) =>
        !only || t === only
    );
    docs = (scenario.targets ?? []).length === 0 ? [] : await modelDocs(at(scenario.model));
    unsortedQueries = loadUnsortedQueries(docs);
    uploads = uploadDoors(docs);
    // Only 0010 wiring goes to the generator; an auth.yaml beside it is found from the model.
    const wired = scenario.wiring !== undefined &&
        (exists(`${at(scenario.wiring)}/outbound`) || exists(`${at(scenario.wiring)}/inbound`));
    // `flags: url` (0002 flags): the app polls FLAGS_URL, which the runner serves and changes between steps.
    flagsByUrl = scenario.flags === 'url';
    // An app that issues its own tokens delivers its sign-in tokens to the runner (`dev: last-token`).
    const issues = scenario.targets?.length > 0 && authConfig().issueKeyVar !== null;
    const sideNeeded = flagsByUrl || issues;
    // The 0.5 keys (step-keys-0.5): checkpoints run once, in order.
    v05 = usesV05Keys(scenario);
    const prod = scenario.compose === 'prod';
    const allSteps: Json[] = [...(scenario.steps ?? []), ...(scenario.checkpoints ?? [])];
    const usesOps = allSteps.some((s) => s.ops !== undefined);
    // Until 0.5 is published, a body's `{ repeat, times }` keeps its 0.4 meaning (a literal object) in public scenarios.
    expandBodies = SOURCE !== EXT;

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
        const auth = authConfig();
        const { issueKeyVar } = auth;
        const key = usesTokens(scenario) || issueKeyVar !== null || auth.verifies === true ? await tokenKey() : null;
        const issuer = scenario.issuer === 'runner' ? await issuerKey() : null;
        const uploadDir = `${appdir}/uploads`;
        const opsDir = `${appdir}/c4-ops`;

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
            if (!prod) {
                const emitted = await mergedCompose(stack, project);
                let compose = runCompose(
                    emitted,
                    { api: port, mock: tcfg.mock, side: tcfg.side },
                    wiringOf,
                    `${stack}/c4mock.ts`,
                    sideNeeded ? { file: `${stack}/c4side.ts`, flags: flagsByUrl, deliveries: issues } : null,
                );
                if (scenario.scanner === 'clamd') {
                    await Deno.writeTextFile(`${stack}/c4clamd.conf`, clamdConf(largestUpload(docs)));
                    compose = withClamd(compose, `${stack}/c4clamd.conf`);
                }
                await Deno.writeTextFile(`${stack}/compose.c4.json`, JSON.stringify(compose, null, 4));
            }
        }
        if (prod) {
            const outcome = await runProd(tname, appdir, stack, project);
            if (!outcome) exitCode = 1;
            continue;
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
        let runCompose_ = withRunExtras(base, env, hasStore ? uploadDir : null);
        if (issuer !== null) {
            await Deno.writeTextFile(`${stack}/c4issuer.ts`, ISSUER_SOURCE);
            runCompose_ = withIssuer(runCompose_, `${stack}/c4issuer.ts`, issuer.jwks, tcfg.issuer);
        }
        if (usesOps) {
            await Deno.remove(opsDir, { recursive: true }).catch(() => {});
            await Deno.mkdir(opsDir, { recursive: true });
            await Deno.chmod(opsDir, 0o777);
            runCompose_ = withOpsFolder(runCompose_, opsDir);
        }
        await Deno.writeTextFile(runFile, JSON.stringify(runCompose_, null, 4));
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
            const stackOf: Stack = { project, file: runFile };
            if (scenario.scanner === 'clamd') {
                log(`${tname}: waiting for the scanner's PONG`);
                await waitPong(stackOf);
            }
            log(`${tname}: running scenario`);
            const { audience, claims } = auth;
            const run: Run = {
                port,
                mockPort: wired ? tcfg.mock : null,
                captures: {},
                key: key?.privateKey ?? null,
                audience,
                claims,
                roleAdmins: roleAdminsOf(docs),
                uploadDir: hasStore ? uploadDir : null,
                logs: () =>
                    sh(['docker', 'compose', '-p', project, ...runFiles, 'logs', '--no-color', 'api', 'worker']),
                misses: [],
                sidePort: sideNeeded ? tcfg.side : null,
                flags: {},
                ...v05Run(stackOf, runCompose_, appdir, auth, issuer),
                endpoint: { base: `http://127.0.0.1:${port}` },
            };
            // A boot leaves its own compose file; the logs read the roles as they run now.
            run.logs = () =>
                sh(['docker', 'compose', '-p', project, '-f', run.stack.file, 'logs', '--no-color', 'api', 'worker']);
            const steps = await runSteps(run, scenario.steps ?? []);
            const cases = await runCases(run);
            let cps: Record_[];
            const checkpoints: Json[] = scenario.checkpoints ?? [];
            if (v05) cps = await runSteps(run, checkpoints, 'checkpoint');
            else if (checkpoints.some((cp) => isSequential(cp) || cp.as !== undefined || cp.tenant !== undefined)) {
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
                log(`${tname}: ${
                    run.misses.length === 0 ? 'PASS' : `FAIL (${run.misses.length} missed expectations)`
                }`);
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
                await sh(['docker', 'image', 'rm', '-f', `${project}-app`]).catch((e) =>
                    log(`WARN image teardown: ${e}`)
                );
            }
        }
    }
    Deno.exit(exitCode);
}

if (import.meta.main) await main();
