import type { CallPlan, HandlerPlan, RoutePlan, SystemPlan, WiringPlan } from '../../model/wiring.ts';
import { camel, snake } from '../../support/str.ts';
import { compilePm } from './pmEmitter.ts';
import { q } from './quote.ts';

/** Emission of external systems (proposal 0010) for the Nimbus targets. */

export const EXTERNAL_RUNTIME_PATH = 'src/external/runtime.ts';
export const EXTERNAL_CALLS_PATH = 'src/external/calls.ts';
export const EXTERNAL_ROUTES_PATH = 'src/external/routes.ts';

export const externalRuntimeSource = (): string =>
    Deno.readTextFileSync(new URL('./runtime/external.ts', import.meta.url));

const callFn = (capability: string) => camel(capability);

const CASTS: Record<string, string> = { integer: 'asInt', number: 'asNumber', string: 'asString', boolean: 'asBool' };

const bodyValue = (field: CallPlan['body'][number]): string => {
    const raw = field.from === null ? JSON.stringify(field.value) : compilePm(field.from, [], ['event', 'command']);
    const cast = CASTS[field.type];
    return field.from === null || cast === undefined ? raw : `${cast}(${raw})`;
};

const systemBlock = (system: SystemPlan): string[] => {
    const lines: string[] = [];
    for (const call of system.calls) {
        const path = call.path.replace(
            /\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
            '${encodeURIComponent(String(params[' + "'$1'" + "] ?? ''))}",
        );
        const values = call.body.map((f) => `            ${q(f.name)}: ${bodyValue(f)},`);
        const reads = (root: string) => values.some((v) => v.includes(`${root}[`)) || path.includes(`${root}[`);
        lines.push(
            '',
            `/** ${system.name} ${call.capability}: ${call.method} ${call.path}. */`,
            `export const ${
                callFn(call.capability)
            } = (input: { event?: Rec; command?: Rec; params?: Rec; key?: string }) => {`,
            ...['event', 'command', 'params'].filter(reads).map((root) => `    const ${root} = input.${root} ?? {};`),
            '    return send(',
            '        {',
            `            system: ${q(system.name)},`,
            `            capability: ${q(call.capability)},`,
            `            method: ${q(call.method)},`,
            `            url: baseUrl(${q(system.baseEnv)}, ${q(system.baseUrl)}) + \`${path}\`,`,
            `            auth: ${system.auth === null ? 'null' : JSON.stringify(system.auth)},`,
            `            times: ${call.times},`,
            `            backoffMs: ${call.backoffMs},`,
            '        },',
            '        {',
            ...values,
            '        },',
            '        input.key,',
            '    );',
            '};',
        );
    }
    for (const stub of system.stubs) {
        lines.push(
            '',
            `export const ${
                callFn(stub)
            } = (_input: { event?: Rec; command?: Rec; params?: Rec; key?: string }): Promise<number> => {`,
            `    throw new NotWired(${
                q(`${system.name}.${stub} is not wired: declare a call in external-systems/outbound/${system.name}.yaml`)
            });`,
            '};',
        );
    }
    return lines;
};

/** One typed function per outbound call, a throwing stub per unwired capability. */
export const externalCalls = (plan: WiringPlan): string => {
    const body = plan.systems.flatMap(systemBlock);
    const used = ['Rec'];
    if (plan.systems.some((s) => s.calls.length > 0)) used.push('baseUrl', 'send');
    for (const cast of Object.values(CASTS)) if (body.some((l) => l.includes(cast + '('))) used.push(cast);
    if (plan.systems.some((s) => s.stubs.length > 0)) used.push('NotWired');
    return [`import { ${used.sort().join(', ')} } from './runtime.ts';`, ...body].join('\n') + '\n';
};

/** The handler of one event-handler: its calls run after the event is stored. */
export const externalHandler = (
    handler: HandlerPlan,
    store: { imports: string[]; eventVar: string; eventType: string; toNimbus: string },
): string => {
    const fn = camel(handler.name) + 'Handler';
    const lines = [
        ...store.imports,
        "import { causationId } from '../../shared/reaction.ts';",
        `import { ${[...new Set(handler.calls.map((c) => callFn(c.capability)))].join(', ')} } from '../calls.ts';`,
        "import { Rec, runEffects } from '../runtime.ts';",
        '',
        `const EVENTS = ${JSON.stringify(handler.eventTypes)};`,
        `const SUBSCRIPTION = ${q('handler_' + snake(handler.name) + '_1')};`,
        '',
        '/** A failed call fails the event, under the failure rule of every subscription (1002 section 16). */',
        `export const ${fn} = async (${store.eventVar}: ${store.eventType}) => {`,
        `    const event = ${store.toNimbus}(${store.eventVar});`,
        '    if (!EVENTS.includes(event.type)) {',
        '        return;',
        '    }',
        '    const data = (event.data ?? {}) as Rec;',
        // The receiver sees the same key when the event is handled again, so a call takes effect once.
        `    await runEffects(${q(handler.name)}, [`,
        ...handler.calls.map((c, index) =>
            `        () => ${
                callFn(c.capability)
            }({ event: data, key: causationId(SUBSCRIPTION, event.id, ${index}) }),`
        ),
        '    ]);',
        '};',
    ];
    return lines.join('\n') + '\n';
};

const routeBlock = (route: RoutePlan, source: string): string[] => {
    const constName = snake(route.command.name).toUpperCase() + '_COMMAND_TYPE';
    const payload = [...route.payload].map(([k, v]) => `            ${q(k)}: ${compilePm(v, [], [], 'body')},`);
    return [
        '',
        `// ${route.system} ${route.capability}: one route, one command; the outside never writes an event.`,
        `httpWebhookRouter.post(${q(route.path)}, async (c) => {`,
        '    const raw = new Uint8Array(await c.req.arrayBuffer());',
        `    if (!(await signatureOk(${q(route.token.kind)}, ${q(route.token.env)}, c.req.header(${
            q(route.token.header)
        }), raw))) {`,
        '        return c.json(',
        "            { error: 'UNAUTHORIZED', message: 'bad or missing token', details: { errorCode: 'UNAUTHORIZED' } },",
        '            401,',
        '        );',
        '    }',
        '    let body: Rec;',
        '    try {',
        '        body = JSON.parse(new TextDecoder().decode(raw) || "{}");',
        '    } catch {',
        "        throw new InvalidInputException('the body must be a JSON object');",
        '    }',
        "    if (body === null || typeof body !== 'object' || Array.isArray(body)) {",
        "        throw new InvalidInputException('the body must be a JSON object');",
        '    }',
        ...(route.idempotent
            ? [
                `    const key = await fingerprint(${q(route.path)}, raw);`,
                '    const earlier = await seen(key);',
                '    if (earlier !== null) {',
                `        return c.json(earlier, ${route.status});`,
                '    }',
            ]
            : []),
        "    const result = await getRouter('commandRouter').route(createCommand({",
        `        type: ${constName},`,
        `        source: ${q(source)},`,
        '        correlationid: getCorrelationId(c),',
        '        data: {',
        ...payload,
        '        },',
        '    }));',
        '    const answer = (result ?? {}) as Rec;',
        ...(route.idempotent ? ['    await remember(key, answer);'] : []),
        '',
        `    return c.json(answer, ${route.status});`,
        '});',
    ];
};

/** The inbound routes: token first, then the payload mapping, then exactly one command. */
export const externalRoutes = (plan: WiringPlan, source: string): string => {
    const imports = new Map<string, Set<string>>();
    for (const route of plan.routes) {
        const path = '../write/' + route.aggregate.boundedContext + '/' + route.aggregate.name + '/core/commands/' +
            camel(route.command.name) + '.command.ts';
        imports.set(
            path,
            new Set([...(imports.get(path) ?? []), snake(route.command.name).toUpperCase() + '_COMMAND_TYPE']),
        );
    }
    const idempotent = plan.routes.some((r) => r.idempotent);
    const runtime = ['Rec', 'signatureOk', ...(idempotent ? ['fingerprint'] : [])].sort();
    const lines = [
        "import { createCommand, getRouter, InvalidInputException } from '@nimbus-cqrs/core';",
        "import { getCorrelationId } from '@nimbus-cqrs/hono';",
        ...(idempotent
            ? [
                "import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';",
                "import { getEnv } from '@nimbus-cqrs/utils';",
            ]
            : []),
        "import { Hono } from 'hono';",
        `import { ${runtime.join(', ')} } from './runtime.ts';`,
        ...[...imports].map(([path, names]) => `import { ${[...names].join(', ')} } from '${path}';`),
        '',
        'const httpWebhookRouter = new Hono();',
    ];
    if (idempotent) {
        lines.push(
            '',
            '// A repeated identical call answers from here, without a second command.',
            'const calls = async (name: string) => {',
            "    const env = getEnv({ variables: ['MONGO_DB'] });",
            '    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);',
            '',
            '    return db.collection<{ _id: string; answer: Rec }>(name);',
            '};',
            '',
            '/** The answer to an identical earlier call; calls of the previous release are still found under their old name. */',
            'const seen = async (key: string): Promise<Rec | null> =>',
            "    (await (await calls('inbound_calls')).findOne({ _id: key }))?.answer ??",
            "        (await (await calls('webhook_calls')).findOne({ _id: key }))?.answer ?? null;",
            '',
            'const remember = async (key: string, answer: Rec): Promise<void> => {',
            "    await (await calls('inbound_calls')).updateOne({ _id: key }, { $setOnInsert: { answer } }, { upsert: true });",
            '};',
        );
    }
    for (const route of plan.routes) lines.push(...routeBlock(route, source));
    lines.push('', 'export default httpWebhookRouter;');
    return lines.join('\n') + '\n';
};

/** Adds the wiring's env var names to the api service, with values from the environment. */
/** Adds the wiring's settings to both app roles: the api checks inbound tokens, the worker makes the calls. */
export const composeWithEnv = (compose: string, envNames: string[]): string => {
    if (envNames.length === 0) return compose;
    let lines = compose.split('\n');
    for (const service of ['  api:', '  worker:']) {
        const start = lines.findIndex((l) => l === service);
        const environment = lines.findIndex((l, i) => i > start && l === '    environment:');
        if (start < 0 || environment < 0) continue;
        let end = environment + 1;
        while (end < lines.length && lines[end].startsWith('      ')) end++;
        const added = envNames.map((name) => `      ${name}: "\${${name}:-}"`);
        lines = [...lines.slice(0, end), ...added, ...lines.slice(end)];
    }
    return lines.join('\n');
};
