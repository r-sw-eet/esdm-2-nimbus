import { date } from '../adapter/nimbus/runtime/feel.ts';
import { FeelError } from './lexer.ts';
import { type FeelNode, parseFeel } from './parser.ts';

export { FeelError } from './lexer.ts';
export { type FeelNode, parseFeel } from './parser.ts';

/** What a FEEL expression gives, as far as the schemas of the model tell. */
export type FeelType =
    | { is: 'any' }
    | { is: 'null' }
    | { is: 'boolean' }
    // `whole: false` is a quotient or a literal fraction; undefined is not known.
    | { is: 'number'; whole?: boolean; values?: unknown[]; literal?: boolean }
    // `time`: a date or a date-time, by `format` or as the result of a date function.
    | { is: 'string'; time?: 'date' | 'date-time'; values?: unknown[]; literal?: boolean }
    | { is: 'list'; item: FeelType }
    // `of: null`: an object that declares no properties.
    | { is: 'object'; of: Record<string, FeelType> | null }
    | { is: 'duration' };

/** The names an expression may use, with their types; `*` stands for every other name, where no schema is known. */
export type FeelScope = Record<string, FeelType>;

/** What the place of an expression asks of its result. */
export type Wanted = 'value' | 'predicate' | FeelType;

export const ANY: FeelType = { is: 'any' };
const NULL: FeelType = { is: 'null' };
const BOOLEAN: FeelType = { is: 'boolean' };

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};

/** The type a JSON Schema declares; what it leaves open is `any`. */
export const schemaType = (raw: unknown): FeelType => {
    const schema = object(raw);
    const words = (Array.isArray(schema['type']) ? schema['type'] : [schema['type']]).filter((t) => t !== 'null');
    const values = Array.isArray(schema['enum'])
        ? { values: schema['enum'] }
        : 'const' in schema
        ? { values: [schema['const']] }
        : {};
    switch (words.length === 1 ? words[0] : null) {
        case 'string':
            return {
                is: 'string',
                ...(schema['format'] === 'date' || schema['format'] === 'date-time' ? { time: schema['format'] } : {}),
                ...values,
            };
        case 'integer':
            return { is: 'number', whole: true, ...values };
        case 'number':
            return { is: 'number', ...values };
        case 'boolean':
            return BOOLEAN;
        case 'array':
            return { is: 'list', item: schemaType(schema['items']) };
        case 'object':
            return {
                is: 'object',
                of: schema['properties'] === undefined ? null : Object.fromEntries(
                    Object.entries(object(schema['properties'])).map(([name, s]) => [name, schemaType(s)]),
                ),
            };
        default:
            return ANY;
    }
};

export const scopeOf = (fields: Iterable<{ name: string; schema: Json }>): FeelScope =>
    Object.fromEntries([...fields].map((field) => [field.name, schemaType(field.schema)]));

/** A `feel: ` prefix marks one rule of a document that is not declared as FEEL (0002). */
const PREFIX = /^\s*feel:\s+/;
export const hasFeelPrefix = (rule: string): boolean => PREFIX.test(rule);
export const withoutFeelPrefix = (rule: string): string => rule.replace(PREFIX, '');

/** Whole days of a duration literal; months and years have no fixed length, so FEEL knows none here. */
export const durationDays = (node: FeelNode): number => {
    const match = node.t === 'str' ? /^P(\d+)([DW])$/.exec(node.v) : null;
    if (match === null) throw new FeelError('duration() takes a literal of the form P<n>D or P<n>W');

    return Number(match[1]) * (match[2] === 'W' ? 7 : 1);
};

const ARITHMETIC = ['+', '-', '*', '/'];
const ORDER = ['<', '<=', '>', '>='];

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
    'string': 1,
    'number': 1,
};

const open = (type: FeelType): boolean => type.is === 'any' || type.is === 'null';

const article = (type: FeelType): string => (type.is === 'object' ? 'an ' : 'a ') + type.is;

/** The text of a name or a path, else what the expression is. */
const told = (node: FeelNode): string => {
    switch (node.t) {
        case 'id':
            return `"${node.name}"`;
        case 'path': {
            const target = told(node.target);
            return target.endsWith('"') ? `${target.slice(0, -1)}.${node.property}"` : `"${node.property}"`;
        }
        case 'str':
            return `the text "${node.v}"`;
        case 'num':
        case 'bool':
            return String(node.v);
        case 'call':
            return `${node.fn}()`;
        default:
            return 'the expression';
    }
};

const isName = (node: FeelNode): boolean => node.t === 'id' || node.t === 'path';

const merged = (a: FeelType, b: FeelType): FeelType => {
    if (a.is === 'null') return b;
    if (b.is === 'null') return a;
    if (a.is === 'number' && b.is === 'number') {
        const whole = a.whole === false || b.whole === false ? false : a.whole && b.whole ? true : undefined;
        return { is: 'number', whole, ...(a.values && b.values ? { values: [...a.values, ...b.values] } : {}) };
    }
    if (a.is === 'string' && b.is === 'string') {
        return {
            is: 'string',
            time: a.time === b.time ? a.time : a.time && b.time && 'date-time',
            ...(a.values && b.values ? { values: [...a.values, ...b.values] } : {}),
        };
    }
    if (a.is === 'boolean' && b.is === 'boolean') return BOOLEAN;
    if (a.is === 'list' && b.is === 'list') return { is: 'list', item: merged(a.item, b.item) };
    if (a.is === 'object' && b.is === 'object') {
        return { is: 'object', of: a.of === null || b.of === null ? null : commonScope([a.of, b.of]) };
    }
    return ANY;
};

/** Why a value of one type can never be one of the other, at any depth; null when it can. */
export const mismatch = (from: FeelType, to: FeelType): string | null => {
    if (open(from) || open(to)) return null;
    if (from.is !== to.is) return `is ${article(from)}, not ${article(to)}`;
    if (from.is === 'list' && to.is === 'list') {
        const item = mismatch(from.item, to.item);
        return item === null ? null : `has items of which each ${item}`;
    }
    if (from.is === 'object' && to.is === 'object') {
        for (const [name, type] of Object.entries(to.of ?? {})) {
            const inner = from.of !== null && Object.hasOwn(from.of, name) ? mismatch(from.of[name], type) : null;
            if (inner !== null) return `has a "${name}" that ${inner}`;
        }
    }
    return null;
};

/** Whether the expression reads the clock: what it says changes without any event. */
export const readsClock = (node: FeelNode): boolean =>
    node.t === 'call' && ['today', 'now'].includes(node.fn) ||
    Object.values(node).some((part) =>
        [part].flat().some((n) => n !== null && typeof n === 'object' && 't' in n && readsClock(n as FeelNode))
    );

/** The common type of one name in several scopes; a name that one of them lacks is left out. */
export const commonScope = (scopes: FeelScope[]): FeelScope =>
    scopes.length === 0 ? {} : Object.fromEntries(
        Object.keys(scopes[0]).filter((name) => scopes.every((s) => Object.hasOwn(s, name))).map((name) => [
            name,
            scopes.map((s) => s[name]).reduce(merged),
        ]),
    );

/** Every name of several scopes, with the common type where two of them have it. */
export const unionScope = (scopes: FeelScope[]): FeelScope => {
    const out: FeelScope = {};
    for (const scope of scopes) {
        for (const [name, type] of Object.entries(scope)) {
            out[name] = Object.hasOwn(out, name) ? merged(out[name], type) : type;
        }
    }
    return out;
};

const isLiteralDate = (type: FeelType): boolean =>
    type.is === 'string' && type.literal === true && date(String(type.values?.[0])) !== null;

const isTime = (...types: FeelType[]): boolean => types.some((type) => type.is === 'string' && type.time !== undefined);

class Check {
    readonly errors: string[] = [];

    private fail(message: string): FeelType {
        this.errors.push(message);
        return ANY;
    }

    type(node: FeelNode, scope: FeelScope): FeelType {
        switch (node.t) {
            case 'str':
                return { is: 'string', values: [node.v], literal: true };
            case 'num':
                return { is: 'number', whole: Number.isInteger(node.v), values: [node.v], literal: true };
            case 'bool':
                return BOOLEAN;
            case 'null':
                return NULL;
            case 'id':
                return Object.hasOwn(scope, node.name)
                    ? scope[node.name]
                    : scope['*'] ?? this.fail(`unknown field "${node.name}"`);
            case 'path':
                return this.path(node, scope);
            case 'or':
            case 'and':
                this.boolean(node.l, scope, `a side of "${node.t}"`);
                this.boolean(node.r, scope, `a side of "${node.t}"`);
                return BOOLEAN;
            case 'not':
                this.boolean(node.e, scope, 'the argument of not()');
                return BOOLEAN;
            case 'neg':
                return this.number(node.e, scope) ?? ANY;
            case 'cond': {
                this.boolean(node.c, scope, 'the condition of "if"');
                const [a, b] = [this.type(node.a, scope), this.type(node.b, scope)];
                return merged(a, b);
            }
            case 'quant': {
                const item = this.list(node.collection, scope, `"${node.every ? 'every' : 'some'}"`);
                this.boolean(node.predicate, { ...scope, [node.variable]: item }, 'the condition after "satisfies"');
                return BOOLEAN;
            }
            case 'filter': {
                const item = this.list(node.list, scope, 'a filter');
                const properties = item.is === 'object' ? item.of ?? {} : {};
                node.names = Object.keys(properties);
                this.boolean(node.cond, { ...scope, ...properties, item }, 'the condition of a filter');
                return { is: 'list', item };
            }
            case 'in': {
                const value = this.type(node.e, scope);
                const items = node.list.map((item) => this.type(item, scope));
                items.forEach((item, i) => this.equal(node.e, value, node.list[i], item));
                node.time ||= isTime(value, ...items);
                return BOOLEAN;
            }
            case 'call':
                return this.call(node, scope);
            case 'bin':
                return this.binary(node, scope);
        }
    }

    boolean(node: FeelNode, scope: FeelScope, what: string): void {
        const type = this.type(node, scope);
        if (!open(type) && type.is !== 'boolean') this.fail(`${what} is ${article(type)}, not a boolean`);
    }

    private path(node: FeelNode & { t: 'path' }, scope: FeelScope): FeelType {
        const target = this.type(node.target, scope);
        if (open(target)) return ANY;
        if (target.is !== 'object') {
            return this.fail(
                `unknown field "${node.property}": ${told(node.target)} is ${article(target)}, not an object`,
            );
        }
        if (target.of === null) return ANY;
        return Object.hasOwn(target.of, node.property)
            ? target.of[node.property]
            : this.fail(`unknown field "${node.property}" in ${told(node)}`);
    }

    /** The item type of a list; what is no list is an error. */
    private list(node: FeelNode, scope: FeelScope, what: string): FeelType {
        const type = this.type(node, scope);
        if (type.is === 'list') return type.item;
        return open(type) ? ANY : this.fail(`${what} needs a list, ${told(node)} is ${article(type)}`);
    }

    /** An operand of arithmetic; null after an error. */
    private number(node: FeelNode, scope: FeelScope): FeelType & { is: 'number' } | null {
        const before = this.errors.length;
        const type = this.type(node, scope);
        if (type.is === 'number') return type;
        if (open(type)) return this.errors.length === before ? { is: 'number' } : null;
        this.fail(
            isName(node)
                ? `arithmetic on the ${type.is} field ${told(node)}`
                : `arithmetic on a ${type.is} ${node.t === 'str' || node.t === 'bool' ? 'literal' : 'value'}`,
        );
        return null;
    }

    private binary(node: FeelNode & { t: 'bin' }, scope: FeelScope): FeelType {
        if (!ARITHMETIC.includes(node.op)) {
            const [l, r] = [this.type(node.l, scope), this.type(node.r, scope)];
            node.time ||= isTime(l, r);
            if (!this.equal(node.l, l, node.r, r, node.op)) return ANY;
            if (ORDER.includes(node.op) && [l, r].some((t) => ['boolean', 'list', 'object'].includes(t.is))) {
                this.fail(`"${node.op}" has no order between a ${l.is} and a ${r.is}`);
            }
            return BOOLEAN;
        }
        if (node.r.t === 'call' && node.r.fn === 'duration') {
            const value = this.type(node.l, scope);
            this.type(node.r, scope);
            if (node.op !== '+' && node.op !== '-') {
                return this.fail(`arithmetic on a duration: only a date plus or minus a duration is known`);
            }
            if (!open(value) && !(value.is === 'string' && value.time) && !isLiteralDate(value)) {
                return this.fail(
                    `arithmetic on a date: ${told(node.l)} is ${article(value)} without the format date or date-time`,
                );
            }
            return { is: 'string', time: value.is === 'string' ? value.time : undefined };
        }
        const [l, r] = [this.number(node.l, scope), this.number(node.r, scope)];
        if (node.op === '/' && node.r.t === 'num' && node.r.v === 0) return this.fail('division by a literal zero');
        if (l === null || r === null) return ANY;
        const whole = node.op === '/' || l.whole === false || r.whole === false
            ? false
            : l.whole && r.whole
            ? true
            : undefined;
        return { is: 'number', whole };
    }

    /** Whether two values can be equal at all: the same type, a declared value, a date with a date. */
    private equal(left: FeelNode, l: FeelType, right: FeelNode, r: FeelType, op = '='): boolean {
        if (open(l) || open(r)) return true;
        if (l.is === 'duration' || r.is === 'duration' || l.is !== r.is) {
            this.fail(`${told(left)} is ${article(l)} and ${told(right)} is ${article(r)}, they do not compare`);
            return false;
        }
        for (const [a, at, b, bt] of [[left, l, right, r], [right, r, left, l]] as const) {
            if (at.is !== 'string' || bt.is !== 'string') break;
            if (at.time && !isName(a) && !bt.time && !isLiteralDate(bt) && !this.isTimeText(bt)) {
                this.fail(`${told(b)} is compared with a date, but has not the format date or date-time`);
                return false;
            }
        }
        if (ORDER.includes(op)) return true;
        for (const [at, b, bt] of [[l, right, r], [r, left, l]] as const) {
            const [known, value] = [at, bt] as { values?: unknown[]; literal?: boolean }[];
            if (known.values && !known.literal && value.literal && !known.values.includes(value.values?.[0])) {
                this.fail(`${told(b)} is none of the declared values (${known.values.join(', ')})`);
                return false;
            }
        }
        return true;
    }

    private isTimeText(type: FeelType & { is: 'string' }): boolean {
        return type.literal === true && /^\d{4}-\d\d-\d\dT/.test(String(type.values?.[0]));
    }

    private call(node: FeelNode & { t: 'call' }, scope: FeelScope): FeelType {
        const arity = ARITY[node.fn];
        const types = node.fn === 'count' || node.fn === 'sum' ? [] : node.args.map((a) => this.type(a, scope));
        if (arity !== node.args.length) {
            return this.fail(`${node.fn} takes ${arity} argument${arity === 1 ? '' : 's'}, got ${node.args.length}`);
        }
        const text = (i: number) => {
            const type = types[i];
            if (!open(type) && type.is !== 'string') {
                this.fail(`${node.fn}() needs a text, ${told(node.args[i])} is ${article(type)}`);
            }
        };
        switch (node.fn) {
            case 'today':
                return { is: 'string', time: 'date' };
            case 'now':
                return { is: 'string', time: 'date-time' };
            case 'date': {
                text(0);
                const [argument] = node.args;
                if (argument.t === 'str' && date(argument.v) === null) {
                    this.fail(`date("${argument.v}") is no existing day`);
                }
                return { is: 'string', time: 'date' };
            }
            case 'duration':
                try {
                    durationDays(node.args[0]);
                } catch (error) {
                    this.fail((error as Error).message);
                }
                return { is: 'duration' };
            case 'count':
                this.list(node.args[0], scope, 'count()');
                return { is: 'number', whole: true };
            case 'sum': {
                const item = this.list(node.args[0], scope, 'sum()');
                if (!open(item) && item.is !== 'number') {
                    this.fail(`sum() needs a list of numbers, ${told(node.args[0])} is a list of ${item.is} items`);
                }
                return { is: 'number', whole: item.is === 'number' ? item.whole : undefined };
            }
            case 'string':
            case 'number':
                // The app's FEEL runtime has them only with a 0.6 part; a step is compiled, not checked.
                return this.fail(`${node.fn}() is read only in the steps of a versions document (0018)`);
            case 'list contains':
                if (types[0].is === 'list') {
                    this.equal(node.args[0], types[0].item, node.args[1], types[1]);
                    node.time ||= isTime(types[0].item, types[1]);
                } else if (!open(types[0])) {
                    this.fail(`list contains() needs a list, ${told(node.args[0])} is ${article(types[0])}`);
                }
                return BOOLEAN;
            default:
                text(0);
                text(1);
                return BOOLEAN;
        }
    }

    wanted(type: FeelType, wanted: FeelType, node: FeelNode): void {
        if (open(type) || open(wanted)) return;
        if (type.is !== wanted.is) {
            this.fail(`${told(node)} is ${article(type)}, the field is ${article(wanted)}`);
            return;
        }
        const inner = mismatch(type, wanted);
        if (inner !== null) this.fail(`${told(node)} ${inner}, as the field is`);
        if (type.is === 'number' && wanted.is === 'number' && wanted.whole === true && type.whole === false) {
            this.fail('a division or a fraction cannot fill an integer field');
        }
        const [known, value] = [wanted, type] as { values?: unknown[] }[];
        const foreign = known.values && value.values?.find((v) => !known.values!.includes(v));
        if (foreign !== undefined) {
            this.fail(`"${foreign}" is none of the declared values (${known.values!.join(', ')})`);
        }
    }
}

/**
 * The model-aware gate of 0002: every name exists, the types fit, and the result is what the place asks for.
 * It also tells each filter the properties of its items, so an expression is checked before it is compiled.
 */
export const checkFeel = (ast: FeelNode, scope: FeelScope, wanted: Wanted = 'value'): string[] => {
    const check = new Check();
    const type = check.type(ast, scope);
    if (check.errors.length > 0) return check.errors;
    if (wanted === 'predicate') {
        if (type.is !== 'boolean' && type.is !== 'any') {
            return [`the rule gives ${type.is === 'null' ? 'null' : article(type)}, not a boolean`];
        }
    } else if (wanted === 'value') {
        if (type.is === 'duration') return ['a duration alone is no value'];
    } else check.wanted(type, wanted, ast);

    return check.errors;
};

/** Parse and check in one step: the errors are those of both. */
export const readFeel = (
    source: string,
    scope: FeelScope,
    wanted: Wanted = 'value',
): { node: FeelNode | null; errors: string[] } => {
    try {
        const node = parseFeel(source);

        return { node, errors: checkFeel(node, scope, wanted) };
    } catch (error) {
        if (!(error instanceof FeelError)) throw error;

        return { node: null, errors: [error.message] };
    }
};
