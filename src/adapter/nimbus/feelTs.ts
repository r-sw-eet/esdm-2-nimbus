import { durationDays } from '../../feel/feel.ts';
import type { FeelNode } from '../../feel/parser.ts';
import type { Field } from '../../model/types.ts';
import { camel } from '../../support/str.ts';
import { q } from './quote.ts';
import { literal } from './types.ts';

/** The one FEEL runtime of the app: every site that compiles an expression calls it as `feel.<function>`. */
export const FEEL_PATH = 'src/shared/feel.ts';

export const FEEL_OPERATORS: Record<string, string> = {
    '=': 'eq',
    '!=': 'ne',
    '<': 'lt',
    '<=': 'le',
    '>': 'gt',
    '>=': 'ge',
    '+': 'add',
    '-': 'sub',
    '*': 'mul',
    '/': 'div',
};

const FUNCTIONS: Record<string, string> = {
    'today': 'today',
    'now': 'now',
    'date': 'date',
    'count': 'count',
    'sum': 'sum',
    'starts with': 'startsWith',
    'ends with': 'endsWith',
    'contains': 'contains',
    'list contains': 'listContains',
    'string': 'asText',
    'number': 'asNumber',
};

/** What a name of the expression is in the emitted code at one site; undefined names nothing there. */
export type Scope = (name: string) => string | undefined;

/** A 0002 guard reads the fields of the aggregate state. */
export const GUARD_SCOPE: Scope = (name) => 'state.' + camel(name);
/** A 0005 mapping reads the payload of the handled event. */
export const MAPPING_SCOPE: Scope = (name) => 'event.data.' + camel(name);
/** A 0006 rule reads the two roots `state` and `event`. */
export const PROCESS_SCOPE: Scope = (name) => name === 'state' || name === 'event' ? name : undefined;

const within = (scope: Scope, names: Record<string, string>): Scope => (name) => names[name] ?? scope(name);

/** R15-13: `caller` is the caller of the command beside the fields of the state. */
export const CALLER_GUARD_SCOPE: Scope = within(GUARD_SCOPE, { caller: 'caller' });

/** 0004 section 4: an access rule reads `caller`, `data` and `state`; a create has no state yet, so it is null. */
export const accessScope = (create: boolean): Scope => {
    const roots: Record<string, string> = { caller: 'caller', data: 'command.data', state: create ? 'null' : 'state' };
    return (name) => Object.hasOwn(roots, name) ? roots[name] : undefined;
};

/** Whether an expression names `caller`: then its site needs the caller in scope. */
export const readsCaller = (node: FeelNode | null): boolean =>
    node !== null && (node.t === 'id' && node.name === 'caller' ||
        Object.values(node).some((part) =>
            [part].flat().some((n) => n !== null && typeof n === 'object' && 't' in n && readsCaller(n as FeelNode))
        ));

/** Compiles a FEEL expression to a TypeScript expression over the names of `scope`. */
const NULL_FREE = ['string', 'boolean', 'integer', 'number', 'array', 'object'];

/** One entry of a payload mapping: a null for an optional field that has a type leaves the field out. */
export const mappedField = (name: string, value: string, field: Field | null, key = q(name)): string =>
    field === null || field.required || !NULL_FREE.includes(field.jsonType)
        ? `${key}: ${value}`
        : `...feel.given(${q(name)}, ${value})`;

export const compileFeel = (node: FeelNode, scope: Scope, depth = 0): string => {
    const c = (n: FeelNode) => compileFeel(n, scope, depth);
    switch (node.t) {
        case 'or':
        case 'and':
            return `feel.${node.t}(${c(node.l)}, ${c(node.r)})`;
        case 'not':
        case 'neg':
            return `feel.${node.t}(${c(node.e)})`;
        case 'bin': {
            const shifted = (node.op === '+' || node.op === '-') && node.r.t === 'call' && node.r.fn === 'duration';
            return shifted
                ? `feel.shift(${c(node.l)}, ${node.op === '+' ? '' : '-'}${c(node.r)})`
                : `feel.${FEEL_OPERATORS[node.op]}${node.time ? 'Time' : ''}(${c(node.l)}, ${c(node.r)})`;
        }
        case 'in':
            return `feel.within(${c(node.e)}, [${node.list.map(c).join(', ')}]${node.time ? ', feel.eqTime' : ''})`;
        case 'path':
            return `feel.path(${c(node.target)}, ${q(node.property)})`;
        case 'quant': {
            // The underscore keeps a variable apart from the names and keywords of TypeScript.
            const variable = '_' + node.variable;
            const inner = within(scope, { [node.variable]: variable });
            return `feel.${node.every ? 'every' : 'some'}(${c(node.collection)}, (${variable}) => ${
                compileFeel(node.predicate, inner, depth)
            })`;
        }
        case 'filter': {
            const item = `item${depth}`;
            if (node.names === undefined) throw new Error('a filter is checked before it is compiled');
            const inner = within(scope, {
                ...Object.fromEntries(node.names.map((name) => [name, `feel.path(${item}, ${q(name)})`])),
                item,
            });
            return `feel.filter(${c(node.list)}, (${item}) => ${compileFeel(node.cond, inner, depth + 1)})`;
        }
        case 'id': {
            const name = scope(node.name);
            if (name === undefined) throw new Error(`"${node.name}" names nothing here`);
            return name;
        }
        case 'str':
            return q(node.v);
        case 'num':
            return literal(node.v);
        case 'bool':
            return node.v ? 'true' : 'false';
        case 'null':
            return 'null';
        case 'cond':
            return `(feel.holds(${c(node.c)}) ? ${c(node.a)} : ${c(node.b)})`;
        case 'call':
            return node.fn === 'duration'
                ? String(durationDays(node.args[0]))
                : `feel.${FUNCTIONS[node.fn]}(${node.args.map(c).join(', ')}${node.time ? ', feel.eqTime' : ''})`;
    }
};

/** A predicate site (guard, invariant, condition): null counts as false. */
export const compilePredicate = (node: FeelNode, scope: Scope): string => `feel.holds(${compileFeel(node, scope)})`;

/** The import of the FEEL runtime when the emitted text calls it. */
export const feelImport = (text: string, from: string): string[] =>
    text.includes('feel.') ? [`import * as feel from '${from}';`] : [];
