import type { CallPlan, HandlerPlan, RoutePlan, SystemPlan, WiringPlan } from '../../model/wiring.ts';
import { camel, snake } from '../../support/str.ts';
import { commonScope, scopeOf } from '../../feel/feel.ts';
import type { Model } from '../../model/types.ts';
import { compileFeel, compilePredicate, feelImport, mappedField, type Scope } from './feelTs.ts';
import { q } from './quote.ts';
import { hooked, v05On, v06On } from './parts.ts';
import { flagsLiteral, reactionWhen, whenPredicate } from './systemEmitter.ts';

/** Emission of external systems (proposal 0010) for the Nimbus targets. */

export const EXTERNAL_RUNTIME_PATH = 'src/external/runtime.ts';
export const EXTERNAL_CALLS_PATH = 'src/external/calls.ts';
export const EXTERNAL_ROUTES_PATH = 'src/external/routes.ts';

export const externalRuntimeSource = (): string =>
    hooked(Deno.readTextFileSync(new URL('./runtime/external.ts', import.meta.url)), v05On(), v06On());

/** The function of a call: the name of its capability, with the system in front when two systems share it. */
const callFn = (plan: WiringPlan, system: string, capability: string): string =>
    camel(
        plan.systems.some((s) =>
                s.name !== system && [...s.calls.map((c) => c.capability), ...s.stubs].includes(capability)
            )
            ? system + '-' + capability
            : capability,
    );

const CASTS: Record<string, string> = { integer: 'asInt', number: 'asNumber', string: 'asString', boolean: 'asBool' };

/** A text for a comment: one line, and it never ends the comment it sits in. */
export const commentText = (text: string): string =>
    [...text].map((char) => {
        const code = char.charCodeAt(0);
        return code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029 ? ' ' : char;
    }).join('').replace(/ {2,}/g, ' ').replaceAll('*/', '* /');

/** A literal part of a template literal: no backslash, backtick or substitution of its own. */
const templateText = (text: string): string => text.replace(/[\\`]|\$\{/g, (m) => '\\' + m);

// 0.6: `mail` holds the rendered mail of 0014 and 0020, `feed` the host feed values of 0020 (R17-1).
const CALL_ROOTS: Scope = (name) => ['event', 'command', 'mail', 'feed'].includes(name) ? name : undefined;
const ROOTS_06 = ['mail', 'feed'];

const bodyValue = (field: CallPlan['body'][number]): string => {
    const raw = field.from === null ? JSON.stringify(field.value) : compileFeel(field.from, CALL_ROOTS);
    const cast = Object.hasOwn(CASTS, field.type) ? CASTS[field.type] : undefined;
    return field.from === null || cast === undefined ? raw : `${cast}(${raw})`;
};

const systemBlock = (plan: WiringPlan, system: SystemPlan): string[] => {
    const lines: string[] = [];
    for (const call of system.calls) {
        const path = call.path.split(/(\{[A-Za-z_][A-Za-z0-9_]*\})/).map((part, i) =>
            i % 2 === 0 ? templateText(part) : '${segment(' + q(part.slice(1, -1)) + ', ' +
                bodyValue(call.params.find((p) => p.name === part.slice(1, -1))!) + ')}'
        ).join('');
        const values = call.body.map((f) => `            ${q(f.name)}: ${bodyValue(f)},`);
        const reads = (root: string) =>
            [...values, path].some((v) => new RegExp(`\\b${root}\\b`).test(v.replace(/'[^']*'/g, '')));
        const more = ROOTS_06.filter(reads).map((root) => ` ${root}?: Rec;`).join('');
        lines.push(
            '',
            `/** ${commentText(`${system.name} ${call.capability}: ${call.method} ${call.path}`)}. */`,
            `export const ${
                callFn(plan, system.name, call.capability)
            } = (input: { event?: Rec; command?: Rec;${more} key?: string }) => {`,
            ...['event', 'command', ...ROOTS_06].filter(reads).map((root) =>
                `    const ${root} = input.${root} ?? {};`
            ),
            '    return send(',
            '        {',
            `            system: ${q(system.name)},`,
            `            capability: ${q(call.capability)},`,
            `            method: ${q(call.method)},`,
            `            path: ${q(call.path)},`,
            `            url: baseUrl(${q(system.baseEnv)}, ${q(system.baseUrl)}) + \`${path}\`,`,
            `            baseEnv: ${q(system.baseEnv)},`,
            `            auth: ${system.auth === null ? 'null' : JSON.stringify(system.auth)},`,
            `            times: ${call.times},`,
            `            backoffMs: ${call.backoffMs},`,
            `            logResponse: ${call.logResponse},`,
            '        },',
            ...(['GET', 'HEAD'].includes(call.method) ? ['        null,'] : ['        {', ...values, '        },']),
            '        input.key,',
            '    );',
            '};',
        );
    }
    for (const stub of system.stubs) {
        lines.push(
            '',
            `export const ${
                callFn(plan, system.name, stub)
            } = (_input: { event?: Rec; command?: Rec; key?: string }): Promise<number> => {`,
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
    const body = plan.systems.flatMap((system) => systemBlock(plan, system));
    const used = ['Rec'];
    if (plan.systems.some((s) => s.calls.length > 0)) used.push('baseUrl', 'send');
    if (body.some((l) => l.includes('segment('))) used.push('segment');
    for (const cast of Object.values(CASTS)) if (body.some((l) => l.includes(cast + '('))) used.push(cast);
    if (plan.systems.some((s) => s.stubs.length > 0)) used.push('NotWired');
    return [
        ...feelImport(body.join('\n'), '../shared/feel.ts'),
        `import { ${used.sort().join(', ')} } from './runtime.ts';`,
        ...body,
    ].join('\n') + '\n';
};

/** The handler of one event-handler: its calls run after the event is stored. */
export const externalHandler = (
    plan: WiringPlan,
    handler: HandlerPlan,
    store: { imports: string[]; eventVar: string; eventType: string; toNimbus: string },
    model: Model | null = null,
): string => {
    const fn = camel(handler.name) + 'Handler';
    const gate = handlerGate(model, handler.name);
    const lines = [
        ...store.imports,
        ...(gate === null ? [] : [
            "import { flagsReady, flagValues } from '../../shared/flags.ts';",
            "import { reactionGate } from '../../shared/writePath.ts';",
        ]),
        "import { causationId } from '../../shared/reaction.ts';",
        `import { ${
            [...new Set(handler.calls.map((c) => callFn(plan, c.system, c.capability)))].join(', ')
        } } from '../calls.ts';`,
        `import { Rec, runEffects${handler.constraints.length > 0 ? ', skipped' : ''} } from '../runtime.ts';`,
        '',
        ...(handler.constraints.length === 0 ? [] : [
            'const CONSTRAINTS: { name: string; holds: (data: Rec) => boolean }[] = [',
            ...handler.constraints.map((c) =>
                `    { name: ${q(c.name)}, holds: (data) => ${
                    compilePredicate(c.node, (name) => `data[${q(name)}]`)
                } },`
            ),
            '];',
        ]),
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
        // 0002 flags: a false `when` skips the event for good, logged, never a failure.
        ...(gate === null ? [] : [
            `    if (!(await reactionGate(${q(handler.name)}, event.id, ${flagsLiteral}, (flags) => ${gate}))) {`,
            '        return;',
            '    }',
        ]),
        ...(handler.constraints.length === 0 ? [] : [
            '    const broken = CONSTRAINTS.find(({ holds }) => !holds(data));',
            '    if (broken !== undefined) {',
            `        return skipped(${q(handler.name)}, event.id, broken.name);`,
            '    }',
        ]),
        // The receiver sees the same key when the event is handled again, so a call takes effect once.
        `    await runEffects(${q(handler.name)}, [`,
        ...handler.calls.map((c, index) =>
            `        () => ${
                callFn(plan, c.system, c.capability)
            }({ event: data, key: causationId(SUBSCRIPTION, event.id, ${index}) }),`
        ),
        '    ]);',
        '};',
    ];
    lines.unshift(...feelImport(lines.join('\n'), '../../shared/feel.ts'));
    return lines.join('\n') + '\n';
};

/** The 0002 `when` of an event handler as a predicate over `flags` and `data` (the event's data), or null. */
const handlerGate = (model: Model | null, name: string): string | null => {
    const handler = model?.eventHandlers.find((h) => h.name === name);
    if (model == null || handler === undefined || !reactionWhen(handler.when)) return null;
    const scopes = handler.handles.flatMap((ref) => model.event(ref) ?? []).map((e) => scopeOf(e.data));
    return whenPredicate(model, handler.when, {
        event: { type: { is: 'object', of: commonScope(scopes) }, ts: 'data' },
    });
};

const routeBlock = (route: RoutePlan, source: string): string[] => {
    const constName = snake(route.command.name).toUpperCase() + '_COMMAND_TYPE';
    const payload = [...route.payload].map(([k, v]) =>
        '            ' + mappedField(
            k,
            compileFeel(v, (name) => `body[${q(name)}]`),
            route.command.data.field(k),
        ) + ','
    );
    return [
        '',
        `// ${
            commentText(`${route.system} ${route.capability}`)
        }: one route, one command; the outside never writes an event.`,
        `httpWebhookRouter.post(${q(route.path)}, async (c) => {`,
        '    const raw = await rawBody(c);',
        `    if (!(await signatureOk(${q(route.token.kind)}, ${q(route.token.env)}, c.req.header(${
            q(route.token.header)
        }), raw))) {`,
        '        return c.json(',
        "            { error: 'UNAUTHORIZED', message: 'bad or missing token', details: { errorCode: 'UNAUTHORIZED' } },",
        '            401,',
        '        );',
        '    }',
        // R16-10: an inbound route takes its limit after its token, as the door `inbound/<route>`.
        ...(v05On() ? [`    await namedDoor(c, ${q('inbound/' + route.name)});`] : []),
        '    const body = parseBody(raw);',
        "    if (body === null || typeof body !== 'object' || Array.isArray(body)) {",
        "        throw new InvalidInputException('the body must be a JSON object', { errorCode: 'INVALID_INPUT' });",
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
        '        ...DOOR,',
        // 0004 section 9: the route calls its command as the system actor of the wiring, named by the route.
        ...(route.actor !== null
            ? [`        caller: { ...ANONYMOUS, actors: [${q(route.actor)}], system: ${q(route.name)} },`]
            : []),
        ...(route.idempotent ? ['        causationid: inboundCausation(key),'] : []),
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
    const runtime = ['Rec', 'signatureOk', ...(idempotent ? ['fingerprint', 'inboundCausation'] : [])].sort();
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
        ...(plan.routes.some((r) => r.actor !== null) ? ["import { ANONYMOUS } from '../shared/caller.ts';"] : []),
        "import { DOOR } from '../shared/door.ts';",
        ...(v05On() ? ["import { namedDoor } from '../shared/doorChecks.ts';"] : []),
        "import { parseBody, rawBody } from '../write/body.ts';",
        `import { ${runtime.join(', ')} } from './runtime.ts';`,
        ...[...imports].map(([path, names]) => `import { ${[...names].join(', ')} } from '${path}';`),
        '',
        'const httpWebhookRouter = new Hono();',
    ];
    if (idempotent) {
        lines.push(
            '',
            '// The fast way for a repeated identical call; without it the event store still knows the command.',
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
    lines.unshift(...feelImport(lines.join('\n'), '../shared/feel.ts'));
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
