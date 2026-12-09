// 0001 "esdm lint rules this enables": the generator-side rule set over a resolved state machine.

import { assertEquals } from '@std/assert';
import { stateMachineFindings } from '../src/lint/stateMachineRules.ts';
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
    stateMachineFindings(aggregate, machine).errors.map((error) => error.split(':')[0]);

Deno.test('a well-formed machine carries no error', () => {
    assertEquals(
        stateMachineFindings(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), machine()).errors,
        [],
    );
});

Deno.test('a transition on an event the aggregate does not emit is an error', () => {
    const m = machine({ transitions: [new Transition('task-added', 'open'), new Transition('nope', 'done')] });
    assertEquals(codes(aggregate(['task-added'], ['do-task', 'end-task']), m), ['0001 E2']);
});

Deno.test('an admit for a command that does not exist is an error', () => {
    const m = machine({ admits: [new Admit('do-task', ['open'], null), new Admit('ghost', ['open'], null)] });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), m), ['0001 E3']);
});

Deno.test('a to or from that names no declared state is an error', () => {
    const to = machine({ transitions: [new Transition('task-added', 'nowhere'), new Transition('task-done', 'done')] });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), to), ['0001 E4']);
    const from = machine({
        admits: [new Admit('do-task', ['ghost'], null), new Admit('end-task', ['open'], null)],
    });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), from), ['0001 E4']);
});

Deno.test('initial outside the states is an error', () => {
    assertEquals(
        codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), machine({ initial: 'ghost' })),
        ['0001 E4'],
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
        '0001 E5',
    ]);
});

Deno.test('a create may name a final state, but no undeclared one', () => {
    const from = (state: string) =>
        machine({ admits: [new Admit('add-task', [state], null), new Admit('do-task', ['open'], null)] });
    const known = aggregate(['task-added', 'task-done'], ['add-task', 'do-task']);
    assertEquals(codes(known, from('done')), []);
    assertEquals(codes(known, from('ghost')), ['0001 E4']);
});

Deno.test('an unreachable non-initial state is an error', () => {
    const m = machine({
        states: [new State('open', false), new State('done', true), new State('island', false)],
        transitions: [new Transition('task-added', 'open'), new Transition('task-done', 'done')],
    });
    assertEquals(codes(aggregate(['task-added', 'task-done'], ['do-task', 'end-task']), m), ['0001 E6']);
});

Deno.test('coverage: an event that changes and is in no transition warns', () => {
    const known = aggregate(['task-added', 'task-done'], ['do-task', 'end-task']);
    known.events.push(event('task-renamed', 'mutate'));
    const { errors, warnings } = stateMachineFindings(known, machine());
    assertEquals([errors, warnings.map((w) => w.split(':')[0])], [[], ['0001 W1']]);
});

Deno.test('determinism: two events may lead into one state, one event not into two', () => {
    const known = aggregate(['task-added', 'task-done', 'task-finished'], ['do-task', 'end-task']);
    const added = new Transition('task-added', 'open');
    const done = new Transition('task-done', 'done');
    assertEquals(codes(known, machine({ transitions: [added, done, new Transition('task-finished', 'done')] })), []);
    assertEquals(codes(known, machine({ transitions: [added, done, new Transition('task-done', 'open')] })), [
        '0001 E8',
    ]);
});
