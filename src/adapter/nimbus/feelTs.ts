import type { FeelNode } from '../../feel/feel.ts';
import { camel } from '../../support/str.ts';
import { literal } from './types.ts';
import { q } from './quote.ts';

/**
 * Compiles a FEEL AST node to a TypeScript expression. Guards read the write model `state`; a
 * reaction mapping (proposal 0005) reads the handled event, so the receiver is a parameter.
 */
export const compileFeelToTs = (node: FeelNode, receiver = 'state', local: string | null = null): string => {
    switch (node.t) {
        case 'or':
            return `(${compileFeelToTs(node.l, receiver, local)} || ${compileFeelToTs(node.r, receiver, local)})`;
        case 'and':
            return `(${compileFeelToTs(node.l, receiver, local)} && ${compileFeelToTs(node.r, receiver, local)})`;
        case 'not':
            return `!(${compileFeelToTs(node.e, receiver, local)})`;
        case 'bin': {
            const l = compileFeelToTs(node.l, receiver, local);
            const r = compileFeelToTs(node.r, receiver, local);
            // FEEL yields null on a zero divisor and null in a predicate is false; NaN carries
            // that, since every comparison against NaN is false in JS.
            if (node.op === '/') {
                return `(${r} === 0 ? NaN : ${l} / ${r})`;
            }
            // `validUntil + duration("P14D")` is a date shift, not a sum.
            if ((node.op === '+' || node.op === '-') && node.r.t === 'call' && node.r.fn === 'duration') {
                const sign = node.op === '+' ? '' : '-';

                return `new Date(Date.parse(${l}) + ${sign}(${r}) * 86400000).toISOString().slice(0, 10)`;
            }

            return `(${l} ${tsOperator(node.op)} ${r})`;
        }
        case 'in':
            return `[${node.list.map((x) => compileFeelToTs(x, receiver, local)).join(', ')}].includes(${
                compileFeelToTs(node.e, receiver, local)
            })`;
        case 'path':
            // an object-typed field arrives as a plain object, so a property is a lookup
            return `(${compileFeelToTs(node.target, receiver, local)} ?? {})[${JSON.stringify(node.property)}]`;
        case 'quant':
            return `${compileFeelToTs(node.collection, receiver, local)}.${
                node.every ? 'every' : 'some'
            }((${node.variable}) => ${compileFeelToTs(node.predicate, receiver, node.variable)})`;
        case 'id':
            // State fields are optional on the state type; the guard only runs on a
            // populated aggregate, so assert non-null to satisfy the type-checker
            // (runtime is unchanged — a missing field still compares falsy).
            if (node.name === local) {
                return local;
            }

            return receiver === 'state'
                ? (node.name === 'status' ? "(state.status ?? '')" : `state.${camel(node.name)}!`)
                : `${receiver}.${camel(node.name)}`;
        case 'str':
            return q(String(node.v));
        case 'num':
            return literal(node.v);
        case 'bool':
            return node.v ? 'true' : 'false';
        case 'null':
            return 'null';
        case 'neg':
            return `-(${compileFeelToTs(node.e, receiver, local)})`;
        case 'cond':
            return `(${compileFeelToTs(node.c, receiver, local)} ? ${compileFeelToTs(node.a, receiver, local)} : ${
                compileFeelToTs(node.b, receiver, local)
            })`;
        case 'call':
            return call(node, receiver, local);
        default:
            return 'null';
    }
};

/**
 * A duration is always a literal, so its day count is computed here rather than by emitted code.
 * Weeks are days; months and years are not, since their length depends on the date.
 */
export const durationDays = (node: FeelNode): number => {
    if (node.t !== 'str') {
        throw new Error('duration() takes a string literal');
    }
    const match = /^P(\d+)([DW])$/.exec(node.v);
    if (match === null) {
        throw new Error(`unsupported duration "${node.v}" - use P<n>D or P<n>W`);
    }

    return Number(match[1]) * (match[2] === 'W' ? 7 : 1);
};

/**
 * `date` is the identity on an ISO-8601 string, because this family already compares dates as ISO
 * strings; `duration` yields whole days, which is all the date shift needs.
 */
const call = (node: { fn: string; args: FeelNode[] }, receiver: string, local: string | null): string => {
    const args = node.args.map((a) => compileFeelToTs(a, receiver, local));
    switch (node.fn) {
        case 'today':
            return 'new Date().toISOString().slice(0, 10)';
        case 'now':
            return 'new Date().toISOString()';
        case 'date':
            return `new Date(${args[0]}).toISOString().slice(0, 10)`;
        case 'duration':
            return String(durationDays(node.args[0]));
        case 'count':
            return `(${args[0]} ?? []).length`;
        case 'sum':
            return `(${args[0]} ?? []).reduce((t: number, v: number) => t + Number(v), 0)`;
        case 'starts with':
            return `String(${args[0]}).startsWith(String(${args[1]}))`;
        case 'ends with':
            return `String(${args[0]}).endsWith(String(${args[1]}))`;
        case 'list contains':
            return `(${args[0]} ?? []).includes(${args[1]})`;
        default:
            return `String(${args[0]}).includes(String(${args[1]}))`;
    }
};

const tsOperator = (op: string): string => {
    switch (op) {
        case '=':
            return '===';
        case '!=':
            return '!==';
        default:
            return op;
    }
};
