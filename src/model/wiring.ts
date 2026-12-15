import { commonScope, FeelError, type FeelNode, type FeelScope, readFeel, scopeOf } from '../feel/feel.ts';
import { parseMapping } from './documentLoader.ts';
import { wiringFindings } from './nameGate.ts';
import { parseContext } from './pmPlan.ts';
import { compiledRules } from './rules.ts';
import { type Aggregate, type Command, CommandRef, type Findings, type Model, type Wiring } from './types.ts';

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
    /** The values of the `{name}` holes of the path. */
    params: BodyField[];
    body: BodyField[];
    times: number;
    backoffMs: number;
    /** Whether the log line of an attempt holds the answer of the system. */
    logResponse: boolean;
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
    /** 0004 section 9: the system actor the route calls its command as; null without one. */
    actor: string | null;
}

export interface HandlerPlan {
    name: string;
    eventTypes: string[];
    calls: { system: string; capability: string }[];
    constraints: { name: string; node: FeelNode }[];
}

export interface WiringPlan {
    systems: SystemPlan[];
    routes: RoutePlan[];
    handlers: HandlerPlan[];
    envNames: string[];
}

/** `<model>/external-systems` or its sibling `<model>/../external-systems`, unless given. */
export const loadWiring = async (modelDir: string, explicit: string | null): Promise<Wiring> => {
    const wiring: Wiring = { outbound: new Map(), inbound: new Map(), errors: [], warnings: [] };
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
    if (dir === null && explicit !== null) throw new Error(`the wiring folder "${explicit}" does not exist`);
    if (dir === null) return wiring;
    const refused: string[] = [];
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
            // 0014: `<name>.mail.yaml` beside the calls is a mail template, read as written (R17-1, 0010-W6 amended).
            if (parts[0] === 'outbound' && /\.mail\.ya?ml$/.test(entry.name)) {
                wiring.mailTemplates ??= new Map();
                wiring.mailTemplates.set(
                    entry.name,
                    parseMapping(await Deno.readTextFile(full), `external-systems/${relPath}`),
                );
                continue;
            }
            if (entry.name.split('.').length > 2) {
                wiring.warnings.push(`0010 W6: wiring ${relPath}: not named <system>.yaml, the file is not read`);
                continue;
            }
            const file = `external-systems/${relPath}`;
            const doc = parseMapping(await Deno.readTextFile(full), file);
            const system = String(doc['system'] ?? entry.name.replace(/\.ya?ml$/, ''));
            // R15-68: these names and texts become code, keys and paths; this runs with or without the lint.
            for (const finding of wiringFindings({ ...doc, system }, file, parts[0] as 'outbound' | 'inbound')) {
                // A coded finding stops generate through the 0010 lint, which also runs with --skip-lint.
                (/^0010 E\d+: /.test(finding) ? wiring.errors : refused).push(finding);
            }
            const side = parts[0] === 'outbound' ? wiring.outbound : wiring.inbound;
            if (side.has(system)) {
                wiring.errors.push(`0010 E5: a second ${parts[0]} file for ${system}`);
                continue;
            }
            side.set(system, doc);
        }
    };
    await walk(dir, '');
    if (refused.length > 0) throw new Error(refused.join('\n'));
    return wiring;
};

const KEYS = {
    outbound: ['system', 'description', 'base-url', 'auth', 'calls'],
    auth: ['kind', 'env', 'header'],
    // `template`: the mail template of 0014 (R17-1), its lint is 0014's.
    call: ['description', 'method', 'path', 'params', 'body', 'retry', 'response', 'template'],
    value: ['type', 'from', 'value'],
    retry: ['times', 'backoff'],
    response: ['log'],
    inbound: ['system', 'description', 'routes'],
    route: ['description', 'capability', 'path', 'token', 'payload', 'command', 'answer', 'actor'],
    token: ['kind', 'env', 'header'],
    command: ['boundedContext', 'aggregate', 'dynamicConsistencyBoundary', 'name'],
    answer: ['status', 'idempotent'],
};
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const BODYLESS = ['GET', 'HEAD'];
const FITS: Record<string, (value: unknown) => boolean> = {
    string: (v) => typeof v === 'string',
    integer: Number.isInteger,
    number: (v) => typeof v === 'number',
    boolean: (v) => typeof v === 'boolean',
    array: Array.isArray,
    object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
};
const TYPES = Object.keys(FITS);
const HOLE = /\{([^{}]*)\}/g;

/** Milliseconds of `2s`, `500ms` or `1m`; null for anything else. */
const backoffMs = (text: unknown): number | null => {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\s*$/.exec(String(text ?? '0'));
    if (m === null) return null;
    const n = Number(m[1]);
    return m[2] === 'ms' ? n : m[2] === 'm' ? n * 60_000 : n * 1000;
};

class Wirer {
    readonly errors: string[];
    readonly warnings: string[];
    readonly envNames = new Set<string>();
    private readonly systems;

    constructor(private readonly model: Model) {
        this.errors = [...model.wiring.errors];
        this.warnings = [...model.wiring.warnings];
        this.systems = new Map(model.externalSystems.map((s) => [s.name, s]));
    }

    fail(code: string, where: string, message: string): void {
        this.errors.push(`0010 ${code}: ${where}: ${message}`);
    }

    warn(code: string, where: string, message: string): void {
        this.warnings.push(`0010 ${code}: ${where}: ${message}`);
    }

    private keys(where: string, raw: unknown, known: string[]): void {
        for (const key of Object.keys(rec(raw)).filter((k) => !known.includes(k))) {
            this.fail('E10', where, `unknown key "${key}"`);
        }
    }

    private env(where: string, name: unknown): string {
        if (name == null) {
            this.fail('E7', where, 'env is missing');
            return '';
        }
        const text = String(name);
        if (text.includes('=') || text.length > 40 || SECRETISH.test(text) || !ENV_NAME.test(text)) {
            this.fail('E3', where, `env holds ${text.slice(0, 6)}..., which looks like a value, not an env var name`);
            return '';
        }
        this.envNames.add(text);
        return text;
    }

    /** The system of a file, when the catalog has it and its direction allows the side. */
    system(side: 'outbound' | 'inbound', name: string) {
        const where = `${side}/${name}.yaml`;
        const system = this.systems.get(name);
        if (system === undefined) {
            this.fail('E1', where, `"${name}" is not an external-system of the catalog`);
            return null;
        }
        if (system.direction !== side && system.direction !== 'bidirectional') {
            this.fail('E1', where, `"${name}" is ${system.direction}, so it has no ${side} side`);
        }
        return system;
    }

    private values(where: string, raw: unknown, scope: FeelScope): BodyField[] {
        const fields: BodyField[] = [];
        for (const [name, rawSpec] of Object.entries(rec(raw))) {
            const at = `${where}.${name}`;
            const spec = rec(rawSpec);
            this.keys(at, spec, KEYS.value);
            const type = String(spec['type'] ?? 'string');
            if (!TYPES.includes(type)) this.fail('E7', at, `the type "${type}" is not known`);
            if (('from' in spec) === ('value' in spec)) {
                this.fail('E8', at, 'it needs either from or value');
                continue;
            }
            if ('value' in spec) {
                const value = spec['value'] ?? null;
                if (value !== null && !FITS[type]?.(value)) {
                    this.fail('E8', at, `the value ${JSON.stringify(value)} is not of the type "${type}"`);
                }
                fields.push({ name, type, from: null, value });
                continue;
            }
            const { node, errors } = readFeel(String(spec['from']), scope);
            for (const error of errors) this.fail('E8', at, error);
            if (node !== null && errors.length === 0) fields.push({ name, type, from: node, value: null });
        }
        return fields;
    }

    outbound(name: string, doc: Rec, scopeFor: (capability: string) => FeelScope): SystemPlan | null {
        const where = `outbound/${name}.yaml`;
        const system = this.system('outbound', name);
        if (system === null) return null;
        this.keys(where, doc, KEYS.outbound);
        const auth = doc['auth'] ?? 'none';
        let authPlan: SystemPlan['auth'] = null;
        if (auth !== 'none') {
            const a = rec(auth);
            this.keys(`${where} auth`, a, KEYS.auth);
            const kind = String(a['kind'] ?? '');
            if (!['bearer', 'basic', 'header'].includes(kind)) {
                this.fail('E7', `${where} auth`, `the kind "${kind}" is not bearer, basic or header`);
            }
            if (kind === 'header' && a['header'] == null) {
                this.fail('E7', `${where} auth`, 'the kind header needs the name of the header');
            }
            authPlan = { kind, env: this.env(`${where} auth`, a['env']), header: String(a['header'] ?? '') };
        }
        const base = String(doc['base-url'] ?? '');
        const baseVar = BASE_ENV.exec(base);
        if (!/^https?:\/\//.test(base) && baseVar === null) {
            this.fail('E7', where, `the base-url "${base}" is neither an absolute URL nor \${ENV_NAME}`);
        }
        const baseEnv = baseVar !== null ? baseVar[1] : name.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_BASE_URL';
        this.envNames.add(baseEnv);

        const calls = Object.entries(rec(doc['calls'])).map(([capability, rawCall]): CallPlan => {
            const at = `${where} ${capability}`;
            const call = rec(rawCall);
            this.keys(at, call, KEYS.call);
            if (!system.capabilities.includes(capability)) {
                this.fail('E2', at, `"${capability}" is no capability of "${name}"`);
            }
            const method = String(call['method'] ?? 'POST').toUpperCase();
            if (!METHODS.includes(method)) this.fail('E7', at, `the method "${method}" is not known`);
            const path = String(call['path'] ?? '/');
            if (!path.startsWith('/')) this.fail('E7', at, `the path "${path}" does not begin with a slash`);
            const scope = scopeFor(capability);
            const params = this.values(`${at} params`, call['params'], scope);
            const given = Object.keys(rec(call['params']));
            const holes = [...path.matchAll(HOLE)].map((m) => m[1]);
            for (const hole of new Set(holes)) {
                if (!given.includes(hole)) {
                    this.fail('E8', at, `the path has the hole "{${hole}}" without an entry in params`);
                }
            }
            for (const param of given) {
                if (!holes.includes(param)) this.fail('E8', at, `params has "${param}", the path has no such hole`);
            }
            const body = this.values(`${at} body`, call['body'], scope);
            if (body.length > 0 && BODYLESS.includes(method)) this.fail('E7', at, `${method} has no body`);
            const retry = rec(call['retry']);
            this.keys(`${at} retry`, retry, KEYS.retry);
            if (call['retry'] == null) this.warn('W2', at, 'no retry, one attempt only');
            const times = retry['times'] ?? 1;
            if (!Number.isInteger(times) || Number(times) < 1) {
                this.fail('E7', `${at} retry`, `times is "${times}", not a whole number from 1`);
            }
            const backoff = backoffMs(retry['backoff']);
            if (backoff === null) {
                this.fail('E7', `${at} retry`, `the backoff "${retry['backoff']}" is not like 500ms, 2s or 1m`);
            }
            const response = rec(call['response']);
            this.keys(`${at} response`, response, KEYS.response);
            const logged = response['log'] ?? false;
            if (typeof logged !== 'boolean') this.fail('E7', `${at} response`, `log is "${logged}", not true or false`);

            return {
                system: name,
                capability,
                method,
                path,
                params,
                body,
                times: Number(times),
                backoffMs: backoff ?? 0,
                logResponse: logged === true,
            };
        });

        return { name, baseUrl: baseVar !== null ? '' : base, baseEnv, auth: authPlan, calls, stubs: [] };
    }

    inbound(name: string, doc: Rec): RoutePlan[] {
        const system = this.system('inbound', name);
        if (system === null) return [];
        this.keys(`inbound/${name}.yaml`, doc, KEYS.inbound);

        return Object.entries(rec(doc['routes'])).flatMap(([route, raw]) => {
            const plan = this.route(name, system.capabilities, route, rec(raw));
            return plan === null ? [] : [plan];
        });
    }

    private route(name: string, capabilities: string[], routeName: string, route: Rec): RoutePlan | null {
        const at = `inbound/${name}.yaml ${routeName}`;
        this.keys(at, route, KEYS.route);
        const capability = String(route['capability'] ?? '');
        if (!capabilities.includes(capability)) this.fail('E2', at, `"${capability}" is no capability of "${name}"`);
        const token = rec(route['token']);
        this.keys(`${at} token`, token, KEYS.token);
        const kind = String(token['kind'] ?? '');
        if (kind !== 'hmac' && kind !== 'bearer') this.fail('E7', at, `the token kind "${kind}" is not hmac or bearer`);
        const env = this.env(`${at} token`, token['env']);
        if (kind === 'hmac' && token['header'] == null) {
            this.fail('E7', at, 'an hmac token needs the name of its header');
        }
        const path = String(route['path'] ?? '');
        if (!path.startsWith(`/hooks/${name}/`)) {
            this.fail('E7', at, `the path "${path}" does not sit under /hooks/${name}/`);
        }
        const answer = rec(route['answer']);
        this.keys(`${at} answer`, answer, KEYS.answer);
        const status = answer['status'] ?? 200;
        if (!Number.isInteger(status) || Number(status) < 200 || Number(status) > 299) {
            this.fail('E7', at, `the answer status "${status}" is not from 200 to 299`);
        }
        const idempotent = answer['idempotent'] ?? false;
        if (typeof idempotent !== 'boolean') this.fail('E7', at, `idempotent is "${idempotent}", not true or false`);
        if (idempotent !== true) {
            this.warn('W3', at, 'it answers idempotent: false, so a repeated call sends the command again');
        }

        const ref = rec(route['command']);
        this.keys(`${at} command`, ref, KEYS.command);
        const context = String(ref['boundedContext'] ?? '');
        if (
            this.model.boundedContexts.some((c) => c.name === context && c.queries.some((q) => q.name === ref['name']))
        ) {
            this.fail('E6', at, `"${ref['name']}" is a query, not a command`);
            return null;
        }
        const boundary = ref['dynamicConsistencyBoundary'];
        const found = this.model.command(
            new CommandRef(
                context,
                String(ref['aggregate'] ?? context),
                String(ref['name'] ?? ''),
                boundary == null ? null : String(boundary),
            ),
        );
        if (found === null) {
            this.fail('E4', at, `"${ref['name']}" is no command of the model`);
            return null;
        }
        const payload = new Map<string, FeelNode>();
        const types = scopeOf(found.command.data);
        try {
            const entries = parseContext(String(route['payload'] ?? ''));
            for (const [key, text] of entries) {
                if (!found.command.data.has(key)) {
                    this.fail('E4', at, `the payload has "${key}", which "${found.command.name}" does not declare`);
                }
                // The body of a foreign system has no schema, so every name of it is open.
                const { node, errors } = readFeel(text, { '*': { is: 'any' } }, types[key] ?? 'value');
                for (const error of errors) this.fail('E4', at, `payload ${key}: ${error}`);
                if (node !== null) payload.set(key, node);
            }
            for (const field of found.command.data) {
                if (field.required && !field.hasDefault && !entries.has(field.name)) {
                    this.fail('E4', at, `the payload misses "${field.name}", which "${found.command.name}" requires`);
                }
            }
        } catch (e) {
            if (!(e instanceof FeelError)) throw e;
            this.fail('E4', at, `payload: ${e.message}`);
            return null;
        }

        return {
            name: routeName,
            system: name,
            capability,
            path,
            token: { kind, env, header: String(token['header'] ?? 'Authorization') },
            payload,
            command: found.command,
            aggregate: found.aggregate,
            status: Number(status),
            idempotent: idempotent === true,
            actor: route['actor'] == null ? null : String(route['actor']),
        };
    }

    /** What an external-call side effect runs: the only call of the system, else the one its rule names. */
    private effectCall(handler: string, system: string, rule: string): string | null {
        const catalog = this.systems.get(system);
        if (catalog === undefined) {
            this.fail('E9', `event handler "${handler}"`, `"${system}" is not an external-system of the catalog`);
            return null;
        }
        const wired = Object.keys(rec(rec(this.model.wiring.outbound.get(system))['calls']));
        const calls = wired.length > 0 ? wired : catalog.capabilities;
        if (calls.length === 1) return calls[0];
        const named = calls.filter((c) => rule.includes(c) || rule.includes(c.replaceAll('-', ' ')));
        if (named.length === 1) return named[0];
        this.fail('E9', `event handler "${handler}"`, `its rule does not tell which call of "${system}" it makes`);
        return null;
    }

    handlers(): { handlers: HandlerPlan[]; scopes: Map<string, FeelScope> } {
        const handlers: HandlerPlan[] = [];
        const uses = new Map<string, FeelScope[]>();
        for (const handler of this.model.eventHandlers) {
            const where = `event handler "${handler.name}"`;
            const events = handler.handles.flatMap((ref) => {
                const event = this.model.event(ref);
                if (event === null) this.fail('E9', where, `the event "${ref.event}" does not exist`);
                return event === null ? [] : [event];
            });
            const scopes = events.map((event) => scopeOf(event.data));
            const scope = commonScope(scopes);
            const calls = handler.sideEffects.flatMap((effect) => {
                if (effect.type !== 'external-call') {
                    this.warn('W4', where, `the side effect "${effect.rule}" of type other is not compiled`);
                    return [];
                }
                const capability = this.effectCall(handler.name, effect.externalSystem, effect.rule);
                if (capability === null) return [];
                const key = `${effect.externalSystem}/${capability}`;
                uses.set(key, [...(uses.get(key) ?? []), scope]);
                return [{ system: effect.externalSystem, capability }];
            });
            const rules = compiledRules(where, 'constraint', handler.constraints, scopes);
            this.errors.push(...rules.errors);
            this.warnings.push(...rules.warnings);
            if (calls.length > 0) {
                handlers.push({
                    name: handler.name,
                    eventTypes: events.map((e) => e.type),
                    calls,
                    constraints: rules.rules,
                });
            }
        }
        return {
            handlers,
            scopes: new Map(
                [...uses].map(([key, scopes]) => [key, { event: { is: 'object', of: commonScope(scopes) } }]),
            ),
        };
    }

    plan(): WiringPlan {
        const { handlers, scopes } = this.handlers();
        const systems: SystemPlan[] = [];
        const made = madeBy06(this.model);
        for (const [name, doc] of this.model.wiring.outbound) {
            const plan = this.outbound(name, doc, (capability) => {
                const key = `${name}/${capability}`;
                // R17-1: a call with a mail template reads `mail`, a notification's mail call `mail`, a host feed `feed`.
                const extra: FeelScope = {
                    ...(rec(rec(doc['calls'])[capability])['template'] !== undefined || made.mail.has(key)
                        ? { mail: { is: 'any' } }
                        : {}),
                    ...(made.feed.has(key) ? { feed: { is: 'any' } } : {}),
                };
                const scope = scopes.get(key);
                if (scope !== undefined) return { ...scope, ...extra };
                // 0010-W5 amended: a notification's mail call and a host's feed call are made, by their parts.
                if (made.mail.has(key) || made.feed.has(key)) return { event: { is: 'any' }, ...extra };
                this.warn('W5', `outbound/${name}.yaml ${capability}`, 'no event handler makes this call');
                return { event: { is: 'any' }, command: { is: 'any' }, ...extra };
            });
            if (plan !== null) systems.push(plan);
        }
        const routes = [...this.model.wiring.inbound].flatMap(([name, doc]) => this.inbound(name, doc));

        for (const system of this.model.externalSystems) {
            const planned = systems.find((s) => s.name === system.name);
            const wired = [
                ...(planned?.calls ?? []).map((c) => c.capability),
                ...routes.filter((r) => r.system === system.name).map((r) => r.capability),
            ];
            const stubs = system.capabilities.filter((c) => !wired.includes(c));
            for (const c of stubs) {
                this.warn('W1', `external system "${system.name}"`, `"${c}" has no call and no route, so it is a stub`);
            }
            if (planned !== undefined) planned.stubs = stubs;
            else if (system.direction !== 'inbound' && stubs.length > 0) {
                systems.push({ name: system.name, baseUrl: '', baseEnv: '', auth: null, calls: [], stubs });
            }
        }

        return { systems, routes, handlers, envNames: [...this.envNames].sort() };
    }
}

/**
 * The outbound calls the parts of 0.6 make (R17-1): the mail call of a notification's mail channel
 * (`channels.mail.call: <system>.<capability>`) and the feed call of a host of auth.yaml (`feed: {system, call}`),
 * as `<system>/<capability>`.
 */
export const madeBy06 = (model: Model): { mail: Set<string>; feed: Set<string> } => {
    const mail = new Set<string>();
    for (const notification of model.v06.notifications) {
        const call = rec(rec(rec(notification['channels'])['mail']))['call'];
        const [system, capability] = String(call ?? '').split('.', 2);
        if (typeof call === 'string' && system !== '' && capability !== undefined) mail.add(`${system}/${capability}`);
    }
    const feed = new Set<string>();
    for (const host of model.auth.config?.hosts ?? []) {
        const { system, call } = rec(host['feed']);
        if (typeof system === 'string' && typeof call === 'string') feed.add(`${system}/${call}`);
    }
    return { mail, feed };
};

/** The lint of 0010 and the plan the emitter renders; null when the model has no external system at all. */
export const planWiring = (model: Model): Findings & { plan: WiringPlan | null } => {
    const wirer = new Wirer(model);
    const plan = wirer.plan();
    const any = plan.systems.length + plan.routes.length + plan.handlers.length > 0;

    return { plan: any ? plan : null, errors: wirer.errors, warnings: wirer.warnings };
};
