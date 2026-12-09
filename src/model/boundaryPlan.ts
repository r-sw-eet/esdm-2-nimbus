import {
    type FeelNode,
    type FeelScope,
    type FeelType,
    mismatch,
    readFeel,
    readsClock,
    schemaType,
    scopeOf,
    unionScope,
} from '../feel/feel.ts';
import type { Aggregate, Boundary, BoundaryKey, Command, Event, Model } from './types.ts';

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
    keys: BoundaryKey[];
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

const RESERVED_KEYS = ['event', 'events', 'type', 'data', 'item'];

const commandsOf = (model: Model): { aggregate: Aggregate; command: Command }[] =>
    model.aggregates().flatMap((aggregate) => aggregate.commands.map((command) => ({ aggregate, command })));

/** Whether a field of a published event that has no default gets its value from the command or from a key. */
const unfilled = (command: Command, event: Event, keys: BoundaryKey[]): string[] =>
    event.data.fields.filter((field) => {
        const given = command.data.field(field.name);
        return field.required && !field.hasDefault && !keys.some((k) => k.name === field.name) &&
            (given === null || !(given.required || given.hasDefault));
    }).map((field) => field.name);

/** The type of what gives a field of a free-standing event its value: the command, else the key of its name. */
const givenType = (command: Command, name: string, keys: BoundaryKey[]): FeelType => {
    const key = keys.find((k) => k.name === name);
    const field = command.data.field(name) ??
        (key?.source === 'command-payload' ? command.data.field(key.field ?? '') : null);

    return field !== null ? schemaType(field.schema) : { is: key === undefined ? 'any' : 'string' };
};

/** The gate of the commands bound to a boundary (0007 section 8), also for a boundary that is prose. */
export const boundCommandErrors = (model: Model): string[] =>
    commandsOf(model).filter(({ command }) => command.boundary !== null).flatMap(({ aggregate, command }) => {
        const at = (code: string, message: string) => `0007 ${code}: command "${command.name}": ${message}`;
        const boundary = model.boundaries.find((b) =>
            b.name === command.boundary && b.boundedContext === command.boundedContext
        );
        if (boundary === undefined) {
            return [at('E7', `the boundary "${command.boundary}" does not exist in "${command.boundedContext}"`)];
        }
        const errors: string[] = [];
        for (const key of boundary.keys.filter((k) => k.source === 'command-payload')) {
            const field = command.data.field(key.field ?? '');
            if (field === null) errors.push(at('E6', `it has no "${key.field}" for the key "${key.name}"`));
            else if (!field.required && !field.hasDefault) {
                errors.push(at('E6', `"${key.field}" fills the key "${key.name}" and is not required`));
            }
        }
        for (const name of command.publishes) {
            const event = aggregate.event(name);
            for (const field of event === null ? [] : unfilled(command, event, boundary.keys)) {
                errors.push(at('E9', `nothing fills the required "${field}" of "${name}"`));
            }
            for (const field of event?.data ?? []) {
                const other = mismatch(givenType(command, field.name, boundary.keys), schemaType(field.schema));
                if (other !== null) {
                    errors.push(at('E9', `what fills "${field.name}" of "${name}" ${other}`));
                }
            }
        }
        return errors;
    });

/** Resolves a boundary and runs the 0007 validation. Prose boundaries get no plan. */
export const planBoundary = (boundary: Boundary, model: Model): BoundaryResult => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const at = (code: string, message: string) => `0007 ${code}: boundary "${boundary.name}": ${message}`;
    if (!boundary.feel) {
        warnings.push(at('W4', 'its rules are prose, so it is not compiled and checks nothing'));
        return { plan: null, errors, warnings };
    }
    const keys = boundary.keys.map((k) => k.name);
    for (const key of boundary.keys) {
        if (RESERVED_KEYS.includes(key.name) || key.name.includes('-')) {
            errors.push(at('E3', `key "${key.name}" cannot be used in FEEL`));
        }
        if (key.source === 'generated' && key.generator !== 'uuid') {
            errors.push(at('E8', `key "${key.name}" names the generator "${key.generator}", only "uuid" is known`));
        }
    }
    const bound = commandsOf(model).map(({ command }) => command).filter((command) =>
        command.boundary === boundary.name && command.boundedContext === boundary.boundedContext
    );
    const keyTypes: FeelScope = unionScope([
        Object.fromEntries(
            boundary.keys.filter((k) => k.source !== 'command-payload').map((k) => [k.name, { is: 'string' }] as const),
        ),
        ...bound.map((command) => {
            const fields = scopeOf(command.data);
            return Object.fromEntries(
                boundary.keys.filter((k) => k.field !== null && Object.hasOwn(fields, k.field))
                    .map((k) => [k.name, fields[k.field!]]),
            );
        }),
    ]);

    const consults: ConsultPlan[] = [];
    const seen = new Set<string>();
    const keysInCriteria = new Set<string>();
    for (const consult of boundary.consults) {
        if (seen.has(consult.event)) errors.push(at('E4', `event "${consult.event}" is consulted twice`));
        seen.add(consult.event);
        if (consult.boundedContext !== boundary.boundedContext) {
            errors.push(at('E5', `event "${consult.event}" lies in another bounded context`));
        }
        const event = model.event(consult);
        if (event === null) {
            errors.push(at('E1', `consulted event "${consult.event}" does not exist`));
            continue;
        }
        const fields = scopeOf(event.data);
        const fail = (message: string) => errors.push(at('E1', `criteria of "${consult.event}": ${message}`));
        try {
            const read = readFeel(
                consult.criteria,
                {
                    ...Object.fromEntries(keys.map((k) => [k, { is: 'any' } as const])),
                    ...keyTypes,
                    event: { is: 'object', of: fields },
                },
                'predicate',
            );
            if (read.node === null) {
                fail(read.errors.join(', '));
                continue;
            }
            const conjuncts = dnf(read.node, event, keys);
            if (read.errors.length > 0) {
                fail(read.errors.join(', '));
                continue;
            }
            for (const { key, field } of conjuncts.flat()) {
                if (key === null) continue;
                keysInCriteria.add(key);
                // A key is what it is compared with: the next criteria and the invariants see its type.
                keyTypes[key] ??= fields[field];
            }
            consults.push({ event, conjuncts });
        } catch (e) {
            if (!(e instanceof CriteriaError)) throw e;
            fail(e.message);
        }
    }

    const scope: FeelScope = {
        ...Object.fromEntries(keys.map((k) => [k, { is: 'any' } as const])),
        ...keyTypes,
        events: {
            is: 'list',
            item: {
                is: 'object',
                of: {
                    type: { is: 'string', values: boundary.consults.map((c) => c.event) },
                    data: { is: 'object', of: unionScope(consults.map((c) => scopeOf(c.event.data))) },
                },
            },
        },
    };
    const invariants: { name: string; node: FeelNode }[] = [];
    for (const invariant of boundary.invariants) {
        const read = readFeel(invariant.rule, scope, 'predicate');
        for (const message of read.errors) errors.push(at('E2', `invariant "${invariant.name}": ${message}`));
        if (read.node !== null) invariants.push({ name: invariant.name, node: read.node });
        if (read.node !== null && readsClock(read.node)) {
            warnings.push(at('W5', `invariant "${invariant.name}" reads the clock, so time alone can break it`));
        }
    }

    const publishers = commandsOf(model).filter(({ aggregate, command }) =>
        consults.some((c) => aggregate.event(c.event.name) === c.event && command.publishes.includes(c.event.name))
    );
    if (boundary.invariants.length === 0) warnings.push(at('W1', 'no invariants, so it checks nothing'));
    for (const { event } of consults) {
        const published = publishers.some(({ aggregate, command }) =>
            aggregate.event(event.name) === event && command.publishes.includes(event.name)
        );
        if (!published) warnings.push(at('W2', `no command publishes "${event.name}"`));
    }
    if (publishers.some(({ command }) => command.boundary !== boundary.name)) {
        for (const key of boundary.keys) {
            if (key.source === 'command-payload' && !keysInCriteria.has(key.name)) {
                warnings.push(
                    at('W3', `key "${key.name}" appears in no criteria, so a command of an aggregate cannot fill it`),
                );
            }
        }
    }

    return {
        plan: { name: boundary.name, context: boundary.boundedContext, keys: boundary.keys, consults, invariants },
        errors,
        warnings,
    };
};
