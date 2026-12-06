// 0001 "esdm lint rules this enables": the generator-side rule set over a resolved state machine.

import { assertEquals } from '@std/assert';
import { stateMachineRuleErrors } from '../src/lint/stateMachineRules.ts';
import {
    Admit,
    Aggregate,
    Command,
    Event,
    lifecycleFromName,
    Schema,
    State,
    StateMachine,
    Transition,
} from '../src/model/types.ts';
import type { Lifecycle } from '../src/model/types.ts';

const schema = Schema.fromRaw({ type: 'object', properties: {} });

const event = (name: string, lifecycle: Lifecycle = 'create'): Event => {
    return new Event(name, 'd', 'ctx', 'task', schema, lifecycle, 'ctx.task.' + name);
};
const command = (name: string, publishes: string[]): Command => {
    return new Command(name, 'd', 'ctx', 'task', schema, publishes, lifecycleFromName(name, null));
};

const aggregate = (events: string[], commands: string[]): Aggregate => {
    const aggregate = new Aggregate('task', 'd', 'ctx', 'id', schema);
    aggregate.events = events.map((e) => event(e));
    aggregate.commands = commands.map((c) => command(c, []));
    return aggregate;
};

type MachineOver = {
    initial?: string;
    states?: State[];
    transitions?: Transition[];
    admits?: Admit[];
};

const machine = (over: MachineOver = {}): StateMachine => {
    return new StateMachine(
        'ctx',
        'task',
        over.initial ?? 'open',
        over.states ?? [new State('open', false), new State('done', true)],
        over.transitions ?? [new Transition('task-added', 'open'), new Transition('task-done', 'done')],
        over.admits ?? [new Admit('do-task', ['open'], null), new Admit('end-task', ['open'], null)],
    );
};

const codes = (aggregate: Aggregate, machine: StateMachine): string[] =>
    stateMachineRuleErrors(aggregate, machine).map((error) => error.split(' ')[0]);

Deno.test('a well-formed machine carries no error', () => {
    assertEquals(
        stateMachineRuleErrors(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), machine()),
        [],
    );
});

Deno.test('a transition on an event the aggregate does not emit is an error', () => {
    const m = machine({ transitions: [new Transition('task-added', 'open'), new Transition('nope', 'done')] });
    assertEquals(codes(aggregate(['task-added'], ['do-task', 'end-task']), m), ['0001']);
});

Deno.test('an admit for a command that does not exist is an error', () => {
    const m = machine({ admits: [new Admit('do-task', ['open'], null), new Admit('ghost', ['open'], null)] });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), m), ['0001']);
});

Deno.test('a to or from that names no declared state is an error', () => {
    const to = machine({ transitions: [new Transition('task-added', 'nowhere'), new Transition('task-done', 'done')] });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), to), ['0001']);
    const from = machine({
        admits: [new Admit('do-task', ['ghost'], null), new Admit('end-task', ['open'], null)],
    });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), from), ['0001']);
});

Deno.test('initial outside the states is an error', () => {
    assertEquals(
        codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), machine({ initial: 'ghost' })),
        ['0001'],
    );
});

Deno.test('a transition with a final source is an error', () => {
    const m = machine({
        states: [new State('open', false), new State('done', true), new State('archived', false)],
        transitions: [
            new Transition('task-added', 'open'),
            new Transition('task-done', 'done'),
            new Transition('task-archived', 'archived'),
        ],
        admits: [new Admit('do-task', ['open'], null), new Admit('archive-task', ['done'], null)],
    });
    assertEquals(codes(aggregate(['task-added', 'task-done', 'task-archived'], ['do-task', 'archive-task']), m), [
        '0001',
    ]);
});

Deno.test('an unreachable non-initial state is an error', () => {
    const m = machine({
        states: [new State('open', false), new State('done', true), new State('island', false)],
        transitions: [new Transition('task-added', 'open'), new Transition('task-done', 'done')],
    });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), m), ['0001']);
});

Deno.test('coverage: an emitted event missing from transitions warns', () => {
    const m = machine({ transitions: [new Transition('task-added', 'open')] });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), m), ['0001']);
});

Deno.test('determinism: two unconditional transitions into the same state warn', () => {
    const m = machine({
        transitions: [
            new Transition('task-added', 'open'),
            new Transition('task-done', 'done'),
            new Transition('task-finished', 'done'),
        ],
    });
    assertEquals(codes(aggregate(['task-added', 'task-done', 'task-finished'], ['do-task', 'end-task']), m), ['0001']);
});
