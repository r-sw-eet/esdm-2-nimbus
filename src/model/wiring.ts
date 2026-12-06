import { parse as parseYaml } from '@std/yaml';
import { FeelError } from '../feel/lexer.ts';
import { type FeelNode, parseFeel } from '../feel/parser.ts';
import { parseContext } from './pmPlan.ts';
import type { Aggregate, Command, EventHandler, Model, Wiring } from './types.ts';

/** External systems in and out (proposal 0010): the wiring files, their lint, their plan. */

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

const SECRETISH = /^(sk|pk|rk|xkey|key|tok)[-_]|^[A-Za-z0-9+/]{32,}={0,2}$/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const BASE_ENV = /^\$\{([A-Z][A-Z0-9_]*)\}$/;

export interface BodyField {
    name: string;
    type: string;
    from: FeelNode | null;
    value: unknown;
}

export interface CallPlan {
    system: string;
    capability: string;
    method: string;
    path: string;
    body: BodyField[];
    times: number;
    backoffMs: number;
}

export interface SystemPlan {
    name: string;
    baseUrl: string;
    baseEnv: string;
    auth: { kind: string; env: string; header: string } | null;
    calls: CallPlan[];
    stubs: string[];
}

export interface RoutePlan {
    name: string;
    system: string;
    capability: string;
    path: string;
    token: { kind: string; env: string; header: string };
    payload: Map<string, FeelNode>;
    command: Command;
    aggregate: Aggregate;
    status: number;
    idempotent: boolean;
}

export interface HandlerPlan {
    name: string;
    eventTypes: string[];
    calls: { system: string; capability: string; wired: boolean }[];
}

export interface WiringPlan {
    systems: SystemPlan[];
    routes: RoutePlan[];
    handlers: HandlerPlan[];
    envNames: string[];
}

/** `<model>/external-systems` or its sibling `<model>/../external-systems`, unless given. */
export const loadWiring = async (modelDir: string, explicit: string | null): Promise<Wiring> => {
    const wiring: Wiring = { outbound: new Map(), inbound: new Map(), errors: [] };
    const candidates = explicit !== null
        ? [explicit]
        : [`${modelDir}/external-systems`, `${modelDir}/../external-systems`];
    let dir: string | null = null;
    for (const candidate of candidates) {
        try {
            if ((await Deno.stat(candidate)).isDirectory) {
                dir = candidate;
                break;
            }
        } catch { /* absent */ }
    }
    if (dir === null) return wiring;
    const walk = async (path: string, rel: string): Promise<void> => {
        // Listing order is the file system's; the plan must not depend on it.
        const entries: Deno.DirEntry[] = [];
        for await (const entry of Deno.readDir(path)) entries.push(entry);
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            const full = `${path}/${entry.name}`;
            const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
            if (entry.isDirectory) {
                await walk(full, relPath);
                continue;
            }
            if (!/\.ya?ml$/.test(entry.name)) continue;
            const parts = relPath.split('/');
            if (parts.length !== 2 || (parts[0] !== 'outbound' && parts[0] !== 'inbound')) {
                wiring.errors.push(`0010 E5: wiring ${relPath} sits outside outbound/ or inbound/`);
                continue;
            }
            // Content files such as `welcome.mail.yaml` belong to other proposals.
            if (entry.name.split('.').length > 2) continue;
            const doc = rec(parseYaml(await Deno.readTextFile(full)));
            const system = String(doc['system'] ?? entry.name.replace(/\.ya?ml$/, ''));
            const side = parts[0] === 'outbound' ? wiring.outbound : wiring.inbound;
            if (side.has(system)) {
                wiring.errors.push(`0010 E5: a second ${parts[0]} file for ${system}`);
                continue;
            }
            side.set(system, doc);
        }
    };
    await walk(dir, '');
    return wiring;
};

const envErrors = (where: string, name: unknown): string[] => {
    if (name == null) return [`${where}: env is missing`];
    const text = String(name);
    if (text.includes('=') || text.length > 40 || SECRETISH.test(text) || !ENV_NAME.test(text)) {
        return [`0010 E3: ${where}: env holds ${text.slice(0, 6)}..., which looks like a value, not an env var name`];
    }
    return [];
};

const backoffMs = (text: unknown): number => {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\s*$/.exec(String(text ?? '0'));
    if (m === null) return 0;
    const n = Number(m[1]);
    return m[2] === 'ms' ? n : m[2] === 'm' ? n * 60_000 : n * 1000;
};

const findCommand = (model: Model, ref: Rec): { aggregate: Aggregate; command: Command } | null => {
    const aggregate = model.aggregate(String(ref['boundedContext'] ?? ''), String(ref['aggregate'] ?? ''));
    const command = aggregate?.commands.find((c) => c.name === ref['name']) ?? null;
    return aggregate !== null && command !== null ? { aggregate, command } : null;
};

/** The capability an external-call side effect runs: the system's only call, else the one its rule names. */
export const handlerCall = (model: Model, system: string, rule: string): string | null => {
    const calls = Object.keys(rec(rec(model.wiring.outbound.get(system))['calls']));
    if (calls.length === 1) return calls[0];
    const named = calls.filter((c) => rule.includes(c) || rule.includes(c.replaceAll('-', ' ')));
    return named.length === 1 ? named[0] : null;
};

const handlerEvents = (model: Model, handler: EventHandler): string[] =>
    handler.handles
        .map((h) => model.aggregate(h.boundedContext, h.aggregate)?.event(h.event)?.type ?? null)
        .filter((t): t is string => t !== null);

/** The lint (E1 to E6, W1 to W3) and, when it is clean, the plan the emitter renders. */
export const planWiring = (model: Model): { plan: WiringPlan | null; errors: string[]; warnings: string[] } => {
    const errors = [...model.wiring.errors];
    const warnings: string[] = [];
    const systems = new Map(model.externalSystems.map((s) => [s.name, s]));
    const envNames = new Set<string>();
    const plan: WiringPlan = { systems: [], routes: [], handlers: [], envNames: [] };
    const anyWiring = model.wiring.outbound.size + model.wiring.inbound.size > 0;

    for (const [side, files] of [['outbound', model.wiring.outbound], ['inbound', model.wiring.inbound]] as const) {
        for (const [name, doc] of files) {
            const where = `${side}/${name}.yaml`;
            const system = systems.get(name);
            if (system === undefined) {
                errors.push(`0010 E1: ${where}: ${name} is not an external-system of the catalog`);
                continue;
            }
            if (system.direction !== side && system.direction !== 'bidirectional') {
                errors.push(`0010 E1: ${where}: ${name} is ${system.direction}, so it has no ${side} side`);
            }
            if (side === 'inbound') continue;
            const auth = doc['auth'] ?? 'none';
            let authPlan: SystemPlan['auth'] = null;
            if (auth !== 'none') {
                const a = rec(auth);
                const kind = String(a['kind'] ?? '');
                if (!['bearer', 'basic', 'header'].includes(kind)) {
                    errors.push(`${where}: auth kind ${kind} is not bearer, basic or header`);
                }
                errors.push(...envErrors(`${where} auth`, a['env']));
                if (kind === 'header' && a['header'] == null) errors.push(`${where}: auth kind header needs header:`);
                authPlan = { kind, env: String(a['env'] ?? ''), header: String(a['header'] ?? '') };
                envNames.add(authPlan.env);
            }
            const base = String(doc['base-url'] ?? '');
            const baseVar = BASE_ENV.exec(base);
            if (!/^https?:\/\//.test(base) && baseVar === null) {
                errors.push(`${where}: base-url must be an absolute URL or \${ENV_NAME}`);
            }
            const baseEnv = baseVar !== null ? baseVar[1] : name.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_BASE_URL';
            envNames.add(baseEnv);
            const calls: CallPlan[] = [];
            for (const [capability, rawCall] of Object.entries(rec(doc['calls']))) {
                const call = rec(rawCall);
                if (!system.capabilities.includes(capability)) {
                    errors.push(`0010 E2: ${where}: ${capability} is no capability of ${name}`);
                }
                const body: BodyField[] = [];
                for (const [field, rawSpec] of Object.entries(rec(call['body']))) {
                    const spec = rec(rawSpec);
                    if (('from' in spec) === ('value' in spec)) {
                        errors.push(`${where} ${capability}: body field ${field} needs from or value`);
                        continue;
                    }
                    try {
                        body.push({
                            name: field,
                            type: String(spec['type'] ?? 'string'),
                            from: 'from' in spec ? parseFeel(String(spec['from'])) : null,
                            value: spec['value'] ?? null,
                        });
                    } catch (e) {
                        if (!(e instanceof FeelError)) throw e;
                        errors.push(`${where} ${capability}: body field ${field}: ${e.message}`);
                    }
                }
                const retry = rec(call['retry']);
                if (call['retry'] == null) {
                    warnings.push(`0010 W2: ${name}: ${capability} has no retry, one attempt only`);
                }
                calls.push({
                    system: name,
                    capability,
                    method: String(call['method'] ?? 'POST').toUpperCase(),
                    path: String(call['path'] ?? '/'),
                    body,
                    times: Math.max(1, Number(retry['times'] ?? 1)),
                    backoffMs: backoffMs(retry['backoff']),
                });
            }
            plan.systems.push({
                name,
                baseUrl: baseVar !== null ? '' : base,
                baseEnv,
                auth: authPlan,
                calls,
                stubs: [],
            });
        }
    }

    for (const [name, doc] of model.wiring.inbound) {
        const system = systems.get(name);
        if (system === undefined) continue;
        for (const [routeName, rawRoute] of Object.entries(rec(doc['routes']))) {
            const route = rec(rawRoute);
            const at = `inbound/${name}.yaml route ${routeName}`;
            const capability = String(route['capability'] ?? '');
            if (!system.capabilities.includes(capability)) {
                errors.push(`0010 E2: ${at}: capability ${capability} is none of ${name}`);
            }
            const token = rec(route['token']);
            const kind = String(token['kind'] ?? '');
            if (kind !== 'hmac' && kind !== 'bearer') errors.push(`${at}: token kind must be hmac or bearer`);
            errors.push(...envErrors(`${at} token`, token['env']));
            if (kind === 'hmac' && token['header'] == null) errors.push(`${at}: an hmac token needs header:`);
            const path = String(route['path'] ?? '');
            if (!path.startsWith(`/hooks/${name}/`)) errors.push(`${at}: the path must sit under /hooks/${name}/`);
            const ref = rec(route['command']);
            const isQuery = model.boundedContexts.some((c) =>
                c.name === ref['boundedContext'] && c.queries.some((q) => q.name === ref['name'])
            );
            if (isQuery) {
                errors.push(`0010 E6: ${at}: ${ref['name']} is a query, not a command`);
                continue;
            }
            const found = findCommand(model, ref);
            if (found === null) {
                errors.push(`0010 E4: ${at}: ${ref['name']} is no command of the model`);
                continue;
            }
            let payload: Map<string, FeelNode>;
            try {
                payload = new Map([...parseContext(String(route['payload'] ?? ''))].map(([k, v]) => [k, parseFeel(v)]));
            } catch (e) {
                if (!(e instanceof FeelError)) throw e;
                errors.push(`0010 E4: ${at}: payload: ${e.message}`);
                continue;
            }
            for (const key of payload.keys()) {
                if (!found.command.data.has(key)) {
                    errors.push(
                        `0010 E4: ${at}: payload produces ${key}, which ${found.command.name} does not declare`,
                    );
                }
            }
            for (const field of found.command.data) {
                if (field.required && !payload.has(field.name)) {
                    errors.push(`0010 E4: ${at}: payload misses ${field.name}, required by ${found.command.name}`);
                }
            }
            const answer = rec(route['answer']);
            const idempotent = answer['idempotent'] === true;
            if (!idempotent) warnings.push(`0010 W3: ${name}: route ${routeName} answers idempotent: false`);
            const tokenPlan = {
                kind,
                env: String(token['env'] ?? ''),
                header: String(token['header'] ?? 'Authorization'),
            };
            envNames.add(tokenPlan.env);
            plan.routes.push({
                name: routeName,
                system: name,
                capability,
                path,
                token: tokenPlan,
                payload,
                command: found.command,
                aggregate: found.aggregate,
                status: Number(answer['status'] ?? 200),
                idempotent,
            });
        }
    }

    for (const system of model.externalSystems) {
        const calls = Object.keys(rec(rec(model.wiring.outbound.get(system.name))['calls']));
        const routes = Object.values(rec(rec(model.wiring.inbound.get(system.name))['routes'])).map((r) =>
            rec(r)['capability']
        );
        const stubs = system.capabilities.filter((c) => !calls.includes(c) && !routes.includes(c));
        for (const c of stubs) warnings.push(`0010 W1: ${system.name}: ${c} has no call and no route, so it is a stub`);
        const planned = plan.systems.find((s) => s.name === system.name);
        if (planned !== undefined) planned.stubs = stubs;
        else if (system.direction !== 'inbound' && stubs.length > 0) {
            plan.systems.push({ name: system.name, baseUrl: '', baseEnv: '', auth: null, calls: [], stubs });
        }
    }

    for (const handler of model.eventHandlers) {
        const calls: HandlerPlan['calls'] = [];
        for (const effect of handler.sideEffects) {
            if (effect.type !== 'external-call') continue;
            if (!model.wiring.outbound.has(effect.externalSystem)) {
                const system = systems.get(effect.externalSystem);
                const only = system?.capabilities.length === 1 ? system.capabilities[0] : null;
                if (only !== null) calls.push({ system: effect.externalSystem, capability: only, wired: false });
                continue;
            }
            const capability = handlerCall(model, effect.externalSystem, effect.rule);
            if (capability === null) {
                errors.push(
                    `0010: event handler ${handler.name}: cannot tell which call of ${effect.externalSystem} its side effect makes`,
                );
                continue;
            }
            calls.push({ system: effect.externalSystem, capability, wired: true });
        }
        if (calls.length > 0 && anyWiring) {
            plan.handlers.push({ name: handler.name, eventTypes: handlerEvents(model, handler), calls });
        }
    }

    plan.envNames = [...envNames].filter((e) => e !== '').sort();
    return { plan: anyWiring ? plan : null, errors, warnings };
};
