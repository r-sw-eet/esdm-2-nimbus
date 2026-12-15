import { type FeelNode, readFeel } from '../../feel/feel.ts';
import { CALLER, objectOf } from '../../lint/accessRules.ts';
import { aggregateInvariants, stateScope } from '../../model/aggregateRules.ts';
import type { Aggregate, BoundaryKey, Command, Event, Field } from '../../model/types.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { GeneratedProject } from '../adapter.ts';
import {
    accessScope,
    CALLER_GUARD_SCOPE,
    compileFeel,
    compilePredicate,
    FEEL_PATH,
    feelImport,
    GUARD_SCOPE,
    readsCaller,
} from './feelTs.ts';
import { allowances, deletes, isJudgedBy } from '../../model/allowances.ts';
import { valueRules } from '../../model/valueRules.ts';
import { relImport } from './queryEmitter.ts';
import type { BoundaryPlan } from '../../model/boundaryPlan.ts';
import { BOUNDARY_STORE_PATH } from './boundaryEmitter.ts';
import { ACCESS_PATH, callerAware, DECIDE_PATH, decideStepsOf } from './decideEmitter.ts';
import { q } from './quote.ts';
import { defaultLiteral, isOpen, literal, tsType, zodWithDefault } from './types.ts';
import type { NimbusEventSourcingDbAdapter } from './nimbusAdapter.ts';
import { updateEntry } from './readEmitter.ts';
import { WRITE_PATH, writeSpec, writeSpecName } from './systemEmitter.ts';

/** The compiled boundary a command is bound to (0007 section 8). */
export function boundTo(adapter: NimbusEventSourcingDbAdapter, command: Command): BoundaryPlan | null {
    return adapter.boundaries.find((b) => b.name === command.boundary && b.context === command.boundedContext) ?? null;
}

/** True when the command is bound to a FEEL boundary or appends an event that one consults (0007 §3). */
export function consultedBy(adapter: NimbusEventSourcingDbAdapter, aggregate: Aggregate, command: Command): boolean {
    return adapter.boundaries.some((plan) => isJudgedBy(plan, aggregate, command));
}

/** A shell handler whose write goes through the boundary check, re-deciding on a lost race. */
export function boundaryShellHandler(
    adapter: NimbusEventSourcingDbAdapter,
    aggregate: Aggregate,
    command: Command,
): string[] {
    const idProp = camel(aggregate.identityField);
    const fn = camel(command.name);
    const cmdClass = studly(command.name);
    const create = command.lifecycle === 'create';
    const file = shellFile(adapter, aggregate, command);
    const callerId = create && usesCallerId(aggregate, command);
    const bound = boundTo(adapter, command);
    const shell = callerShell(adapter, aggregate, command, file);
    const lines = [
        ...(create ? [] : [adapter.coreImport(absenceGuard(aggregate, command, '').length > 0)]),
        ...(create ? [] : adapter.mutateHandlerHeader()),
        ...(create
            ? [
                'import { alreadyCreated, ' + (callerId ? 'assertSafeId, ' : '') +
                "caused, causationOf, mintedId, pristine } from '" +
                relImport(file, DECIDE_PATH) + "';",
            ]
            : [decideImport(file, false)]),
        "import { mutateChecked } from '" + relImport(file, BOUNDARY_STORE_PATH) + "';",
        'import { ' + cmdClass + 'Command, decide' + cmdClass + " } from '../../core/commands/" + fn +
        ".command.ts';",
        ...shell.imports,
        ...decideStepsOf(adapter.model, command, file, '').imports,
    ];
    if (create) {
        lines.push(
            "import { initial, subject } from '../../core/domain/" + camel(aggregate.name) +
                ".state.ts';",
        );
    } else {
        lines.push("import { fold } from '../../core/domain/" + camel(aggregate.name) + ".state.ts';");
    }
    lines.push('');
    lines.push(
        'export const run' + cmdClass + ' = async (command: ' + cmdClass + 'Command' + shell.parameter + ') => {',
    );
    if (callerId) lines.push('    assertSafeId(command.data.' + idProp + ', command);');
    lines.push('    const causation = causationOf(command);');
    if (create) {
        // Minted once, outside the attempts: every re-decision names the same subject.
        lines.push(
            '    const state = initial(' +
                (callerId
                    ? 'command.data.' + idProp + ' ?? mintedId(causationOf(command))'
                    : 'mintedId(causationOf(command))') +
                ');',
            ...(shell.parameter === '' ? [] : permitLine(aggregate, command, '    ')),
            ...replayedCreate(idProp),
            ...decideStepsOf(adapter.model, command, file, '    ').lines,
        );
    }
    // A create decides without reading, so its attempt has nothing to await.
    lines.push('    return await mutateChecked(' + q(command.name) + ', ' + (create ? '() => {' : 'async () => {'));
    if (create) {
        lines.push('        const events = ' + decided(adapter, aggregate, command, 'causation') + ';');
        lines.push('');
        lines.push('        return Promise.resolve({');
        lines.push('            events,');
        lines.push('            preconditions: [pristine(events[0].subject)],');
        lines.push('            result: { ' + idProp + ': state.' + idProp + ' },');
        lines.push('        });');
    } else {
        lines.push(...decision(adapter, aggregate, command, '        '));
    }
    const allowed = allowances(aggregate, command, adapter.boundaries).boundaries;
    const rules = [
        ...(bound === null ? [] : [
            'bound: { boundary: ' + q(bound.name) + ', keys: { ' +
            bound.keys.map((key) => q(key.name) + ': ' + keyValue(key, idProp)).join(', ') + ' } }',
        ]),
        ...(allowed.size === 0 ? [] : ['allowed: ' + JSON.stringify(Object.fromEntries(allowed))]),
    ];
    lines.push(rules.length === 0 ? '    });' : '    }, { ' + rules.join(', ') + ' });');
    lines.push('};');

    return lines;
}

/** The compiled access rule of a command (0004 section 4), or null without one. */
export function accessRule(aggregate: Aggregate, command: Command): FeelNode | null {
    if (command.door.access === null) return null;
    const { node } = readFeel(command.door.access, {
        caller: CALLER,
        data: objectOf(command.data),
        state: objectOf(aggregate.state),
    }, 'predicate');
    if (node === null) throw new Error(`the access rule of ${command.name} is checked before it is compiled`);
    return node;
}

/** R15-14: the access rule between the load of the state and the decider; a create judges a null state. */
export function permitLine(aggregate: Aggregate, command: Command, indent: string): string[] {
    const node = accessRule(aggregate, command);
    if (node === null) return [];
    const create = command.lifecycle === 'create';
    return [indent + 'permit(' + q(command.name) + ', caller, () => ' + compileFeel(node, accessScope(create)) + ');'];
}

/** The imports and the signature a shell handler needs to know its caller (0004); none for an app without callers. */
export function callerShell(
    adapter: NimbusEventSourcingDbAdapter,
    aggregate: Aggregate,
    command: Command,
    file: string,
): { imports: string[]; parameter: string } {
    if (!callerAware(adapter.model)) return { imports: [], parameter: '' };
    const names = ['callerOf', ...(command.door.access === null ? [] : ['permit']), 'stamped', 'type Caller'];
    const ruled = permitLine(aggregate, command, '').join('');
    return {
        imports: [
            'import { ' + names.join(', ') + " } from '" + relImport(file, ACCESS_PATH) + "';",
            ...feelImport(ruled, relImport(file, FEEL_PATH)),
        ],
        parameter: ', caller: Caller = callerOf(command)',
    };
}

/** The events of a decision, named by their cause and, in an app with callers, by their caller (R15-12). */
export function decided(
    adapter: NimbusEventSourcingDbAdapter,
    aggregate: Aggregate,
    command: Command,
    causation: string,
): string {
    const events = 'caused(decide' + studly(command.name) + '(state, command' +
        (deciderTakesCaller(aggregate, command) ? ', caller' : '') + '), ' + causation + ')';
    return callerAware(adapter.model) ? 'stamped(' + events + ', caller)' : events;
}

/** The guard of the command reads `caller` (R15-13): the decider takes it. */
export function guardReadsCaller(aggregate: Aggregate, command: Command): boolean {
    const when = command.lifecycle === 'create' ? null : aggregate.stateMachine?.admitFor(command.name)?.when ?? null;
    return when !== null && when !== '' && readsCaller(readFeel(when, stateScope(aggregate), 'predicate').node);
}

/** An invariant of the aggregate reads `caller` (R15-13). */
export function invariantsReadCaller(aggregate: Aggregate): boolean {
    return aggregateInvariants(aggregate).rules.some((rule) => readsCaller(rule.node));
}

export function deciderTakesCaller(aggregate: Aggregate, command: Command): boolean {
    return guardReadsCaller(aggregate, command) ||
        invariantsReadCaller(aggregate) && !deletes(aggregate, command) && command.publishes.length > 0;
}

/** A command that may name the identity it creates. */
export function usesCallerId(aggregate: Aggregate, command: Command): boolean {
    return !aggregate.free && command.data.has(aggregate.identityField);
}

/** No rule judges a reaction's create that already took effect: its own event is part of the state by then. */
export function replayedCreate(idProp: string): string[] {
    return [
        '    if (await alreadyCreated(subject(state.' + idProp + '), causationOf(command))) {',
        '        return { ' + idProp + ': state.' + idProp + ' };',
        '    }',
    ];
}

export function shellFile(adapter: NimbusEventSourcingDbAdapter, aggregate: Aggregate, command: Command): string {
    return adapter.writeBase(aggregate) + '/shell/commands/' + camel(command.name) + '.command.ts';
}

export function decideImport(file: string, withWrite: boolean): string {
    const names = [
        'alreadyDone',
        'caused',
        'causationOf',
        ...(withWrite ? ['mutate'] : []),
        'onVersion',
        'replayed',
        'subjectEvents',
        'subjectId',
        'type Version',
        'versionOf',
    ];

    return [
        'import {',
        ...names.map((name) => '    ' + name + ','),
        "} from '" + relImport(file, DECIDE_PATH) + "';",
    ]
        .join('\n');
}

/** Replays the subject and decides; the append holds only on the version this replay read. */
export function decision(
    adapter: NimbusEventSourcingDbAdapter,
    aggregate: Aggregate,
    command: Command,
    indent: string,
): string[] {
    const idProp = camel(aggregate.identityField);
    const ev = adapter.storeEventVar();
    // 1005: a custom stub runs after the access rule and before every guard, so it reads the folded state.
    const steps = decideStepsOf(adapter.model, command, shellFile(adapter, aggregate, command), indent).lines;

    return [
        // An id of another JSON kind has no events, so the mutate reads it as an unknown subject.
        indent + 'const id = subjectId(command.data.' + idProp + ');',
        indent + 'const loaded: Event[] = [];',
        indent + 'let version: Version = null;',
        indent + 'for await (',
        indent + '    const ' + ev + ' of subjectEvents(',
        indent + '        ' + q(adapter.subjectRoot(aggregate)) + ',',
        indent + '        id,',
        indent + '    )',
        indent + ') {',
        // 0017 rule 9: a reaction handled again after a restart must not take effect twice.
        indent + '    if (replayed(' + ev + ', causation)) {',
        indent + '        return alreadyDone({ ' + idProp + ': id });',
        indent + '    }',
        indent + '    loaded.push(' + adapter.toNimbusEventFn() + '(' + ev + '));',
        indent + '    version = versionOf(' + ev + ');',
        indent + '}',
        // R15-1: the access rule answers before any guard, the absence of the subject included.
        ...(callerAware(adapter.model)
            ? [
                indent + 'const state = fold(id, loaded);',
                ...permitLine(aggregate, command, indent),
                ...steps,
                ...absenceGuard(aggregate, command, indent),
            ]
            : steps.length === 0
            ? [...absenceGuard(aggregate, command, indent), indent + 'const state = fold(id, loaded);']
            : [indent + 'const state = fold(id, loaded);', ...steps, ...absenceGuard(aggregate, command, indent)]),
        indent + 'const events = ' + decided(adapter, aggregate, command, 'causation') + ';',
        '',
        indent + 'return {',
        indent + '    events,',
        indent + '    preconditions: [onVersion(events[0].subject, version)],',
        indent + '    result: { ' + idProp + ': state.' + idProp + ' },',
        indent + '};',
    ];
}

export function emitState(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    aggregate: Aggregate,
): void {
    const type = studly(aggregate.name) + 'State';
    const idProp = camel(aggregate.identityField);
    const sm = aggregate.stateMachine;
    const invariants = aggregateInvariants(aggregate).rules;

    const file = adapter.writeBase(aggregate) + '/core/domain/' + camel(aggregate.name) + '.state.ts';
    const imports = [
        "import { Event } from '@nimbus-cqrs/core';",
        'import { illegalTransition' + (invariants.length > 0 ? ', invariantViolation' : '') + " } from '" +
        relImport(file, 'src/shared/errors.ts') + "';",
    ];
    for (const event of aggregate.events) {
        imports.push(
            'import { is' + studly(event.name) + "Event } from '../events/" + camel(event.name) + ".event.ts';",
        );
    }

    const lines = [...imports];
    lines.push('');
    lines.push('export type ' + type + ' = {');
    lines.push('    ' + idProp + ': string;');
    for (const field of aggregate.nonIdentityState()) {
        lines.push('    ' + camel(field.name) + '?: ' + tsType(field) + ';');
    }
    if (sm !== null) {
        lines.push('    status?: string;');
    }
    lines.push('};');
    lines.push('');
    lines.push('export const evolve = (');
    lines.push('    state: ' + type + ',');
    lines.push('    event: Event,');
    lines.push('): ' + type + ' => {');

    for (const event of aggregate.events) {
        const guard = 'is' + studly(event.name) + 'Event';
        const assigns = stateAssignments(aggregate, event);
        lines.push('    if (' + guard + '(event)) {');
        lines.push('        return {');
        lines.push('            ...state,');
        for (const assign of assigns) {
            lines.push('            ' + assign);
        }
        lines.push('        };');
        lines.push('    }');
    }

    lines.push('    return state;');
    lines.push('};');
    lines.push('');
    lines.push(
        '/** Before the first event: the defaults of the schema; every other field is null in a rule until an event sets it. */',
    );
    lines.push(
        'export const initial = (id: string): ' + type + ' => ({ ' +
            [
                ...aggregate.nonIdentityState().filter((f) => f.hasDefault).map((f) =>
                    camel(f.name) + ': ' + defaultLiteral(f)
                ),
                idProp + ': id',
            ].join(', ') + ' });',
    );
    lines.push('');
    lines.push('/** The state of one instance from its events, oldest first; no status while it has none. */');
    lines.push(
        'export const fold = (id: string, events: readonly Event[]): ' + type + ' =>',
    );
    lines.push('    events.reduce<' + type + '>(evolve, initial(id));');
    lines.push('');
    lines.push('export const subject = (id: string): string => `' + adapter.subjectRoot(aggregate) + '/${id}`;');
    lines.push('');
    lines.push('/** 0001: a command is admitted only while the instance is in one of its `from` states. */');
    lines.push(
        'export const admit = (command: string, state: { status?: string }, from: readonly string[]): void => {',
    );
    lines.push("    if (!from.includes(state.status ?? '')) {");
    lines.push('        throw illegalTransition(command, state.status);');
    lines.push('    }');
    lines.push('};');
    if (invariants.length > 0) {
        // R15-13: an invariant that reads `caller` judges the state for the caller of the command.
        const called = invariantsReadCaller(aggregate);
        const scope = called ? CALLER_GUARD_SCOPE : GUARD_SCOPE;
        lines.push(
            '',
            'const INVARIANTS: { name: string; holds: (state: ' + type + (called ? ', caller: Caller' : '') +
                ') => boolean }[] = [',
            ...invariants.map((i) =>
                '    { name: ' + q(i.name) + ', holds: (state' + (called ? ', caller' : '') + ') => ' +
                compilePredicate(i.node, scope) + ' },'
            ),
            '];',
            '',
            '/** 0002: the events of a command are refused when the state they lead to breaks an invariant. */',
            'export const keepInvariants = (',
            '    command: string,',
            '    state: ' + type + ',',
            '    events: readonly Event[],',
            '    allowed: readonly string[] = [],',
            ...(called ? ['    caller: Caller = ANONYMOUS,'] : []),
            '): void => {',
            '    const next = events.reduce<' + type + '>(evolve, state);',
            '    // An allowed one does not stop the command while it is broken already.',
            '    const broken = INVARIANTS.find(({ name, holds }) =>',
            '        !holds(next' + (called ? ', caller' : '') + ') && !(allowed.includes(name) && !holds(state' +
                (called ? ', caller' : '') + '))',
            '    );',
            '    if (broken !== undefined) {',
            '        throw invariantViolation(command, broken.name);',
            '    }',
            '};',
        );
        lines.unshift(...feelImport(lines.join('\n'), relImport(file, FEEL_PATH)));
        if (called) lines.unshift("import { ANONYMOUS, type Caller } from '" + relImport(file, ACCESS_PATH) + "';");
    }

    project.add(file, adapter.file(lines));
}

/** The `key: value,` reducer assignments for an event. */
export function stateAssignments(aggregate: Aggregate, event: Event): string[] {
    const out: string[] = [];
    if (event.lifecycle === 'create') {
        for (const { name } of aggregate.nonIdentityState()) {
            const field = event.data.field(name);
            if (field === null) continue;
            const value = 'event.data.' + camel(name);
            out.push(
                field.hasDefault && !field.required
                    ? camel(name) + ': ' + value + ' === undefined ? ' + defaultLiteral(field) + ' : ' + value + ','
                    : updateEntry(field),
            );
        }
    } else if (event.lifecycle !== 'delete') {
        for (const field of event.data) {
            if (field.name === aggregate.identityField || !aggregate.state.has(field.name)) {
                continue;
            }
            out.push(updateEntry(field));
        }
    }

    if (aggregate.stateMachine !== null) {
        let target = aggregate.stateMachine.transitionTarget(event.name);
        if (target === null && event.lifecycle === 'create') {
            target = aggregate.stateMachine.initial;
        }
        if (target !== null) {
            out.push('status: ' + q(target) + ',');
        }
    }

    return out;
}

// ---- write: events -----------------------------------------------------

export function emitEvents(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    aggregate: Aggregate,
): void {
    for (const event of aggregate.events) {
        const eventClass = studly(event.name);
        const eventConst = snake(event.name).toUpperCase() + '_EVENT_TYPE';

        const lines = [
            "import { eventSchema } from '@nimbus-cqrs/core';",
            "import { z } from 'zod';",
            '',
            'export const ' + eventConst + ' = ' + q(event.type) + ';',
            '',
            'export const ' + camel(event.name) + 'EventDataSchema = z.object({',
        ];
        for (const field of event.data) {
            lines.push(
                '    ' + camel(field.name) + ': ' + zodWithDefault(field) +
                    (field.required || field.hasDefault ? '' : '.optional()') + ',',
            );
        }
        lines.push('});');
        lines.push('');
        lines.push('export const ' + camel(event.name) + 'EventSchema = eventSchema.extend({');
        lines.push('    type: z.literal(' + eventConst + '),');
        lines.push('    data: ' + camel(event.name) + 'EventDataSchema,');
        lines.push('});');
        lines.push('export type ' + eventClass + 'Event = z.infer<typeof ' + camel(event.name) + 'EventSchema>;');
        lines.push('');
        lines.push('export const is' + eventClass + 'Event = (');
        lines.push('    event: { type: string },');
        lines.push('): event is ' + eventClass + 'Event => {');
        lines.push('    return event.type === ' + eventConst + ';');
        lines.push('};');

        project.add(
            adapter.writeBase(aggregate) + '/core/events/' + camel(event.name) + '.event.ts',
            adapter.file(lines),
        );
    }
}

// ---- write: core command (pure decider) -------------------------------

export function emitCoreCommands(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    aggregate: Aggregate,
): void {
    const idProp = camel(aggregate.identityField);

    for (const command of aggregate.commands) {
        const events = command.publishes.map((name) => aggregate.event(name)).filter((e): e is Event => e !== null);
        if (events.length === 0) {
            continue;
        }
        // With its last event the aggregate and its rules end.
        const guarded = aggregateInvariants(aggregate).rules.length > 0 && !deletes(aggregate, command);
        const allowed = allowances(aggregate, command, adapter.boundaries).invariants;

        const cmdClass = studly(command.name);
        const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
        const fn = camel(command.name);
        const guard = guardLines(aggregate, command);
        const rules = valueRules(aggregate, command);
        const open = [...command.data].filter((field) =>
            isOpen(field) && !(usesCallerId(aggregate, command) && field.name === aggregate.identityField)
        );
        const doored = rules.size > 0 || open.length > 0;
        const takesCaller = deciderTakesCaller(aggregate, command);

        const imports = [
            'import { commandSchema, createEvent' + (guard.needsException ? ', Exception' : '') +
            " } from '@nimbus-cqrs/core';",
            "import { z } from 'zod';",
            'import { ' + (guard.admits ? 'admit, ' : '') + (guarded ? 'keepInvariants, ' : '') +
            studly(aggregate.name) +
            'State, subject } from ' +
            "'../domain/" + camel(aggregate.name) + ".state.ts';",
            ...[...new Set(events)].flatMap((event) => [
                'import {',
                '    ' + snake(event.name).toUpperCase() + '_EVENT_TYPE,',
                '    ' + studly(event.name) + 'Event,',
                "} from '../events/" + camel(event.name) + ".event.ts';",
            ]),
            ...(doored
                ? [
                    "import { atDoor } from '" +
                    relImport(
                        adapter.writeBase(aggregate) + '/core/commands/' + fn + '.command.ts',
                        'src/shared/door.ts',
                    ) + "';",
                ]
                : []),
            ...feelImport(
                guard.lines.join('\n'),
                relImport(adapter.writeBase(aggregate) + '/core/commands/' + fn + '.command.ts', FEEL_PATH),
            ),
            ...(takesCaller
                ? [
                    "import { ANONYMOUS, type Caller } from '" +
                    relImport(adapter.writeBase(aggregate) + '/core/commands/' + fn + '.command.ts', ACCESS_PATH) +
                    "';",
                ]
                : []),
        ];

        const lines = [...imports];
        lines.push('');
        lines.push('export const ' + cmdConst + ' = ' + q(adapter.cmdType(command)) + ';');
        lines.push('');
        lines.push('export const ' + fn + 'InputSchema = z.object({');
        for (const field of command.data) {
            // The identity keeps only its presence in the schema: a wrong-typed value is judged by
            // assert_safe_id on a create (INVALID_ID) or read as an unknown subject on a mutate.
            const z = usesCallerId(aggregate, command) && field.name === aggregate.identityField
                ? 'z.json()'
                : zodWithDefault(field);
            lines.push(
                '    ' + camel(field.name) + ': ' + z + (field.required || field.hasDefault ? '' : '.optional()') +
                    ',',
            );
        }
        lines.push('});');
        lines.push('');
        lines.push(
            'export const ' + fn + 'CommandSchema = ' + (doored ? 'atDoor(' : '') + 'commandSchema.extend({',
        );
        lines.push('    type: z.literal(' + cmdConst + '),');
        lines.push('    data: ' + fn + 'InputSchema,');
        lines.push('})' + (doored ? ', {' : ';'));
        if (doored) {
            for (const [name, rule] of rules) lines.push('    ' + camel(name) + ': ' + JSON.stringify(rule) + ',');
            lines.push('}, ' + JSON.stringify(open.map((field) => camel(field.name))) + ');');
        }
        lines.push('export type ' + cmdClass + 'Command = z.infer<typeof ' + fn + 'CommandSchema>;');
        lines.push('');
        lines.push('export const decide' + cmdClass + ' = (');
        lines.push('    state: ' + studly(aggregate.name) + 'State,');
        lines.push('    command: ' + cmdClass + 'Command,');
        if (takesCaller) lines.push('    caller: Caller = ANONYMOUS,');
        lines.push('): [' + events.map((event) => studly(event.name) + 'Event').join(', ') + '] => {');
        for (const g of guard.lines) {
            lines.push(g);
        }
        const names = events.map((_, index) => events.length === 1 ? 'event' : 'event' + (index + 1));
        events.forEach((event, index) => {
            lines.push('    const ' + names[index] + ' = createEvent<' + studly(event.name) + 'Event>({');
            lines.push('        type: ' + snake(event.name).toUpperCase() + '_EVENT_TYPE,');
            lines.push('        source: command.source,');
            lines.push('        correlationid: command.correlationid,');
            lines.push('        subject: subject(state.' + idProp + '),');
            lines.push('        data: {');
            for (const assign of eventData(adapter, aggregate, command, event)) {
                lines.push('            ' + assign);
            }
            lines.push('        },');
            lines.push('    });');
        });
        if (guarded) {
            lines.push(
                '    keepInvariants(' + q(command.name) + ', state, [' + names.join(', ') + ']' +
                    (allowed.length === 0 && !invariantsReadCaller(aggregate) ? '' : ', ' + JSON.stringify(allowed)) +
                    (invariantsReadCaller(aggregate) ? ', caller' : '') + ');',
            );
        }
        lines.push('');
        lines.push('    return [' + names.join(', ') + '];');
        lines.push('};');

        project.add(adapter.writeBase(aggregate) + '/core/commands/' + fn + '.command.ts', adapter.file(lines));
    }
}

/** The `key: value,` entries for the emitted event's data. */
export function eventData(
    adapter: NimbusEventSourcingDbAdapter,
    aggregate: Aggregate,
    command: Command,
    event: Event,
): string[] {
    const out: string[] = [];
    const create = command.lifecycle === 'create';
    if (aggregate.free) return freeEventData(adapter, command, event, camel(aggregate.identityField));
    for (const field of event.data) {
        const fieldCamel = camel(field.name);
        if (field.name === aggregate.identityField) {
            out.push(fieldCamel + ': state.' + camel(aggregate.identityField) + ',');
        } else if (command.data.has(field.name)) {
            out.push(fieldCamel + ': ' + commandValue(command, field) + ',');
        } else if (!create && aggregate.state.has(field.name)) {
            // A stream of an older model may lack what the state needs today; its commands still work.
            out.push(
                fieldCamel + ': state.' + fieldCamel +
                    (field.required || field.hasDefault ? ' ?? ' + defaultLiteral(field) : '') + ',',
            );
        } else if (field.hasDefault) {
            out.push(fieldCamel + ': ' + defaultLiteral(field) + ',');
        }
    }

    return out;
}

/** 0007 section 8: a field of a free-standing event comes from the command, else from the key of its name. */
export function freeEventData(
    adapter: NimbusEventSourcingDbAdapter,
    command: Command,
    event: Event,
    idProp: string,
): string[] {
    const keys =
        adapter.model?.boundaries.find((b) =>
            b.name === command.boundary && b.boundedContext === command.boundedContext
        )?.keys ?? [];

    return event.data.fields.flatMap((field) => {
        const name = camel(field.name);
        const key = keys.find((k) => k.name === field.name);
        if (command.data.has(field.name)) return [name + ': ' + commandValue(command, field) + ','];
        if (key !== undefined) return [name + ': ' + keyValue(key, idProp) + ','];
        return field.hasDefault ? [name + ': ' + defaultLiteral(field) + ','] : [];
    });
}

/**
 * Decider guards from the state machine (0001) and FEEL preconditions (0002),
 * compiled to TypeScript. Create commands carry no guards.
 */
export function guardLines(
    aggregate: Aggregate,
    command: Command,
): { lines: string[]; needsException: boolean; admits: boolean } {
    if (command.lifecycle === 'create' || aggregate.stateMachine === null) {
        return { lines: [], needsException: false, admits: false };
    }
    const admit = aggregate.stateMachine.admitFor(command.name);
    const from = aggregate.stateMachine.admittedIn(command.name).map((s) => q(s)).join(', ');
    const lines = ['    admit(' + q(command.name) + ', state, [' + from + ']);', ''];
    const checks = lines.length;
    if (admit !== null && admit.when !== null && admit.when !== '') {
        const { node } = readFeel(admit.when, stateScope(aggregate), 'predicate');
        const expr = compilePredicate(node!, readsCaller(node) ? CALLER_GUARD_SCOPE : GUARD_SCOPE);
        lines.push('    if (!' + expr + ') {');
        lines.push('        throw new Exception(');
        lines.push('            ' + q('CONFLICT') + ',');
        lines.push('            ' + q(command.name + ' requires: ' + admit.when) + ',');
        lines.push('            { errorCode: ' + q('GUARD_VIOLATION') + ', command: ' + q(command.name) + ' },');
        lines.push('            409,');
        lines.push('        );');
        lines.push('    }');
        lines.push('');
    }

    return { lines, needsException: lines.length > checks, admits: true };
}

/** True when the decider's state-machine check already rejects a subject without events. */
export function deciderRejectsAbsence(aggregate: Aggregate): boolean {
    return aggregate.stateMachine !== null;
}

/**
 * Rejects a mutate on a subject without events the way the state machine does ("undefined"),
 * for commands no `from` list guards; the store precondition alone answers 500 or a store-specific 409.
 */
export function absenceGuard(aggregate: Aggregate, command: Command, indent: string): string[] {
    if (deciderRejectsAbsence(aggregate)) {
        return [];
    }

    return [
        indent + 'if (version === null) {',
        indent + '    throw new Exception(',
        indent + '        ' + q('CONFLICT') + ',',
        indent + '        ' + q(command.name + ' is not allowed while "undefined"') + ',',
        indent + '        { errorCode: ' + q('ILLEGAL_TRANSITION') + ', command: ' + q(command.name) + ' },',
        indent + '        409,',
        indent + '    );',
        indent + '}',
    ];
}

// ---- write: shell command (handler) -----------------------------------

export function emitShellCommands(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    aggregate: Aggregate,
): void {
    const idProp = camel(aggregate.identityField);

    for (const command of aggregate.commands) {
        const fn = camel(command.name);
        const cmdClass = studly(command.name);
        const create = command.lifecycle === 'create';
        const file = shellFile(adapter, aggregate, command);

        let lines: string[];
        if (consultedBy(adapter, aggregate, command)) {
            lines = boundaryShellHandler(adapter, aggregate, command);
        } else if (create) {
            const callerId = usesCallerId(aggregate, command);
            const judged = aggregateInvariants(aggregate).rules.length > 0;
            const shell = callerShell(adapter, aggregate, command, file);
            lines = [
                'import { ' + (judged ? 'alreadyCreated, ' : '') + (callerId ? 'assertSafeId, ' : '') +
                "caused, causationOf, create, mintedId } from '" +
                relImport(file, DECIDE_PATH) + "';",
                'import { ' + cmdClass + 'Command, decide' + cmdClass + " } from '../../core/commands/" + fn +
                ".command.ts';",
                'import { initial' + (judged ? ', subject' : '') + " } from '../../core/domain/" +
                camel(aggregate.name) + ".state.ts';",
                ...shell.imports,
                ...decideStepsOf(adapter.model, command, file, '').imports,
                '',
                'export const run' + cmdClass + ' = async (command: ' + cmdClass + 'Command' + shell.parameter +
                ') => {',
                ...(callerId ? ['    assertSafeId(command.data.' + idProp + ', command);', ''] : []),
                // A caller-assigned identity makes the create idempotent (a re-issued id answers
                // 409 SUBJECT_NOT_PRISTINE); an absent or omitted identity field falls back to minting.
                '    const state = initial(' +
                (callerId
                    ? 'command.data.' + idProp + ' ?? mintedId(causationOf(command))'
                    : 'mintedId(causationOf(command))') +
                ');',
                ...(shell.parameter === '' ? [] : permitLine(aggregate, command, '    ')),
                ...(judged ? replayedCreate(idProp) : []),
                ...decideStepsOf(adapter.model, command, file, '    ').lines,
                '',
                '    const events = ' + decided(adapter, aggregate, command, 'causationOf(command)') + ';',
                '',
                '    await create(events);',
                '',
                '    return { ' + idProp + ': state.' + idProp + ' };',
                '};',
            ];
        } else {
            const tracked = absenceGuard(aggregate, command, '').length > 0;
            const shell = callerShell(adapter, aggregate, command, file);
            lines = [
                adapter.coreImport(tracked),
                ...adapter.mutateHandlerHeader(),
                decideImport(file, true),
                'import { ' + cmdClass + 'Command, decide' + cmdClass + " } from '../../core/commands/" + fn +
                ".command.ts';",
                "import { fold } from '../../core/domain/" + camel(aggregate.name) + ".state.ts';",
                ...shell.imports,
                ...decideStepsOf(adapter.model, command, file, '').imports,
                '',
                'export const run' + cmdClass + ' = async (command: ' + cmdClass + 'Command' + shell.parameter +
                ') => {',
                '    const causation = causationOf(command);',
                '    return await mutate(' + q(command.name) + ', async () => {',
                ...decision(adapter, aggregate, command, '        '),
                '    });',
                '};',
            ];
        }

        project.add(file, adapter.file(lines));
    }
}

export function emitCommandRegistry(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    aggregate: Aggregate,
): void {
    const register = 'register' + studly(aggregate.name) + 'Commands';

    const file = adapter.writeBase(aggregate) + '/shell/commands/' + register + '.ts';
    const specs = aggregate.commands.flatMap((command) => {
        const spec = adapter.model === null ? null : writeSpec(adapter.model, aggregate, command, file);
        return spec === null ? [] : [{ command, ...spec }];
    });
    const lines = ["import { getRouter } from '@nimbus-cqrs/core';"];
    if (specs.length > 0) {
        const none = specs.some((s) => s.spec.includes('noCustomValues('));
        lines.push(
            'import { around, ' + (none ? 'noCustomValues, ' : '') + "type WriteSpec } from '" +
                relImport(file, WRITE_PATH) + "';",
        );
        lines.push(...new Set(specs.flatMap((s) => s.imports)));
    }
    for (const command of aggregate.commands) {
        const fn = camel(command.name);
        const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
        lines.push('import {');
        lines.push('    ' + cmdConst + ',');
        lines.push('    ' + fn + 'CommandSchema,');
        lines.push("} from '../../core/commands/" + fn + ".command.ts';");
        lines.push('import { run' + studly(command.name) + " } from './" + fn + ".command.ts';");
    }
    for (const { command, spec } of specs) {
        lines.push('', 'const ' + writeSpecName(command) + ': WriteSpec<Record<string, unknown>> = ' + spec + ';');
    }
    lines.push('');
    lines.push('export const ' + register + ' = () => {');
    lines.push("    const router = getRouter('commandRouter');");
    lines.push('');
    for (const command of aggregate.commands) {
        const fn = camel(command.name);
        const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
        lines.push('    router.register(');
        lines.push('        ' + cmdConst + ',');
        const run = 'run' + studly(command.name);
        const wrapped = specs.some((s) => s.command === command);
        lines.push('        ' + (wrapped ? 'around(' + writeSpecName(command) + ', ' + run + ')' : run) + ',');
        lines.push('        ' + fn + 'CommandSchema,');
        lines.push('    );');
        lines.push('');
    }
    lines.push('};');

    project.add(file, adapter.file(lines));
}

/** What a command gives a field of its event: the default of the event stands in for an optional field left out. */
export const commandValue = (command: Command, field: Field): string => {
    const value = 'command.data.' + camel(field.name);
    const given = command.data.field(field.name);

    return given === null || given.required || given.hasDefault || !field.hasDefault
        ? value
        : value + ' ?? ' + defaultLiteral(field);
};

/** 0007 section 8: the value a key has for a command bound to its boundary. */
export const keyValue = (key: BoundaryKey, idProp: string): string =>
    key.source === 'command-payload'
        ? 'command.data.' + camel(key.field ?? key.name)
        : key.source === 'static'
        ? literal(key.value)
        : 'state.' + idProp;
