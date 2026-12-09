// The rules of proposal 0001 over a resolved aggregate. `esdm lint` sees raw files only, so the generator runs them;
// the checks of the document itself (E1, E7, E9 for two machines, E10) sit in the model factory.

import type { Aggregate, Findings, StateMachine } from '../model/types.ts';

const duplicates = (names: string[]): string[] => [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];

export const stateMachineFindings = (aggregate: Aggregate, machine: StateMachine): Findings => {
    const findings: Findings = { errors: [], warnings: [] };
    const at = (code: string, message: string) => `0001 ${code}: state machine "${machine.name}": ${message}`;
    const fail = (code: string, message: string) => findings.errors.push(at(code, message));

    const states = machine.stateNames();
    const finals = machine.states.filter((s) => s.final).map((s) => s.name);
    const moves = machine.transitions.map((t) => t.event);

    for (const event of [...moves, ...machine.neutral]) {
        if (aggregate.event(event) === null) fail('E2', `"${event}" is not an event of "${aggregate.name}"`);
    }
    for (const { command } of machine.admits) {
        if (!aggregate.commands.some((c) => c.name === command)) {
            fail('E3', `"${command}" is not a command of "${aggregate.name}"`);
        }
    }
    if (!states.includes(machine.initial)) fail('E4', `the initial state "${machine.initial}" is not declared`);
    for (const transition of machine.transitions) {
        if (!states.includes(transition.to)) {
            fail('E4', `the transition on "${transition.event}" leads to the undeclared state "${transition.to}"`);
        }
    }
    const creates = aggregate.commands.filter((c) => c.lifecycle === 'create').map((c) => c.name);
    for (const admit of machine.admits) {
        for (const from of admit.from) {
            if (!states.includes(from)) fail('E4', `"${admit.command}" starts from the undeclared state "${from}"`);
            if (finals.includes(from) && !creates.includes(admit.command)) {
                fail('E5', `"${admit.command}" starts from the final state "${from}"`);
            }
        }
    }
    const reachable = [machine.initial, ...machine.transitions.map((t) => t.to)];
    for (const state of states.filter((s) => !reachable.includes(s))) {
        fail('E6', `no transition leads to the state "${state}"`);
    }
    for (const event of duplicates(moves)) fail('E8', `"${event}" has more than one transition`);
    for (const event of new Set(machine.neutral.filter((e) => moves.includes(e)))) {
        fail('E8', `"${event}" is neutral and has a transition`);
    }
    for (const command of duplicates(machine.admits.map((a) => a.command))) {
        fail('E9', `"${command}" stands under admits more than once`);
    }
    for (const state of duplicates(states)) fail('E9', `the state "${state}" is declared more than once`);

    for (const { name, lifecycle } of aggregate.events) {
        // A creating event without a transition leads to the initial state.
        if (lifecycle !== 'create' && !moves.includes(name) && !machine.neutral.includes(name)) {
            findings.warnings.push(at('W1', `"${name}" has no transition and is not neutral`));
        }
    }

    return findings;
};
