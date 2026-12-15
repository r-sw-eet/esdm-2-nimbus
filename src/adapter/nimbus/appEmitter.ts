import { type FeelNode, parseFeel } from '../../feel/feel.ts';
import type { Aggregate, Model, Query } from '../../model/types.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { GeneratedProject } from '../adapter.ts';
import type { QueryPlan } from '../../model/queryPlan.ts';
import type { WiringPlan } from '../../model/wiring.ts';
import { q } from './quote.ts';
import { type NimbusEventSourcingDbAdapter, runtimeFile, SHARED_RUNTIME } from './nimbusAdapter.ts';
import { wiringTs } from './policyEmitter.ts';
import { customFieldsColumn, hiddenSpec } from './readEmitter.ts';
import { needsPersonalStore } from './storeEmitter.ts';
import { stringify as yaml } from '@std/yaml';
import { envName } from '../../model/auth.ts';
import { FILE_ROUTES_PATH, filesTs, hasAuth, hasFlags, hasSignIn, hasUploads } from './doorEmitter.ts';
import { OPENAPI_PATH, OPENAPI_TS_PATH, openapiJson, openapiTs } from './openapiEmitter.ts';
import { RUNTIME as DOORS_RUNTIME } from './runtimeLists/doors.ts';
import { RUNTIME as DECIDE_RUNTIME } from './runtimeLists/decide.ts';
import { RUNTIME as STORES_RUNTIME } from './runtimeLists/stores.ts';
import { RUNTIME as READS_RUNTIME } from './runtimeLists/reads.ts';
import { RUNTIME as V05_RUNTIME } from './runtimeLists/v05.ts';
import { RUNTIME as V06_RUNTIME } from './runtimeLists/v06.ts';
import { composeWithEnv } from './externalEmitter.ts';
import { hasHosts, needsSystem } from './systemEmitter.ts';
import { activeParts, type EnvEntry, type OpsTarget, type Part05, partLines, partList, v05On, v06On } from './parts.ts';

// ---- routers + bootstrap ----------------------------------------------

export function emitRouters(adapter: NimbusEventSourcingDbAdapter, project: GeneratedProject, model: Model): void {
    // command router
    let lines = ["import { getLogger, setupRouter } from '@nimbus-cqrs/core';"];
    for (const aggregate of model.aggregates()) {
        const register = 'register' + studly(aggregate.name) + 'Commands';
        lines.push(
            'import { ' + register + " } from '" +
                adapter.relFromSrc(adapter.writeBase(aggregate) + '/shell/commands/' + register + '.ts', 'write') +
                "';",
        );
    }
    lines.push('');
    lines.push('export const initCommandRouter = () => {');
    lines.push("    setupRouter('commandRouter', {");
    lines.push('        logInput: (input) => {');
    lines.push(
        "            getLogger().debug({ category: 'CommandRouter', message: 'Received input', data: { input } });",
    );
    lines.push('        },');
    lines.push('        logOutput: (output) => {');
    lines.push(
        "            getLogger().debug({ category: 'CommandRouter', message: 'Output', data: { output } });",
    );
    lines.push('        },');
    lines.push('    });');
    lines.push('');
    for (const aggregate of model.aggregates()) {
        lines.push('    register' + studly(aggregate.name) + 'Commands();');
    }
    lines.push('};');
    project.add('src/write/commandRouter.ts', adapter.file(lines));

    // command http aggregator
    lines = ["import { Hono } from 'hono';"];
    const mounts: string[] = [];
    for (const context of model.boundedContexts) {
        for (const aggregate of context.aggregates) {
            const httpVar = 'http' + studly(context.name) + studly(aggregate.name) + 'Commands';
            lines.push(
                'import ' + httpVar + " from './" + context.name + '/' + aggregate.name + "/shell/http.ts';",
            );
            // Group by context only (not aggregate) so routes read /{context}/{command} — same scheme as the Symfony target.
            mounts.push("httpCommandRouter.route('/" + context.name + "', " + httpVar + ');');
        }
    }
    lines.push('');
    lines.push('const httpCommandRouter = new Hono();');
    lines.push('');
    for (const mount of mounts) {
        lines.push(mount);
    }
    lines.push('');
    lines.push('export default httpCommandRouter;');
    project.add('src/write/http.ts', adapter.file(lines));

    // query router
    lines = ["import { getLogger, setupRouter } from '@nimbus-cqrs/core';"];
    for (const context of model.boundedContexts) {
        if (adapter.resolvableQueries(context).length === 0) {
            continue;
        }
        const register = 'register' + studly(context.name) + 'Queries';
        lines.push('import { ' + register + " } from './" + context.name + '/' + register + ".ts';");
    }
    lines.push('');
    lines.push('export const initQueryRouter = () => {');
    lines.push("    setupRouter('queryRouter', {");
    lines.push('        logInput: (input) => {');
    lines.push(
        "            getLogger().debug({ category: 'QueryRouter', message: 'Received input', data: { input } });",
    );
    lines.push('        },');
    lines.push('        logOutput: (output) => {');
    lines.push("            getLogger().debug({ category: 'QueryRouter', message: 'Output', data: { output } });");
    lines.push('        },');
    lines.push('    });');
    lines.push('');
    for (const context of model.boundedContexts) {
        if (adapter.resolvableQueries(context).length === 0) {
            continue;
        }
        lines.push('    register' + studly(context.name) + 'Queries();');
    }
    lines.push('};');
    project.add('src/read/queryRouter.ts', adapter.file(lines));

    // query http aggregator
    lines = ["import { Hono } from 'hono';"];
    const queryMounts: string[] = [];
    for (const context of model.boundedContexts) {
        if (adapter.resolvableQueries(context).length === 0) {
            continue;
        }
        const httpVar = 'http' + studly(context.name) + 'Queries';
        lines.push('import ' + httpVar + " from './" + context.name + "/http.ts';");
        queryMounts.push("httpQueryRouter.route('/" + context.name + "', " + httpVar + ');');
    }
    lines.push('');
    lines.push('const httpQueryRouter = new Hono();');
    lines.push('');
    for (const mount of queryMounts) {
        lines.push(mount);
    }
    lines.push('');
    lines.push('export default httpQueryRouter;');
    project.add('src/read/http.ts', adapter.file(lines));
}

// ---- 1003 domain-console contract (dev-only surface) -------------------

export function emitDev(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    model: Model,
    options: Record<string, unknown>,
): void {
    project.add('src/dev/catalog.ts', catalogTs(adapter, model));
    project.add('src/dev/bpmn.ts', bpmnTs(String(options['bpmnSource'] ?? '')));
    project.add('src/dev/http.ts', devHttpTs(model));
}

/**
 * The app's self-description for an external domain console (1003): commands,
 * queries and read models with the row keys THIS app serves (camelCase).
 */
export function catalogTs(adapter: NimbusEventSourcingDbAdapter, model: Model): string {
    const contexts: unknown[] = [];
    for (const context of model.boundedContexts) {
        const base = '/' + context.name;

        const commands: unknown[] = [];
        for (const aggregate of context.aggregates) {
            const feelHints = feelFieldHints(adapter, aggregate);
            for (const command of aggregate.commands) {
                const fields: unknown[] = [];
                for (const field of command.data) {
                    fields.push({
                        name: camel(field.name),
                        type: field.jsonType,
                        feel: feelHints[field.name] ?? null,
                    });
                }
                let guard: unknown = null;
                const admit = aggregate.stateMachine?.admitFor(command.name) ?? null;
                if (admit !== null && (admit.from.length > 0 || admit.when !== null)) {
                    guard = { from: admit.from, when: admit.when };
                }
                commands.push({
                    name: command.name,
                    lifecycle: command.lifecycle,
                    path: base + '/' + command.name,
                    fields: fields,
                    guard: guard,
                });
            }
        }

        const queries: unknown[] = [];
        for (const query of context.queries) {
            const plan = adapter.plans.get(query);
            if (plan !== undefined) {
                queries.push(plannedCatalogEntry(base, query, plan));
                continue;
            }
            const params: unknown[] = [];
            for (const field of query.parameters) {
                params.push({ name: camel(field.name), type: field.jsonType });
            }
            queries.push({
                name: query.name,
                path: base + '/' + query.name,
                kind: query.parameters.fields.length > 0 ? 'get' : 'list',
                params: params,
                readModel: query.readModel,
            });
        }

        const readModels: unknown[] = [];
        for (const readModel of context.readModels) {
            const columns: unknown[] = [];
            for (const column of readModel.columns) {
                // Use the camelCase document key — that is what the query handlers return.
                columns.push({
                    name: camel(column.name),
                    type: column.jsonType,
                    identity: column.name === readModel.key,
                });
            }
            let listPath: string | null = null;
            for (const query of context.queries) {
                if (
                    query.readModel === readModel.name && query.isList &&
                    !query.parameters.fields.some((f) => f.required && !f.hasDefault)
                ) {
                    listPath = base + '/' + query.name;
                    break;
                }
            }

            // Attach the aggregate's state machine when this read model carries
            // a `status` column — so a console can show the lifecycle per row.
            let stateMachine: unknown = null;
            let projectedAggregate: Aggregate | null = null;
            for (const projection of readModel.projections) {
                projectedAggregate = adapter.model!.aggregate(projection.boundedContext, projection.aggregate);
                if (projectedAggregate !== null) {
                    break;
                }
            }
            if (
                projectedAggregate !== null && projectedAggregate.stateMachine !== null &&
                readModel.columns.has('status')
            ) {
                const machine = projectedAggregate.stateMachine;
                const admits: unknown[] = [];
                for (const admit of machine.admits) {
                    const cmd = adapter.commandOf(projectedAggregate, admit.command);
                    admits.push({
                        command: admit.command,
                        from: admit.from,
                        when: admit.when,
                        to: cmd !== null ? machine.transitionTarget(String(cmd.primaryEvent())) : null,
                    });
                }
                stateMachine = {
                    statusColumn: 'status',
                    initial: machine.initial,
                    states: machine.states.map((s) => ({ name: s.name, final: s.final })),
                    admits: admits,
                };
            }

            readModels.push({
                name: readModel.name,
                columns: columns,
                listPath: listPath,
                stateMachine: stateMachine,
            });
        }

        contexts.push({
            name: context.name,
            commands: commands,
            queries: queries,
            readModels: readModels,
        });
    }

    // Policies are first-class model reactions, just like the policy.* entries in modules.json.
    // Keep them at the document root because they are not owned by one bounded-context catalog.
    const catalog: Record<string, unknown> = {
        domain: model.domain,
        contexts: contexts,
        policies: [...model.policies].map((policy) => policy.name).sort(),
    };
    if (adapter.wiring !== null) catalog['externalSystems'] = externalCatalog(model, adapter.wiring);
    // 0.6: the catalog entries of the parts (R17-14, R17-47, R17-65, ...), each a top-level key.
    for (const part of activeParts()) Object.assign(catalog, part.catalog?.(model) ?? {});
    const json = JSON.stringify(catalog, null, 4);

    return "// The app's model catalog for the 1003 domain-console contract (GET /_dev/catalog).\n" +
        'export const catalog = ' + json + ';\n';
}

/** 1003 §2: per system what each capability is wired to, so a reader sees every door the domain has. */
export function externalCatalog(model: Model, wiring: WiringPlan): unknown[] {
    return model.externalSystems.map((system) => {
        const planned = wiring.systems.find((s) => s.name === system.name);
        const routes = wiring.routes.filter((r) => r.system === system.name);
        return {
            name: system.name,
            direction: system.direction,
            category: system.category,
            capabilities: system.capabilities.map((name) => {
                const call = planned?.calls.find((c) => c.capability === name);
                if (call !== undefined) return { name, wired: 'call', method: call.method, path: call.path };
                const route = routes.find((r) => r.capability === name);
                return route !== undefined
                    ? { name, wired: 'route', method: 'POST', path: route.path }
                    : { name, wired: 'stub' };
            }),
            routes: routes.map((r) => ({ capability: r.capability, path: r.path, command: r.command.name })),
        };
    });
}

/** 0008 §5 and 0009 §7: a query's catalog entry with its parameter limits and search settings. */
export function plannedCatalogEntry(base: string, query: Query, plan: QueryPlan): Record<string, unknown> {
    const entry: Record<string, unknown> = {
        name: query.name,
        path: base + '/' + query.name,
        kind: plan.list ? 'list' : 'get',
        params: plan.params.map((p) => ({
            name: camel(p.name),
            type: p.type,
            required: p.required,
            default: p.default ?? null,
            maximum: p.maximum ?? null,
            enum: p.enum ?? null,
        })),
        readModel: query.readModel,
    };
    if (plan.search !== null && plan.list) {
        const s = plan.search;
        entry['search'] = {
            fields: s.fields.map((f) => ({ name: camel(f.name), weight: f.weight })),
            settings: {
                'search-prefix': s.prefix,
                'search-typos': s.typos,
                'search-second-spelling': s.second,
                'search-synonyms': s.synonyms,
                'search-stemming': s.stemming ? 'light' : 'off',
                'search-prefixes': s.branchFields,
            },
            facets: s.facets.map(camel),
            near: s.near,
        };
    }

    return entry;
}

/**
 * Derive, per aggregate-state field, value hints from the FEEL guards that
 * reference it — so a console can offer FEEL-conform inputs. A field
 * compared to today()/now() is temporal; literals it is compared to or
 * tested against (`= "x"`, `in [...]`) become suggested values.
 */
export function feelFieldHints(
    adapter: NimbusEventSourcingDbAdapter,
    aggregate: Aggregate,
): Record<string, { temporal: string | null; values: string[]; rules: string[] }> {
    if (aggregate.stateMachine === null) {
        return {};
    }

    const acc: Record<string, { temporal?: string; values: string[]; rules: string[] }> = {};
    for (const admit of aggregate.stateMachine.admits) {
        if (admit.when === null) {
            continue;
        }
        let ast: FeelNode;
        try {
            ast = parseFeel(admit.when);
        } catch {
            continue;
        }
        collectFeelHints(adapter, ast, admit.when, acc);
    }

    const hints: Record<string, { temporal: string | null; values: string[]; rules: string[] }> = {};
    for (const [field, data] of Object.entries(acc)) {
        hints[field] = {
            temporal: data.temporal ?? null,
            values: [...new Set(data.values)],
            rules: [...new Set(data.rules)],
        };
    }

    return hints;
}

export function collectFeelHints(
    adapter: NimbusEventSourcingDbAdapter,
    node: FeelNode,
    rule: string,
    acc: Record<string, { temporal?: string; values: string[]; rules: string[] }>,
): void {
    switch (node.t) {
        case 'and':
        case 'or':
            collectFeelHints(adapter, node.l, rule, acc);
            collectFeelHints(adapter, node.r, rule, acc);
            break;
        case 'not':
            collectFeelHints(adapter, node.e, rule, acc);
            break;
        case 'bin':
            recordFeelOperand(node.l, node.r, rule, acc);
            recordFeelOperand(node.r, node.l, rule, acc);
            break;
        case 'in':
            if (node.e.t === 'id') {
                for (const item of node.list) {
                    addFeelLiteral(acc, node.e.name, item, rule);
                }
            }
            break;
    }
}

export function recordFeelOperand(
    field: FeelNode,
    other: FeelNode,
    rule: string,
    acc: Record<string, { temporal?: string; values: string[]; rules: string[] }>,
): void {
    if (field.t !== 'id') {
        return;
    }
    if (other.t === 'call') {
        const entry = acc[field.name] ?? (acc[field.name] = { values: [], rules: [] });
        entry.temporal = other.fn === 'now' ? 'datetime' : 'date';
        entry.rules.push(rule);

        return;
    }
    addFeelLiteral(acc, field.name, other, rule);
}

export function addFeelLiteral(
    acc: Record<string, { temporal?: string; values: string[]; rules: string[] }>,
    field: string,
    literal: FeelNode,
    rule: string,
): void {
    let value: string | null = null;
    if (literal.t === 'str' || literal.t === 'num') {
        value = String(literal.v);
    } else if (literal.t === 'bool') {
        value = literal.v ? 'true' : 'false';
    }
    if (value === null) {
        return;
    }
    const entry = acc[field] ?? (acc[field] = { values: [], rules: [] });
    entry.values.push(value);
    entry.rules.push(rule);
}

export function bpmnTs(bpmnSource: string): string {
    return '// The authoring BPMN diagram this app was mapped from (GET /_dev/bpmn).\n' +
        'export const bpmnSource = ' + JSON.stringify(bpmnSource) + ';\n';
}

export function devHttpTs(model: Model | null = null): string {
    const personal = model !== null && needsPersonalStore(model);
    const indexes = personal &&
        model!.boundedContexts.some((c) => c.readModels.some((r) => customFieldsColumn(r) !== null));
    const clock = v05On();
    const limits = activeParts().some((part) => part.moduleNames.includes('rateLimit'));
    // R17-155: each host of the catalog with the health of its keys, as this isolate holds them.
    const hosts = model !== null && v06On() && hasHosts(model);
    const hostsEntry = 'hosts: catalog.hosts.map((host) => ({ ...host, health: hostsHealth()[host.name] ?? null }))';
    // 0.6: the dev routes of the parts (R17-13, R17-14, ...) and the stored and current shape of R17-98.
    const devRoutes = model === null ? { imports: [], lines: [] } : partLines((part) => part.devRoutes?.(model));
    const eventFields = model === null ? [] : partList((part) => {
        const fields = part.devEventFields?.(model);
        return fields === undefined ? [] : [fields];
    });
    if (eventFields.length > 1) throw new Error('two parts map the rows of /_dev/events');
    const devImports = [...devRoutes.imports, ...eventFields.flatMap((f) => f.imports)]
        .map((line) => line + '\n').join('');
    const devEventsLine = eventFields.length === 0
        ? 'const devEvents = async (c: Context) => c.json(await recent(50));'
        : `const devEvents = async (c: Context) => c.json((await recent(50)).map(${eventFields[0].map}));`;
    return `import { type Context, Hono } from 'hono';
import { ${personal ? 'chainOf, load, ' : ''}recent${
        personal ? ', sweepRetention, verify, verifySecret' : ''
    } } from '../eventstore/store.ts';
${indexes ? "import { CUSTOM_INDEXES } from '../names.ts';\n" : ''}${
        clock ? "import { advanceClock, clockStep } from '../shared/clock.ts';\n" : ''
    }${personal && hasSignIn(model!) ? "import { ageSignIn } from '../shared/signInStore.ts';\n" : ''}${
        limits ? "import { limitsCatalog } from '../shared/rateLimit.ts';\n" : ''
    }${
        hosts
            ? "import { hostsHealth } from '../shared/hostTokens.ts';\n"
            : ''
    }${devImports}import { bpmnSource } from './bpmn.ts';
import { catalog } from './catalog.ts';

// Dev-only window onto the app for an external domain console (1003): the
// model catalog, the authoring BPMN and the raw event stream. Not part of
// the domain API, never expose it in production.
const httpDevRouter = new Hono();

${
        limits
            ? "// R16-8, R16-18: each door's limit and key as they apply, with where buckets and used challenges live.\n" +
                `const devCatalog = (c: Context) => c.json({ ...catalog, limits: limitsCatalog()${
                    hosts ? ', ' + hostsEntry : ''
                } });\n`
            : hosts
            ? `const devCatalog = (c: Context) => c.json({ ...catalog, ${hostsEntry} });\n`
            : 'const devCatalog = (c: Context) => c.json(catalog);\n'
    }
const devBpmn = (c: Context) => c.body(bpmnSource, 200, { 'Content-Type': 'application/xml' });

// Newest 50 events, in the uniform 1003 row shape.
${devEventsLine}

httpDevRouter.get('/_dev/catalog', devCatalog);
httpDevRouter.get('/_dev/bpmn', devBpmn);
httpDevRouter.get('/_dev/events', devEvents);
${clock ? devClockTs(personal, personal && hasSignIn(model!)) : ''}${
        personal ? devPersonalTs(indexes, hasSignIn(model!), clock) : ''
    }${devRoutes.lines.length === 0 ? '' : '\n' + devRoutes.lines.join('\n') + '\n'}
export default httpDevRouter;
`;
}

/** The app clock of every isolate (1003, the shared clock of 0.5); the retention sweep and sign-in tables follow it. */
const devClockTs = (personal: boolean, signIn: boolean): string => `
const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
    const body = await c.req.json().catch(() => ({}));
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
};

httpDevRouter.post('/_dev/advance-clock', async (c) => {
    const step = clockStep(await bodyOf(c));
    if (step === null) {
        return c.json({ error: 'seconds is a whole number from 1 to 86400, or minutes and days are at least 0' }, 400);
    }
    const now = await advanceClock(step);
${signIn ? '    await ageSignIn(step);\n' : ''}    return c.json({ ok: true, now: new Date(now).toISOString()${
    personal ? ', erased: await sweepRetention(now)' : ''
} });
});
`;

/** R15-84: the dev actions of an app with personal data, on the console's switch like the rest of 1003. */
const devPersonalTs = (indexes: boolean, signIn: boolean, clock = false): string =>
    (clock ? '' : `
const bodyOf = async (c: Context): Promise<Record<string, unknown>> => {
    const body = await c.req.json().catch(() => ({}));
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
};

// The test clock: how far this process is ahead of the wall clock; the retention sweep reads it${
        signIn ? ', and the sign-in tables age by each step (R15-94)' : ''
    }.
let clockAhead = 0;
`) + `
httpDevRouter.get('/_dev/personal/:subject', async (c) => c.json(await chainOf(c.req.param('subject'))));

httpDevRouter.post('/_dev/verify-secret', async (c) => {
    const { key, candidate } = await bodyOf(c);
    if (typeof key !== 'string' || typeof candidate !== 'string') return c.json({ error: 'key and candidate are texts' }, 400);
    return c.json({ value: await verifySecret(key, candidate) });
});
${
        clock ? '' : `
httpDevRouter.post('/_dev/advance-clock', async (c) => {
    const { minutes = 0, days = 0 } = await bodyOf(c);
    if (typeof minutes !== 'number' || typeof days !== 'number' || minutes < 0 || days < 0) {
        return c.json({ error: 'minutes and days are numbers of at least 0' }, 400);
    }
    const step = (minutes + days * 1440) * 60_000;
    clockAhead += step;
${signIn ? '    await ageSignIn(step);\n' : ''}    const now = Date.now() + clockAhead;
    return c.json({ ok: true, now: new Date(now).toISOString(), erased: await sweepRetention(now) });
});
`
    }
httpDevRouter.post('/_dev/rebuild-read-models', async (c) => {
    const rebuilt: Record<string, number> = {};
${
        indexes
            ? '    for (const [name, rebuild] of Object.entries(CUSTOM_INDEXES)) rebuilt[name] = await rebuild();'
            : '    // No read model of this app has custom fields: nothing is fed from personal_events.'
    }
    return c.json({ ok: true, rebuilt });
});

httpDevRouter.post('/_dev/replay', async (c) => {
    const stored = await recent(Number.MAX_SAFE_INTEGER);
    let events = 0;
    for (const subject of new Set(stored.map((row) => '/' + row.aggregate + '/' + row.aggregate_id))) {
        for await (const _event of load(subject)) events++;
    }
    return c.json({ ok: events === stored.length, events, stored: stored.length });
});

httpDevRouter.post('/_dev/verify-hashes', async (c) => {
    const report = await verify();
    return c.json({ ok: report.intact, ...report });
});
`;

/** R16-13, R16-14: the origins that may frame the app; empty denies framing. */
export const FRAME_ANCESTORS_ENV: EnvEntry = {
    name: 'FRAME_ANCESTORS',
    value: '',
    comment: 'Origins that may frame the app; empty denies framing',
};

export function emitBootstrap(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    model: Model,
    appName: string,
): void {
    const auth = authMode(model);
    const v05 = v05On() ? v05Parts(model) : undefined;
    const v06 = v06On() ? v06Parts(model) : undefined;
    const app: AppParts = {
        flags: hasFlags(model),
        uploads: hasUploads(model),
        system: needsSystem(model),
        v05,
        ...(v06 === undefined ? {} : { v06 }),
    };
    // Framing applies in every app with a 0.5 part (decision A6), so its variable does not hang on the limits part.
    const framing: EnvEntry[] = v05 === undefined ? [] : [FRAME_ANCESTORS_ENV];
    project.add(
        '.env.example',
        envExample(adapter) + envLines([...framing, ...partList((part) => part.envNames?.(model))]),
    );
    project.add('.dockerignore', '.git/\n.env\n');
    const opsFiles = partList((part) => part.opsVerbs?.(model)).some((verb) => verb.usage.includes('<file>'));
    project.add('Dockerfile', dockerfile(auth !== null, app.uploads, v05?.dockerCopies ?? [], opsFiles));
    project.add(
        'compose.yaml',
        composeWithEnv(composeYaml(adapter, appName, app), [
            ...authEnvNames(model),
            ...flagEnvNames(model),
            ...framing.map((entry) => entry.name),
            ...partList((part) => part.composeEnv?.(model)),
        ]),
    );
    project.add(
        'compose.override.yaml',
        withLocalEnv(composeOverrideYaml(adapter), partList((part) => part.composeLocal?.(model))),
    );
    project.add('README.md', adapter.appReadme(appName));
    project.add('src/mongodb.ts', mongoTs(adapter, appName, model));
    project.add('src/http.ts', httpTs(adapter, auth, app));
    project.add('src/otel.ts', otelTs(adapter, appName));
    project.add('src/main.ts', mainTs(auth, app));
    if (auth !== null) {
        project.add(AUTH_FILE_PATH, authYaml(model));
        project.add('src/auth.ts', authTs(model));
    }
    if (app.flags) project.add(FLAG_CONFIG_PATH, flagConfigTs(model));
    if (app.uploads) project.add(FILE_ROUTES_PATH, filesTs(adapter, model));
    const contract = openapiJson(adapter, model, appName);
    project.add(OPENAPI_PATH, contract);
    project.add(OPENAPI_TS_PATH, openapiTs(contract));
    project.add('src/workers.ts', workersTs(adapter, app.flags && model.flags.source === 'url'));
    project.add('src/worker.ts', workerTs(adapter, app));
    project.add('src/readiness.ts', readinessTs());
    project.add('src/names.ts', adapter.namesTs(model));
    project.add('src/wiring.ts', wiringTs(adapter, model));
    project.add('src/events.ts', adapter.eventsTs(model));
    if (v05 !== undefined) {
        project.add(HOOKS_PATH, hooksTs(partLines((part) => part.install?.(model))));
        project.add(
            OPS_VERBS_PATH,
            opsVerbsTs(
                partList((part) => part.opsVerbs?.(model)),
                v06 === undefined ? null : partList((part) => part.opsTargets?.(model)),
            ),
        );
    }
    adapter.emitStoreBootstrap(project, model);
    const optional = new Set(
        [...DOORS_RUNTIME, ...DECIDE_RUNTIME, ...STORES_RUNTIME, ...READS_RUNTIME, ...V05_RUNTIME, ...V06_RUNTIME].map((
            [, path],
        ) => path),
    );
    for (const [name, path] of SHARED_RUNTIME) {
        if (!optional.has(path)) project.add(path, runtimeFile(name));
    }
    // A 0.4 runtime file lands only where the app imports it, so an app without 0.4 is the app it was.
    const runtime = new Map(
        [...SHARED_RUNTIME.filter(([, path]) => optional.has(path)), ...partList((part) => part.runtime?.(model))]
            .map(([name, path]) => [path, runtimeFile(name)]),
    );
    for (const path of reachable(project.files(), runtime)) project.add(path, runtime.get(path)!);
    project.add(
        'deno.json',
        denoJson(adapter, model.features.length > 0, project.files(), {
            tasks: Object.assign({}, ...activeParts().map((part) => part.denoTasks?.(model) ?? {})),
            packages: Object.assign({}, ...activeParts().map((part) => part.packages?.(model) ?? {})),
        }),
    );
}

/** What the 0.5 parts add to the bootstrap modules of an app that uses one. */
export interface V05Parts {
    routes: { imports: string[]; beforeReady: string[]; afterReady: string[] };
    boot: { imports: string[]; lines: string[] };
    health: { imports: string[]; status: string[] };
    dockerCopies: string[];
}

const v05Parts = (model: Model): V05Parts => {
    const routes = activeParts().map((part) => part.routes?.(model)).filter((r) => r !== undefined);
    const health = activeParts().map((part) => part.healthLines?.(model)).filter((h) => h !== undefined);
    return {
        routes: {
            imports: routes.flatMap((r) => r.imports),
            beforeReady: routes.flatMap((r) => r.beforeReady),
            afterReady: routes.flatMap((r) => r.afterReady),
        },
        boot: partLines((part: Part05) => part.bootLines?.(model)),
        health: { imports: health.flatMap((h) => h.imports), status: health.flatMap((h) => h.status) },
        dockerCopies: partList((part) => part.dockerCopies?.(model)),
    };
};

/** The module every isolate that serves HTTP imports first: the parts install their checks there. */
export const HOOKS_PATH = 'src/hooks.ts';

const hooksTs = (install: { imports: string[]; lines: string[] }): string =>
    [
        '// The checks of the 0.5 parts: every isolate that serves HTTP imports this module before its routes.',
        ...new Set(install.imports),
        '',
        ...install.lines,
        ...(install.lines.length > 0 ? [''] : []),
        'export {};',
        '',
    ].join('\n');

/** The verbs of `ops` the 0.5 parts add (1001 M16). */
export const OPS_VERBS_PATH = 'src/opsVerbs.ts';

const opsVerbsTs = (
    verbs: { name: string; usage: string; imports: string[]; run: string }[],
    targets: OpsTarget[] | null = null,
): string =>
    [
        '// The verbs of ops that the 0.5 parts add; each answers one JSON document, or null for the usage.',
        ...new Set([...verbs.flatMap((verb) => verb.imports), ...(targets ?? []).flatMap((target) => target.imports)]),
        '',
        '/** One answer of a verb: the exit code and the JSON document on stdout. */',
        'export type OpsAnswer = { code: number; body: unknown };',
        '',
        'export interface OpsVerb {',
        '    usage: string;',
        '    run: (rest: string[]) => Promise<OpsAnswer | null>;',
        '}',
        '',
        'export const OPS_VERBS: Record<string, OpsVerb> = {',
        ...verbs.map((verb) => `    ${q(verb.name)}: { usage: ${q(verb.usage)}, run: ${verb.run} },`),
        '};',
        '',
        ...(targets === null ? [] : [
            '/** R17-63: a target of `ops status|retry|skip` by its prefix, such as `webhook:<id>`. */',
            'export interface OpsTargetHandler {',
            '    /** The entries `ops status` adds under the prefix. */',
            '    status: () => Promise<unknown>;',
            '    retry: (id: string) => Promise<OpsAnswer>;',
            '    skip: (id: string, item: string) => Promise<OpsAnswer>;',
            '}',
            '',
            'export const OPS_TARGETS: Record<string, OpsTargetHandler> = {',
            ...targets.map((target) => `    ${q(target.prefix)}: ${target.handler},`),
            '};',
            '',
        ]),
    ].join('\n');

/** The lines of `.env.example` a part adds. */
const envLines = (entries: { name: string; value: string; comment?: string }[]): string =>
    entries.map((e) => (e.comment === undefined ? '' : `# ${e.comment}\n`) + `${e.name}=${e.value}\n`).join('');

/** Adds local values to both app roles of compose.override.yaml. */
const withLocalEnv = (override: string, entries: [string, string][]): string => {
    if (entries.length === 0) return override;
    const lines = entries.map(([name, value]) => `      ${name}: ${JSON.stringify(value)}`).join('\n') + '\n';
    return override.replace('      DEV_CONSOLE: "true"\n', '      DEV_CONSOLE: "true"\n' + lines)
        .replace(/(\n {2}worker:\n {4}environment:\n(?: {6}.*\n)*)/, (block) => block + lines);
};

/** What an app has beyond the 0.3 surface: the flags it reads, the files it takes, the contexts of its own. */
export interface AppParts {
    flags: boolean;
    uploads: boolean;
    /** The contexts of the generator's own (`src/system/`): boot, doors and gate hooks. */
    system?: boolean;
    /** The 0.5 parts; absent in an app without any. */
    v05?: V05Parts;
    /** The 0.6 parts; absent in an app without any. */
    v06?: V06Parts;
}

/** What the 0.6 parts add to the bootstrap modules of an app that uses one (imports relative to src/). */
export interface V06Parts {
    degraded: { imports: string[]; entries: string[] };
    readyChecks: { imports: string[]; lines: string[] };
    shutdown: { imports: string[]; lines: string[] };
    loops: { imports: string[]; starts: string[] };
}

const v06Parts = (model: Model): V06Parts => {
    const degraded = partList((part) => part.degraded?.(model) === undefined ? [] : [part.degraded(model)]);
    const loops = partList((part) => part.workerLoops?.(model) === undefined ? [] : [part.workerLoops(model)]);
    return {
        degraded: { imports: degraded.flatMap((d) => d.imports), entries: degraded.flatMap((d) => d.entries) },
        readyChecks: partLines((part) => part.readyChecks?.(model)),
        shutdown: partLines((part) => part.onShutdown?.(model)),
        loops: { imports: loops.flatMap((l) => l.imports), starts: loops.flatMap((l) => l.starts) },
    };
};

const IMPORTED = /(?:^|\n)\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

/** The specifiers a module imports, static and dynamic. */
const importsOf = (text: string): string[] =>
    [...text.matchAll(IMPORTED)].map((m) => m[1] ?? m[2]).concat(
        [...text.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)].map((m) => m[1]),
    );

const resolve = (from: string, specifier: string): string => {
    const parts = from.split('/').slice(0, -1);
    for (const part of specifier.split('/')) {
        if (part === '..') parts.pop();
        else if (part !== '.') parts.push(part);
    }
    return parts.join('/');
};

/** The optional runtime files some emitted module reaches, directly or through another optional file. */
const reachable = (files: Map<string, string>, optional: Map<string, string>): string[] => {
    const found = new Set<string>();
    const open = [...files].filter(([path]) => path.endsWith('.ts') && !optional.has(path));
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
        const [path, text] = next;
        for (const specifier of importsOf(text).filter((s) => s.startsWith('.'))) {
            const target = resolve(path, specifier);
            if (!optional.has(target) || found.has(target)) continue;
            found.add(target);
            open.push([target, optional.get(target)!]);
        }
    }
    return [...found].sort();
};

/** The packages a module of the app names by their bare name, beyond the ones every app has. */
const OPTIONAL_PACKAGES: Record<string, string> = {
    '@std/yaml': 'jsr:@std/yaml@^1.1.2',
    'hash-wasm': 'npm:hash-wasm@4.12.0',
    'libphonenumber-js': 'npm:libphonenumber-js@1.12.33',
    'postgres': 'npm:postgres@^3.4.9',
};

const packagesUsed = (files: Map<string, string>, more: Record<string, string> = {}): Record<string, string> => {
    const known = { ...OPTIONAL_PACKAGES, ...more };
    const used: Record<string, string> = {};
    for (const [path, text] of files) {
        if (!path.endsWith('.ts')) continue;
        for (const specifier of importsOf(text)) {
            const name = Object.keys(known).find((p) => specifier === p || specifier.startsWith(p + '/'));
            if (name !== undefined) used[name] = known[name];
        }
    }
    return used;
};

// ---- 0002 flags --------------------------------------------------------

export const FLAG_CONFIG_PATH = 'src/flags.ts';

/** The emitted `src/flags.ts`: the declared flags and where their values come from. */
export function flagConfigTs(model: Model): string {
    return `import type { FlagConfig } from './shared/flags.ts';

export const FLAGS: FlagConfig = {
    names: ${JSON.stringify(model.flags.names)},
    source: ${JSON.stringify(model.flags.source)},
};
`;
}

/** \`newPricing\` is read from FLAGS_NEW_PRICING. */
const flagEnvName = (name: string): string => 'FLAGS_' + name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

/** The variables both app roles read the flags from. */
export function flagEnvNames(model: Model): string[] {
    if (!hasFlags(model)) return [];
    return model.flags.source === 'url' ? ['FLAGS_URL'] : model.flags.names.map(flagEnvName);
}

// ---- 0004 token check --------------------------------------------------

export type AuthMode = 'key' | 'issuer' | 'issue';

/** The token mode of the app; null without an `auth.yaml`. */
export const authMode = (model: Model): AuthMode | null => hasAuth(model) ? model.auth.config!.mode : null;

/** The app reads its token config at boot from this file beside `src/` (R15-5). */
export const AUTH_FILE_PATH = 'auth.yaml';

/** The model's `auth.yaml` as written, so a deployment edits the same file. */
export function authYaml(model: Model): string {
    const path = model.auth.path;
    return path !== null ? Deno.readTextFileSync(path) : yaml(model.auth.raw ?? {});
}

/** What the gate needs of the model (0004): every actor and the actors that may act as another user. */
export function authTs(model: Model): string {
    return `import type { AuthModel } from './shared/gate.ts';

export const AUTH_MODEL: AuthModel = {
    actors: ${JSON.stringify(model.actors.map((actor) => actor.name))},
    actingAs: ${JSON.stringify(model.access.actingAs)},
};
`;
}

/** The variables of `auth.yaml` and of own sign-in that both app roles get from the environment. */
export function authEnvNames(model: Model): string[] {
    if (!hasAuth(model)) return [];
    const auth = model.auth.config!;
    const named = [auth.key, auth.issuer, auth.issue?.privateKey ?? null, auth.audience].map(envName);
    // PG_URL of the personal store comes with the store's own settings.
    const signIn = hasSignIn(model) ? ['APP_BASE_URL', 'SIGN_IN_DELIVERY_URL'] : [];
    return [...new Set([...named.filter((name): name is string => name !== null), ...signIn])];
}

/** One entry point for every role (1001 M16): `api` serves HTTP, `worker` runs the feeds, `all` both. */
export function mainTs(auth: AuthMode | null = null, app: AppParts = { flags: false, uploads: false }): string {
    const partImports = (app.flags ? "import { FLAGS } from './flags.ts';\n" : '') +
        (app.uploads ? "import { startFileSweep } from './shared/files.ts';\n" : '') +
        (app.flags ? "import { startFlags } from './shared/flags.ts';\n" : '');
    // Every role reads the flags: the api for its doors, the worker for its reactions (0002 flags).
    const partBoot = (app.flags ? "await atBoot('flags', () => startFlags(FLAGS));\n" : '') +
        (app.uploads
            ? "// R15-49: what a crash left pending goes before the first upload.\nif (appRole !== 'worker') await atBoot('files', startFileSweep);\n"
            : '');
    const authImports = auth === null ? '' : "import { AUTH_MODEL } from './auth.ts';\n";
    const gateImports = auth === null
        ? ''
        : `import { prepareAuth${auth === 'issue' ? ', trustedProxies' : ''} } from './shared/gate.ts';\n`;
    const signInImports = auth === 'issue' ? "import { prepareSignIn } from './shared/signIn.ts';\n" : '';
    const systemImport = app.system ? "import { bootSystem } from './system/boot.ts';\n" : '';
    const systemBoot = app.system ? "await atBoot('system', bootSystem);\n" : '';
    const v05Imports = (app.v05?.boot.imports ?? []).map((line) => line + '\n').join('');
    const v05Boot = (app.v05?.boot.lines ?? []).map((line) => line + '\n').join('');
    // 0.6: the loops of the worker role, the shutdown steps, the log fields of a span (R17-75, R17-86).
    const v06 = app.v06;
    const v06Imports = v06 === undefined ? '' : [
        ...new Set([
            "import { logFormatter } from './shared/telemetry.ts';",
            "import { followClock, startClockFollow } from './shared/clock.ts';",
            ...v06.loops.imports,
            ...v06.shutdown.imports,
        ]),
    ].map((line) => line + '\n').join('');
    const loops = v06 === undefined
        ? ''
        : '\n// The loops of the 0.6 parts run in role worker and all; told to stop, they start no new work (R11-12).\n' +
            `const loops: { stop(): Promise<unknown> }[] = appRole === 'api' ? [] : [${
                ['startClockFollow()', ...v06.loops.starts].join(', ')
            }];\n`;
    // The shared clock: a process takes the lead of the app clock another one stored (dev mode, advance-clock).
    const clockBoot = v06 === undefined ? '' : "await atBoot('app clock', async () => void await followClock());\n";
    const shutdownLines = (v06?.shutdown.lines ?? []).map((line) => '    ' + line + '\n').join('');
    const stopLoops = v06 === undefined ? '' : '        ...loops.map((loop) => loop.stop()),\n';
    const jsonFormatter = v06 === undefined ? 'jsonLogFormatter' : 'logFormatter(jsonLogFormatter)';
    const authBoot = auth === null
        ? ''
        : "\n// R15-5: a token config that is missing or broken ends the process before anything else (exit 78).\nif (appRole !== 'worker') await atBoot('auth', () => prepareAuth(AUTH_MODEL));\n";
    const signInBoot = auth === 'issue'
        ? "if (appRole !== 'worker') await atBoot('signInStore', prepareSignIn);\n// R15-71: a broken proxy list ends the process (exit 78).\nif (appRole !== 'worker') await atBoot('trustedProxies', () => void trustedProxies());\n"
        : '';
    return `import './otel.ts';
import {
    getLogger,
    jsonLogFormatter,
    parseLogLevel,
    prettyLogFormatter,
    setupLogger,
} from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import '@std/dotenv/load';
import process from 'node:process';
import { close as closeEventStore, connect } from './eventstore/store.ts';
${authImports}import { startHttpServer } from './http.ts';
import { ensureIndexes, initMongoDB, upgradeReadModels } from './mongodb.ts';
import { initQueryRouter } from './read/queryRouter.ts';
import { atBoot, probeStores, role } from './shared/boot.ts';
import { sleep } from './shared/failure.ts';
${partImports}${gateImports}${signInImports}import { clearHeartbeat, startHeartbeat } from './shared/heartbeat.ts';
import { STOP_DEADLINE_MS } from './shared/subscription.ts';
${systemImport}${v05Imports}${v06Imports}import { startWorker, stopWorker } from './wiring.ts';
import { httpWorkerCount, startHttpWorkers, stopHttpWorkers } from './workers.ts';
import { initCommandRouter } from './write/commandRouter.ts';

setupLogger({
    logLevel: parseLogLevel(process.env.LOG_LEVEL),
    formatter: process.env.LOG_FORMAT === 'pretty'
        ? prettyLogFormatter
        : ${jsonFormatter},
    useConsoleColors: process.env.LOG_FORMAT === 'pretty',
});

const appRole = role();
${authBoot}
// With HTTP workers the main isolate of an api only appends for them and reads at boot.
await atBoot('eventStore', () => connect(appRole === 'api' && httpWorkerCount() > 0 ? 1 : undefined));
await atBoot('readStore', initMongoDB);
// The beat of an earlier run must not vouch for this one while it waits for its stores.
if (appRole !== 'api') clearHeartbeat();
await probeStores();
await atBoot('readStore indexes', ensureIndexes);
${signInBoot}${partBoot}${v05Boot}${clockBoot}
// Routers must exist before the feeds start (policies and process managers send commands).
initCommandRouter();
initQueryRouter();
${systemBoot}
if (appRole !== 'api') {
    // Before the upgrade: a long one must not look like a dead worker.
    const heartbeat = startHeartbeat();
    await atBoot('readStore rows', upgradeReadModels);
    await startWorker(heartbeat);
}
${loops}
// With HTTP workers the main isolate keeps its loop for commits and, in role all, the feeds.
const workers = appRole === 'worker' ? [] : startHttpWorkers();
const server = appRole === 'worker' || workers.length > 0 ? null : startHttpServer();

let stopping = false;
const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    getLogger().info({ message: \`Received \${signal}, shutting down...\` });
${shutdownLines}    // Nothing new is accepted; a command that is stored still gets its answer, so the stores close last.
    await Promise.all([
        Promise.race([Promise.all([server?.shutdown(), stopHttpWorkers(workers)]), sleep(STOP_DEADLINE_MS)]),
        appRole === 'api' ? undefined : stopWorker(),
${stopLoops}    ]);
    await Promise.race([Promise.allSettled([closeEventStore(), getMongoConnectionManager('default').close()]), sleep(1_000)]);
    process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
`;
}

/** Starts the HTTP isolates beside the main one; one deno isolate runs JavaScript on one core. */
export function workersTs(adapter: NimbusEventSourcingDbAdapter, sharesFlags = false): string {
    const store = adapter.workerHooks();
    // 0.5: the main isolate answers what a process counts once (rate buckets, used challenges, the clock).
    const hooks = {
        imports: [
            ...store.imports,
            ...(v05On() ? ["import { serveWorker } from './shared/mainIsolate.ts';"] : []),
            ...(sharesFlags ? ["import { shareFlags } from './shared/flags.ts';"] : []),
        ],
        onWorker: [
            ...store.onWorker,
            ...(v05On() ? ['serveWorker(worker);'] : []),
            ...(sharesFlags ? ['shareFlags(worker);'] : []),
        ],
    };
    return `import { getLogger } from '@nimbus-cqrs/core';
import process from 'node:process';
${hooks.imports.map((line) => line + '\n').join('')}import { gatherListening } from './readiness.ts';

// HTTP_WORKERS isolates serve requests beside the main one. Default: one per core of the container's
// own share (APP_CPUS), at most 8 in all, never the host core count.
export const httpWorkerCount = (): number => {
    const raw = process.env.HTTP_WORKERS;
    if (raw !== undefined && raw !== '') {
        return Math.max(0, Number.parseInt(raw) || 0);
    }

    const cpus = Number.parseFloat(process.env.APP_CPUS ?? '') || 1;
    return Math.max(0, Math.min(Math.ceil(cpus), 8) - 1);
};

export const startHttpWorkers = (): Worker[] => {
    const count = httpWorkerCount();
    const workers = Array.from({ length: count }, (_, i) => {
        const worker = new Worker(new URL('./worker.ts', import.meta.url).href, {
            type: 'module',
            name: 'http-' + (i + 1),
        });
        worker.onerror = (event) => {
            event.preventDefault();
            getLogger().error({
                category: 'HttpWorkers',
                message: \`HTTP worker \${i + 1} failed: \${event.message}\`,
            });
            // Its isolate is gone; only a new process serves with all of them again.
            process.exit(1);
        };
${hooks.onWorker.map((line) => '        ' + line + '\n').join('')}
        return worker;
    });
    gatherListening(workers);

    return workers;
};

/** Resolves once every isolate has answered its running requests; none of them accepts a new one. */
export const stopHttpWorkers = (workers: Worker[]): Promise<unknown> =>
    Promise.all(workers.map((worker) =>
        new Promise<void>((resolve) => {
            worker.addEventListener('message', (event: MessageEvent) => {
                if (event.data?.stopped === true) resolve();
            });
            worker.postMessage({ stop: true });
        })
    ));
`;
}

/**
 * Readiness: every HTTP isolate listens, and every subscription has its start fixed (the worker does that), so
 * no command is taken before a feed that starts at the end knows where that end is.
 */
export function readinessTs(): string {
    return `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/core';
import { DERIVED_FIELDS, SUBSCRIPTION_IDS } from './names.ts';

const scope = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};

// The main isolate serves alone without workers, so it is ready as soon as it listens.
let listening = true;
let worker = false;
let started = SUBSCRIPTION_IDS.length === 0;
let upgraded = Object.keys(DERIVED_FIELDS).length === 0;

/** The worker has stored where every subscription starts. */
export const subscriptionsStarted = async (): Promise<boolean> => {
    if (started) return true;
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    const fixed = await db.collection<{ _id: string }>('subscriptions').countDocuments({ _id: { $in: [...SUBSCRIPTION_IDS] } });
    started = fixed === SUBSCRIPTION_IDS.length;
    return started;
};

/** The worker has given every row the fields this release sorts and searches by. */
export const rowsUpgraded = async (): Promise<boolean> => {
    if (upgraded) return true;
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    const marks = await db.collection<{ _id: string; definition?: string }>('derived_fields')
        .find({ _id: { $in: Object.keys(DERIVED_FIELDS) } }).toArray();
    upgraded = marks.filter((mark) => mark.definition === DERIVED_FIELDS[mark._id]).length ===
        Object.keys(DERIVED_FIELDS).length;
    return upgraded;
};

/** Ready for traffic: every isolate listens, the rows are upgraded, every subscription knows where it starts. */
export const isReady = async (): Promise<boolean> =>
    listening && await rowsUpgraded().catch(() => false) && await subscriptionsStarted().catch(() => false);

/** Ready to answer /health: every isolate listens. */
export const isListening = (): boolean => listening;

/** In an HTTP worker, before it listens: not ready until every HTTP isolate listens. */
export const awaitAllListening = (): void => {
    listening = false;
    worker = true;
    scope.addEventListener('message', (event: MessageEvent) => {
        if (event.data?.allListening === true) listening = true;
    });
};

export const reportListening = (): void => {
    if (worker) scope.postMessage({ listening: true });
};

/** In the main isolate: tells every worker once the last of them listens. */
export const gatherListening = (workers: Worker[]): void => {
    let count = 0;
    for (const each of workers) {
        each.addEventListener('message', (event: MessageEvent) => {
            if (event.data?.listening !== true || ++count < workers.length) return;
            for (const other of workers) other.postMessage({ allListening: true });
        });
    }
};
`;
}

/** One HTTP isolate: routers and stores, no subscriptions. */
export function workerTs(
    adapter: NimbusEventSourcingDbAdapter,
    app: AppParts = { flags: false, uploads: false },
): string {
    const systemImport = app.system ? "import { registerSystem } from './system/boot.ts';\n" : '';
    const systemLine = app.system ? 'registerSystem();\n' : '';
    const joinImport = v05On() ? "import { joinMain } from './shared/mainIsolate.ts';\n" : '';
    const joinLine = v05On() ? 'joinMain();\n' : '';
    const formatterImport = app.v06 === undefined ? '' : "import { logFormatter } from './shared/telemetry.ts';\n";
    const jsonFormatter = app.v06 === undefined ? 'jsonLogFormatter' : 'logFormatter(jsonLogFormatter)';
    return `import './otel.ts';
import {
    jsonLogFormatter,
    parseLogLevel,
    prettyLogFormatter,
    setupLogger,
} from '@nimbus-cqrs/core';
import process from 'node:process';
import { ${adapter.isolateStoreImports().join(', ')} } from './eventstore/store.ts';
import { startHttpServer } from './http.ts';
import { awaitAllListening } from './readiness.ts';
import { initMongoDB } from './mongodb.ts';
import { initQueryRouter } from './read/queryRouter.ts';
${
        adapter.isolateImports().map((line) => line + '\n').join('')
    }${systemImport}${joinImport}${formatterImport}import { initCommandRouter } from './write/commandRouter.ts';

setupLogger({
    logLevel: parseLogLevel(process.env.LOG_LEVEL),
    formatter: process.env.LOG_FORMAT === 'pretty'
        ? prettyLogFormatter
        : ${jsonFormatter},
    useConsoleColors: process.env.LOG_FORMAT === 'pretty',
});

${joinLine}initMongoDB();
initCommandRouter();
initQueryRouter();
${systemLine}${adapter.isolateStoreLines().join('\n')}

awaitAllListening();
const server = startHttpServer();

const scope = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};
scope.addEventListener('message', async (event: MessageEvent) => {
    if (event.data?.stop !== true) return;
    await server.shutdown();
    scope.postMessage({ stopped: true });
});
`;
}

export function otelTs(adapter: NimbusEventSourcingDbAdapter, appName: string): string {
    return `import process from 'node:process';
import { context as otelContext, metrics, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';

// Registers an SDK for the framework's built-in @opentelemetry/api spans and
// metrics (${adapter.otelFrameworks()}), which are no-ops without one.
// Imported first by main.ts and registered synchronously so framework
// module-scope meters bind to a live provider. Active only when
// OTEL_EXPORTER_OTLP_ENDPOINT is set (e.g. http://lgtm:4318).
export const EXPORT_INTERVAL_MS = 10_000;
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\\/$/, '');

if (endpoint) {
    try {
        const resource = resourceFromAttributes({
            'service.name': process.env.OTEL_SERVICE_NAME ?? '${appName}',
        });

        const contextManager = new AsyncLocalStorageContextManager();
        contextManager.enable();
        otelContext.setGlobalContextManager(contextManager);
        propagation.setGlobalPropagator(new W3CTraceContextPropagator());

        trace.setGlobalTracerProvider(
            new BasicTracerProvider({
                resource,
                spanProcessors: [
                    new BatchSpanProcessor(new OTLPTraceExporter({ url: endpoint + '/v1/traces' })),
                ],
            }),
        );

        metrics.setGlobalMeterProvider(
            new MeterProvider({
                resource,
                readers: [
                    new PeriodicExportingMetricReader({
                        exporter: new OTLPMetricExporter({ url: endpoint + '/v1/metrics' }),
                        exportIntervalMillis: EXPORT_INTERVAL_MS,
                    }),
                ],
            }),
        );

        console.log('OpenTelemetry SDK registered, exporting to ' + endpoint);
    } catch (error) {
        // Telemetry must never take the API down.
        console.error('OpenTelemetry setup failed (continuing without): ' + error);
    }
}
`;
}

export function httpTs(
    adapter: NimbusEventSourcingDbAdapter,
    auth: AuthMode | null = null,
    app: AppParts = { flags: false, uploads: false },
): string {
    const flagImports = app.flags
        ? "import { FLAGS } from './flags.ts';\nimport { flagsHealth, flagsReady, startFlags } from './shared/flags.ts';\n"
        : '';
    const fileImports = app.uploads ? "import httpFileRouter from './files.ts';\n" : '';
    const systemImport = app.system ? "import httpSystemRouter from './system/http.ts';\n" : '';
    const systemRoutes = app.system ? "app.route('/', httpSystemRouter);\n" : '';
    const flagsNotReady = app.flags ? "!flagsReady() ? starting(c, 'the flags are not read yet') : " : '';
    const flagsStatus = app.flags ? '\n            flags: flagsHealth(),' : '';
    const fileRoutes = app.uploads ? "app.route('/', httpFileRouter);\n" : '';
    const startFlagsLine = app.flags
        ? '\n    // Every HTTP isolate reads the flags its doors check; boot has checked the config already.\n    void startFlags(FLAGS).catch(() => {});\n'
        : '';
    const authImports = auth === null ? '' : "import { AUTH_MODEL } from './auth.ts';\n";
    const gateImports = auth === null ? '' : "import { authHealth, authReady, prepareAuth } from './shared/gate.ts';\n";
    const signInImports = auth === 'issue' ? "import { prepareSignIn, signInRouter } from './shared/signIn.ts';\n" : '';
    const notReady = auth === null
        ? ''
        : "!authReady() ? starting(c, 'the keys of the token check are not loaded yet') : ";
    const authStatus = auth === null ? '' : '\n            auth: authHealth(),';
    const signInRoutes = auth === 'issue'
        ? "\n// Own sign-in (0004 section 10): public, before the readiness gate of commands.\napp.route('/', signInRouter());\n"
        : '';
    const prepare = auth === null
        ? ''
        : '\n    // Every HTTP isolate loads its own keys; boot has checked the config already.\n    void prepareAuth(AUTH_MODEL).catch(() => {});\n' +
            (auth === 'issue' ? '    void prepareSignIn().catch(() => {});\n' : '');
    const v05 = app.v05;
    const lines = (list: string[]) => list.map((line) => line + '\n').join('');
    // 0.5: the parts install their checks first, and the framing headers have a module of their own (R16-13).
    const hooksImport = v05 === undefined ? '' : "import './hooks.ts';\n";
    const partImports = v05 === undefined
        ? ''
        : lines([...v05.routes.imports, ...v05.health.imports, "import { applyFraming } from './shared/framing.ts';"]);
    const framing = v05 === undefined
        ? `app.use(secureHeaders(devConsole ? { crossOriginResourcePolicy: 'cross-origin' } : {}));

// No answer is a page: it loads nothing and no page frames it; a stored file is also sandboxed (R15-78).
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";
app.use(async (c: Context, next: Next) => {
    await next();
    c.res.headers.set('Content-Security-Policy', c.req.path.startsWith('/files/') ? API_CSP + '; sandbox' : API_CSP);
});`
        : 'applyFraming(app, devConsole);';
    const partStatus = v05 === undefined ? '' : v05.health.status.map((line) => '\n            ' + line).join('');
    const earlyRoutes = v05 === undefined || v05.routes.beforeReady.length === 0
        ? ''
        : '\n// The doors of the 0.5 parts that need no ready worker.\n' + lines(v05.routes.beforeReady);
    const lateRoutes = v05 === undefined ? '' : lines(v05.routes.afterReady);
    // 0.6: the API version step of every door (R17-99), the degraded entries (R17-12) and readiness (R17-142).
    const v06 = app.v06;
    const v06Imports = v06 === undefined ? '' : lines([
        ...new Set([
            "import { apiVersionHeaders, apiVersionStep } from './shared/apiVersion.ts';",
            ...v06.degraded.imports,
            ...v06.readyChecks.imports,
        ]),
    ]);
    const degraded = v06 === undefined || v06.degraded.entries.length === 0
        ? 'report.degraded'
        : `[...report.degraded, ...(await Promise.all([${v06.degraded.entries.join(', ')}])).flat()]`;
    const ready = v06 === undefined || v06.readyChecks.lines.length === 0
        ? 'await isReady()'
        : `await isReady() && (await Promise.all([${
            v06.readyChecks.lines.map((check) => `(${check})()`).join(', ')
        }])).every(Boolean)`;
    const versionStep = v06 === undefined ? '' : `
// R17-99: the API version of every door; not /health*, /openapi.json (both above), /_dev/* or /.well-known/*.
app.use(async (c: Context, next: Next) => {
    if (/^\\/(_dev|\\.well-known)\\//.test(c.req.path)) return await next();
    apiVersionStep(c);
    await next();
    apiVersionHeaders(c);
});
`;
    return `${hooksImport}import { Exception, getLogger } from '@nimbus-cqrs/core';
import { CORRELATION_ID_KEY, getCorrelationId, handleError, logger } from '@nimbus-cqrs/hono';
import { getEnv } from '@nimbus-cqrs/core';
import { trace } from '@opentelemetry/api';
import { ulid } from '@std/ulid';
import { type Context, Hono, type Next } from 'hono';
import { cors } from 'hono/cors';
${
        v05 === undefined
            ? "import { secureHeaders } from 'hono/secure-headers';\n"
            : ''
    }${authImports}import httpDevRouter from './dev/http.ts';
import { probe as probeEventStore } from './eventstore/store.ts';
${fileImports}${flagImports}import { OPENAPI } from './openapi.ts';
import { PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './names.ts';
import { isListening, isReady, reportListening, rowsUpgraded, subscriptionsStarted } from './readiness.ts';
import httpQueryRouter from './read/http.ts';
import { probeReadStore } from './shared/boot.ts';
import { eventTooLarge, notFound } from './shared/errors.ts';
import { healthReport } from './shared/health.ts';
import { classify, describe } from './shared/failure.ts';
${gateImports}import { statuses } from './shared/registry.ts';
${signInImports}${systemImport}import httpCommandRouter from './write/http.ts';
${partImports}${v06Imports}
export const app = new Hono();

const CORRELATION_HEADERS = ['x-correlation-id', 'x-request-id', 'request-id'];

// The id is stored with every event and goes back in a header, so only 1 to 200 visible ASCII characters count as one.
app.use(async (c: Context, next: Next) => {
    const id = CORRELATION_HEADERS.map((name) => c.req.header(name) ?? '')
        .find((value) => /^[\\x21-\\x7e]{1,200}$/.test(value)) ?? ulid();
    c.set(CORRELATION_ID_KEY, id);
    c.header('x-correlation-id', id);
    await next();
});
app.use(logger({ enableTracing: true, tracerName: 'api' }));
// The framework names the whole URL; the values of a query stay out of the traces.
app.use(async (c: Context, next: Next) => {
    trace.getActiveSpan()?.setAttribute('http.target', c.req.path);
    await next();
});
// 1003: the console surface and the headers that let a page of another origin use the app; off unless asked for.
const devConsole = Deno.env.get('DEV_CONSOLE') === 'true';
if (devConsole) app.use(cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'] }));
${framing}

// Deno.serve has no read timeouts, so the body is read against two deadlines here (R15-78).
export const BODY_READ_TIMEOUT_MS = Number(Deno.env.get('BODY_READ_TIMEOUT_MS')) || 60_000;
export const BODY_IDLE_TIMEOUT_MS = Number(Deno.env.get('BODY_IDLE_TIMEOUT_MS')) || 10_000;

const requestTimeout = () =>
    new Exception('REQUEST_TIMEOUT', 'The request body did not arrive in time', { errorCode: 'REQUEST_TIMEOUT' }, 408);

const timed = (body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
    const reader = body.getReader();
    const end = Date.now() + BODY_READ_TIMEOUT_MS;
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                    () => reject(requestTimeout()),
                    Math.max(0, Math.min(BODY_IDLE_TIMEOUT_MS, end - Date.now())),
                );
            });
            try {
                const next = await Promise.race([reader.read(), late]);
                if (next.done) controller.close();
                else controller.enqueue(next.value);
            } catch (error) {
                reader.cancel().catch(() => {});
                controller.error(error);
            } finally {
                clearTimeout(timer);
            }
        },
        cancel: (reason) => reader.cancel(reason),
    });
};

app.use(async (c: Context, next: Next) => {
    const body = c.req.raw.body;
    if (body !== null) c.req.raw = new Request(c.req.raw, { body: timed(body), duplex: 'half' } as RequestInit);
    await next();
});

// A client that left before its request was read is no fault of the app.
const clientGone = (c: Context, error: unknown): boolean =>
    c.req.raw.signal.aborted || error instanceof Deno.errors.BadResource ||
    error instanceof Deno.errors.ConnectionReset || error instanceof Deno.errors.BrokenPipe ||
    error instanceof Deno.errors.UnexpectedEof || error instanceof Deno.errors.Http;

const starting = (c: Context, message: string) => {
    c.header('Retry-After', '1');
    return c.json({ error: 'SERVICE_UNAVAILABLE', message, details: { errorCode: 'STARTING' } }, 503);
};

// Readiness waits for every HTTP isolate: connections opened earlier would stay on the few that listen.
app.use('/health', async (c: Context, next: Next) =>
    isListening() ? await next() : starting(c, 'not every HTTP isolate listens yet'));

// A store that takes the connection but never answers must not hold /health past its caller's deadline.
export const HEALTH_READ_DEADLINE_MS = 2000;

const within = <T>(read: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('no answer within the health deadline')), HEALTH_READ_DEADLINE_MS);
    });
    return Promise.race([read(), deadline]).finally(() => clearTimeout(timer));
};

const answers = async (probe: () => Promise<void>): Promise<'OK' | 'ERROR'> => {
    try {
        await within(probe);
        return 'OK';
    } catch (error) {
        getLogger().debug({ category: 'HttpApi', message: 'a store gave no answer to /health', error: error as Error });
        return 'ERROR';
    }
};

// Host, port and the text of a driver are for the log, never for a caller.
const unavailable = (c: Context, error: unknown) => {
    getLogger().error({ category: 'HttpApi', message: \`a store gave no answer: \${describe(error)}\` });
    return c.json({
        error: 'SERVICE_UNAVAILABLE',
        message: 'A store gave no answer in time',
        details: { errorCode: 'STORE_UNAVAILABLE' },
    }, 503);
};

const UNREAD = {
    status: { subscriptions: 'ERROR', processes: 'ERROR', worker: 'ERROR' },
    haltedSubscriptions: [],
    haltedProcesses: [],
    degraded: [],
};

// Read from the stores, never from a process's memory: the worker runs the feeds, this role only reads.
const health = async (c: Context) => {
    const [eventStore, readStore, report] = await Promise.all([
        answers(probeEventStore),
        answers(probeReadStore),
        within(() => healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS)).catch(() => UNREAD),
    ]);

    return c.json({
        timestamp: new Date().toISOString(),
        correlationId: getCorrelationId(c),
        status: {
            httpApi: 'OK',
            eventStore,
            readStore,
            subscriptions: report.status.subscriptions,
            processes: report.status.processes,
            worker: report.status.worker,${authStatus}${flagsStatus}${partStatus}
            // The keys of the previous release, kept for one more.
            mongoDb: readStore,
            ${adapter.legacyEventStoreHealthKey()}: eventStore,
        },
        haltedSubscriptions: report.haltedSubscriptions,
        haltedProcesses: report.haltedProcesses,
        degraded: ${degraded},
    });
};

// Every event subscription with its state; a halted one names the event it stopped at.
const healthSubscriptions = async (c: Context) => {
    try {
        return c.json({ subscriptions: await within(() => statuses(SUBSCRIPTION_IDS)) });
    } catch (error) {
        return unavailable(c, error);
    }
};

app.get('/health', health);
app.get('/health/ready', async (c: Context) =>
    ${notReady}${flagsNotReady}${ready} ? c.json({ ready: true }) : starting(c, 'the app is not ready yet'));
app.get('/health/subscriptions', healthSubscriptions);

// The client contract of 1004, the same bytes as openapi.json; a door's shape is no secret (R15-52).
app.get('/openapi.json', (c: Context) =>
    c.body(OPENAPI, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' }));
${versionStep}${signInRoutes}${earlyRoutes}
// Rows without the fields of this release would miss in answers, and a command taken before the subscriptions know
// where they start would miss the policies that start at the end.
app.use(async (c: Context, next: Next) => {
    if (!await rowsUpgraded()) return starting(c, 'the worker has not upgraded the read models yet');
    if (c.req.method !== 'POST' || await subscriptionsStarted()) return await next();
    return starting(c, 'the worker has not started its subscriptions yet');
});

// Commands (POST) and queries (GET) share one /{context}/{action} space, so a
// client can't tell which backend is behind it.
${systemRoutes}app.route('/', httpCommandRouter);
app.route('/', httpQueryRouter);
${fileRoutes}${lateRoutes}
// Dev-only 1003 surface for an external domain console.
if (devConsole) app.route('/', httpDevRouter);

app.notFound((c) => handleError(notFound(), c));

// Every refusal names its errorCode (1003 envelope); the framework's own input check names only the kind.
app.onError((error, c) => {
    if (!(error instanceof Exception) && clientGone(c, error)) {
        getLogger().info({ category: 'HttpApi', message: \`the client went away before its request was read: \${describe(error)}\` });
        return new Response(null, { status: 499 });
    }
    if (error instanceof Exception && typeof error.details?.errorCode !== 'string') {
        error.details = { errorCode: error.name, ...error.details };
    }
    // A store that cannot answer in time fails the request as unavailable, never as a bare 500 (1002 section 10).
    if (!(error instanceof Exception) && classify(error) === 'transient') return unavailable(c, error);
    if (error instanceof Exception && typeof error.details?.retryAfter === 'number') {
        c.header('Retry-After', String(error.details.retryAfter));
    }
    if (error instanceof Exception) return handleError(error, c);
    // Only the answer of a command: in a reaction the same failure counts.
    if ((error as { eventTooLarge?: unknown }).eventTooLarge === true) return handleError(eventTooLarge(), c);
    getLogger().critical({ category: 'HttpApi', message: 'An unhandled error occurred', error });
    return c.json({
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Internal server error',
        details: { errorCode: 'INTERNAL_SERVER_ERROR' },
    }, 500);
});

export const startHttpServer = () => {
    const env = getEnv({ variables: ['HTTP_PORT'] });
    const port = Number.parseInt(env.HTTP_PORT);
${prepare}${startFlagsLine}
    // Every HTTP isolate listens on the same port; the kernel spreads connections over them.
    return Deno.serve({
        hostname: '0.0.0.0',
        port,
        reusePort: true,
        onListen: ({ port, hostname }) => {
            getLogger().info({
                category: 'HttpApi',
                message: \`Started HTTP API on http://\${hostname}:\${port}\`,
            });
            reportListening();
        },
    }, app.fetch);
};
`;
}

export function mongoTs(adapter: NimbusEventSourcingDbAdapter, appName: string, model: Model): string {
    const name = adapter.slugify(appName);
    const imports: string[] = [];
    const definitions: string[] = [];
    const upgrades: string[] = [];
    for (const context of model.boundedContexts) {
        for (const readModel of context.readModels) {
            const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
            imports.push(
                'import { ' + collConst + " } from './" +
                    adapter.readBase(context, readModel).slice('src/'.length) + '/projections/' +
                    camel(readModel.name) + ".collection.ts';",
            );
            definitions.push('    ' + collConst + ',');
            const spec = hiddenSpec(adapter, context, readModel);
            if (spec !== null) {
                const upgrade = 'upgrade' + studly(readModel.name) + 'Rows';
                imports.push(
                    'import { ' + upgrade + " } from './" +
                        adapter.readBase(context, readModel).slice('src/'.length) +
                        '/projections/' + camel(readModel.name) + ".hidden.ts';",
                );
                upgrades.push(upgrade);
            }
        }
    }
    for (const pm of adapter.processManagers) {
        definitions.push('    {');
        definitions.push('        name: ' + q('pm_' + pm.name.replaceAll('-', '_')) + ',');
        definitions.push('        indexes: [');
        definitions.push('            { key: { nextDue: 1 } },');
        definitions.push(
            // Halts are rare: /health reads the range beside null; named apart from the partial index of earlier releases.
            "            { key: { halted: 1 }, name: 'halted_any' },",
        );
        definitions.push(
            "            { key: { 'outbox.0': 1 }, partialFilterExpression: { 'outbox.0': { $exists: true } } },",
        );
        definitions.push('            { key: { parked: 1 }, partialFilterExpression: { parked: true } },');
        definitions.push('        ],');
        definitions.push('    },');
        // Parked events of a halted instance, taken in log order after the repair.
        definitions.push('    {');
        definitions.push('        name: ' + q('pm_' + pm.name.replaceAll('-', '_') + '_inbox') + ',');
        definitions.push('        indexes: [{ key: { instance: 1, position: 1 } }],');
        definitions.push('    },');
    }

    return `import {
    getMongoConnectionManager,
    MongoCollectionDefinition,
    setupMongoConnectionManager,
} from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/core';
import { ServerApiVersion } from 'mongodb';
import process from 'node:process';
${imports.join('\n')}${imports.length > 0 ? '\n' : ''}import { Misconfigured } from './shared/errors.ts';

/** A request waits this long for a server of the read store, then it is unavailable. */
export const READ_STORE_DEADLINE_MS = 5_000;

export const initMongoDB = () => {
    const uri = process.env.MONGO_URL;
    if (!uri) throw new Misconfigured('MONGO_URL must be set');
    // The login apart from the URL, so a password needs no URL encoding.
    const password = process.env.MONGO_PASSWORD;
    const login = password
        ? { auth: { username: process.env.MONGO_USER || 'app', password }, authSource: process.env.MONGO_AUTH_SOURCE || 'admin' }
        : {};

    setupMongoConnectionManager({
        name: 'default',
        uri,
        options: {
            appName: '${name}',
            // Never the driver's unbounded waits; it has no life time of a connection, its idle time stands in.
            maxPoolSize: 100,
            waitQueueTimeoutMS: 5_000,
            maxIdleTimeMS: 30_000,
            connectTimeoutMS: 10_000,
            socketTimeoutMS: 10_000,
            serverSelectionTimeoutMS: READ_STORE_DEADLINE_MS,
            serverApi: {
                version: ServerApiVersion.v1,
                strict: false,
                deprecationErrors: true,
            },
            ...login,
        },
    });
};

const COLLECTIONS: MongoCollectionDefinition[] = [
${definitions.join('\n')}${definitions.length > 0 ? '\n' : ''}];

/** Both roles make every declared index before they serve or write; no row is changed here. */
export const ensureIndexes = async () => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    for (const definition of COLLECTIONS) {
        if ((definition.indexes ?? []).length === 0) {
            continue;
        }
        // A conflict with an index already there is a configuration error at boot, never skipped.
        await db.collection(definition.name).createIndexes(definition.indexes!);
    }
};

/** The worker, before its projections write: the rows of an older release follow the definitions of this one. */
export const upgradeReadModels = async () => {
${
        upgrades.length === 0
            ? '    // No read model of this app holds derived fields.\n'
            : upgrades.map((upgrade) => '    await ' + upgrade + '();\n').join('')
    }};
`;
}

const NIMBUS_CORE = 'npm:@nimbus-cqrs/core@^3.0.0';

/** The MongoDB driver: a peer of @nimbus-cqrs/mongodb since 3.0.0, so the app pins the release with the fixes. */
const MONGODB_DRIVER = 'npm:mongodb@7.10.0';

export function denoJson(
    adapter: NimbusEventSourcingDbAdapter,
    hasTests: boolean,
    files: Map<string, string> = new Map(),
    parts: { tasks: Record<string, string>; packages: Record<string, string> } = { tasks: {}, packages: {} },
): string {
    const packages: Record<string, string> = {
        '@nimbus-cqrs/core': NIMBUS_CORE,
        '@nimbus-cqrs/hono': 'npm:@nimbus-cqrs/hono@^3.0.0',
        '@nimbus-cqrs/mongodb': 'npm:@nimbus-cqrs/mongodb@^3.0.0',
        '@opentelemetry/api': 'npm:@opentelemetry/api@^1.9.1',
        '@opentelemetry/context-async-hooks': 'npm:@opentelemetry/context-async-hooks@^2.1.0',
        '@opentelemetry/core': 'npm:@opentelemetry/core@^2.1.0',
        '@opentelemetry/exporter-metrics-otlp-http': 'npm:@opentelemetry/exporter-metrics-otlp-http@^0.205.0',
        '@opentelemetry/exporter-trace-otlp-http': 'npm:@opentelemetry/exporter-trace-otlp-http@^0.205.0',
        '@opentelemetry/resources': 'npm:@opentelemetry/resources@^2.1.0',
        '@opentelemetry/sdk-metrics': 'npm:@opentelemetry/sdk-metrics@^2.1.0',
        '@opentelemetry/sdk-trace-base': 'npm:@opentelemetry/sdk-trace-base@^2.1.0',
        ...(hasTests ? { '@std/assert': 'jsr:@std/assert@^1.0.6' } : {}),
        '@std/dotenv': 'jsr:@std/dotenv@^0.225.6',
        '@std/ulid': 'jsr:@std/ulid@^1.0.0',
        'hono': 'npm:hono@^4.13.7',
        'mongodb': MONGODB_DRIVER,
        'zod': 'npm:zod@^4.3.6',
        ...adapter.storePackages(),
        ...packagesUsed(files, parts.packages),
    };
    const imports = Object.keys(packages).sort().map((name) => '        ' + q2(name) + ': ' + q2(packages[name]));
    const testTask = (hasTests ? ',\n        "test": "deno test -A"' : '') +
        Object.entries(parts.tasks).map(([name, task]) => ',\n        ' + q2(name) + ': ' + q2(task)).join('');
    return `{
    "tasks": {
        "dev": "APP_ROLE=all deno run -A --watch src/main.ts",
        "start": "deno run -A src/main.ts",
        "ops": "deno run -A src/ops.ts"${testTask}
    },
    "unstable": ["net"],
    "lint": { "include": ["src/"] },
    "fmt": {
        "include": ["src/"],
        "useTabs": false,
        "lineWidth": 80,
        "indentWidth": 4,
        "semiColons": true,
        "singleQuote": true
    },
    "imports": {
${imports.join(',\n')}
    }
}
`;
}

export function envExample(adapter: NimbusEventSourcingDbAdapter): string {
    return `NODE_ENV=development
LOG_LEVEL=debug
LOG_FORMAT=pretty

# api (HTTP), worker (feeds and process managers) or all (both, for local debugging)
APP_ROLE=all
HTTP_PORT=3100
# The domain console surface of 1003 (/_dev/* and CORS); leave it out in production
DEV_CONSOLE=true

MONGO_DB=app
MONGO_URL=mongodb://readstore:27017
MONGO_USER=app
MONGO_PASSWORD=${LOCAL_MONGO_PASSWORD}

${adapter.eventStoreEnv(adapter.storeSecret().local).map(([name, value]) => name + '=' + value).join('\n')}

# OpenTelemetry: set the OTLP endpoint to export traces + metrics (off if unset)
# OTEL_EXPORTER_OTLP_ENDPOINT=http://lgtm:4318
# OTEL_SERVICE_NAME=app
`;
}

/** The base image by digest: a tag can be moved, so a build takes exactly the image that was tested (R15-75). */
export const DENO_IMAGE = 'denoland/deno:2.9.2@sha256:69a9f3033e3f381770452648b1cbf4ae96ea409f7ef24f30afeff3d380705f62';

/** Where the worker leaves its heartbeat for `ops status --alive`. */
export const HEARTBEAT_FILE = '/tmp/esdm-worker.alive';

/** The rights of every process of the image (R15-76): no subprocess, no FFI, writes only where the app keeps data. */
export const denoRights = (uploads: boolean): string[] => [
    '--allow-net',
    '--allow-env',
    // The MongoDB driver sends os.release() in its handshake; without it the server refuses the connection.
    '--allow-sys=osRelease',
    `--allow-read=/app,${HEARTBEAT_FILE}`,
    `--allow-write=${uploads ? '/app/files,' : ''}${HEARTBEAT_FILE}`,
];

/** Where `ops` verbs that take a file read and write it (decision S3); the shell of the wrapper expands it. */
export const OPS_FILES_DIR = '${OPS_FILES_DIR:-/app/ops-files}';

/** The rights of the `ops` wrapper: those of the image, plus the folder of ops files when a verb takes a file. */
export const opsRights = (uploads: boolean, opsFiles: boolean): string[] =>
    denoRights(uploads).map((right) =>
        opsFiles && (right.startsWith('--allow-read=') || right.startsWith('--allow-write='))
            ? `${right},${OPS_FILES_DIR}`
            : right
    );

export function dockerfile(auth = false, uploads = false, copies: string[] = [], opsFiles = false): string {
    const rights = denoRights(uploads);
    return `FROM ${DENO_IMAGE}

WORKDIR /app
# The packages of deno.lock and nothing else; without the file the build stops (see README).
COPY deno.json deno.lock ./
COPY src src
${auth ? 'COPY auth.yaml auth.yaml\n' : ''}${copies.map((file) => `COPY ${file} ${file}\n`).join('')}
RUN deno cache --frozen src/main.ts src/worker.ts src/ops.ts
# The repair CLI of 1001 M16: docker compose exec worker ops status
RUN printf '%s\\n' '#!/bin/sh' 'exec deno run ${
        opsRights(uploads, opsFiles).join(' ')
    } --quiet /app/src/ops.ts "$@"' > /usr/local/bin/ops \\
    && chmod +x /usr/local/bin/ops
${
        opsFiles
            ? '# The folder of ops files (OPS_FILES_DIR), such as the forget list of a backup.\nRUN mkdir -p /app/ops-files && chown deno:deno /app/ops-files\n'
            : ''
    }${
        uploads
            ? '# A new volume takes the owner of this folder, so the app can write its files.\nRUN mkdir -p /app/files && chown deno:deno /app/files\n'
            : ''
    }
USER deno
EXPOSE 3100
CMD [${['run', ...rights, 'src/main.ts'].map((arg) => JSON.stringify(arg)).join(', ')}]
`;
}

export function composeYaml(
    adapter: NimbusEventSourcingDbAdapter,
    appName: string,
    app: AppParts = { flags: false, uploads: false },
): string {
    const { name: secretName } = adapter.storeSecret();
    const secret = '${' + secretName + ':-}';
    // One tag for every service of the app: the worker runs the very image the api runs.
    const image = '${COMPOSE_PROJECT_NAME:-' + appName.toLowerCase().replace(/[^a-z0-9_.-]/g, '-') + '}-app';
    const migrate = adapter.migrateService(image);
    const secrets: [string, string][] = [...adapter.composeSecrets(), ['readstore', MONGO_PASSWORD]];
    const variables = secrets.map(([, variable]) => variable);
    const named = variables.length === 1
        ? variables[0]
        : variables.slice(0, -1).join(', ') + ' and ' + variables.at(-1);
    const appService = (role: 'api' | 'worker') => {
        const lines = [
            '  ' + role + ':',
            '    build: .',
            '    image: ' + image,
            '    restart: unless-stopped',
            // Every app container gets the same share, so the api cannot starve the worker on a busy host.
            '    # longer than the stop of the process takes while a store is silent\n    stop_grace_period: 15s',
            '    cpus: "2"',
            '    mem_limit: 1g',
            '    environment:',
            '      APP_ROLE: ' + role,
            '      NODE_ENV: production',
            '      LOG_LEVEL: info',
            '      LOG_FORMAT: pretty',
            ...(role === 'api' ? ['      HTTP_PORT: "3100"', '      APP_CPUS: "2"'] : []),
            '      MONGO_DB: app',
            '      MONGO_URL: "mongodb://readstore:27017"',
            '      MONGO_USER: app',
            '      MONGO_PASSWORD: ${' + MONGO_PASSWORD + ':-}',
            ...adapter.eventStoreEnv(secret).map(([name, value]) => '      ' + name + ': "' + value + '"'),
            '    # started is not ready: every role probes its stores at boot',
            '    depends_on:',
            '      eventstore:',
            '        condition: service_healthy',
            '      readstore:',
            '        condition: service_healthy',
            ...(migrate === '' ? [] : ['      migrate:', '        condition: service_completed_successfully']),
            '    healthcheck:',
            role === 'api'
                ? '      test: ["CMD", "deno", "eval", "const r = await fetch(\'http://127.0.0.1:3100/health\'); Deno.exit(r.status === 200 ? 0 : 1)"]'
                : '      # the heartbeat of the feeds; a halted feed still beats, a dead one does not\n' +
                    '      test: ["CMD", "ops", "status", "--alive"]',
            COMPOSE_HEALTH_CADENCE.trimEnd(),
            // R15-77: this machine only; a proxy with TLS publishes it.
            ...(role === 'api' ? ['    ports:', '      - "127.0.0.1:8080:3100"'] : []),
            // The local file store of 0012: the worker deletes files when it completes a forget (R15-33).
            ...(app.uploads ? ['    volumes:', '      - files-data:/app/files'] : []),
        ];
        return lines.join('\n') + '\n';
    };
    return `# Generated stack: eventstore (${adapter.eventStoreLabel()}), readstore (MongoDB read models),
# api (Hono HTTP: commands, queries, health) and worker (subscriptions, policies, process managers,
# outbound handlers), one image in two roles.
#
# To deploy: \`docker compose -f compose.yaml up -d\` with ${named} in the environment or in a file .env.
# It publishes the api only, on 127.0.0.1. The readstore takes the app's login (${MONGO_PASSWORD}).
services:
${
        adapter.eventStoreService(secret)
    }    # compose starts nothing without this variable; a plain \${NAME:?} would stop the local stack too
    secrets: [${adapter.eventStoreSecrets().join(', ')}]

  readstore:
    image: mongo:7
    restart: unless-stopped
    # R15-77: made once, when the volume is new; the ping of the healthcheck needs no login
    environment:
      MONGO_INITDB_ROOT_USERNAME: app
      MONGO_INITDB_ROOT_PASSWORD: "\${${MONGO_PASSWORD}:-}"
    volumes:
      - readstore-data:/data/db
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]
${COMPOSE_HEALTH_CADENCE}    secrets: [readstore]

${migrate === '' ? '' : migrate + '\n'}${appService('api')}
${appService('worker')}
volumes:
  ${adapter.eventStoreVolume()}:
  readstore-data:
${app.uploads ? '  files-data:\n' : ''}secrets:
${secrets.map(([name, variable]) => `  ${name}:\n    environment: ${variable}\n`).join('')}`;
}

export function composeOverrideYaml(adapter: NimbusEventSourcingDbAdapter): string {
    const { name, local } = adapter.storeSecret();
    const deployed = new Map(adapter.eventStoreEnv('${' + name + ':-}'));
    const settings = adapter.eventStoreEnv(local).filter(([key, value]) => deployed.get(key) !== value)
        .map(([key, value]) => `      ${key}: "${value}"\n`).join('') +
        `      ${MONGO_PASSWORD}: "${LOCAL_MONGO_PASSWORD}"\n`;
    return `# Local work only: \`docker compose up\` reads this file by itself, \`docker compose -f compose.yaml up\` does not.
# It has known secrets for both stores, opens both stores to this machine and switches the domain console
# surface of 1003 on (/_dev/* and CORS); never deploy it. \`!reset\` needs Docker Compose 2.24 or later.
services:
  eventstore:
    secrets: !reset []
${adapter.localEventStore(local)}
  readstore:
    secrets: !reset []
    environment:
      MONGO_INITDB_ROOT_PASSWORD: "${LOCAL_MONGO_PASSWORD}"
    ports:
      - "127.0.0.1:27018:27017"

${adapter.localMigrate()}  api:
    environment:
${settings}      DEV_CONSOLE: "true"

  worker:
    environment:
${settings}`;
}

/** The variable of the read store's password (R15-77), and its value on the local stack. */
export const MONGO_PASSWORD = 'MONGO_PASSWORD';
export const LOCAL_MONGO_PASSWORD = 'app';

// The token of the local stack's store: EventSourcingDB wants 32 characters once its data is kept.
export const ESDB_LOCAL_TOKEN = 'dev-insecure-token-do-not-use-in-production';

// Healthchecks probe every second while a service starts, every 30 s once it answers (Docker Engine 25 or later).
export const COMPOSE_HEALTH_CADENCE = `      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 120s
      start_interval: 1s
`;

export const q2 = (text: string): string => JSON.stringify(text);
