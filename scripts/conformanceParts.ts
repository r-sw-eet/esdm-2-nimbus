// The parts of the conformance runner that meet the outside: the outbound mock, the compose file, the wait for rest.

import { canonical, type Json, rowsOf } from './conformanceRules.ts';

export const WEBHOOK_SECRET = 'c4-webhook-secret';
export const MOCK_INTERNAL = 9000;
export const API_INTERNAL = 3100;

/** The outbound mock (0010): the first call of a capability answers 500, later ones 200. Args: routes, port. */
export const MOCK_SOURCE = `const routes = JSON.parse(Deno.args[0]);
const calls = new Map();
let order = 0;
const trim = (path) => path.replace(/^\\/+|\\/+$/g, '');
Deno.serve({ hostname: '0.0.0.0', port: Number(Deno.args[1] ?? ${MOCK_INTERNAL}) }, async (req) => {
    const [system, ...rest] = trim(new URL(req.url).pathname).replace(/^mock\\//, '').split('/');
    const path = rest.join('/');
    if (req.method === 'GET' && path === 'calls') {
        const seen = [...calls.values()].filter((c) => c.system === system).sort((a, b) => b.order - a.order);
        return Response.json({ capability: seen[0]?.capability ?? null, attempts: seen[0]?.attempts ?? 0 });
    }
    await req.text();
    const capability = (routes[system] ?? []).find((r) => r.method === req.method && trim(r.path) === path)?.capability;
    if (capability === undefined) return Response.json({}, { status: 404 });
    const entry = calls.get(system + ' ' + capability) ?? { system, capability, attempts: 0, order: 0 };
    entry.attempts += 1;
    entry.order = ++order;
    calls.set(system + ' ' + capability, entry);
    return Response.json({ ok: entry.attempts > 1 }, { status: entry.attempts === 1 ? 500 : 200 });
});
`;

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
    ports: { api: number; mock: number },
    wiring: Wiring | null,
    mockFile: string,
): Json => {
    const compose = structuredClone(emitted);
    for (const [name, service] of Object.entries<Json>(compose.services ?? {})) {
        if (name === 'api') service.ports = [`127.0.0.1:${ports.api}:${API_INTERNAL}`];
        else delete service.ports;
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
