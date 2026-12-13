import { type FeelScope, mismatch, readFeel, readsClock, schemaType, scopeOf } from '../feel/feel.ts';
import { CALLER, knowsCallers } from './callers.ts';
import { type CompiledRule, compiledRules, feelCode } from './rules.ts';
import type { Aggregate, Field, Findings } from './types.ts';

/**
 * What a guard and an invariant of an aggregate can name: its state, the state of its machine as `status`, and
 * `caller` in an app that knows callers (R15-13).
 */
export const stateScope = (aggregate: Aggregate): FeelScope => ({
    ...(knowsCallers(aggregate.owner) ? { caller: CALLER } : {}),
    ...scopeOf(aggregate.state),
    ...(aggregate.stateMachine === null
        ? {}
        : { status: { is: 'string', values: aggregate.stateMachine.stateNames() } as const }),
});

/** The state fields a rule reads that nothing ever sets: such a rule would judge null for ever. */
const neverSet = (aggregate: Aggregate, rule: string): string[] => {
    const scope = stateScope(aggregate);
    if (readFeel(rule, scope, 'predicate').errors.length > 0) return [];
    const set = new Set(
        aggregate.events.filter((e) => e.lifecycle !== 'delete').flatMap((e) => e.data.fields.map((f) => f.name)),
    );
    return aggregate.nonIdentityState().filter((field) =>
        !field.hasDefault && !set.has(field.name) && !(field.name === 'status' && aggregate.stateMachine !== null)
    ).map((field) => field.name).filter((name) => {
        const { [name]: _unset, ...others } = scope;
        return readFeel(rule, others, 'predicate').errors.length > 0;
    });
};

/** The invariants of an aggregate that are FEEL, in the order of the model (0002). */
export const aggregateInvariants = (aggregate: Aggregate): Findings & { rules: CompiledRule[] } => {
    const where = `aggregate "${aggregate.name}"`;
    const found = compiledRules(where, 'invariant', aggregate.invariants, [stateScope(aggregate)]);
    for (const { name, rule } of aggregate.invariants.filter((i) => i.feel)) {
        for (const field of neverSet(aggregate, rule)) {
            found.errors.push(`0002 E7: ${where}: invariant "${name}": no event sets "${field}" and it has no default`);
        }
    }
    for (const { name } of found.rules.filter(({ node }) => readsClock(node))) {
        found.warnings.push(`0002 W4: ${where}: invariant "${name}" reads the clock, so time alone can break it`);
    }
    return found;
};

/** Whether the state has a field from the first event on: by its default, or every event that creates carries it. */
const setByCreate = (aggregate: Aggregate, name: string): boolean =>
    aggregate.state.has(name) &&
    (aggregate.state.field(name)!.hasDefault || name === 'status' && aggregate.stateMachine !== null ||
        aggregate.events.filter((e) => e.lifecycle === 'create').every((e) => {
            const field = e.data.field(name);
            return field !== null && (field.required || field.hasDefault);
        }));

const differs = (from: Field, to: Field): string | null => mismatch(schemaType(from.schema), schemaType(to.schema));

/**
 * A required event field takes a value of the command, of the state or its default; nothing else may stand in for it.
 * Whatever gives the value has the type of the field, and so has the state field that takes it.
 */
export const eventFindings = (aggregate: Aggregate): Findings => {
    const errors: string[] = [];
    for (const command of aggregate.free ? [] : aggregate.commands) {
        for (const name of command.publishes) {
            for (const field of aggregate.event(name)?.data ?? []) {
                const source = command.data.field(field.name) ??
                    (command.lifecycle === 'create' ? null : aggregate.state.field(field.name));
                const other = source === null || field.name === aggregate.identityField ? null : differs(source, field);
                if (other !== null) {
                    errors.push(
                        `core: command "${command.name}": "${field.name}" ${other}, as "${name}" has it`,
                    );
                }
                if (!field.required || field.hasDefault || field.name === aggregate.identityField) continue;
                const given = command.data.field(field.name);
                if (given !== null && (given.required || given.hasDefault)) continue;
                if (given === null && command.lifecycle !== 'create' && setByCreate(aggregate, field.name)) continue;
                errors.push(`core: command "${command.name}": nothing fills the required "${field.name}" of "${name}"`);
            }
        }
    }
    for (const event of aggregate.free ? [] : aggregate.events) {
        for (const field of event.data) {
            const target = field.name === aggregate.identityField ? null : aggregate.state.field(field.name);
            const other = target === null ? null : differs(field, target);
            if (other !== null) {
                errors.push(
                    `core: event "${event.name}": "${field.name}" ${other}, as the state of "${aggregate.name}" has it`,
                );
            }
        }
    }

    return { errors, warnings: [] };
};

/** The guards of the state machine: `admits[].when` is always FEEL. */
export const guardFindings = (aggregate: Aggregate): Findings => {
    const errors: string[] = [];
    for (const { command, when } of aggregate.stateMachine?.admits ?? []) {
        if (when === null) continue;
        const { node, errors: found } = readFeel(when, stateScope(aggregate), 'predicate');
        for (const error of found) {
            errors.push(
                `${feelCode(node, error)}: state machine "${
                    aggregate.stateMachine!.name
                }": when of "${command}": ${error}`,
            );
        }
        for (const field of neverSet(aggregate, when)) {
            errors.push(
                `0002 E7: state machine "${
                    aggregate.stateMachine!.name
                }": when of "${command}": no event sets "${field}" and it has no default`,
            );
        }
    }
    return { errors, warnings: [] };
};
