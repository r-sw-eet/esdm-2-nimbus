// The `check` of a custom field or a tenant type (0017 section 1): one boolean 0002 expression over `value`, given
// while the app runs, so it is parsed and interpreted here, never compiled into code (R15-89).

import * as feel from '../shared/feel.ts';
import { type FeelNode, parseFeel } from './feel/parser.ts';

const OPERATORS: Record<string, (a: unknown, b: unknown) => unknown> = {
    '=': feel.eq,
    '!=': feel.ne,
    '<': feel.lt,
    '<=': feel.le,
    '>': feel.gt,
    '>=': feel.ge,
    '+': feel.add,
    '-': feel.sub,
    '*': feel.mul,
    '/': feel.div,
};

const TIMED: Record<string, (a: unknown, b: unknown) => unknown> = {
    '=': feel.eqTime,
    '!=': feel.neTime,
    '<': feel.ltTime,
    '<=': feel.leTime,
    '>': feel.gtTime,
    '>=': feel.geTime,
};

// deno-lint-ignore no-explicit-any -- each FEEL function takes the values its call names
const FUNCTIONS: Record<string, (...args: any[]) => unknown> = {
    'today': feel.today,
    'now': feel.now,
    'date': feel.date,
    'count': feel.count,
    'sum': feel.sum,
    'starts with': feel.startsWith,
    'ends with': feel.endsWith,
    'contains': feel.contains,
    'list contains': feel.listContains,
};

/** Whole days of a duration literal of the form P<n>D or P<n>W; else null. */
const durationDays = (node: FeelNode): number | null => {
    const match = node.t === 'str' ? /^P(\d+)([DW])$/.exec(node.v) : null;
    return match === null ? null : Number(match[1]) * (match[2] === 'W' ? 7 : 1);
};

/** Why an expression cannot be a check, or null: it may read only `value` and the variables of its quantifiers. */
export const checkProblem = (source: unknown): string | null => {
    if (typeof source !== 'string' || source.trim() === '' || source.length > 500) {
        return 'a text of 1 to 500 characters';
    }
    let ast: FeelNode;
    try {
        ast = parseFeel(source);
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    const walk = (node: FeelNode, names: Set<string>): string | null => {
        switch (node.t) {
            case 'id':
                return names.has(node.name) ? null : `"${node.name}" names nothing here; a check reads value`;
            case 'filter':
                return 'a filter is not allowed in a check';
            case 'call':
                if (node.fn === 'duration') {
                    return durationDays(node.args[0]) === null ? 'duration takes P<n>D or P<n>W' : null;
                }
                if (!(node.fn in FUNCTIONS)) return `${node.fn}() is not a function of a check`;
                break;
            case 'quant': {
                const inner = walk(node.collection, names);
                return inner ?? walk(node.predicate, new Set([...names, node.variable]));
            }
        }
        for (const part of Object.values(node)) {
            for (const child of [part].flat()) {
                if (child !== null && typeof child === 'object' && 't' in child) {
                    const problem = walk(child as FeelNode, names);
                    if (problem !== null) return problem;
                }
            }
        }
        return null;
    };
    return walk(ast, new Set(['value']));
};

const evaluate = (node: FeelNode, names: Map<string, unknown>, timed: boolean): unknown => {
    const e = (n: FeelNode) => evaluate(n, names, timed);
    switch (node.t) {
        case 'or':
            return feel.or(e(node.l), e(node.r));
        case 'and':
            return feel.and(e(node.l), e(node.r));
        case 'not':
            return feel.not(e(node.e));
        case 'neg':
            return feel.neg(e(node.e));
        case 'bin': {
            if ((node.op === '+' || node.op === '-') && node.r.t === 'call' && node.r.fn === 'duration') {
                const days = durationDays(node.r.args[0]) ?? 0;
                return feel.shift(e(node.l), node.op === '+' ? days : -days);
            }
            const op = (timed || node.time) && TIMED[node.op] !== undefined ? TIMED[node.op] : OPERATORS[node.op];
            return op(e(node.l), e(node.r));
        }
        case 'in':
            return feel.within(e(node.e), node.list.map(e), timed ? feel.eqTime : feel.eq);
        case 'path':
            return feel.path(e(node.target), node.property);
        case 'quant': {
            const test = (item: unknown) => evaluate(node.predicate, new Map([...names, [node.variable, item]]), timed);
            return node.every ? feel.every(e(node.collection), test) : feel.some(e(node.collection), test);
        }
        case 'id':
            return names.get(node.name) ?? null;
        case 'str':
        case 'num':
        case 'bool':
            return node.v;
        case 'null':
            return null;
        case 'cond':
            return feel.holds(e(node.c)) ? e(node.a) : e(node.b);
        case 'call':
            return node.fn === 'duration' ? null : FUNCTIONS[node.fn](...node.args.map(e));
        default:
            return null;
    }
};

const compiled = new Map<string, FeelNode>();

/** The check as a predicate over the value; a date or datetime value compares as an instant. */
export const customCheck = (source: string, base: string): (value: unknown) => boolean => {
    let ast = compiled.get(source);
    if (ast === undefined) {
        ast = parseFeel(source);
        compiled.set(source, ast);
    }
    const timed = base === 'date' || base === 'datetime';
    return (value) => feel.holds(evaluate(ast!, new Map([['value', value]]), timed));
};
