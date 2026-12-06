import type { FeelNode } from './parser.ts';

export { FeelError } from './lexer.ts';
export { type FeelNode, parseFeel } from './parser.ts';

/**
 * Binds identifiers against a set of allowed fields.
 * Returns the binding errors (empty = valid).
 */
export const validateFeel = (
    ast: FeelNode,
    allowedFields: string[],
    fieldTypes: Record<string, string> = {},
): string[] => {
    const errors: string[] = [];
    bind(ast, allowedFields, errors);
    arithmetic(ast, fieldTypes, errors);

    return errors;
};

/** The arithmetic gate alone, for sites that bind names their own way (0002 pipeline). */
export const arithmeticFeel = (ast: FeelNode, fieldTypes: Record<string, string>): string[] => {
    const errors: string[] = [];
    arithmetic(ast, fieldTypes, errors);

    return errors;
};

const ARITHMETIC = ['+', '-', '*', '/'];

const ARITY: Record<string, number> = {
    'today': 0,
    'now': 0,
    'date': 1,
    'duration': 1,
    'starts with': 2,
    'ends with': 2,
    'contains': 2,
    'list contains': 2,
    'count': 1,
    'sum': 1,
};

/**
 * The arithmetic gates of 0002's 2026-08-14 amendment: an operand declared `string` or `boolean`
 * is not arithmetic, and a literal zero divisor never is. An absent type skips the type check.
 */
const arithmetic = (node: FeelNode, types: Record<string, string>, errors: string[]): void => {
    switch (node.t) {
        case 'bin':
            if (ARITHMETIC.includes(node.op)) {
                operand(node.l, types, errors);
                operand(node.r, types, errors);
                if (node.op === '/' && node.r.t === 'num' && node.r.v === 0) {
                    errors.push('division by a literal zero');
                }
            }
            arithmetic(node.l, types, errors);
            arithmetic(node.r, types, errors);
            break;
        case 'or':
        case 'and':
            arithmetic(node.l, types, errors);
            arithmetic(node.r, types, errors);
            break;
        case 'not':
        case 'neg':
            arithmetic(node.e, types, errors);
            break;
        case 'call':
            for (const argument of node.args) {
                arithmetic(argument, types, errors);
            }
            break;
        case 'quant':
            arithmetic(node.collection, types, errors);
            arithmetic(node.predicate, types, errors);
            break;
        case 'filter':
            arithmetic(node.list, types, errors);
            arithmetic(node.cond, types, errors);
            break;
        case 'cond':
            arithmetic(node.c, types, errors);
            arithmetic(node.a, types, errors);
            arithmetic(node.b, types, errors);
            break;
        case 'in':
            arithmetic(node.e, types, errors);
            for (const item of node.list) {
                arithmetic(item, types, errors);
            }
            break;
    }
};

const operand = (node: FeelNode, types: Record<string, string>, errors: string[]): void => {
    // `state.returned` and `event.dueAt` are typed by their qualified path, a bare name by itself.
    const name = node.t === 'id'
        ? node.name
        : node.t === 'path' && node.target.t === 'id'
        ? node.target.name + '.' + node.property
        : null;
    if (name !== null) {
        const type = types[name];
        if (type === 'string' || type === 'boolean') {
            errors.push(`arithmetic on the ${type} field "${name}"`);
        }
    }
    if (node.t === 'str' || node.t === 'bool') {
        errors.push(`arithmetic on a ${node.t === 'str' ? 'string' : 'boolean'} literal`);
    }
};

const bind = (node: FeelNode, allowed: string[], errors: string[]): void => {
    switch (node.t) {
        case 'id':
            if (!allowed.includes(node.name)) {
                errors.push(`unknown field "${node.name}"`);
            }
            break;
        case 'or':
        case 'and':
        case 'bin':
            bind(node.l, allowed, errors);
            bind(node.r, allowed, errors);
            break;
        case 'not':
        case 'neg':
            bind(node.e, allowed, errors);
            break;
        case 'cond':
            bind(node.c, allowed, errors);
            bind(node.a, allowed, errors);
            bind(node.b, allowed, errors);
            break;
        case 'path':
            bind(node.target, allowed, errors);
            break;
        case 'filter':
            bind(node.list, allowed, errors);
            // inside a filter the item's own properties are in scope, as `type` and `data` are in 0007
            bind(node.cond, [...allowed, 'item', 'type', 'data'], errors);
            break;
        case 'quant':
            bind(node.collection, allowed, errors);
            // the variable is in scope for the predicate only
            bind(node.predicate, [...allowed, node.variable], errors);
            break;
        case 'in':
            bind(node.e, allowed, errors);
            for (const item of node.list) {
                bind(item, allowed, errors);
            }
            break;
        case 'call': {
            const arity = ARITY[node.fn];
            if (arity === undefined) {
                errors.push(`unknown function "${node.fn}"`);
            } else if (arity !== node.args.length) {
                errors.push(`${node.fn} takes ${arity} argument${arity === 1 ? '' : 's'}, got ${node.args.length}`);
            }
            for (const argument of node.args) {
                bind(argument, allowed, errors);
            }
            break;
        }
    }
};
