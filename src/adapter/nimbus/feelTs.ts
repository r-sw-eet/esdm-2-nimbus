import type { FeelNode } from '../../feel/feel.ts';
import { camel } from '../../support/str.ts';
import { literal } from './types.ts';
import { q } from './quote.ts';

/**
 * Compiles a FEEL AST node to a TypeScript expression. Guards read the write model `state`; a
 * reaction mapping (proposal 0005) reads the handled event, so the receiver is a parameter.
 */
export const compileFeelToTs = (node: FeelNode, receiver = 'state'): string => {
    switch (node.t) {
        case 'or':
            return `(${compileFeelToTs(node.l, receiver)} || ${compileFeelToTs(node.r, receiver)})`;
        case 'and':
            return `(${compileFeelToTs(node.l, receiver)} && ${compileFeelToTs(node.r, receiver)})`;
        case 'not':
            return `!(${compileFeelToTs(node.e, receiver)})`;
        case 'bin':
            return `(${compileFeelToTs(node.l, receiver)} ${tsOperator(node.op)} ${compileFeelToTs(node.r, receiver)})`;
        case 'in':
            return `[${node.list.map((x) => compileFeelToTs(x, receiver)).join(', ')}].includes(${
                compileFeelToTs(node.e, receiver)
            })`;
        case 'id':
            // State fields are optional on the state type; the guard only runs on a
            // populated aggregate, so assert non-null to satisfy the type-checker
            // (runtime is unchanged — a missing field still compares falsy).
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
            return `-(${compileFeelToTs(node.e, receiver)})`;
        case 'call':
            return node.fn === 'today' ? 'new Date().toISOString().slice(0, 10)' : 'new Date().toISOString()';
        default:
            return 'null';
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
