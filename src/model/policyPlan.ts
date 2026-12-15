import { ANNOTATION } from './marks.ts';
import { commonScope, FeelError, type FeelNode, type FeelScope, mismatch, schemaType, scopeOf } from '../feel/feel.ts';
import { checkMapping, parseMapping } from '../feel/mapping.ts';
import { camel } from '../support/str.ts';
import { type CompiledRule, compiledRules } from './rules.ts';
import type { Aggregate, Command, Event, Field, Findings, Model, Policy } from './types.ts';

/** A policy (0005) resolved for code generation: every handled event sends every command, in the order of `emits`. */
export interface PolicyPlan {
    name: string;
    handles: { aggregate: Aggregate; event: Event }[];
    emits: { aggregate: Aggregate; command: Command }[];
    mapping: Map<string, FeelNode>;
    constraints: CompiledRule[];
}

/** The command field that takes the identity of the handled aggregate when no mapping says otherwise. */
export const referenceField = (aggregate: Aggregate): string | null =>
    aggregate.free ? null : camel(aggregate.name) + 'Id';

/** The event field the default convention of 0005 gives a command field, or null. */
export const conventional = (aggregate: Aggregate, event: Event, name: string): Field | null =>
    name === referenceField(aggregate) ? event.data.field(aggregate.identityField) : event.data.field(name);

const isFilled = (field: Field): boolean => !field.required || field.hasDefault;

export const planPolicy = (policy: Policy, model: Model): Findings & { plan: PolicyPlan } => {
    const errors: string[] = [];
    const at = (code: string, message: string) => `0005 ${code}: policy "${policy.name}": ${message}`;
    const handles = policy.handles.flatMap((ref) => {
        const aggregate = model.aggregate(ref.boundedContext, ref.aggregate);
        const event = model.event(ref);
        if (aggregate === null || event === null) {
            errors.push(at('E7', `the event "${ref.event}" of "${ref.boundedContext}" does not exist`));
            return [];
        }
        return [{ aggregate, event }];
    });
    const emits = policy.emits.flatMap((ref) => {
        const found = model.command(ref);
        if (found === null) {
            errors.push(at('E7', `the command "${ref.command}" of "${ref.boundedContext}" does not exist`));
            return [];
        }
        return [found];
    });

    const scopes = handles.map(({ event }) => scopeOf(event.data));
    const scope: FeelScope = commonScope(scopes);
    let mapping = new Map<string, FeelNode>();
    if (policy.mapping !== '' && policy.emits.length > 1) {
        errors.push(at('E5', `a mapping fits one command, the policy sends ${policy.emits.length}`));
    } else if (policy.mapping !== '' && emits.length === 1) {
        const [{ command }] = emits;
        try {
            mapping = parseMapping(policy.mapping);
        } catch (e) {
            if (!(e instanceof FeelError)) throw e;
            errors.push(at('E4', e.message));
        }
        for (const key of mapping.keys()) {
            if (!command.data.has(key)) {
                errors.push(at('E1', `"${key}" is not a field of the command "${command.name}"`));
            }
        }
        // Each event on its own, then the common scope: that last check tells the filters their names.
        const found = [...scopes, scope].flatMap((s) => checkMapping(mapping, s, scopeOf(command.data)));
        for (const message of new Set(found)) errors.push(at('E3', message));
        for (const field of command.data) {
            if (mapping.size > 0 && !isFilled(field) && !mapping.has(field.name)) {
                errors.push(at('E2', `the mapping does not fill "${field.name}", which "${command.name}" requires`));
            }
        }
    }

    // R17-1: a policy with a custom stub (1005) fills the command in its body, so the convention does not apply.
    if (policy.mapping === '' && policy.annotations[ANNOTATION.custom] === undefined) {
        for (const { aggregate, event } of handles) {
            for (const { command } of emits) {
                for (const field of command.data) {
                    const given = conventional(aggregate, event, field.name);
                    if (given === null) {
                        if (isFilled(field)) continue;
                        errors.push(
                            at('E2', `nothing fills "${field.name}" of "${command.name}" when "${event.name}" happens`),
                        );
                        continue;
                    }
                    const other = mismatch(schemaType(given.schema), schemaType(field.schema));
                    if (other !== null) {
                        errors.push(
                            at(
                                'E3',
                                `"${given.name}" of "${event.name}" ${other}, as "${field.name}" of "${command.name}" is`,
                            ),
                        );
                    }
                }
            }
        }
    }

    const rules = compiledRules(`policy "${policy.name}"`, 'constraint', policy.constraints, scopes);

    return {
        plan: { name: policy.name, handles, emits, mapping, constraints: rules.rules },
        errors: [...errors, ...rules.errors],
        warnings: rules.warnings,
    };
};
