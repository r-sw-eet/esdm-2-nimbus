// The parts of the conformance runner that meet the outside: the outbound mock, the compose file, the wait for rest.

import { canonical, type Json, rowsOf } from './conformanceRules.ts';
import { RECEIVERS_JS, RECORDER_JS } from './conformanceRecorder.ts';

export const WEBHOOK_SECRET = 'c4-webhook-secret';
export const MOCK_INTERNAL = 9000;
export const API_INTERNAL = 3100;

/**
 * The outbound mock (0010): the first call of a capability answers 500, later ones 200; a `{param}` segment of a
 * route matches any one segment. Every request it gets is recorded (`GET /mock/<system>/recorded`, runner keys of
 * 0.6). Args: routes, port.
 */
export const MOCK_SOURCE = `${RECORDER_JS}const routes = JSON.parse(Deno.args[0]);
const calls = new Map();
let order = 0;
const trim = (path) => path.replace(/^\\/+|\\/+$/g, '');
const same = (route, path) => {
    const want = trim(route).split('/');
    const got = path.split('/');
    return want.length === got.length && want.every((w, i) => /^\\{[^}]+\\}$/.test(w) ? got[i] !== '' : w === got[i]);
};
Deno.serve({ hostname: '0.0.0.0', port: Number(Deno.args[1] ?? ${MOCK_INTERNAL}) }, async (req) => {
    const url = new URL(req.url);
    const [system, ...rest] = trim(url.pathname).replace(/^mock\\//, '').split('/');
    const path = rest.join('/');
    if (req.method === 'GET' && path === 'calls') {
        const seen = [...calls.values()].filter((c) => c.system === system).sort((a, b) => b.order - a.order);
        return Response.json({ capability: seen[0]?.capability ?? null, attempts: seen[0]?.attempts ?? 0 });
    }
    if (req.method === 'GET' && path === 'recorded') return recordedAnswer(system, url.searchParams.get('bytes') === '1');
    const capability = (routes[system] ?? []).find((r) => r.method === req.method && same(r.path, path))?.capability;
    const entry = capability === undefined
        ? null
        : calls.get(system + ' ' + capability) ?? { system, capability, attempts: 0, order: 0 };
    const status = entry === null ? 404 : entry.attempts === 0 ? 500 : 200;
    await recordRequest(system, req, '/' + path + url.search, status);
    if (entry === null) return Response.json({}, { status });
    entry.attempts += 1;
    entry.order = ++order;
    calls.set(system + ' ' + capability, entry);
    return Response.json({ ok: status === 200 }, { status });
});
`;

export const SIDE_INTERNAL = 9001;

/**
 * The runner's side service: the flag values of a `flags: url` app (PUT /values sets them, GET /flags/<role> serves
 * them, GET /reads says which roles read them since the last change), the sign-in tokens the app delivers
 * (POST /deliveries, GET /last-token?account=&purpose=), and the receivers of the 0.6 recorder (POST
 * /receivers/<name>, PUT /receivers/<name>/answers, GET /received/<name>). Arg: port.
 */
export const SIDE_SOURCE = `${RECORDER_JS}${RECEIVERS_JS}let values = {};
let changedAt = 0;
const reads = {};
const tokens = {};
const ownPort = Number(Deno.args[0] ?? ${SIDE_INTERNAL});
Deno.serve({ hostname: '0.0.0.0', port: ownPort }, async (req) => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\\/+|\\/+$/g, '');
    const receiver = await receiverRoute(req, url, path, ownPort);
    if (receiver !== null) return receiver;
    if (req.method === 'PUT' && path === 'values') {
        values = await req.json();
        changedAt = performance.now();
        return Response.json({ ok: true });
    }
    if (req.method === 'GET' && path === 'reads') {
        return Response.json(Object.fromEntries(Object.entries(reads).map(([role, at]) => [role, at > changedAt])));
    }
    if (req.method === 'GET' && path.startsWith('flags/')) {
        reads[path.slice('flags/'.length)] = performance.now();
        return Response.json(values);
    }
    if (req.method === 'POST' && path === 'deliveries') {
        const { account, purpose, token } = await req.json();
        tokens[account + ' ' + purpose] = token;
        return Response.json({ ok: true });
    }
    if (req.method === 'GET' && path === 'last-token') {
        const token = tokens[url.searchParams.get('account') + ' ' + url.searchParams.get('purpose')];
        return token === undefined ? Response.json({}, { status: 404 }) : Response.json({ token });
    }
    return Response.json({}, { status: 404 });
});
`;

/** The roles that read the flags: the api for its doors, the worker for its reactions. */
export const FLAG_ROLES = ['api', 'worker'];

export type Wiring = { outbound: Json[]; inbound: Json[] };

/** system -> [{method, path, capability}] of the outbound calls, for the mock. */
export const outboundRoutes = (wiring: Wiring): Record<string, Json[]> =>
    Object.fromEntries(wiring.outbound.map((doc) => [
        doc.system,
        Object.entries<Json>(doc.calls ?? {}).map(([capability, c]) => ({
            method: String(c.method ?? 'POST').toUpperCase(),
            path: String(c.path ?? '/'),
            capability,
        })),
    ]));

/** Points every outbound system at the mock; every credential is a value of the harness, since without one nothing is sent. */
const mockEnv = (wiring: Wiring): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const doc of wiring.outbound) {
        const url = `http://mock:${MOCK_INTERNAL}/${doc.system}`;
        env[`${String(doc.system).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BASE_URL`] = url;
        const declared = /^\$\{([A-Z0-9_]+)\}$/.exec(String(doc['base-url'] ?? ''));
        if (declared !== null) env[declared[1]] = url;
        if (doc.auth?.env) env[doc.auth.env] = 'c4-outbound-key';
    }
    for (const doc of wiring.inbound) {
        for (const route of Object.values<Json>(doc.routes ?? {})) {
            if (route.token?.env) env[route.token.env] = WEBHOOK_SECRET;
        }
    }
    return env;
};

/** Both compose files of an app as `docker compose` merges them, with every variable filled in. */
export const mergedCompose = async (dir: string, project: string): Promise<Json> => {
    const files = ['-p', project, '-f', `${dir}/compose.yaml`, '-f', `${dir}/compose.override.yaml`];
    const out = await new Deno.Command('docker', { args: ['compose', ...files, 'config', '--format', 'json'] })
        .output();
    if (out.code !== 0) throw new Error(`docker compose config: ${new TextDecoder().decode(out.stderr)}`);
    return JSON.parse(new TextDecoder().decode(out.stdout));
};

/** The compose file a run boots: of the app only the api has a port, and both roles call the mock. */
export const runCompose = (
    emitted: Json,
    ports: { api: number; mock: number; side?: number },
    wiring: Wiring | null,
    mockFile: string,
    side: { file: string; flags: boolean; deliveries: boolean; receivers?: boolean } | null = null,
): Json => {
    const compose = structuredClone(emitted);
    for (const [name, service] of Object.entries<Json>(compose.services ?? {})) {
        if (name === 'api') service.ports = [`127.0.0.1:${ports.api}:${API_INTERNAL}`];
        else delete service.ports;
    }
    if (side !== null) {
        // Each role reads its own flags path, so the runner sees when both hold the values it set.
        for (const role of FLAG_ROLES.filter((r) => compose.services?.[r] !== undefined)) {
            const service = compose.services[role];
            service.environment = {
                ...service.environment,
                ...(side.flags ? { FLAGS_URL: `http://c4side:${SIDE_INTERNAL}/flags/${role}` } : {}),
                ...(side.deliveries ? { SIGN_IN_DELIVERY_URL: `http://c4side:${SIDE_INTERNAL}/deliveries` } : {}),
                // The receivers are plain http inside the network; the URL checks let this one host pass.
                ...(side.receivers ? { WEBHOOK_PRIVATE_HOSTS: 'c4side' } : {}),
            };
        }
        compose.services.c4side = {
            image: 'denoland/deno:2.9.2',
            command: ['run', '-A', '/c4/c4side.ts', String(SIDE_INTERNAL)],
            volumes: [`${side.file}:/c4/c4side.ts:ro`],
            ports: [`127.0.0.1:${ports.side}:${SIDE_INTERNAL}`],
        };
    }
    if (wiring === null) return compose;
    // Outbound calls run in the worker, inbound tokens are checked in the api.
    for (const role of ['api', 'worker']) {
        const service = compose.services[role];
        service.environment = { ...service.environment, ...mockEnv(wiring) };
    }
    compose.services.mock = {
        image: 'denoland/deno:2.9.2',
        command: ['run', '-A', '/c4/c4mock.ts', JSON.stringify(outboundRoutes(wiring))],
        volumes: [`${mockFile}:/c4/c4mock.ts:ro`],
        ports: [`127.0.0.1:${ports.mock}:${MOCK_INTERNAL}`],
    };
    return compose;
};

const isEmptyList = (body: Json): boolean =>
    (Array.isArray(body) || Array.isArray(body?.items)) && rowsOf(body).length === 0;

/** Equal reads end the wait; an empty list has to stay empty longer, since its row may still be on the way. */
export const REPEATS = 2;
export const REPEATS_WHILE_EMPTY = 10;

/** Reads the checkpoints until they settle; `settled` is false when the time ran out first. */
export const converge = async <R extends { body: Json }>(
    read: () => Promise<R[]>,
    { everyMs = 1000, timeoutMs = 90_000 } = {},
): Promise<{ records: R[]; settled: boolean }> => {
    const deadline = Date.now() + timeoutMs;
    let last: string | null = null;
    let repeats = 0;
    for (;;) {
        const records = await read();
        const snapshot = canonical(records);
        repeats = snapshot === last ? repeats + 1 : 0;
        last = snapshot;
        const enough = records.some((r) => isEmptyList(r.body)) ? REPEATS_WHILE_EMPTY : REPEATS;
        if (repeats >= enough) return { records, settled: true };
        if (Date.now() > deadline) return { records, settled: false };
        await new Promise((resolve) => setTimeout(resolve, everyMs));
    }
};

// ---- tokens and the upload store of the 0.4 scenarios -----------------------------------------------

const b64url = (bytes: Uint8Array): string =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The runner's own token key: a fresh Ed25519 pair per run, the public half as PEM for AUTH_PUBLIC_KEY. */
export const tokenKey = async (): Promise<{ privateKey: CryptoKey; publicPem: string; privatePem: string }> => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const pem = (der: ArrayBuffer, label: string) =>
        `-----BEGIN ${label}-----\n${
            btoa(String.fromCharCode(...new Uint8Array(der))).match(/.{1,64}/g)!.join('\n')
        }\n-----END ${label}-----\n`;
    return {
        privateKey: pair.privateKey,
        publicPem: pem(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY'),
        privatePem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY'),
    };
};

/** A signed EdDSA JWT of the given claims. */
export const signToken = async (claims: Json, privateKey: CryptoKey): Promise<string> => {
    const enc = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));
    const input = `${enc({ alg: 'EdDSA', typ: 'JWT' })}.${enc(claims)}`;
    const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(input));
    return `${input}.${b64url(new Uint8Array(sig))}`;
};

/** Where the app keeps the files of the `local` upload store inside its container. */
export const UPLOAD_TARGET = '/app/files';

/** Extra environment for both roles, and a host folder in place of the upload store's volume. */
export const withRunExtras = (compose: Json, env: Record<string, string>, uploadDir: string | null): Json => {
    const out = structuredClone(compose);
    for (const role of ['api', 'worker']) {
        const service = out.services?.[role];
        if (service === undefined) continue;
        service.environment = { ...service.environment, ...env };
        if (uploadDir === null || !Array.isArray(service.volumes)) continue;
        service.volumes = service.volumes.map((v: Json) =>
            v?.target === UPLOAD_TARGET ? { type: 'bind', source: uploadDir, target: UPLOAD_TARGET } : v
        );
    }
    return out;
};

/** The pending files of the local store: the meta files whose state is still `pending` (0012, R15-49). */
export const pendingFiles = async (uploadDir: string): Promise<number> => {
    let count = 0;
    try {
        for await (const entry of Deno.readDir(`${uploadDir}/.meta`)) {
            if (!entry.isFile || !entry.name.endsWith('.json')) continue;
            const meta = JSON.parse(await Deno.readTextFile(`${uploadDir}/.meta/${entry.name}`));
            if (meta?.state === 'pending') count++;
        }
    } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return count;
};

// ---- the 0.5 additions of the run's compose file ------------------------------------------------------

export const ISSUER_INTERNAL = 9002;
/** The issuer URL the app reads (`issuer: runner`): the issuer container on the compose network. */
export const ISSUER_URL = `http://c4issuer:${ISSUER_INTERNAL}`;

/**
 * `issuer: runner` (step-keys-0.5 section 14): a container that serves discovery and the runner's key set, both roles
 * pointed at it in test mode. The runner signs with the private half; the container holds only the public one.
 */
export const withIssuer = (compose: Json, file: string, jwks: Json, hostPort: number): Json => {
    const out = structuredClone(compose);
    out.services.c4issuer = {
        image: 'denoland/deno:2.9.2',
        command: [
            'run',
            '-A',
            '/c4/c4issuer.ts',
            JSON.stringify({ issuer: ISSUER_URL, jwks }),
            String(ISSUER_INTERNAL),
        ],
        volumes: [`${file}:/c4/c4issuer.ts:ro`],
        ports: [`127.0.0.1:${hostPort}:${ISSUER_INTERNAL}`],
    };
    for (const role of FLAG_ROLES.filter((r) => out.services?.[r] !== undefined)) {
        const service = out.services[role];
        service.environment = {
            ...service.environment,
            AUTH_ISSUER: ISSUER_URL,
            AUTH_ISSUER_INSECURE: 'true',
            DEV_CONSOLE: 'true',
        };
        const after = Array.isArray(service.depends_on)
            ? Object.fromEntries(service.depends_on.map((s: string) => [s, { condition: 'service_started' }]))
            : { ...(service.depends_on ?? {}) };
        service.depends_on = { ...after, c4issuer: { condition: 'service_started' } };
    }
    return out;
};

/** The host folder of `ops:` files, at /c4-ops in both roles (step-keys-0.5 section 4). */
export const withOpsFolder = (compose: Json, dir: string): Json => {
    const out = structuredClone(compose);
    for (const role of FLAG_ROLES.filter((r) => out.services?.[r] !== undefined)) {
        const service = out.services[role];
        service.volumes = [...(service.volumes ?? []), { type: 'bind', source: dir, target: '/c4-ops' }];
        // The ops wrapper reads and writes files only inside OPS_FILES_DIR.
        service.environment = { ...service.environment, OPS_FILES_DIR: '/c4-ops' };
    }
    return out;
};
