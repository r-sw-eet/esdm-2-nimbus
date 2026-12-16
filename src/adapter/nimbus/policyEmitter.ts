import { conventional, type PolicyPlan } from '../../model/policyPlan.ts';
import type { Aggregate, Command, Event, Field, Model } from '../../model/types.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { GeneratedProject } from '../adapter.ts';
import { compileFeel, compilePredicate, feelImport, mappedField, MAPPING_SCOPE } from './feelTs.ts';
import { q } from './quote.ts';
import { defaultLiteral } from './types.ts';
import type { NimbusEventSourcingDbAdapter, SubscriptionSpec } from './nimbusAdapter.ts';
import { callerAware, partCode } from './decideEmitter.ts';
import { activeParts, v06On } from './parts.ts';
import { collectionNameOf, readModelRemoves } from './readEmitter.ts';
import { commonScope, scopeOf } from '../../feel/feel.ts';
import { relImport } from './queryEmitter.ts';
import { flagsImport, flagsLiteral, reactionWhen, whenPredicate, WRITE_PATH } from './systemEmitter.ts';

// ---- policies (event -> command) --------------------------------------

export function emitPolicy(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    policy: PolicyPlan,
    source: string,
): void {
    const fn = 'on' + studly(policy.name);
    const category = q(fn);
    const aware = callerAware(adapter.model);
    const subscriptionId = q('policy_' + snake(policy.name) + '_1');
    const events = policy.handles.map(({ event }) => event);
    const classes = adapter.eventClasses(events);
    const union = [...new Set(classes.values())].map((c) => c + 'Event').join(' | ');

    // One alias per command: two contexts may name theirs alike.
    const sameName = (command: Command) =>
        policy.emits.some((e) => e.command !== command && e.command.name === command.name);
    const alias = (command: Command) =>
        sameName(command) ? command.boundedContext + '-' + command.aggregate + '-' + command.name : command.name;
    const typeConst = (command: Command) => snake(alias(command)).toUpperCase() + '_COMMAND_TYPE';
    const commandImports = [...new Set(policy.emits)].filter((e, i, all) =>
        all.findIndex((other) => other.command === e.command) === i
    ).flatMap(({ aggregate, command }) => {
        const own = [snake(command.name).toUpperCase() + '_COMMAND_TYPE', studly(command.name) + 'Command'];
        const wanted = [typeConst(command), studly(alias(command)) + 'Command'];
        return [
            'import {',
            ...own.map((name, i) => '    ' + (name === wanted[i] ? name : name + ' as ' + wanted[i]) + ','),
            "} from '" +
            adapter.relFromPolicies(
                adapter.writeBase(aggregate) + '/core/commands/' + camel(command.name) + '.command.ts',
            ) +
            "';",
        ];
    });

    /** What an event gives a command field, or null: the mapping alone when there is one, else the names (0005). */
    const value = (from: { aggregate: Aggregate; event: Event }, field: Field): string | null => {
        const assigned = policy.mapping.get(field.name);
        if (assigned !== undefined) return compileFeel(assigned, MAPPING_SCOPE);
        if (policy.mapping.size > 0) return null;
        const given = conventional(from.aggregate, from.event, field.name);
        return given === null ? null : 'event.data.' + camel(given.name);
    };
    const commandsOf = (from: { aggregate: Aggregate; event: Event }, indent: string): string[] =>
        policy.emits.flatMap(({ command }, index) => [
            indent + 'createCommand<Caused<' + studly(alias(command)) + 'Command>>({',
            indent + '    type: ' + typeConst(command) + ',',
            indent + '    source: ' + q(source) + ',',
            // 1002 section 9: the write side finds this command again when the event is handled twice.
            indent + '    correlationid: causationId(' + subscriptionId + ', event.id, ' + index + '),',
            indent + '    causationid: causationId(' + subscriptionId + ', event.id, ' + index + '),',
            // R15-9: the policy is the system, the person of the trigger stays on record.
            ...(aware ? [indent + '    ...sentBy(' + q(policy.name) + ', event),'] : []),
            indent + '    data: {',
            ...command.data.fields.flatMap((field) => {
                const given = value(from, field) ?? (field.hasDefault ? defaultLiteral(field) : null);
                if (given === null) return [];
                const name = camel(field.name);
                // A mapping that gives nothing leaves the default of the command in place.
                const stands = policy.mapping.has(field.name) && field.hasDefault && !field.required;
                return [
                    ...(stands ? [indent + '        ' + name + ': ' + defaultLiteral(field) + ','] : []),
                    indent + '        ' +
                    (policy.mapping.has(field.name) ? mappedField(name, given, field, name) : name + ': ' + given) +
                    ',',
                ];
            }),
            indent + '    },',
            indent + '}),',
        ]);

    // 1005: a custom stub replaces the mapping; its data is known only when it answers.
    const model = adapter.model;
    const policyDoc = model?.policies.find((p) => p.name === policy.name) ?? null;
    const stubBody = model === null || policyDoc === null
        ? null
        : activeParts().map((part) => part.policyBody?.(model, policyDoc) ?? null).find((b) => b !== null) ?? null;

    // 1002 section 9: a policy is ordered by the aggregate its command acts on, not by the event's subject.
    const targets = stubBody !== null ? policy.handles.map((): string[] => []) : policy.handles.map((from) => [
        ...new Set(policy.emits.flatMap(({ aggregate, command }) => {
            const identity = aggregate.free ? null : command.data.field(aggregate.identityField);
            return identity === null ? [] : value(from, identity) ?? [];
        })),
    ]);
    const raw = adapter.storeEventVar();
    const decoded = (indent: string) =>
        indent + 'const event = ' + adapter.toNimbusEventFn() + '<' + union + '>(' + raw + ');';
    const keyOf = (): string[] => {
        const head = 'export const key' + studly(policy.name) + ' = (';
        if (targets.some((t) => t.length > 1)) {
            return [
                '/** One event acts on several aggregates, so the events are handled one after the other. */',
                head + '_' + raw + ': ' + adapter.storeEventType() + '): string => ' + q(policy.name) + ';',
            ];
        }
        if (targets.every((t) => t.length === 0)) {
            return [
                '/** The command mints its target, a subject no other event acts on: order holds per source subject. */',
                head + raw + ': ' + adapter.storeEventType() + '): string => ' + adapter.rowKeyFallback() + ';',
            ];
        }
        return [
            '/** The aggregate the command acts on: its events are handled in stream order, other targets side by side. */',
            head + raw + ': ' + adapter.storeEventType() + '): string => {',
            decoded('    '),
            ...events.flatMap((event, i) =>
                targets[i].length === 0 ? [] : [
                    '    if (is' + classes.get(event)! + 'Event(event)) {',
                    // The same value the command carries as its identity.
                    '        return String(' + targets[i][0] + ');',
                    '    }',
                ]
            ),
            '',
            '    return ' + adapter.rowKeyFallback() + ';',
            '};',
        ];
    };

    // 1005 (R17-168): the stub's lines bind `data` for the one command the policy sends, checked by its input schema.
    const stubCheckImport = (): string[] => {
        const { aggregate, command } = policy.emits[0];
        return [
            'import { ' + camel(command.name) + "InputSchema as stubDataCheck } from '" +
            adapter.relFromPolicies(
                adapter.writeBase(aggregate) + '/core/commands/' + camel(command.name) + '.command.ts',
            ) + "';",
        ];
    };
    const stubCommandsFor = (body: string[]): string[] => {
        const { command } = policy.emits[0];
        const type = studly(alias(command)) + 'Command';
        return [
            '/** What the policy sends for an event: the command data its custom code stub computes (1005). */',
            'const commandsFor = async (event: ' + union + ') => {',
            ...body.map((line) => (line === '' ? '' : '    ' + line)),
            '',
            '    return [',
            '        createCommand<Caused<' + type + '>>({',
            '            type: ' + typeConst(command) + ',',
            '            source: ' + q(source) + ',',
            '            correlationid: causationId(' + subscriptionId + ', event.id, 0),',
            '            causationid: causationId(' + subscriptionId + ', event.id, 0),',
            ...(aware ? ['            ...sentBy(' + q(policy.name) + ', event),'] : []),
            '            data: data as ' + type + "['data'],",
            '        }),',
            '    ];',
            '};',
        ];
    };

    // 0002 flags section 3: a false `when` skips the reaction for the event, once and for good.
    const when = adapter.model?.policies.find((p) => p.name === policy.name)?.when ?? null;
    const policyFile = 'src/policies/' + camel(policy.name) + '.policy.ts';
    const gate = !reactionWhen(when) || adapter.model === null ? null : whenPredicate(adapter.model, when, {
        event: { type: { is: 'object', of: commonScope(events.map((e) => scopeOf(e.data))) }, ts: 'event.data' },
    });
    const gateLines = gate === null ? [] : [
        '    if (!(await reactionGate(' + q(policy.name) + ', event.id, ' + flagsLiteral + ', (flags) => ' + gate +
        '))) {',
        '        return;',
        '    }',
        '',
    ];
    const stub = stubBody === null ? null : partCode(stubBody.split('\n'), policyFile);
    // R17-80: in a 0.6 app the command is routed inside the span of the event the reaction handles.
    const spanned = v06On();
    const lines = [
        'import { createCommand, getLogger' + (spanned ? '' : ', getRouter') + " } from '@nimbus-cqrs/core';",
        ...(gate === null
            ? []
            : [flagsImport(policyFile), "import { reactionGate } from '" + relImport(policyFile, WRITE_PATH) + "';"]),
        ...adapter.policyStoreImports(),
        "import { classify } from '../shared/failure.ts';",
        'import { type Caused, causationId' + (spanned ? ', routeCaused' : '') + " } from '../shared/reaction.ts';",
        ...(aware ? ["import { sentBy } from '../shared/access.ts';"] : []),
        ...events.flatMap((event) =>
            adapter.eventImport(
                event,
                classes.get(event)!,
                adapter.relFromPolicies(
                    'src/write/' + event.boundedContext + '/' + event.aggregate + '/core/events/' +
                        camel(event.name) + '.event.ts',
                ),
            )
        ),
        ...commandImports,
        ...(stub === null ? [] : [...stub.imports, ...stubCheckImport()]),
        '',
        ...(policy.constraints.length === 0 ? [] : [
            'const CONSTRAINTS: { name: string; holds: (event: ' + union + ') => boolean }[] = [',
            ...policy.constraints.map((c) =>
                '    { name: ' + q(c.name) + ', holds: (event) => ' + compilePredicate(c.node, MAPPING_SCOPE) +
                ' },'
            ),
            '];',
            '',
        ]),
        ...(stub === null
            ? [
                '/** What the policy sends for an event, in the order of the model. */',
                'const commandsFor = (event: ' + union + ') => {',
                ...events.flatMap((event, i) => [
                    '    if (is' + classes.get(event)! + 'Event(event)) {',
                    '        return [',
                    ...commandsOf(policy.handles[i], '            '),
                    '        ];',
                    '    }',
                ]),
                '',
                '    return [];',
                '};',
            ]
            : stubCommandsFor(stub.lines)),
        '',
        'export const ' + fn + ' = async (' + raw + ': ' + adapter.storeEventType() + ') => {',
        decoded('    '),
        '    if (!(' + events.map((e) => 'is' + classes.get(e)! + 'Event(event)').join(' || ') + ')) {',
        '        return;',
        '    }',
        '',
        ...gateLines,
        ...(policy.constraints.length === 0 ? [] : [
            '    const broken = CONSTRAINTS.find(({ holds }) => !holds(event));',
            '    if (broken !== undefined) {',
            '        getLogger().info({',
            '            category: ' + category + ',',
            '            message: `event ${event.id} skipped, ${broken.name} does not hold, the reaction is done`,',
            '        });',
            '        return;',
            '    }',
            '',
        ]),
        '    for (const command of ' + (stub === null ? '' : 'await ') + 'commandsFor(event)) {',
        '        try {',
        spanned
            ? '            await routeCaused(' + subscriptionId + ', command);'
            : "            await getRouter('commandRouter').route(command);",
        '        } catch (error) {',
        '            // A domain refusal is final after one send; a lost race retries, anything else counts.',
        "            if (classify(error) !== 'refusal') {",
        '                throw error;',
        '            }',
        '            getLogger().warn({',
        '                category: ' + category + ',',
        '                message: `${command.type} ${command.causationid} refused, the reaction is done`,',
        '                error: error as Error,',
        '            });',
        '        }',
        '    }',
        '};',
        '',
        ...keyOf(),
    ];
    lines.unshift(...feelImport(lines.join('\n'), '../shared/feel.ts'));

    project.add(policyFile, adapter.file(lines));
}

export function wiringTs(adapter: NimbusEventSourcingDbAdapter, model: Model): string {
    const specs = adapter.subscriptionSpecs(model);
    const alias = (spec: SubscriptionSpec) => camel(spec.kind + '-' + spec.item);
    const lines = [
        "import { getLogger } from '@nimbus-cqrs/core';",
        "import process from 'node:process';",
        'import { head, ' + (adapter.processManagers.length > 0 ? 'newest, ' : '') +
        "type StoreEvent } from './eventstore/store.ts';",
        "import { legacyCursors } from './eventstore/legacy.ts';",
        "import { RENAMES } from './names.ts';",
        "import { carryOver, type Deletes, ensure, startForgetting } from './shared/cursor.ts';",
        "import { atBoot } from './shared/boot.ts';",
        ...(adapter.processManagers.length > 0
            ? [
                "import { sleep } from './shared/failure.ts';",
                "import { isRunning } from './shared/registry.ts';",
                "import { checkStore, reached, run, STOP_DEADLINE_MS, stopFeeds, type Subscription } from './shared/subscription.ts';",
            ]
            : ["import { checkStore, run, stopFeeds, type Subscription } from './shared/subscription.ts';"]),
        ...(specs.length > 0 ? ["import { checkEvent } from './events.ts';"] : []),
        ...specs.map((spec) => 'import * as ' + alias(spec) + " from '" + spec.module + "';"),
        ...adapter.processManagers.map((pm) =>
            'import { ' + camel(pm.name) + "ProcessManager } from './process/" + camel(pm.name) +
            ".process.ts';"
        ),
        ...(adapter.processManagers.length > 0
            ? ["import { startProcessManager, stopProcessManagers } from './process/engine.ts';"]
            : []),
        '',
        '/** Projections start at the beginning of the log; policies, process managers and handlers at its end. */',
        'export const subscriptions: Subscription<StoreEvent>[] = [',
    ];
    for (const spec of specs) {
        lines.push('    {');
        lines.push('        id: ' + q(spec.id) + ',');
        lines.push("        start: '" + spec.start + "',");
        lines.push('        subject: ' + q(spec.subject) + ',');
        lines.push('        types: [' + spec.types.map(q).join(', ') + '],');
        lines.push('        key: ' + alias(spec) + '.' + spec.key + ',');
        lines.push('        handle: ' + alias(spec) + '.' + spec.handle + ',');
        lines.push('        check: checkEvent,');
        lines.push('    },');
    }
    lines.push(
        '];',
        '',
        '/** The read models whose deletes are remembered. */',
        'const DELETES: readonly Deletes[] = [',
        ...model.boundedContexts.flatMap((context) =>
            context.readModels.filter((readModel) => readModelRemoves(adapter, context, readModel)).map((readModel) =>
                "    { collection: '" + collectionNameOf(readModel) + "_deleted', subscription: '" +
                snake(readModel.name) + "_1' },"
            )
        ),
        '];',
        '',
        '/** Fixes where every subscription starts before any of them runs (1001 M7 `ensure`). */',
        'export const prepareSubscriptions = async (): Promise<void> => {',
        '    await carryOver(RENAMES, legacyCursors);',
        '    await ensure(subscriptions, head);',
        '};',
        '',
        '/**',
        ' * The worker role: every feed and process manager engine; a feed task never ends on its own, so one that',
        ' * does ends the process, which the restart policy brings back.',
        ' */',
        'export const startWorker = async (heartbeat: { stop: () => void }): Promise<void> => {',
        "    await atBoot('subscriptions', prepareSubscriptions);",
        "    await atBoot('eventStore', () => checkStore(subscriptions.map(({ id }) => id)));",
        '    for (const subscription of subscriptions) {',
        "        run(subscription).then(() => Promise.reject(new Error('the feed returned'))).catch((error) => {",
        '            heartbeat.stop();',
        '            getLogger().critical({',
        "                category: 'Subscriptions',",
        '                message: `The feed of ${subscription.id} ended`,',
        '                error: error as Error,',
        '            });',
        '            process.exit(1);',
        '        });',
        '    }',
        ...adapter.processManagers.map((pm) =>
            '    startProcessManager(' + camel(pm.name) + 'ProcessManager, ' + q(adapter.source) +
            ", { newest: () => newest({ subject: '/' }), reached: () => reached(" +
            q('pm_' + snake(pm.name) + '_1') + '), running: () => isRunning(' +
            q('pm_' + snake(pm.name) + '_1') + ') });'
        ),
        '    startForgetting(DELETES);',
        '};',
        '',
        '/** Reads no further, finishes what runs and saves the cursors; the stores are closed after it. */',
        'export const stopWorker = async (): Promise<void> => {',
        ...(adapter.processManagers.length > 0
            ? ['    await Promise.all([stopFeeds(), Promise.race([stopProcessManagers(), sleep(STOP_DEADLINE_MS)])]);']
            : ['    await stopFeeds();']),
        '};',
    );
    return adapter.file(lines);
}
