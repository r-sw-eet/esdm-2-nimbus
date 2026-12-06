import { FeelError } from '../feel/lexer.ts';
import { arithmeticFeel } from '../feel/feel.ts';
import { type FeelNode, parseFeel } from '../feel/parser.ts';
import type { Boundary, Command, Event, Model } from './types.ts';

/** A dynamic consistency boundary (0007) resolved for code generation. */

export interface Comparison {
    field: string;
    key: string | null;
    literal: string | number | boolean | null;
}

export interface ConsultPlan {
    event: Event;
    /** The criteria in disjunctive normal form: one list of equalities per alternative. */
    conjuncts: Comparison[][];
}

export interface BoundaryPlan {
    name: string;
    context: string;
    keys: string[];
    consults: ConsultPlan[];
    invariants: { name: string; node: FeelNode }[];
}

export interface BoundaryResult {
    plan: BoundaryPlan | null;
    errors: string[];
    warnings: string[];
}

class CriteriaError extends Error {}

const comparison = (node: FeelNode, event: Event, keys: string[]): Comparison => {
    if (node.t !== 'bin' || node.op !== '=') throw new CriteriaError('only "=" comparisons are allowed');
    const sides = [node.l, node.r];
    const fieldSide = sides.find((s) => s.t === 'path' && s.target.t === 'id' && s.target.name === 'event');
    const other = sides.find((s) => s !== fieldSide);
    if (fieldSide === undefined || fieldSide.t !== 'path' || other === undefined) {
        throw new CriteriaError('a comparison needs event.<field> on one side');
    }
    if (!event.data.has(fieldSide.property)) {
        throw new CriteriaError(`"${event.name}" has no data property "${fieldSide.property}"`);
    }
    if (other.t === 'id') {
        if (!keys.includes(other.name)) throw new CriteriaError(`"${other.name}" is not a key of identifiedBy`);
        return { field: fieldSide.property, key: other.name, literal: null };
    }
    if (other.t === 'str' || other.t === 'num' || other.t === 'bool') {
        return { field: fieldSide.property, key: null, literal: other.v };
    }
    throw new CriteriaError('the other side must be a key or a literal');
};

const dnf = (node: FeelNode, event: Event, keys: string[]): Comparison[][] => {
    if (node.t === 'or') return [...dnf(node.l, event, keys), ...dnf(node.r, event, keys)];
    if (node.t === 'and') {
        const out: Comparison[][] = [];
        for (const a of dnf(node.l, event, keys)) {
            for (const b of dnf(node.r, event, keys)) out.push([...a, ...b]);
        }
        return out;
    }
    return [[comparison(node, event, keys)]];
};

/** The commands a boundary guards: every command that publishes an event the boundary consults (0007 §3). */
const guardedCommands = (consults: ConsultPlan[], model: Model): Command[] =>
    model.aggregates().flatMap((aggregate) =>
        aggregate.commands.filter((command) =>
            consults.some((consult) =>
                consult.event.boundedContext === aggregate.boundedContext &&
                consult.event.aggregate === aggregate.name && command.publishes.includes(consult.event.name)
            )
        )
    );

const RESERVED_KEYS = ['event', 'events', 'type', 'data'];

const bindRule = (node: FeelNode, names: string[], errors: string[]): void => {
    switch (node.t) {
        case 'id':
            if (!names.includes(node.name)) errors.push(`unknown name "${node.name}"`);
            return;
        case 'path':
            return bindRule(node.target, names, errors);
        case 'filter':
            bindRule(node.list, names, errors);
            return bindRule(node.cond, [...names, 'type', 'data'], errors);
        case 'quant':
            bindRule(node.collection, names, errors);
            return bindRule(node.predicate, [...names, node.variable], errors);
        case 'or':
        case 'and':
        case 'bin':
            bindRule(node.l, names, errors);
            return bindRule(node.r, names, errors);
        case 'not':
        case 'neg':
            return bindRule(node.e, names, errors);
        case 'call':
            for (const a of node.args) bindRule(a, names, errors);
            return;
        case 'cond':
            bindRule(node.c, names, errors);
            bindRule(node.a, names, errors);
            return bindRule(node.b, names, errors);
        case 'in':
            bindRule(node.e, names, errors);
            for (const i of node.list) bindRule(i, names, errors);
            return;
    }
};

/** Resolves a boundary and runs the 0007 validation (E1 to E6, W1 to W3). Prose boundaries get no plan. */
export const planBoundary = (boundary: Boundary, model: Model): BoundaryResult => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const at = (code: string, message: string) => `0007 ${code}: boundary "${boundary.name}": ${message}`;
    if (!boundary.feel) {
        warnings.push(`0007: boundary "${boundary.name}" has prose rules and is skipped`);
        return { plan: null, errors, warnings };
    }
    const keys = boundary.keys.map((k) => k.name);
    for (const key of keys) {
        if (RESERVED_KEYS.includes(key) || key.includes('-')) {
            errors.push(at('E3', `key "${key}" cannot be used in FEEL`));
        }
    }

    const consults: ConsultPlan[] = [];
    const seen = new Set<string>();
    const keysInCriteria = new Set<string>();
    for (const consult of boundary.consults) {
        if (seen.has(consult.event)) errors.push(at('E4', `event "${consult.event}" is consulted twice`));
        seen.add(consult.event);
        if (consult.boundedContext !== boundary.boundedContext) {
            errors.push(at('E5', `event "${consult.event}" lies in another bounded context`));
        }
        const event = model.aggregate(consult.boundedContext, consult.aggregate)?.event(consult.event) ?? null;
        if (event === null) {
            errors.push(at('E1', `consulted event "${consult.event}" does not exist`));
            continue;
        }
        try {
            const conjuncts = dnf(parseFeel(consult.criteria), event, keys);
            for (const c of conjuncts.flat()) if (c.key !== null) keysInCriteria.add(c.key);
            consults.push({ event, conjuncts });
        } catch (e) {
            if (!(e instanceof CriteriaError) && !(e instanceof FeelError)) throw e;
            errors.push(at('E1', `criteria of "${consult.event}": ${e.message}`));
        }
    }

    const invariants: { name: string; node: FeelNode }[] = [];
    // A key takes its value from the consulted event's field it is compared with (0007 §3), and a command bound to
    // the boundary or guarded by it reads it from its payload: the key's type is that field's.
    const keyTypes: Record<string, string> = {};
    for (const consult of consults) {
        for (const { key, field } of consult.conjuncts.flat()) {
            const declared = key !== null ? consult.event.data.field(field) : null;
            if (key !== null && declared !== null) keyTypes[key] = declared.jsonType;
        }
    }
    const bound = model.aggregates().flatMap((aggregate) =>
        aggregate.commands.filter((command) =>
            command.boundedContext === boundary.boundedContext && command.aggregate === boundary.name
        )
    );
    for (const key of boundary.keys) {
        if (key.field === null) continue;
        for (const command of [...guardedCommands(consults, model), ...bound]) {
            const field = command.data.field(key.field);
            if (field !== null) keyTypes[key.name] ??= field.jsonType;
        }
    }
    for (const invariant of boundary.invariants) {
        try {
            const node = parseFeel(invariant.rule);
            const bindErrors: string[] = [];
            bindRule(node, ['events', ...keys], bindErrors);
            for (const feelError of arithmeticFeel(node, keyTypes)) {
                bindErrors.push(feelError);
            }
            if (bindErrors.length > 0) errors.push(at('E2', `invariant "${invariant.name}": ${bindErrors.join(', ')}`));
            invariants.push({ name: invariant.name, node });
        } catch (e) {
            if (!(e instanceof FeelError)) throw e;
            errors.push(at('E2', `invariant "${invariant.name}": ${e.message}`));
        }
    }

    for (const key of boundary.keys) {
        if (key.source !== 'command-payload' || key.field === null) continue;
        for (const command of bound) {
            if (!command.data.has(key.field)) errors.push(at('E6', `command "${command.name}" lacks "${key.field}"`));
        }
    }

    if (invariants.length === 0) warnings.push(at('W1', 'no invariants, so it checks nothing'));
    for (const consult of consults) {
        const published = model.aggregates().some((a) =>
            a.commands.some((c) => c.publishes.includes(consult.event.name))
        );
        if (!published) warnings.push(at('W2', `no command publishes "${consult.event.name}"`));
    }
    for (const key of keys) {
        if (!keysInCriteria.has(key)) warnings.push(at('W3', `key "${key}" appears in no criteria`));
    }

    return {
        plan: { name: boundary.name, context: boundary.boundedContext, keys, consults, invariants },
        errors,
        warnings,
    };
};
