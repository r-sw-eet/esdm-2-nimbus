import type { FeelNode } from '../../feel/parser.ts';
import type { EmitValue, PmPlan } from '../../model/pmPlan.ts';
import { camel, snake } from '../../support/str.ts';
import { durationDays } from './feelTs.ts';
import { relImport } from './queryEmitter.ts';
import { q } from './quote.ts';
import { literal } from './types.ts';

/** Emission of process managers (proposal 0006) for the Nimbus targets. */

export const PM_CORE_PATH = 'src/process/core.ts';
export const PM_ENGINE_PATH = 'src/process/engine.ts';
// The core sits in src/process/ of the app, the reaction module it imports in src/shared/.
export const pmCoreSource = (): string =>
    Deno.readTextFileSync(new URL('./runtime/processManager.ts', import.meta.url))
        .replace("from './reaction.ts'", "from '../shared/reaction.ts'");

/** The store-neutral engine (1001 M11), copied verbatim. */
export const pmEngine = (): string => Deno.readTextFileSync(new URL('./runtime/processEngine.ts', import.meta.url));

/** A 0006 expression over the two roots `state` and `event`, as TypeScript over `Rec` values. */
export const compilePm = (
    node: FeelNode,
    locals: string[] = [],
    roots = ['state', 'event'],
    bare: string | null = null,
): string => {
    const c = (n: FeelNode) => compilePm(n, locals, roots, bare);
    const num = (n: FeelNode) => `(${c(n)} as number)`;
    switch (node.t) {
        case 'path':
            if (node.target.t === 'id' && roots.includes(node.target.name) && !locals.includes(node.target.name)) {
                return `(${node.target.name}[${q(node.property)}] ?? null)`;
            }
            return `((${c(node.target)} as Rec | null)?.[${q(node.property)}] ?? null)`;
        case 'id':
            if (locals.includes(node.name) || roots.includes(node.name)) return node.name;
            return bare === null ? 'null' : `(${bare}[${q(node.name)}] ?? null)`;
        case 'or':
            return `(${c(node.l)} === true || ${c(node.r)} === true)`;
        case 'and':
            return `(${c(node.l)} === true && ${c(node.r)} === true)`;
        case 'not':
            return `!(${c(node.e)} === true)`;
        case 'neg':
            return `-${num(node.e)}`;
        case 'bin':
            if (node.op === '=') return `(${c(node.l)} === ${c(node.r)})`;
            if (node.op === '!=') return `(${c(node.l)} !== ${c(node.r)})`;
            if ((node.op === '+' || node.op === '-') && node.r.t === 'call' && node.r.fn === 'duration') {
                const sign = node.op === '+' ? '' : '-';
                return `new Date(Date.parse(String(${c(node.l)})) + ${sign}${
                    durationDays(node.r.args[0])
                } * 86400000).toISOString()`;
            }
            if (['<', '<=', '>', '>='].includes(node.op)) {
                return `((${c(node.l)} as string | number) ${node.op} (${c(node.r)} as string | number))`;
            }
            return `(${num(node.l)} ${node.op} ${num(node.r)})`;
        case 'cond':
            return `(${c(node.c)} === true ? ${c(node.a)} : ${c(node.b)})`;
        case 'in':
            return `([${node.list.map(c).join(', ')}] as unknown[]).includes(${c(node.e)})`;
        case 'quant':
            return `((${c(node.collection)} ?? []) as unknown[]).${
                node.every ? 'every' : 'some'
            }((${node.variable}) => ${compilePm(node.predicate, [...locals, node.variable], roots, bare)} === true)`;
        case 'str':
            return q(node.v);
        case 'num':
            return literal(node.v);
        case 'bool':
            return node.v ? 'true' : 'false';
        case 'null':
            return 'null';
        case 'call':
            switch (node.fn) {
                case 'now':
                    return 'new Date().toISOString()';
                case 'today':
                    return 'new Date().toISOString().slice(0, 10)';
                case 'date':
                    return `new Date(String(${c(node.args[0])})).toISOString().slice(0, 10)`;
                case 'count':
                    return `((${c(node.args[0])} ?? []) as unknown[]).length`;
                case 'sum':
                    return `((${c(node.args[0])} ?? []) as unknown[]).reduce((t: number, v) => t + Number(v), 0)`;
                case 'list contains':
                    return `((${c(node.args[0])} ?? []) as unknown[]).includes(${c(node.args[1])})`;
                case 'starts with':
                    return `String(${c(node.args[0])}).startsWith(String(${c(node.args[1])}))`;
                case 'ends with':
                    return `String(${c(node.args[0])}).endsWith(String(${c(node.args[1])}))`;
                case 'contains':
                    return `String(${c(node.args[0])}).includes(String(${c(node.args[1])}))`;
            }
            throw new Error(`0006: function "${node.fn}" is not supported here`);
        case 'filter':
            throw new Error('0006: a list filter is not supported in a process manager');
    }
};

const record = (fields: Map<string, FeelNode>): string =>
    '{ ' + [...fields].map(([k, v]) => `${q(k)}: ${compilePm(v)}`).join(', ') + ' }';

const emitValue = (v: EmitValue): string =>
    v.kind === 'null'
        ? 'null'
        : v.kind === 'map'
        ? record(v.fields)
        : `(${compilePm(v.condition)} === true ? ${record(v.fields)} : null)`;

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
            const identity = e.command.data.has(e.aggregate.identityField) ? q(e.aggregate.identityField) : 'null';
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
            `            condition: ${r.condition === null ? 'null' : rule(`${compilePm(r.condition)} === true`)},`,
            `            set: ${r.set.size === 0 ? 'null' : rule(`(${record(r.set)})`)},`,
            `            setTimers: ${JSON.stringify(r.setTimers)},`,
            `            cancelTimers: ${JSON.stringify(r.cancelTimers)},`,
            `            emits: [${emits.join(', ')}],`,
            `            emit: ${
                r.emits.length === 0 ? 'null' : rule(`[${r.emits.map((e) => emitValue(e.value)).join(', ')}]`)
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
        `    endsWhen: [${plan.endsWhen.map((e) => `(state) => ${compilePm(e.node)} === true`).join(', ')}],`,
        `    timers: ${JSON.stringify(timers)},`,
        '    reactions: [',
        ...reactions,
        '    ],',
        '};',
    ];

    const text = lines.join('\n') + '\n';

    return text.includes(' as Rec') ? text.replace('import { Definition }', 'import { Definition, Rec }') : text;
};
