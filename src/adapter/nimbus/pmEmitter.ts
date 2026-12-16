import type { FeelNode } from '../../feel/parser.ts';
import type { EmitValue, PmPlan } from '../../model/pmPlan.ts';
import { type FeelType, scopeOf } from '../../feel/feel.ts';
import type { Command, Model } from '../../model/types.ts';
import { camel, snake } from '../../support/str.ts';
import { compileFeel, compilePredicate, FEEL_PATH, feelImport, mappedField, PROCESS_SCOPE } from './feelTs.ts';
import { relImport } from './queryEmitter.ts';
import { hooked, v05On, v06On } from './parts.ts';
import { q } from './quote.ts';
import { flagsImport, flagsLiteral, whenPredicate, WRITE_PATH } from './systemEmitter.ts';

/** Emission of process managers (proposal 0006) for the Nimbus targets. */

export const PM_CORE_PATH = 'src/process/core.ts';
export const PM_ENGINE_PATH = 'src/process/engine.ts';
/** One exact edit of a runtime file; an edit that no longer fits fails the generator, never the app. */
const patched = (text: string, from: string, to: string): string => {
    if (text.split(from).length !== 2) throw new Error(`the process engine has not exactly one "${from}"`);
    return text.replace(from, to);
};

/** A model where some process manager has a 0002 flags `when`; only then the core and engine learn of it. */
export const pmWhens = (model: Model): boolean => model.processManagers.some((pm) => (pm.when ?? '') !== '');

const CORE_WHEN: [string, string][] = [
    [
        '    readonly reactions: Reaction[];\n};',
        '    readonly reactions: Reaction[];\n' +
        '    /** 0002 flags `when`: false skips the reaction to the event; the engine waits for the flags first. */\n' +
        '    readonly when?: { readonly holds: (state: Rec, trigger: string) => boolean; readonly ready: () => Promise<void> };\n};',
    ],
    [
        '        if (reaction.condition !== null && reaction.condition(state, event) !== true) {',
        '        const skipped = def.when !== undefined && !def.when.holds(state, trigger);\n' +
        '        if (skipped || reaction.condition !== null && reaction.condition(state, event) !== true) {',
    ],
];

const ENGINE_WHEN: [string, string][] = [
    [
        '            doc = await load(def, instance);\n',
        '            await def.when?.ready();\n            doc = await load(def, instance);\n',
    ],
    [
        '            step = onTimer(def, current, name, timer.armingId);\n',
        '            await def.when?.ready();\n            step = onTimer(def, current, name, timer.armingId);\n',
    ],
];

// The core sits in src/process/ of the app, the reaction module it imports in src/shared/.
export const pmCoreSource = (whens = false): string =>
    (whens ? CORE_WHEN : []).reduce(
        (text, [from, to]) => patched(text, from, to),
        Deno.readTextFileSync(new URL('./runtime/processManager.ts', import.meta.url))
            .replace("from './reaction.ts'", "from '../shared/reaction.ts'")
            .replace("from './values.ts'", "from '../shared/values.ts'"),
    );

/**
 * The store-neutral engine (1001 M11), copied verbatim. In an app that knows callers (0004) the commands of a step
 * carry the process manager's name and the caller of their trigger (R15-9).
 */
export const pmEngine = (callers = false, whens = false): string => {
    const engine = (whens ? ENGINE_WHEN : []).reduce(
        (text, [from, to]) => patched(text, from, to),
        hooked(Deno.readTextFileSync(new URL('./runtime/processEngine.ts', import.meta.url)), v05On(), v06On()),
    );
    if (!callers) return engine;
    return [
        [
            "import { OTHER_STORE } from '../shared/errors.ts';",
            "import { called, carried } from '../shared/access.ts';\nimport { OTHER_STORE } from '../shared/errors.ts';",
        ],
        ['step = onEvent(def, doc, event);', 'step = called(onEvent(def, doc, event), def.name, event);'],
        [
            'step = onTimer(def, current, name, timer.armingId);',
            'step = called(onTimer(def, current, name, timer.armingId), def.name, null);',
        ],
        ['            data: outgoing.data,\n', '            data: outgoing.data,\n            ...carried(outgoing),\n'],
    ].reduce((text, [from, to]) => patched(text, from, to), engine);
};

const value = (node: FeelNode): string => compileFeel(node, PROCESS_SCOPE);
const predicate = (node: FeelNode): string => compilePredicate(node, PROCESS_SCOPE);

const record = (fields: Map<string, FeelNode>): string =>
    '{ ' + [...fields].map(([k, v]) => `${q(k)}: ${value(v)}`).join(', ') + ' }';

const payload = (command: Command, fields: Map<string, FeelNode>): string =>
    '{ ' + [...fields].map(([k, v]) => mappedField(k, value(v), command.data.field(k))).join(', ') + ' }';

const emitValue = (command: Command, v: EmitValue): string =>
    v.kind === 'null'
        ? 'null'
        : v.kind === 'map'
        ? payload(command, v.fields)
        : `(${predicate(v.condition)} ? ${emitValue(command, v.then)} : ${emitValue(command, v.else)})`;

/** 0002 flags: the `when` of the process manager over `flags` and its `state`, or none. */
export type PmWhen = { model: Model; when: string; state: FeelType } | null;

/** The gate the definition of a process manager of the model needs; the adapter passes it to `pmDefinition`. */
export const pmWhen = (model: Model, name: string): PmWhen => {
    const pm = model.processManagers.find((p) => p.name === name);
    return pm === undefined || pm.when === null || pm.when === ''
        ? null
        : { model, when: pm.when, state: { is: 'object', of: scopeOf(pm.state) } };
};

const whenLines = (plan: PmPlan, gate: PmWhen): string[] => {
    if (gate === null) return [];
    const holds = whenPredicate(gate.model, gate.when, { state: { type: gate.state, ts: 'state' } });
    return [
        '    when: {',
        `        holds: (${/\bstate\b/.test(holds) ? 'state' : '_state'}, trigger) => gateNow(${
            q(plan.name)
        }, trigger, FLAGS, (flags) => ${holds}),`,
        '        ready: () => flagsRead(FLAGS),',
        '    },',
    ];
};

/** The definition module of one process manager: its rules compiled, nothing else. */
export const pmDefinition = (plan: PmPlan, file: string, gate: PmWhen = null): string => {
    const imports = new Map<string, string[]>();
    const reactions = plan.reactions.map((r) => {
        const emits = r.emits.map((e) => {
            const constName = snake(e.command.name).toUpperCase() + '_COMMAND_TYPE';
            const path = relImport(
                file,
                'src/write/' + e.aggregate.boundedContext + '/' + e.aggregate.name + '/core/commands/' +
                    camel(e.command.name) + '.command.ts',
            );
            imports.set(path, [...new Set([...(imports.get(path) ?? []), constName])]);
            const identity = !e.aggregate.free && e.command.data.has(e.aggregate.identityField)
                ? q(e.aggregate.identityField)
                : 'null';
            return `{ command: ${q(e.command.name)}, type: ${constName}, identity: ${identity} }`;
        });
        // A rule that does not read the state or the event names that parameter unused.
        const rule = (body: string) =>
            `(${/\bstate\b/.test(body) ? 'state' : '_state'}, ${
                /\bevent\b/.test(body) ? 'event' : '_event'
            }) => ${body}`;
        return [
            '        {',
            `            event: ${r.eventType === null ? 'null' : q(r.eventType)},`,
            `            timer: ${r.timer === null ? 'null' : q(r.timer)},`,
            `            condition: ${r.condition === null ? 'null' : rule(predicate(r.condition))},`,
            `            set: ${r.set.size === 0 ? 'null' : rule(`(${record(r.set)})`)},`,
            `            setTimers: ${JSON.stringify(r.setTimers)},`,
            `            cancelTimers: ${JSON.stringify(r.cancelTimers)},`,
            `            emits: [${emits.join(', ')}],`,
            `            emit: ${
                r.emits.length === 0
                    ? 'null'
                    : rule(`[${r.emits.map((e) => emitValue(e.command, e.value)).join(', ')}]`)
            },`,
            '        },',
        ].join('\n');
    });
    const timers = Object.fromEntries(plan.timers.map((t) => [t.name, { after: t.after, at: t.at }]));
    const lines = [
        "import { Definition } from './core.ts';",
        ...[...imports].map(([path, names]) => `import { ${names.join(', ')} } from '${path}';`),
        ...(gate === null ? [] : [
            flagsImport(file),
            `import { flagsRead, gateNow } from '${relImport(file, WRITE_PATH)}';`,
            '',
            `const FLAGS = ${flagsLiteral};`,
        ]),
        '',
        `export const ${camel(plan.name)}ProcessManager: Definition = {`,
        `    name: ${q(plan.name)},`,
        `    correlationField: ${q(plan.correlationField)},`,
        `    stateDefaults: ${JSON.stringify(plan.stateDefaults)},`,
        `    hasCorrelationProperty: ${plan.hasCorrelationProperty},`,
        `    feed: ${JSON.stringify(plan.feed.map((e) => e.type))},`,
        `    startsWhen: ${JSON.stringify(plan.startsWhen)},`,
        `    endsWhen: [${plan.endsWhen.map((e) => `(state) => ${predicate(e.node)}`).join(', ')}],`,
        `    timers: ${JSON.stringify(timers)},`,
        '    reactions: [',
        ...reactions,
        '    ],',
        ...whenLines(plan, gate),
        '};',
    ];

    const text = lines.join('\n') + '\n';

    return [...feelImport(text, relImport(file, FEEL_PATH)), text].join('\n');
};
