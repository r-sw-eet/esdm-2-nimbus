// 0001 "esdm lint rules this enables": the rule set over a resolved aggregate state machine.
// The core `esdm lint` sees raw files only, so the generator runs these on the resolved model.

import type { Aggregate, StateMachine } from '../model/types.ts';

/** One rule violation: `0001 <severity> <message>`. */
export const stateMachineRuleErrors = (
    aggregate: Aggregate,
    machine: StateMachine,
): string[] => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const at = (severity: string, message: string) =>
        `0001 ${severity} ${machine.aggregate}.${aggregate.name}: ${message}`;
    const where = machine.boundedContext === 'default' ? '' : ` in ${machine.boundedContext}`;

    const stateNames = machine.stateNames();
    const eventNames = aggregate.events.map((e) => e.name);
    const commandNames = aggregate.commands.map((c) => c.name);

    if (!stateNames.includes(machine.initial)) {
        errors.push(at('error', `initial state "${machine.initial}" is not declared${where}`));
    }

    for (const transition of machine.transitions) {
        if (!eventNames.includes(transition.event)) {
            errors.push(at('error', `transition "on: ${transition.event}" names an event the aggregate does not emit`));
        }
        if (!stateNames.includes(transition.to)) {
            errors.push(
                at('error', `transition "on: ${transition.event}" targets undeclared state "${transition.to}"`),
            );
        }
    }

    const finalStates = machine.states.filter((s) => s.final).map((s) => s.name);
    for (const admit of machine.admits) {
        if (!commandNames.includes(admit.command)) {
            errors.push(at('error', `admit "${admit.command}" names a command the aggregate does not have`));
        }
        for (const from of admit.from) {
            if (!stateNames.includes(from)) {
                errors.push(at('error', `admit "${admit.command}" starts from undeclared state "${from}"`));
            }
            if (finalStates.includes(from)) {
                errors.push(at('error', `admit "${admit.command}" starts from final state "${from}"`));
            }
        }
    }

    const reachable = new Set<string>([machine.initial, ...machine.transitions.map((t) => t.to)]);
    for (const state of machine.states) {
        if (!reachable.has(state.name)) {
            errors.push(at('error', `state "${state.name}" is unreachable from "${machine.initial}"`));
        }
    }

    const emitted = new Set<string>();
    for (const command of aggregate.commands) {
        for (const event of command.publishes) emitted.add(event);
    }
    for (const event of aggregate.events) {
        if (emitted.has(event.name) && !machine.transitions.some((t) => t.event === event.name)) {
            warnings.push(
                at('warning', `event "${event.name}" appears in no transition and is not declared state-neutral`),
            );
        }
    }

    const seen = new Map<string, number>();
    for (const transition of machine.transitions) {
        seen.set(transition.to, (seen.get(transition.to) ?? 0) + 1);
    }
    for (const [to, count] of seen) {
        if (count > 1) {
            warnings.push(at('warning', `${count} unconditional transitions target "${to}"`));
        }
    }

    return [...errors, ...warnings];
};
