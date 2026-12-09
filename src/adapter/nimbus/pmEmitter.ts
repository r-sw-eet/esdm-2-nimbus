import type { FeelNode } from '../../feel/parser.ts';
import type { EmitValue, PmPlan } from '../../model/pmPlan.ts';
import type { Command } from '../../model/types.ts';
import { camel, snake } from '../../support/str.ts';
import { compileFeel, compilePredicate, FEEL_PATH, feelImport, mappedField, PROCESS_SCOPE } from './feelTs.ts';
import { relImport } from './queryEmitter.ts';
import { q } from './quote.ts';

/** Emission of process managers (proposal 0006) for the Nimbus targets. */

export const PM_CORE_PATH = 'src/process/core.ts';
export const PM_ENGINE_PATH = 'src/process/engine.ts';
// The core sits in src/process/ of the app, the reaction module it imports in src/shared/.
export const pmCoreSource = (): string =>
    Deno.readTextFileSync(new URL('./runtime/processManager.ts', import.meta.url))
        .replace("from './reaction.ts'", "from '../shared/reaction.ts'")
        .replace("from './values.ts'", "from '../shared/values.ts'");

/** The store-neutral engine (1001 M11), copied verbatim. */
export const pmEngine = (): string => Deno.readTextFileSync(new URL('./runtime/processEngine.ts', import.meta.url));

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

/** The definition module of one process manager: its rules compiled, nothing else. */
export const pmDefinition = (plan: PmPlan, file: string): string => {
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
        '};',
    ];

    const text = lines.join('\n') + '\n';

    return [...feelImport(text, relImport(file, FEEL_PATH)), text].join('\n');
};
