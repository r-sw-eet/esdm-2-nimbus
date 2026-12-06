import { type FeelNode, parseFeel } from '../../feel/feel.ts';
import { parseMapping } from '../../feel/mapping.ts';
import type {
    Aggregate,
    BoundedContext,
    Command,
    Event,
    Model,
    Query,
    ReadModel,
    Scenario,
    Schema,
} from '../../model/types.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { Adapter, GeneratedProject } from '../adapter.ts';
import { indexedFields, planQuery, type QueryPlan, searchConfig, type SearchPlan } from '../../model/queryPlan.ts';
import { compileFeelToTs } from './feelTs.ts';
import { modulesJson } from './modulesJson.ts';
import { hiddenModule, plannedQueryModule, relImport, RUNTIME_PATH, runtimeSource } from './queryEmitter.ts';
import { type BoundaryPlan, planBoundary } from '../../model/boundaryPlan.ts';
import { BOUNDARIES_PATH, boundariesModule, BOUNDARY_STORE_PATH, esdbBoundaryStore } from './boundaryEmitter.ts';
import { planProcessManager, type PmPlan } from '../../model/pmPlan.ts';
import { PM_CORE_PATH, PM_ENGINE_PATH, pmCoreSource, pmDefinition, pmEngine } from './pmEmitter.ts';
import { type HandlerPlan, planWiring, type WiringPlan } from '../../model/wiring.ts';
import {
    composeWithEnv,
    EXTERNAL_CALLS_PATH,
    EXTERNAL_ROUTES_PATH,
    EXTERNAL_RUNTIME_PATH,
    externalCalls,
    externalHandler,
    externalRoutes,
    externalRuntimeSource,
} from './externalEmitter.ts';
import {
    BODY_PATH,
    bodyModule,
    DECIDE_PATH,
    decideModule,
    type DecideStore,
    REACTION_PATH,
    reactionModule,
} from './decideEmitter.ts';
import { q } from './quote.ts';
import { bsonType, defaultLiteral, tsType, zodWithDefault } from './types.ts';

// The token of the local stack's store: EventSourcingDB wants 32 characters once its data is kept.
const ESDB_LOCAL_TOKEN = 'dev-insecure-token-do-not-use-in-production';

// Healthchecks probe every second while a service starts, every 30 s once it answers (Docker Engine 25 or later).
const COMPOSE_HEALTH_CADENCE = `      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 120s
      start_interval: 1s
`;

const q2 = (text: string): string => JSON.stringify(text);

/** A runtime module of the app, copied verbatim from ./runtime/ (real TypeScript, the same on both targets). */
export const runtimeFile = (name: string): string =>
    Deno.readTextFileSync(new URL('./runtime/' + name, import.meta.url));

/** The shared runtime modules (1001 M4 to M9, M16) and where each lands in the app. */
export const SHARED_RUNTIME: readonly [string, string][] = [
    ['errors.ts', 'src/shared/errors.ts'],
    ['failure.ts', 'src/shared/failure.ts'],
    ['registry.ts', 'src/shared/registry.ts'],
    ['cursor.ts', 'src/shared/cursor.ts'],
    ['rows.ts', 'src/shared/rows.ts'],
    ['subscription.ts', 'src/shared/subscription.ts'],
    ['health.ts', 'src/shared/health.ts'],
    ['heartbeat.ts', 'src/shared/heartbeat.ts'],
    ['boot.ts', 'src/shared/boot.ts'],
    ['ops.ts', 'src/ops.ts'],
];

export type SubscriptionKind = 'projection' | 'policy' | 'process' | 'handler';

/** One M8 subscription as the generator plans it. */
export interface SubscriptionSpec {
    id: string;
    kind: SubscriptionKind;
    item: string;
    start: 'beginning' | 'end';
    subject: string;
    types: string[];
    /** The module with its key and handle functions, relative to src/. */
    module: string;
    key: string;
    handle: string;
}

/**
 * Emits a runnable, dockerized Deno/TypeScript application that implements the
 * ESDM model with CQRS + event sourcing on top of Nimbus (@nimbus-cqrs) and
 * EventSourcingDB. Write side: HTTP command -> pure core decider -> events
 * appended to EventSourcingDB (subject `/<aggregate>/<id>`). Read side: Nimbus
 * event observers project the same events into MongoDB read collections that the
 * query API reads. A single process serves HTTP and runs the projections.
 *
 * Doubles as the base for other Nimbus targets: everything store-specific goes
 * through the protected "store seam" methods, which a subclass overrides to
 * swap the event store while reusing the whole model emission.
 */
export class NimbusEventSourcingDbAdapter implements Adapter {
    // 0008/0009 plans of the model being generated; a query without one keeps the legacy emission.
    private plans = new Map<Query, QueryPlan>();
    private boundaries: BoundaryPlan[] = [];
    protected processManagers: PmPlan[] = [];
    protected wiring: WiringPlan | null = null;
    protected source = '';

    name(): string {
        return 'nimbus-eventsourcingdb';
    }

    description(): string {
        return 'Deno + Nimbus (@nimbus-cqrs) + EventSourcingDB + MongoDB read models (CQRS, event-sourced, Hono HTTP).';
    }

    slug(): string {
        return 'nimbus';
    }

    generate(model: Model, options: Record<string, unknown>): GeneratedProject {
        const appName = String(options['appName'] ?? model.domain);
        const source = String(options['source'] ?? 'https://esdm-extensions.io/' + model.domain);

        const project = new GeneratedProject();

        this.plans = new Map();
        for (const context of model.boundedContexts) {
            for (const query of context.queries) {
                const readModel = context.readModel(query.readModel);
                const plan = readModel === null ? null : planQuery(query, readModel, this.primaryKey(readModel)).plan;
                if (plan !== null) {
                    this.plans.set(query, plan);
                }
            }
        }
        // 1001 M14 is part of every app, with or without a query that reads parameters.
        project.add(RUNTIME_PATH, runtimeSource());
        this.source = source;
        this.wiring = planWiring(model).plan;
        if (this.wiring !== null) {
            project.add(EXTERNAL_RUNTIME_PATH, externalRuntimeSource());
            project.add(REACTION_PATH, reactionModule());
            project.add(EXTERNAL_CALLS_PATH, externalCalls(this.wiring));
            if (this.wiring.routes.length > 0) project.add(EXTERNAL_ROUTES_PATH, externalRoutes(this.wiring, source));
            for (const handler of this.wiring.handlers) {
                const base = 'src/external/handlers/' + camel(handler.name);
                project.add(
                    base + '.handler.ts',
                    externalHandler(handler, {
                        imports: this.policyStoreImports().map((l) => l.replace("'../", "'../../")),
                        eventVar: this.storeEventVar(),
                        eventType: this.storeEventType(),
                        toNimbus: this.toNimbusEventFn(),
                    }),
                );
                project.add(base + '.feed.ts', this.externalFeedTs(handler));
            }
        }
        this.processManagers = model.processManagers.map((pm) => planProcessManager(pm, model).plan)
            .filter((p): p is PmPlan => p !== null);
        if (this.processManagers.length > 0) {
            project.add(PM_CORE_PATH, pmCoreSource());
            project.add(PM_ENGINE_PATH, pmEngine());
            project.add(REACTION_PATH, reactionModule());
            for (const pm of this.processManagers) {
                const base = 'src/process/' + camel(pm.name);
                project.add(base + '.process.ts', pmDefinition(pm, base + '.process.ts'));
                project.add(base + '.feed.ts', this.pmFeedTs(pm));
            }
        }
        this.boundaries = model.boundaries.map((b) => planBoundary(b, model).plan)
            .filter((p): p is BoundaryPlan => p !== null);
        if (this.boundaries.length > 0) {
            project.add(BOUNDARIES_PATH, boundariesModule(this.boundaries));
            project.add(BOUNDARY_STORE_PATH, this.boundaryStoreTs());
        }

        if (model.boundedContexts.some((context) => context.aggregates.length > 0)) {
            project.add(DECIDE_PATH, decideModule(this.decideStore()));
            project.add(BODY_PATH, bodyModule());
            project.add(REACTION_PATH, reactionModule());
        }
        for (const context of model.boundedContexts) {
            for (const aggregate of context.aggregates) {
                this.emitState(project, aggregate);
                this.emitEvents(project, aggregate);
                this.emitCoreCommands(project, aggregate);
                this.emitShellCommands(project, aggregate);
                this.emitCommandRegistry(project, aggregate);
                this.emitCommandHttp(project, context, aggregate, source);
            }
            for (const readModel of context.readModels) {
                this.emitCollection(project, context, readModel);
                this.emitRepository(project, context, readModel);
                this.emitProjection(project, context, readModel);
                this.emitHidden(project, context, readModel);
            }
            for (const query of context.queries) {
                this.emitQuery(project, context, query);
            }
            this.emitQueryRegistry(project, context);
            this.emitQueryHttp(project, context, source);
        }

        this.emitPolicies(project, model, source);
        this.emitRouters(project, model);
        this.emitDev(project, model, options);
        this.emitTests(project, model);
        this.emitBootstrap(project, model, appName);
        if (this.wiring !== null) {
            const files = project.files();
            project.add('compose.yaml', composeWithEnv(files.get('compose.yaml') ?? '', this.wiring.envNames));
            if (this.wiring.routes.length > 0) {
                const http = files.get('src/http.ts') ?? '';
                project.add(
                    'src/http.ts',
                    http
                        .replace(
                            "import httpDevRouter from './dev/http.ts';",
                            "import httpDevRouter from './dev/http.ts';\nimport httpWebhookRouter from './external/routes.ts';",
                        )
                        .replace(
                            '// Dev-only 0004 surface',
                            "// Inbound webhooks of external systems (0010), token checked per route.\napp.route('/', httpWebhookRouter);\n\n// Dev-only 0004 surface",
                        ),
                );
            }
        }
        // Last: it lists the files every module landed in.
        project.add(
            'modules.json',
            modulesJson({
                model,
                appName,
                target: this.targetName(),
                eventStore: this.decideStore() === 'postgres' ? 'postgresql' : 'eventsourcingdb',
                files: project.files(),
                subscriptions: this.subscriptionSpecs(model),
            }),
        );

        return project;
    }

    /** The target name of 1001 section 5 (`--target` of the CLI). */
    protected targetName(): string {
        return 'nimbus';
    }

    // ---- store seam (override these to swap the event store) ---------------

    /**
     * The feed of a process manager (0006 section 4): the M8 subscription `pm_<name>_1`, keyed by instance, so
     * instances step side by side while one instance stays in order.
     */
    private pmFeedTs(pm: PmPlan): string {
        const fn = camel(pm.name);

        return this.file([
            "import { type StoreEvent, storeEventToNimbusEvent } from '../eventstore/store.ts';",
            "import { Rec } from './core.ts';",
            "import { handleFeedEvent } from './engine.ts';",
            'import { ' + fn + "ProcessManager } from './" + fn + ".process.ts';",
            '',
            'const handle = handleFeedEvent(' + fn + 'ProcessManager, ' + q(this.source) + ');',
            '',
            'export const ' + fn + 'Feed = async (storeEvent: StoreEvent) => {',
            '    const event = storeEventToNimbusEvent(storeEvent);',
            '    await handle({',
            '        id: event.id,',
            '        position: Number(event.id),',
            '        type: event.type,',
            '        time: event.time,',
            '        data: (event.data ?? {}) as Rec,',
            '    });',
            '};',
            '',
            '/** The instance an event belongs to: its lane, so one instance sees its events in order. */',
            'export const ' + fn + 'FeedKey = (storeEvent: StoreEvent): string => {',
            '    const event = storeEventToNimbusEvent(storeEvent);',
            "    return 'instance:' + String(((event.data ?? {}) as Rec)[" + fn +
            "ProcessManager.correlationField] ?? '');",
            '};',
        ]);
    }

    /** The feed of an event handler with external calls (0010): keyed by its source subject (1001 M16). */
    private externalFeedTs(handler: HandlerPlan): string {
        const fn = camel(handler.name) + 'Handler';

        return this.file([
            "import type { StoreEvent } from '../../eventstore/store.ts';",
            'export { ' + fn + ' as ' + fn + "Feed } from './" + camel(handler.name) + ".handler.ts';",
            '',
            'export const ' + fn + 'FeedKey = (storeEvent: StoreEvent): string => storeEvent.subject;',
        ]);
    }

    /** The store half of 0007: how a write reads a boundary instance and appends under its check. */
    protected boundaryStoreTs(): string {
        return esdbBoundaryStore();
    }

    /** True when the command appends an event that a FEEL boundary consults (0007 §3). */
    private consultedBy(aggregate: Aggregate, command: Command): boolean {
        return this.boundaries.some((b) =>
            b.consults.some((c) =>
                c.event.boundedContext === aggregate.boundedContext && c.event.aggregate === aggregate.name &&
                command.publishes.includes(c.event.name)
            )
        );
    }

    /** A shell handler whose write goes through the boundary check, re-deciding on a lost race. */
    private boundaryShellHandler(aggregate: Aggregate, command: Command): string[] {
        const idProp = camel(aggregate.identityField);
        const stateType = studly(aggregate.name) + 'State';
        const fn = camel(command.name);
        const cmdClass = studly(command.name);
        const create = command.lifecycle === 'create';
        const file = this.shellFile(aggregate, command);
        const callerId = create && command.data.has(aggregate.identityField);
        const lines = [
            ...(create ? [] : [this.coreImport(this.absenceGuard(aggregate, command, '').length > 0)]),
            ...(create ? [] : this.mutateHandlerHeader()),
            ...(create
                ? [
                    'import { ' + (callerId ? 'assertSafeId, ' : '') +
                    "caused, causationOf, mintedId, pristine } from '" +
                    relImport(file, DECIDE_PATH) + "';",
                ]
                : [this.decideImport(file, false)]),
            "import { mutateChecked } from '" + relImport(file, BOUNDARY_STORE_PATH) + "';",
            'import { ' + cmdClass + 'Command, decide' + cmdClass + " } from '../../core/commands/" + fn +
            ".command.ts';",
        ];
        if (create) {
            lines.push('import { ' + stateType + " } from '../../core/domain/" + camel(aggregate.name) + ".state.ts';");
        } else {
            lines.push("import { fold } from '../../core/domain/" + camel(aggregate.name) + ".state.ts';");
        }
        lines.push('');
        lines.push('export const run' + cmdClass + ' = async (command: ' + cmdClass + 'Command) => {');
        if (callerId) lines.push('    assertSafeId(command.data.' + idProp + ');');
        lines.push('    const causation = causationOf(command);');
        if (create) {
            // Minted once, outside the attempts: every re-decision names the same subject.
            lines.push(
                '    const state: ' + stateType + ' = { ' + idProp + ': ' +
                    (callerId
                        ? 'command.data.' + idProp + ' ?? mintedId(causationOf(command))'
                        : 'mintedId(causationOf(command))') +
                    ' };',
            );
        }
        // A create decides without reading, so its attempt has nothing to await.
        lines.push('    return await mutateChecked(' + q(command.name) + ', ' + (create ? '() => {' : 'async () => {'));
        if (create) {
            lines.push('        const events = caused(decide' + cmdClass + '(state, command), causation);');
            lines.push('');
            lines.push('        return Promise.resolve({');
            lines.push('            events,');
            lines.push('            preconditions: [pristine(events[0].subject)],');
            lines.push('            result: { ' + idProp + ': state.' + idProp + ' },');
            lines.push('        });');
        } else {
            lines.push(...this.decision(aggregate, command, '        '));
        }
        lines.push('    });');
        lines.push('};');

        return lines;
    }

    /** The store the emitted decide-then-append module targets. */
    protected decideStore(): DecideStore {
        return 'eventsourcingdb';
    }

    private shellFile(aggregate: Aggregate, command: Command): string {
        return this.writeBase(aggregate) + '/shell/commands/' + camel(command.name) + '.command.ts';
    }

    private decideImport(file: string, withWrite: boolean): string {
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
    private decision(aggregate: Aggregate, command: Command, indent: string): string[] {
        const idProp = camel(aggregate.identityField);
        const ev = this.storeEventVar();

        return [
            // An id of another JSON kind has no events, so the mutate reads it as an unknown subject.
            indent + 'const id = subjectId(command.data.' + idProp + ');',
            indent + 'const loaded: Event[] = [];',
            indent + 'let version: Version = null;',
            indent + 'for await (',
            indent + '    const ' + ev + ' of subjectEvents(',
            indent + '        ' + q(this.subjectRoot(aggregate)) + ',',
            indent + '        id,',
            indent + '    )',
            indent + ') {',
            // 0017 rule 9: a reaction handled again after a restart must not take effect twice.
            indent + '    if (replayed(' + ev + ', causation)) {',
            indent + '        return alreadyDone({ ' + idProp + ': id });',
            indent + '    }',
            indent + '    loaded.push(' + this.toNimbusEventFn() + '(' + ev + '));',
            indent + '    version = versionOf(' + ev + ');',
            indent + '}',
            ...this.absenceGuard(aggregate, command, indent),
            indent + 'const state = fold(id, loaded);',
            indent + 'const events = caused(decide' + studly(command.name) + '(state, command), causation);',
            '',
            indent + 'return {',
            indent + '    events,',
            indent + '    preconditions: [onVersion(events[0].subject, version)],',
            indent + '    result: { ' + idProp + ': state.' + idProp + ' },',
            indent + '};',
        ];
    }

    /** The framework import of a replay-then-decide handler: the event type, and Exception for the absence guard. */
    private coreImport(withException: boolean): string {
        return 'import { ' + (withException ? 'Event, Exception' : 'Event') + " } from '@nimbus-cqrs/core';";
    }

    /** Store imports of the replay-then-decide command handler (the store calls live in decide.ts). */
    private mutateHandlerHeader(): string[] {
        return ["import { storeEventToNimbusEvent } from '../../../../../eventstore/store.ts';"];
    }

    /** Parameter name for a raw store event in handlers/projections/policies. */
    private storeEventVar(): string {
        return 'storeEvent';
    }

    /** Type of a raw store event as imported by projections/policies. */
    private storeEventType(): string {
        return 'StoreEvent';
    }

    /** Function converting a raw store event into a Nimbus event. */
    private toNimbusEventFn(): string {
        return 'storeEventToNimbusEvent';
    }

    /** Store imports of a projection file (converter + raw event type). */
    private projectionStoreImports(): string[] {
        return ["import { type StoreEvent, storeEventToNimbusEvent } from '../../../../eventstore/store.ts';"];
    }

    /** The key of an event no branch of a projection names: its stream. */
    private rowKeyFallback(): string {
        return this.storeEventVar() + '.subject';
    }

    /** Store imports of a policy file (converter + raw event type). */
    private policyStoreImports(): string[] {
        return ["import { type StoreEvent, storeEventToNimbusEvent } from '../eventstore/store.ts';"];
    }

    /** The frameworks whose built-in @opentelemetry/api spans the app carries. */
    protected otelFrameworks(): string {
        return 'Hono / MongoDB / EventSourcingDB';
    }

    /** The store module (1001 M1) and the store's own files beside it. */
    protected emitStoreBootstrap(project: GeneratedProject, _model: Model): void {
        project.add('src/eventstore/store.ts', runtimeFile('esdbStore.ts'));
        project.add('src/eventstore/legacy.ts', this.legacyCursorsTs());
    }

    /** Where an earlier release kept each cursor: the Mongo collection projection_cursors. */
    protected legacyCursorsTs(): string {
        return `// Cursors of an earlier release, read once at boot and carried over to the ids of 1001 section 4.

import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import type { LegacyCursors } from '../shared/cursor.ts';

const cursors = async () => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);

    return db.collection<{ _id: string; position: number }>('projection_cursors');
};

/** A position below 0 was a reaction that started on an empty store. */
export const legacyCursors: LegacyCursors = {
    read: async (oldId) => {
        const stored = await (await cursors()).findOne({ _id: oldId });
        return stored === null ? undefined : stored.position < 0 ? null : stored.position;
    },
    drop: async (oldId) => {
        await (await cursors()).deleteOne({ _id: oldId });
    },
};
`;
    }

    /** The id a subscription had in an earlier release of this target, or null when it kept its id. */
    protected legacyId(kind: SubscriptionKind, item: string): string | null {
        switch (kind) {
            case 'projection':
                return 'rm_' + snake(item);
            case 'policy':
                return 'policy_' + snake(item);
            case 'process':
                return 'pm_' + snake(item);
            case 'handler':
                return 'handler_' + snake(item);
        }
    }

    /** Every subscription of the app (1001 sections 4 and M8), in one order for wiring, names and modules.json. */
    protected subscriptionSpecs(model: Model): SubscriptionSpec[] {
        const specs: SubscriptionSpec[] = [];
        for (const context of model.boundedContexts) {
            for (const readModel of context.readModels) {
                const type = studly(readModel.name);
                specs.push({
                    id: snake(readModel.name) + '_1',
                    kind: 'projection',
                    item: readModel.name,
                    start: 'beginning',
                    subject: this.projectionSubject(context, readModel),
                    types: [...new Set(this.projectedEvents(context, readModel).map((e) => e.type))].sort(),
                    module: './read/' + context.name + '/' + this.readModelDir(context, readModel) +
                        '/projections/' + camel(readModel.name) + '.projection.ts',
                    key: 'key' + type,
                    handle: 'project' + type,
                });
            }
        }
        for (const policy of this.livePolicies(model)) {
            const handleAgg = model.aggregate(policy.handleContext, policy.handleAggregate)!;
            const type = studly(policy.name);
            specs.push({
                id: 'policy_' + snake(policy.name) + '_1',
                kind: 'policy',
                item: policy.name,
                start: 'end',
                subject: this.subjectRoot(handleAgg),
                types: [handleAgg.event(policy.handleEvent)!.type],
                module: './policies/' + camel(policy.name) + '.policy.ts',
                key: 'key' + type,
                handle: 'on' + type,
            });
        }
        for (const pm of this.processManagers) {
            const fn = camel(pm.name);
            specs.push({
                id: 'pm_' + snake(pm.name) + '_1',
                kind: 'process',
                item: pm.name,
                start: 'end',
                subject: '/',
                types: [...new Set(pm.feed.map((e) => e.type))].sort(),
                module: './process/' + fn + '.feed.ts',
                key: fn + 'FeedKey',
                handle: fn + 'Feed',
            });
        }
        for (const handler of this.wiring?.handlers ?? []) {
            const fn = camel(handler.name) + 'Handler';
            specs.push({
                id: 'handler_' + snake(handler.name) + '_1',
                kind: 'handler',
                item: handler.name,
                start: 'end',
                subject: '/',
                types: [...handler.eventTypes].sort(),
                module: './external/handlers/' + camel(handler.name) + '.feed.ts',
                key: fn + 'FeedKey',
                handle: fn + 'Feed',
            });
        }
        return specs;
    }

    /** Policies whose trigger event and command exist; the others emit nothing. */
    protected livePolicies(model: Model) {
        return model.policies.filter((policy) => {
            const handleAgg = model.aggregate(policy.handleContext, policy.handleAggregate);
            const emitAgg = model.aggregate(policy.emitContext, policy.emitAggregate);
            return handleAgg !== null && emitAgg !== null && handleAgg.event(policy.handleEvent) !== null &&
                this.commandOf(emitAgg, policy.emitCommand) !== null;
        });
    }

    /** `src/names.ts`: the ids an operator sees, apart from the code they name, so `ops` loads nothing else. */
    private namesTs(model: Model): string {
        const specs = this.subscriptionSpecs(model);
        const renames = specs.flatMap((spec) => {
            const from = this.legacyId(spec.kind, spec.item);
            return from === null ? [] : [{ id: spec.id, from }];
        });
        return this.file([
            '// The names of 1001 section 4 this app uses: subscription ids and process managers.',
            '',
            '/** Every subscription, as /health and `ops` show it. */',
            'export const SUBSCRIPTION_IDS: readonly string[] = [',
            ...specs.map((spec) => '    ' + q(spec.id) + ','),
            '];',
            '',
            '/** Every process manager, by its model name. */',
            'export const PROCESS_MANAGERS: readonly string[] = [',
            ...this.processManagers.map((pm) => '    ' + q(pm.name) + ','),
            '];',
            '',
            '/** Ids of an earlier release, carried over once so a rename never replays history. */',
            'export const RENAMES: readonly { id: string; from: string }[] = [',
            ...renames.map((r) => '    { id: ' + q(r.id) + ', from: ' + q(r.from) + ' },'),
            '];',
        ]);
    }

    /** `src/wiring.ts`: every M8 subscription of the app and the worker role that runs them. */
    /** Every event type with its data schema: a stored event that breaks it is never applied (1002 section 15). */
    private eventsTs(model: Model): string {
        const events = model.aggregates()
            .flatMap((aggregate) => aggregate.events.map((event) => ({ aggregate, event })))
            .sort((a, b) => (a.event.type < b.event.type ? -1 : a.event.type > b.event.type ? 1 : 0));
        const seen = new Set<string>();
        const unique = events.filter(({ event }) => !seen.has(event.type) && seen.add(event.type) !== undefined);
        const lines = [
            "import { storeEventToNimbusEvent, type StoreEvent } from './eventstore/store.ts';",
            "import { invalidInput } from './shared/errors.ts';",
            ...unique.map(({ aggregate, event }) =>
                'import { ' + camel(event.name) + 'EventDataSchema as ' + camel(aggregate.name + '-' + event.name) +
                " } from './" + this.writeBase(aggregate).slice('src/'.length) + '/core/events/' + camel(event.name) +
                ".event.ts';"
            ),
            '',
            'const SCHEMAS: Record<string, { safeParse(data: unknown): { success: boolean; error?: unknown } }> = {',
            ...unique.map(({ aggregate, event }) =>
                '    ' + q(event.type) + ': ' + camel(aggregate.name + '-' + event.name) + ','
            ),
            '};',
            '',
            '/** A stored event whose data its type does not admit; it is never transient, so it counts and halts. */',
            'export class MalformedEvent extends Error {',
            "    override name = 'MalformedEvent';",
            '}',
            '',
            'export const checkEvent = (event: StoreEvent): void => {',
            '    const schema = SCHEMAS[event.type];',
            '    if (schema === undefined) return;',
            '    const parsed = schema.safeParse(storeEventToNimbusEvent(event).data);',
            '    if (!parsed.success) {',
            '        throw new MalformedEvent(`event ${event.id} (${event.type}) breaks its schema: ${String(parsed.error)}`);',
            '    }',
            '};',
            '',
            '/** The write side stores only what the readers decode: the same schema, checked before the append. */',
            'export const checkWritten = (events: readonly { type: string; data: unknown }[]): void => {',
            '    for (const event of events) {',
            '        const parsed = SCHEMAS[event.type]?.safeParse(event.data);',
            '        if (parsed !== undefined && !parsed.success) {',
            '            throw invalidInput(`${event.type} breaks its event schema: ${String(parsed.error)}`, {',
            "                errorCode: 'SCHEMA_MISMATCH',",
            '                eventType: event.type,',
            '            });',
            '        }',
            '    }',
            '};',
        ];
        return this.file(lines);
    }

    private wiringTs(model: Model): string {
        const specs = this.subscriptionSpecs(model);
        const alias = (spec: SubscriptionSpec) => camel(spec.kind + '-' + spec.item);
        const lines = [
            "import { getLogger } from '@nimbus-cqrs/core';",
            "import process from 'node:process';",
            "import { head, type StoreEvent } from './eventstore/store.ts';",
            "import { legacyCursors } from './eventstore/legacy.ts';",
            "import { RENAMES } from './names.ts';",
            "import { carryOver, ensure } from './shared/cursor.ts';",
            "import { clearHeartbeat, startHeartbeat } from './shared/heartbeat.ts';",
            "import { run, type Subscription } from './shared/subscription.ts';",
            "import { checkEvent } from './events.ts';",
            ...specs.map((spec) => 'import * as ' + alias(spec) + " from '" + spec.module + "';"),
            ...this.processManagers.map((pm) =>
                'import { ' + camel(pm.name) + "ProcessManager } from './process/" + camel(pm.name) +
                ".process.ts';"
            ),
            ...(this.processManagers.length > 0 ? ["import { startProcessManager } from './process/engine.ts';"] : []),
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
            'export const startWorker = async (): Promise<void> => {',
            '    clearHeartbeat();',
            '    await prepareSubscriptions();',
            '    const heartbeat = startHeartbeat();',
            '    for (const subscription of subscriptions) {',
            '        run(subscription).catch((error) => {',
            '            heartbeat.stop();',
            '            getLogger().critical({',
            "                category: 'Subscriptions',",
            '                message: `The feed of ${subscription.id} ended`,',
            '                error: error as Error,',
            '            });',
            '            process.exit(1);',
            '        });',
            '    }',
            ...this.processManagers.map((pm) =>
                '    startProcessManager(' + camel(pm.name) + 'ProcessManager, ' + q(this.source) + ');'
            ),
            '};',
        );
        return this.file(lines);
    }

    private emitState(project: GeneratedProject, aggregate: Aggregate): void {
        const type = studly(aggregate.name) + 'State';
        const idProp = camel(aggregate.identityField);
        const sm = aggregate.stateMachine;

        const file = this.writeBase(aggregate) + '/core/domain/' + camel(aggregate.name) + '.state.ts';
        const imports = [
            "import { Event } from '@nimbus-cqrs/core';",
            "import { illegalTransition } from '" + relImport(file, 'src/shared/errors.ts') + "';",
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
            const assigns = this.stateAssignments(aggregate, event);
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
        lines.push('/** The state of one instance from its events, oldest first; no status while it has none. */');
        lines.push(
            'export const fold = (id: string, events: readonly Event[]): ' + type + ' =>',
        );
        lines.push('    events.reduce<' + type + '>(evolve, { ' + idProp + ': id });');
        lines.push('');
        lines.push('export const subject = (id: string): string => `' + this.subjectRoot(aggregate) + '/${id}`;');
        lines.push('');
        lines.push('/** 0001: a command is admitted only while the instance is in one of its `from` states. */');
        lines.push(
            'export const admit = (command: string, state: { status?: string }, from: readonly string[]): void => {',
        );
        lines.push("    if (!from.includes(state.status ?? '')) {");
        lines.push('        throw illegalTransition(command, state.status);');
        lines.push('    }');
        lines.push('};');

        project.add(file, this.file(lines));
    }

    /** The `key: value,` reducer assignments for an event. */
    private stateAssignments(aggregate: Aggregate, event: Event): string[] {
        const out: string[] = [];
        if (event.lifecycle === 'create') {
            for (const field of aggregate.nonIdentityState()) {
                const fieldCamel = camel(field.name);
                out.push(
                    event.data.has(field.name)
                        ? fieldCamel + ': event.data.' + fieldCamel + ','
                        : fieldCamel + ': ' + defaultLiteral(field) + ',',
                );
            }
        } else if (event.lifecycle !== 'delete') {
            for (const field of event.data) {
                if (field.name === aggregate.identityField || !aggregate.state.has(field.name)) {
                    continue;
                }
                const fieldCamel = camel(field.name);
                out.push(fieldCamel + ': event.data.' + fieldCamel + ',');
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

    private emitEvents(project: GeneratedProject, aggregate: Aggregate): void {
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
                // Strict unless defaulted: downstream emitters rely on every event field being present.
                lines.push('    ' + camel(field.name) + ': ' + zodWithDefault(field) + ',');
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
                this.writeBase(aggregate) + '/core/events/' + camel(event.name) + '.event.ts',
                this.file(lines),
            );
        }
    }

    // ---- write: core command (pure decider) -------------------------------

    private emitCoreCommands(project: GeneratedProject, aggregate: Aggregate): void {
        const idProp = camel(aggregate.identityField);

        for (const command of aggregate.commands) {
            const event = aggregate.event(String(command.primaryEvent()));
            if (event === null) {
                continue;
            }

            const cmdClass = studly(command.name);
            const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
            const eventClass = studly(event.name);
            const eventConst = snake(event.name).toUpperCase() + '_EVENT_TYPE';
            const fn = camel(command.name);
            const guard = this.guard(aggregate, command);

            const imports = [
                'import { commandSchema, createEvent' + (guard.needsException ? ', Exception' : '') +
                " } from '@nimbus-cqrs/core';",
                "import { z } from 'zod';",
                'import { ' + (guard.admits ? 'admit, ' : '') + studly(aggregate.name) + 'State, subject } from ' +
                "'../domain/" + camel(aggregate.name) + ".state.ts';",
                'import {',
                '    ' + eventConst + ',',
                '    ' + eventClass + 'Event,',
                "} from '../events/" + camel(event.name) + ".event.ts';",
            ];

            const lines = [...imports];
            lines.push('');
            lines.push('export const ' + cmdConst + ' = ' + q(this.cmdType(command)) + ';');
            lines.push('');
            lines.push('export const ' + fn + 'InputSchema = z.object({');
            for (const field of command.data) {
                // The identity keeps only its presence in the schema: a wrong-typed value is judged by
                // assert_safe_id on a create (INVALID_ID) or read as an unknown subject on a mutate.
                const z = field.name === aggregate.identityField ? 'z.json()' : zodWithDefault(field);
                lines.push(
                    '    ' + camel(field.name) + ': ' + z + (field.required || field.hasDefault ? '' : '.optional()') +
                        ',',
                );
            }
            lines.push('});');
            lines.push('');
            lines.push('export const ' + fn + 'CommandSchema = commandSchema.extend({');
            lines.push('    type: z.literal(' + cmdConst + '),');
            lines.push('    data: ' + fn + 'InputSchema,');
            lines.push('});');
            lines.push('export type ' + cmdClass + 'Command = z.infer<typeof ' + fn + 'CommandSchema>;');
            lines.push('');
            lines.push('export const decide' + cmdClass + ' = (');
            lines.push('    state: ' + studly(aggregate.name) + 'State,');
            lines.push('    command: ' + cmdClass + 'Command,');
            lines.push('): [' + eventClass + 'Event] => {');
            for (const g of guard.lines) {
                lines.push(g);
            }
            lines.push('    const event = createEvent<' + eventClass + 'Event>({');
            lines.push('        type: ' + eventConst + ',');
            lines.push('        source: command.source,');
            lines.push('        correlationid: command.correlationid,');
            lines.push('        subject: subject(state.' + idProp + '),');
            lines.push('        data: {');
            for (const assign of this.eventData(aggregate, command, event)) {
                lines.push('            ' + assign);
            }
            lines.push('        },');
            lines.push('    });');
            lines.push('');
            lines.push('    return [event];');
            lines.push('};');

            project.add(this.writeBase(aggregate) + '/core/commands/' + fn + '.command.ts', this.file(lines));
        }
    }

    /** The `key: value,` entries for the emitted event's data. */
    private eventData(aggregate: Aggregate, command: Command, event: Event): string[] {
        const out: string[] = [];
        const create = command.lifecycle === 'create';
        for (const field of event.data) {
            const fieldCamel = camel(field.name);
            if (field.name === aggregate.identityField) {
                out.push(fieldCamel + ': state.' + camel(aggregate.identityField) + ',');
            } else if (command.data.has(field.name)) {
                out.push(fieldCamel + ': command.data.' + fieldCamel + ',');
            } else if (!create && aggregate.state.has(field.name)) {
                out.push(fieldCamel + ': state.' + fieldCamel + ' ?? ' + defaultLiteral(field) + ',');
            } else {
                out.push(fieldCamel + ': ' + defaultLiteral(field) + ',');
            }
        }

        return out;
    }

    /**
     * Decider guards from the state machine (0001) and FEEL preconditions (0002),
     * compiled to TypeScript. Create commands carry no guards.
     */
    private guard(
        aggregate: Aggregate,
        command: Command,
    ): { lines: string[]; needsException: boolean; admits: boolean } {
        if (command.lifecycle === 'create' || aggregate.stateMachine === null) {
            return { lines: [], needsException: false, admits: false };
        }
        const admit = aggregate.stateMachine.admitFor(command.name);
        if (admit === null) {
            return { lines: [], needsException: false, admits: false };
        }

        const lines: string[] = [];
        const admits = admit.from.length > 0;
        if (admits) {
            const fromList = admit.from.map((s) => q(s)).join(', ');
            lines.push('    admit(' + q(command.name) + ', state, [' + fromList + ']);');
            lines.push('');
        }
        const checks = lines.length;
        if (admit.when !== null && admit.when !== '') {
            const expr = compileFeelToTs(parseFeel(admit.when));
            lines.push('    if (!(' + expr + ')) {');
            lines.push('        throw new Exception(');
            lines.push('            ' + q('CONFLICT') + ',');
            lines.push('            ' + q(command.name + ' requires: ' + admit.when) + ',');
            lines.push('            { errorCode: ' + q('GUARD_VIOLATION') + ', command: ' + q(command.name) + ' },');
            lines.push('            409,');
            lines.push('        );');
            lines.push('    }');
            lines.push('');
        }

        return { lines, needsException: lines.length > checks, admits };
    }

    /** True when the decider's state-machine check already rejects a subject without events. */
    private deciderRejectsAbsence(aggregate: Aggregate, command: Command): boolean {
        return (aggregate.stateMachine?.admitFor(command.name)?.from.length ?? 0) > 0;
    }

    /**
     * Rejects a mutate on a subject without events the way the state machine does ("undefined"),
     * for commands no `from` list guards; the store precondition alone answers 500 or a store-specific 409.
     */
    private absenceGuard(aggregate: Aggregate, command: Command, indent: string): string[] {
        if (this.deciderRejectsAbsence(aggregate, command)) {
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

    private emitShellCommands(project: GeneratedProject, aggregate: Aggregate): void {
        const idProp = camel(aggregate.identityField);
        const stateType = studly(aggregate.name) + 'State';

        for (const command of aggregate.commands) {
            const event = aggregate.event(String(command.primaryEvent()));
            if (event === null) {
                continue;
            }
            const fn = camel(command.name);
            const cmdClass = studly(command.name);
            const create = command.lifecycle === 'create';
            const file = this.shellFile(aggregate, command);

            let lines: string[];
            if (this.consultedBy(aggregate, command)) {
                lines = this.boundaryShellHandler(aggregate, command);
            } else if (create) {
                const callerId = command.data.has(aggregate.identityField);
                lines = [
                    'import { ' + (callerId ? 'assertSafeId, ' : '') +
                    "caused, causationOf, create, mintedId } from '" +
                    relImport(file, DECIDE_PATH) + "';",
                    'import { ' + cmdClass + 'Command, decide' + cmdClass + " } from '../../core/commands/" + fn +
                    ".command.ts';",
                    'import { ' + stateType + " } from '../../core/domain/" + camel(aggregate.name) + ".state.ts';",
                    '',
                    'export const run' + cmdClass + ' = async (command: ' + cmdClass + 'Command) => {',
                    ...(callerId ? ['    assertSafeId(command.data.' + idProp + ');', ''] : []),
                    // A caller-assigned identity makes the create idempotent (a re-issued id answers
                    // 409 SUBJECT_NOT_PRISTINE); an absent or omitted identity field falls back to minting.
                    '    const state: ' + stateType + ' = { ' + idProp + ': ' +
                    (callerId
                        ? 'command.data.' + idProp + ' ?? mintedId(causationOf(command))'
                        : 'mintedId(causationOf(command))') +
                    ' };',
                    '',
                    '    const events = caused(decide' + cmdClass + '(state, command), causationOf(command));',
                    '',
                    '    await create(events);',
                    '',
                    '    return { ' + idProp + ': state.' + idProp + ' };',
                    '};',
                ];
            } else {
                const tracked = this.absenceGuard(aggregate, command, '').length > 0;
                lines = [
                    this.coreImport(tracked),
                    ...this.mutateHandlerHeader(),
                    this.decideImport(file, true),
                    'import { ' + cmdClass + 'Command, decide' + cmdClass + " } from '../../core/commands/" + fn +
                    ".command.ts';",
                    "import { fold } from '../../core/domain/" + camel(aggregate.name) + ".state.ts';",
                    '',
                    'export const run' + cmdClass + ' = async (command: ' + cmdClass + 'Command) => {',
                    '    const causation = causationOf(command);',
                    '    return await mutate(' + q(command.name) + ', async () => {',
                    ...this.decision(aggregate, command, '        '),
                    '    });',
                    '};',
                ];
            }

            project.add(file, this.file(lines));
        }
    }

    private emitCommandRegistry(project: GeneratedProject, aggregate: Aggregate): void {
        const register = 'register' + studly(aggregate.name) + 'Commands';

        const lines = ["import { getRouter } from '@nimbus-cqrs/core';"];
        for (const command of aggregate.commands) {
            const fn = camel(command.name);
            const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
            lines.push('import {');
            lines.push('    ' + cmdConst + ',');
            lines.push('    ' + fn + 'CommandSchema,');
            lines.push("} from '../../core/commands/" + fn + ".command.ts';");
            lines.push('import { run' + studly(command.name) + " } from './" + fn + ".command.ts';");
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
            lines.push('        run' + studly(command.name) + ',');
            lines.push('        ' + fn + 'CommandSchema,');
            lines.push('    );');
            lines.push('');
        }
        lines.push('};');

        project.add(this.writeBase(aggregate) + '/shell/commands/' + register + '.ts', this.file(lines));
    }

    private emitCommandHttp(
        project: GeneratedProject,
        _context: BoundedContext,
        aggregate: Aggregate,
        source: string,
    ): void {
        const lines = [
            "import { createCommand, getRouter } from '@nimbus-cqrs/core';",
            "import { getCorrelationId } from '@nimbus-cqrs/hono';",
            "import { Hono } from 'hono';",
            "import { commandBody } from '" + relImport(this.writeBase(aggregate) + '/shell/http.ts', BODY_PATH) + "';",
        ];
        for (const command of aggregate.commands) {
            const fn = camel(command.name);
            const cmdClass = studly(command.name);
            const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
            lines.push('import {');
            lines.push('    ' + cmdConst + ',');
            lines.push('    ' + cmdClass + 'Command,');
            lines.push("} from '../core/commands/" + fn + ".command.ts';");
        }
        lines.push('');
        lines.push('const httpCommandRouter = new Hono();');
        lines.push('');
        for (const command of aggregate.commands) {
            const cmdClass = studly(command.name);
            const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
            lines.push("httpCommandRouter.post('/" + command.name + "', async (c) => {");
            lines.push('    const body = await commandBody(c);');
            lines.push('    const correlationId = getCorrelationId(c);');
            lines.push('');
            lines.push('    const command = createCommand<' + cmdClass + 'Command>({');
            lines.push('        type: ' + cmdConst + ',');
            lines.push('        source: ' + q(source) + ',');
            lines.push('        correlationid: correlationId,');
            lines.push('        data: body,');
            lines.push('    });');
            lines.push('');
            lines.push("    const result = await getRouter('commandRouter').route(command);");
            lines.push('');
            lines.push('    return c.json(result);');
            lines.push('});');
            lines.push('');
        }
        lines.push('export default httpCommandRouter;');

        project.add(this.writeBase(aggregate) + '/shell/http.ts', this.file(lines));
    }

    // ---- read: collection / repository / projection -----------------------

    private collectionName(readModel: ReadModel): string {
        return 'rm_' + snake(readModel.name);
    }

    private emitCollection(project: GeneratedProject, context: BoundedContext, readModel: ReadModel): void {
        const type = studly(readModel.name);
        const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
        const collectionName = this.collectionName(readModel);
        const pk = this.primaryKey(readModel);

        const lines = [
            "import { MongoCollectionDefinition } from '@nimbus-cqrs/mongodb';",
            "import { z } from 'zod';",
            '',
            'export const ' + type + ' = z.object({',
            '    _id: z.string().length(24),',
            '    revision: z.string(),',
        ];
        for (const column of readModel.columns) {
            let z = zodWithDefault(column);
            if (!column.hasDefault && !column.required && column.name !== pk) {
                z += '.nullable()';
            }
            lines.push('    ' + camel(column.name) + ': ' + z + ',');
        }
        lines.push('});');
        lines.push('export type ' + type + ' = z.infer<typeof ' + type + '>;');
        lines.push('');
        lines.push('export const ' + collConst + ': MongoCollectionDefinition = {');
        lines.push('    name: ' + q(collectionName) + ',');
        lines.push('    options: {');
        lines.push('        validator: {');
        lines.push('            $jsonSchema: {');
        lines.push("                bsonType: 'object',");
        lines.push('                required: [' + q('revision') + ', ' + q(camel(pk)) + '],');
        lines.push('                properties: {');
        lines.push('                    revision: { bsonType: ' + q('string') + ' },');
        for (const column of readModel.columns) {
            const bson = bsonType(column);
            const allowed = !column.required && column.name !== pk ? '[' + q(bson) + ', ' + q('null') + ']' : q(bson);
            lines.push('                    ' + camel(column.name) + ': { bsonType: ' + allowed + ' },');
        }
        lines.push('                },');
        lines.push('            },');
        lines.push('        },');
        lines.push('    },');
        lines.push('    indexes: [');
        lines.push('        { key: { ' + camel(pk) + ': 1 }, unique: true },');
        for (const field of this.indexedFields(context, readModel)) {
            if (field !== pk) lines.push('        { key: { ' + camel(field) + ': 1 } },');
        }
        for (const index of this.sortIndexes(context, readModel)) lines.push('        { key: ' + index + ' },');
        const search = this.hiddenSpec(context, readModel)?.search ?? null;
        for (const field of search?.fields ?? []) {
            lines.push("        { key: { '_words." + field.name + "': 1 } },");
            if (search!.second) lines.push("        { key: { '_second." + field.name + "': 1 } },");
        }
        lines.push('    ],');
        lines.push('};');

        project.add(
            this.readBase(context, readModel) + '/projections/' + camel(readModel.name) + '.collection.ts',
            this.file(lines),
        );
    }

    private emitRepository(project: GeneratedProject, context: BoundedContext, readModel: ReadModel): void {
        const type = studly(readModel.name);
        const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
        const repoVar = camel(readModel.name) + 'Repository';
        const repoClass = type + 'Repository';
        const file = camel(readModel.name);

        const lines = [
            'import {',
            '    getMongoConnectionManager,',
            '    MongoDBRepository,',
            "} from '@nimbus-cqrs/mongodb';",
            "import { getEnv } from '@nimbus-cqrs/utils';",
            "import { Document, Filter, ObjectId } from 'mongodb';",
            "import { delete as remove, update, upsert } from '" +
            relImport(
                this.readBase(context, readModel) + '/projections/' + file + '.repository.ts',
                'src/shared/rows.ts',
            ) +
            "';",
            'import { ' + type + ', ' + collConst + " } from './" + file + ".collection.ts';",
            '',
            'class ' + repoClass + ' extends MongoDBRepository<' + type + '> {',
            '    constructor() {',
            "        const env = getEnv({ variables: ['MONGO_DB'] });",
            '',
            '        super(',
            '            () => {',
            '                return getMongoConnectionManager().getCollection(',
            '                    env.MONGO_DB,',
            '                    ' + collConst + '.name,',
            '                );',
            '            },',
            '            ' + type + ',',
            '            ' + q(type) + ',',
            '        );',
            '    }',
            '',
            '    override _mapDocumentToEntity(doc: Document): ' + type + ' {',
            '        return ' + type + '.parse({',
            '            _id: doc._id.toString(),',
            '            revision: doc.revision,',
        ];
        for (const column of readModel.columns) {
            const columnCamel = camel(column.name);
            lines.push('            ' + columnCamel + ': doc.' + columnCamel + ',');
        }
        lines.push('        });');
        lines.push('    }');
        lines.push('');
        lines.push('    override _mapEntityToDocument(item: ' + type + '): Document {');
        lines.push('        return {');
        lines.push('            _id: new ObjectId(item._id),');
        lines.push('            revision: item.revision,');
        for (const column of readModel.columns) {
            const columnCamel = camel(column.name);
            lines.push('            ' + columnCamel + ': item.' + columnCamel + ',');
        }
        lines.push('        };');
        lines.push('    }');
        lines.push('');
        lines.push(
            '    /** Writes the row of the key in one step, hidden fields included: it is never out of sight. */',
        );
        lines.push(
            '    async replaceRow(filter: Filter<Document>, item: ' + type +
                ', position: number, hidden: Document = {}): Promise<void> {',
        );
        lines.push('        // A stored row keeps its _id, a first row gets one from the store.');
        lines.push('        const { _id: _minted, ...row } = this._mapEntityToDocument(item);');
        lines.push('        await upsert(await this._getCollection(), filter, { ...row, ...hidden }, position);');
        lines.push('    }');
        lines.push('');
        lines.push(
            '    async updateRow(filter: Filter<Document>, fields: Document, position: number): Promise<void> {',
        );
        lines.push('        await update(await this._getCollection(), filter, fields, position);');
        lines.push('    }');
        lines.push('');
        lines.push('    async deleteRow(filter: Filter<Document>, position: number): Promise<void> {');
        lines.push('        await remove(await this._getCollection(), filter, position);');
        lines.push('    }');
        lines.push('}');
        lines.push('');
        lines.push('export const ' + repoVar + ' = new ' + repoClass + '();');

        project.add(this.readBase(context, readModel) + '/projections/' + file + '.repository.ts', this.file(lines));
    }

    private emitProjection(project: GeneratedProject, context: BoundedContext, readModel: ReadModel): void {
        const type = studly(readModel.name);
        const repoVar = camel(readModel.name) + 'Repository';
        const file = camel(readModel.name);
        const fn = 'project' + type;
        const pk = this.primaryKey(readModel);
        const events = this.projectedEvents(context, readModel);
        const anchor = this.anchorEvent(events);

        const lines = [
            "import { getLogger } from '@nimbus-cqrs/core';",
            ...this.projectionStoreImports(),
            "import { ObjectId } from 'mongodb';",
        ];
        for (const event of events) {
            lines.push('import {');
            lines.push('    is' + studly(event.name) + 'Event,');
            lines.push('    ' + studly(event.name) + 'Event,');
            lines.push("} from '" + this.eventImportFromRead(context, readModel, event) + "';");
        }
        lines.push('import { ' + type + " } from './" + file + ".collection.ts';");
        const hidden = this.hiddenSpec(context, readModel) !== null;
        if (hidden) {
            const mutates = events.some((e) => e !== anchor && e.lifecycle !== 'delete');
            const deletes = events.some((e) => e !== anchor && e.lifecycle === 'delete');
            const searched = this.hiddenSpec(context, readModel)?.search != null;
            const names = [
                ...(anchor !== null ? [file + 'HiddenOf'] : []),
                ...(mutates ? ['refresh' + type + 'Hidden'] : []),
                ...(searched && (anchor !== null || deletes) ? ['write' + type + 'Words'] : []),
            ];
            if (names.length > 0) {
                lines.push('import { ' + names.join(', ') + " } from './" + file + ".hidden.ts';");
            }
        }
        lines.push('import { ' + repoVar + " } from './" + file + ".repository.ts';");
        lines.push('');
        lines.push('export const ' + fn + ' = async (');
        lines.push('    ' + this.storeEventVar() + ': ' + this.storeEventType() + ',');
        lines.push(') => {');
        const eventUnion = events.map((e) => studly(e.name) + 'Event').join(' | ');
        lines.push(
            '    const event = ' + this.toNimbusEventFn() + '<' + (eventUnion !== '' ? eventUnion : 'never') +
                '>(',
        );
        lines.push('        ' + this.storeEventVar() + ',');
        lines.push('    );');
        lines.push('');

        for (const event of events) {
            lines.push('    if (is' + studly(event.name) + 'Event(event)) {');
            lines.push(...this.projectionBranch(context, readModel, event, pk, event === anchor, type, hidden));
            if (hidden && event !== anchor && event.lifecycle !== 'delete') {
                lines.push(
                    '        await refresh' + type + 'Hidden(event.data.' +
                        this.rowKeyCamel(context, readModel, event) + ');',
                );
            }
            lines.push('        return;');
            lines.push('    }');
            lines.push('');
        }

        lines.push('    getLogger().warn({');
        lines.push('        category: ' + q(fn) + ',');
        lines.push('        message: `Unhandled event type ${(event as { type: string }).type}`,');
        lines.push('    });');
        lines.push('};');
        {
            lines.push('');
            lines.push(
                '/** The row an event writes: events of one row apply in log order, other rows side by side. */',
            );
            lines.push(
                'export const key' + studly(readModel.name) + ' = (' + this.storeEventVar() + ': ' +
                    this.storeEventType() +
                    '): string => {',
            );
            lines.push(
                '    const event = ' + this.toNimbusEventFn() + '<' + (eventUnion !== '' ? eventUnion : 'never') + '>(',
            );
            lines.push('        ' + this.storeEventVar() + ',');
            lines.push('    );');
            for (const event of events) {
                lines.push('    if (is' + studly(event.name) + 'Event(event)) {');
                lines.push('        return String(event.data.' + this.rowKeyCamel(context, readModel, event) + ');');
                lines.push('    }');
            }
            lines.push('');
            lines.push('    return ' + this.rowKeyFallback() + ';');
            lines.push('};');
        }

        project.add(this.readBase(context, readModel) + '/projections/' + file + '.projection.ts', this.file(lines));
    }

    /** The event field that addresses the row, as `projectionBranch` picks it. */
    private rowKeyCamel(context: BoundedContext, readModel: ReadModel, event: Event): string {
        const pk = this.primaryKey(readModel);
        const idField = this.aggregateOf(context, event.aggregate)?.identityField ?? pk;

        return event.data.has(pk) ? camel(pk) : camel(idField);
    }

    /** One index per sort order a list offers, in the order the query sorts by, so a page is read, not sorted. */
    private sortIndexes(context: BoundedContext, readModel: ReadModel): string[] {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const query of context.queries.filter((query) => query.readModel === readModel.name)) {
            const plan = this.plans.get(query);
            if (plan === undefined || !plan.list) continue;
            for (const sort of plan.sorts) {
                const keys = sort.keys.filter((k) => k.kind !== 'relevance' && k.kind !== 'distance');
                if (keys.length === 0) continue;
                // The same order as the runtime's mongoSort: sort copy, then the field, then the key.
                const order: [string, number][] = [];
                for (const k of keys) {
                    if (k.kind === 'text') order.push(['_sort.' + camel(k.field), k.desc ? -1 : 1]);
                    order.push([camel(k.field), k.desc ? -1 : 1]);
                }
                if (!keys.some((k) => k.field === plan.key && !k.desc)) order.push([camel(plan.key), 1]);
                const text = (o: [string, number][]) => '{ ' + o.map(([f, d]) => q(f) + ': ' + d).join(', ') + ' }';
                const index = text(order);
                if (seen.has(index)) continue;
                seen.add(index);
                seen.add(text(order.map(([f, d]) => [f, -d])));
                out.push(index);
            }
        }

        return out;
    }

    /** The fields the read model's query constraints and lookups filter on, each to lead an index. */
    private indexedFields(context: BoundedContext, readModel: ReadModel): string[] {
        const plans = context.queries
            .filter((query) => query.readModel === readModel.name)
            .map((query) => this.plans.get(query))
            .filter((plan): plan is QueryPlan => plan !== undefined);

        return indexedFields(plans, readModel.paradigm === 'search-index');
    }

    /** Sort copies and search words a read model keeps out of sight (0008 §6, 0009 §8), or null. */
    private hiddenSpec(
        context: BoundedContext,
        readModel: ReadModel,
    ): { sortFields: string[]; search: SearchPlan | null } | null {
        const sortFields = new Set<string>();
        for (const query of context.queries) {
            const plan = this.plans.get(query);
            if (plan === undefined || query.readModel !== readModel.name) {
                continue;
            }
            for (const sort of plan.sorts) {
                for (const key of sort.keys) {
                    if (key.kind === 'text') {
                        sortFields.add(key.field);
                    }
                }
            }
        }
        const search = searchConfig(readModel);
        const searched = search !== null && search.fields.length > 0 &&
            context.queries.some((query) => query.readModel === readModel.name && this.plans.has(query));
        if (sortFields.size === 0 && !searched) {
            return null;
        }

        return { sortFields: [...sortFields], search: searched ? search : null };
    }

    private emitHidden(project: GeneratedProject, context: BoundedContext, readModel: ReadModel): void {
        const spec = this.hiddenSpec(context, readModel);
        if (spec === null) {
            return;
        }
        const base = this.readBase(context, readModel) + '/projections/' + camel(readModel.name);
        project.add(
            base + '.hidden.ts',
            this.file(
                hiddenModule(
                    readModel,
                    this.primaryKey(readModel),
                    spec.sortFields,
                    spec.search,
                    base + '.hidden.ts',
                    base + '.collection.ts',
                ),
            ),
        );
    }

    /** The body of one `if (isXEvent(event)) { ... }` projection branch. */
    private projectionBranch(
        context: BoundedContext,
        readModel: ReadModel,
        event: Event,
        pk: string,
        isAnchor: boolean,
        type: string,
        hidden: boolean,
    ): string[] {
        const repoVar = camel(readModel.name) + 'Repository';
        const aggregate = this.aggregateOf(context, event.aggregate);
        const idField = aggregate?.identityField ?? pk;
        const idCamel = camel(idField);
        const pkCamel = camel(pk);
        // Row key: a read model keyed by a non-identity column (invoiceNumber, memberKey,
        // domain, …) is addressed by the event's own pk field when it carries one; only
        // identity-keyed models fall back to the aggregate id. Keying such rows by the
        // aggregate id collides every row of one aggregate onto a single key.
        const keyCamel = event.data.has(pk) ? pkCamel : idCamel;

        const searched = this.hiddenSpec(context, readModel)?.search != null;
        const rowFilter = '{ ' + pkCamel + ': event.data.' + keyCamel + ' }';
        if (!isAnchor && event.lifecycle === 'delete') {
            const drop = repoVar + '.deleteRow(' + rowFilter + ', Number(event.id))';
            // The vocabulary of a searched row follows the row: it loses the words no other row holds.
            return searched
                ? ['        await write' + type + 'Words(event.data.' + keyCamel + ', () => ' + drop + ');']
                : ['        await ' + drop + ';'];
        }

        if (isAnchor) {
            const out = [
                '        const item: ' + type + ' = {',
                '            _id: new ObjectId().toString(),',
                '            revision: event.id,',
            ];
            for (const column of readModel.columns) {
                const columnCamel = camel(column.name);
                if (column.name === pk) {
                    out.push('            ' + columnCamel + ': event.data.' + keyCamel + ',');
                } else if (column.name === idField) {
                    out.push('            ' + columnCamel + ': event.data.' + idCamel + ',');
                } else if (event.data.has(column.name)) {
                    out.push('            ' + columnCamel + ': event.data.' + columnCamel + ',');
                } else {
                    const defaulted = column.required || column.hasDefault ? defaultLiteral(column) : 'null';
                    out.push('            ' + columnCamel + ': ' + defaulted + ',');
                }
            }
            out.push('        };');
            // Replace semantics: re-emitting an anchor for an existing key (re-invite, re-verify) must not duplicate the row.
            if (searched) {
                out.push('        const hidden = ' + camel(readModel.name) + 'HiddenOf(item);');
                out.push('        await write' + type + 'Words(');
                out.push('            event.data.' + keyCamel + ',');
                out.push(
                    '            () => ' + repoVar + '.replaceRow(' + rowFilter + ', item, Number(event.id), hidden),',
                );
                out.push('        );');

                return out;
            }
            out.push(
                '        await ' + repoVar + '.replaceRow(' + rowFilter + ', item, Number(event.id)' +
                    (hidden ? ', ' + camel(readModel.name) + 'HiddenOf(item)' : '') + ');',
            );

            return out;
        }

        // mutate: update the columns the event carries (besides identity and the key)
        const sets: string[] = [];
        for (const field of event.data) {
            if (field.name === idField || field.name === pk || !readModel.columns.has(field.name)) {
                continue;
            }
            const fieldCamel = camel(field.name);
            sets.push('                    ' + fieldCamel + ': event.data.' + fieldCamel + ',');
        }

        const out = [
            '        await ' + repoVar + '.updateRow(',
            '            { ' + pkCamel + ': event.data.' + keyCamel + ' },',
            '            {',
            '                revision: event.id,',
        ];
        for (const set of sets) {
            out.push(set.slice(4));
        }
        out.push('            },');
        out.push('            Number(event.id),');
        out.push('        );');

        return out;
    }

    // ---- read: queries -----------------------------------------------------

    private emitQuery(project: GeneratedProject, context: BoundedContext, query: Query): void {
        const readModel = context.readModel(query.readModel);
        if (readModel === null) {
            return;
        }
        const plan = this.plans.get(query);
        if (plan !== undefined) {
            const file = this.readBaseFor(context, readModel) + '/queries/' + camel(query.name) + '.query.ts';
            project.add(
                file,
                this.file(plannedQueryModule({
                    query,
                    readModel,
                    plan,
                    queryType: this.queryType(context, query),
                    file,
                    collectionFile: this.readBase(context, readModel) + '/projections/' + camel(readModel.name) +
                        '.collection.ts',
                })),
            );

            return;
        }
        const repoVar = camel(readModel.name) + 'Repository';
        const fn = camel(query.name);
        const queryClass = studly(query.name);
        const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
        const byId = query.parameters.fields.length > 0;
        const pkCamel = camel(this.primaryKey(readModel));

        const lines = [
            "import { querySchema } from '@nimbus-cqrs/core';",
            "import { z } from 'zod';",
            'import { ' + repoVar + " } from '../projections/" + camel(readModel.name) + ".repository.ts';",
            '',
            'export const ' + queryConst + ' = ' + q(this.queryType(context, query)) + ';',
            '',
            'export const ' + fn + 'QuerySchema = querySchema.extend({',
            '    type: z.literal(' + queryConst + '),',
        ];
        if (byId) {
            lines.push('    data: z.object({ id: z.string() }),');
        } else {
            lines.push('    data: z.object({}),');
        }
        lines.push('});');
        lines.push('export type ' + queryClass + 'Query = z.infer<typeof ' + fn + 'QuerySchema>;');
        lines.push('');

        if (byId) {
            lines.push('export const ' + fn + 'QueryHandler = async (query: ' + queryClass + 'Query) => {');
            lines.push('    const item = await ' + repoVar + '.findOne({');
            lines.push('        filter: { ' + pkCamel + ': query.data.id },');
            lines.push('    });');
            lines.push('');
            // _id is Mongo bookkeeping, revision is the ES event id — neither belongs on the read-model API.
            lines.push('    const { _id, revision: _revision, ...rest } = item;');
            lines.push('');
            lines.push('    return rest;');
            lines.push('};');
        } else {
            lines.push('export const ' + fn + 'QueryHandler = async (_query: ' + queryClass + 'Query) => {');
            lines.push('    const items = await ' + repoVar + '.find({ filter: {}, limit: 0, skip: 0 });');
            lines.push('');
            lines.push('    return items.map((item) => {');
            lines.push('        const { _id, revision: _revision, ...rest } = item;');
            lines.push('        return rest;');
            lines.push('    });');
            lines.push('};');
        }

        project.add(this.readBaseFor(context, readModel) + '/queries/' + fn + '.query.ts', this.file(lines));
    }

    private emitQueryRegistry(project: GeneratedProject, context: BoundedContext): void {
        const ctx = studly(context.name);
        const register = 'register' + ctx + 'Queries';
        const queries = this.resolvableQueries(context);

        const lines = queries.length > 0 ? ["import { getRouter } from '@nimbus-cqrs/core';"] : [];
        for (const [query, readModel] of queries) {
            const fn = camel(query.name);
            const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
            const rel = this.queryImportFromRegistry(context, readModel, query);
            lines.push('import {');
            lines.push('    ' + queryConst + ',');
            lines.push('    ' + fn + 'QueryHandler,');
            lines.push('    ' + fn + 'QuerySchema,');
            lines.push("} from '" + rel + "';");
        }
        lines.push('');
        lines.push('export const ' + register + ' = () => {');
        if (queries.length > 0) {
            lines.push("    const router = getRouter('queryRouter');");
            lines.push('');
        }
        for (const [query] of queries) {
            const fn = camel(query.name);
            const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
            lines.push('    router.register(');
            lines.push('        ' + queryConst + ',');
            lines.push('        ' + fn + 'QueryHandler,');
            lines.push('        ' + fn + 'QuerySchema,');
            lines.push('    );');
            lines.push('');
        }
        lines.push('};');

        project.add('src/read/' + context.name + '/' + register + '.ts', this.file(lines));
    }

    private emitQueryHttp(project: GeneratedProject, context: BoundedContext, source: string): void {
        const queries = this.resolvableQueries(context);

        const lines = [
            ...(queries.length > 0
                ? [
                    "import { createQuery, getRouter } from '@nimbus-cqrs/core';",
                    "import { getCorrelationId } from '@nimbus-cqrs/hono';",
                ]
                : []),
            "import { Hono } from 'hono';",
        ];
        for (const [query, readModel] of queries) {
            const queryClass = studly(query.name);
            const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
            const rel = this.queryImportFromHttp(context, readModel, query);
            lines.push('import {');
            lines.push('    ' + queryConst + ',');
            lines.push('    ' + queryClass + 'Query,');
            lines.push("} from '" + rel + "';");
        }
        lines.push('');
        lines.push('const httpQueryRouter = new Hono();');
        lines.push('');
        for (const [query] of queries) {
            const queryClass = studly(query.name);
            const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
            const byId = query.parameters.fields.length > 0;
            const path = '/' + query.name;
            lines.push("httpQueryRouter.get('" + path + "', async (c) => {");
            lines.push('    const correlationId = getCorrelationId(c);');
            lines.push('');
            lines.push('    const query = createQuery<' + queryClass + 'Query>({');
            lines.push('        type: ' + queryConst + ',');
            lines.push('        source: ' + q(source) + ',');
            lines.push('        correlationid: correlationId,');
            if (this.plans.has(query)) {
                lines.push('        data: { params: c.req.queries() },');
            } else if (byId) {
                lines.push("        data: { id: c.req.query('id') ?? '' },");
            } else {
                lines.push('        data: {},');
            }
            lines.push('    });');
            lines.push('');
            lines.push("    const result = await getRouter('queryRouter').route(query);");
            lines.push('');
            lines.push('    return c.json(result);');
            lines.push('});');
            lines.push('');
        }
        lines.push('export default httpQueryRouter;');

        project.add('src/read/' + context.name + '/http.ts', this.file(lines));
    }

    // ---- policies (event -> command) --------------------------------------

    private emitPolicies(project: GeneratedProject, model: Model, source: string): void {
        for (const policy of model.policies) {
            const handleAgg = model.aggregate(policy.handleContext, policy.handleAggregate);
            const emitAgg = model.aggregate(policy.emitContext, policy.emitAggregate);
            if (handleAgg === null || emitAgg === null) {
                continue;
            }
            const event = handleAgg.event(policy.handleEvent);
            const command = this.commandOf(emitAgg, policy.emitCommand);
            if (event === null || command === null) {
                continue;
            }

            const fn = 'on' + studly(policy.name);
            const keyFn = 'key' + studly(policy.name);
            const subscriptionId = 'policy_' + snake(policy.name) + '_1';
            const eventClass = studly(event.name);
            const cmdClass = studly(command.name);
            const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
            const cmdFn = camel(command.name);
            const handleIdCamel = camel(handleAgg.identityField);
            const targetIdName = camel(policy.handleAggregate) + 'Id';

            const lines = [
                "import { createCommand, getLogger, getRouter } from '@nimbus-cqrs/core';",
                ...this.policyStoreImports(),
                "import { classify } from '../shared/failure.ts';",
                "import { type Caused, causationId } from '../shared/reaction.ts';",
                'import {',
                '    is' + eventClass + 'Event,',
                '    ' + eventClass + 'Event,',
                "} from '" +
                this.relFromPolicies(this.writeBase(handleAgg) + '/core/events/' + camel(event.name) + '.event.ts') +
                "';",
                'import {',
                '    ' + cmdConst + ',',
                '    ' + cmdClass + 'Command,',
                "} from '" +
                this.relFromPolicies(this.writeBase(emitAgg) + '/core/commands/' + cmdFn + '.command.ts') +
                "';",
                '',
                'export const ' + fn + ' = async (' + this.storeEventVar() + ': ' + this.storeEventType() +
                ') => {',
                '    const event = ' + this.toNimbusEventFn() + '<' + eventClass + 'Event>(' +
                this.storeEventVar() + ');',
                '    if (!is' + eventClass + 'Event(event)) {',
                '        return;',
                '    }',
                '',
                '    const command = createCommand<Caused<' + cmdClass + 'Command>>({',
                '        type: ' + cmdConst + ',',
                '        source: ' + q(source) + ',',
                '        correlationid: event.correlationid,',
                // 1002 section 9: the write side finds this command again when the event is handled twice.
                '        causationid: causationId(' + q(subscriptionId) + ', event.id, 0),',
                '        data: {',
            ];
            // A declared mapping (proposal 0005) wins per field; the rest falls back to the
            // convention below, which is what that proposal documents as the default.
            const mapping = policy.mapping === '' ? new Map() : parseMapping(policy.mapping);
            /** What the event gives a command field, or null when nothing does and the default stands in. */
            const fromEvent = (name: string): string | null => {
                const assigned = mapping.get(name);
                if (assigned !== undefined) {
                    return compileFeelToTs(assigned, 'event.data');
                }
                if (name === targetIdName) {
                    return 'event.data.' + handleIdCamel;
                }

                return event.data.has(name) ? 'event.data.' + camel(name) : null;
            };

            for (const field of command.data) {
                lines.push(
                    '            ' + camel(field.name) + ': ' + (fromEvent(field.name) ?? defaultLiteral(field)) + ',',
                );
            }
            lines.push('        },');
            lines.push('    });');
            lines.push('');
            lines.push('    try {');
            lines.push("        await getRouter('commandRouter').route(command);");
            lines.push('    } catch (error) {');
            lines.push(
                '        // A domain refusal is final after one send; a lost race retries, anything else counts.',
            );
            lines.push("        if (classify(error) !== 'refusal') {");
            lines.push('            throw error;');
            lines.push('        }');
            lines.push('        getLogger().warn({');
            lines.push('            category: ' + q(fn) + ',');
            lines.push(
                '            message: `' + command.name + ' ${command.causationid} refused, the reaction is done`,',
            );
            lines.push('            error: error as Error,');
            lines.push('        });');
            lines.push('    }');
            lines.push('};');
            lines.push('');
            // 1002 section 9: a policy is ordered by the aggregate its command acts on, not by the event's subject.
            const identity = [...command.data].find((field) => field.name === emitAgg.identityField);
            if (identity === undefined) {
                lines.push(
                    '/** The command mints its target, a subject no other event acts on: order holds per source subject. */',
                );
                lines.push(
                    'export const ' + keyFn + ' = (' + this.storeEventVar() + ': ' + this.storeEventType() +
                        '): string => ' + this.rowKeyFallback() + ';',
                );
            } else {
                lines.push(
                    '/** The aggregate the command acts on: its events are handled in stream order, other targets side by side. */',
                );
                lines.push(
                    'export const ' + keyFn + ' = (' + this.storeEventVar() + ': ' + this.storeEventType() +
                        '): string => {',
                );
                lines.push(
                    '    const event = ' + this.toNimbusEventFn() + '<' + eventClass + 'Event>(' +
                        this.storeEventVar() + ');',
                );
                lines.push('    if (!is' + eventClass + 'Event(event)) {');
                lines.push('        return ' + this.rowKeyFallback() + ';');
                lines.push('    }');
                lines.push('');
                // The same value the command above carries as its identity.
                lines.push(
                    '    return String(' + (fromEvent(identity.name) ?? defaultLiteral(identity)) + ');',
                );
                lines.push('};');
            }

            project.add('src/policies/' + camel(policy.name) + '.policy.ts', this.file(lines));
        }
    }

    // ---- routers + bootstrap ----------------------------------------------

    private emitRouters(project: GeneratedProject, model: Model): void {
        // command router
        let lines = ["import { getLogger, setupRouter } from '@nimbus-cqrs/core';"];
        for (const aggregate of model.aggregates()) {
            const register = 'register' + studly(aggregate.name) + 'Commands';
            lines.push(
                'import { ' + register + " } from '" +
                    this.relFromSrc(this.writeBase(aggregate) + '/shell/commands/' + register + '.ts', 'write') +
                    "';",
            );
        }
        lines.push('');
        lines.push('export const initCommandRouter = () => {');
        lines.push("    setupRouter('commandRouter', {");
        lines.push('        logInput: (input) => {');
        lines.push(
            "            getLogger().debug({ category: 'CommandRouter', message: 'Received input', data: { input } });",
        );
        lines.push('        },');
        lines.push('        logOutput: (output) => {');
        lines.push(
            "            getLogger().debug({ category: 'CommandRouter', message: 'Output', data: { output } });",
        );
        lines.push('        },');
        lines.push('    });');
        lines.push('');
        for (const aggregate of model.aggregates()) {
            lines.push('    register' + studly(aggregate.name) + 'Commands();');
        }
        lines.push('};');
        project.add('src/write/commandRouter.ts', this.file(lines));

        // command http aggregator
        lines = ["import { Hono } from 'hono';"];
        const mounts: string[] = [];
        for (const context of model.boundedContexts) {
            for (const aggregate of context.aggregates) {
                const httpVar = 'http' + studly(context.name) + studly(aggregate.name) + 'Commands';
                lines.push(
                    'import ' + httpVar + " from './" + context.name + '/' + aggregate.name + "/shell/http.ts';",
                );
                // Group by context only (not aggregate) so routes read /{context}/{command} — same scheme as the Symfony target.
                mounts.push("httpCommandRouter.route('/" + context.name + "', " + httpVar + ');');
            }
        }
        lines.push('');
        lines.push('const httpCommandRouter = new Hono();');
        lines.push('');
        for (const mount of mounts) {
            lines.push(mount);
        }
        lines.push('');
        lines.push('export default httpCommandRouter;');
        project.add('src/write/http.ts', this.file(lines));

        // query router
        lines = ["import { getLogger, setupRouter } from '@nimbus-cqrs/core';"];
        for (const context of model.boundedContexts) {
            if (this.resolvableQueries(context).length === 0) {
                continue;
            }
            const register = 'register' + studly(context.name) + 'Queries';
            lines.push('import { ' + register + " } from './" + context.name + '/' + register + ".ts';");
        }
        lines.push('');
        lines.push('export const initQueryRouter = () => {');
        lines.push("    setupRouter('queryRouter', {");
        lines.push('        logInput: (input) => {');
        lines.push(
            "            getLogger().debug({ category: 'QueryRouter', message: 'Received input', data: { input } });",
        );
        lines.push('        },');
        lines.push('        logOutput: (output) => {');
        lines.push("            getLogger().debug({ category: 'QueryRouter', message: 'Output', data: { output } });");
        lines.push('        },');
        lines.push('    });');
        lines.push('');
        for (const context of model.boundedContexts) {
            if (this.resolvableQueries(context).length === 0) {
                continue;
            }
            lines.push('    register' + studly(context.name) + 'Queries();');
        }
        lines.push('};');
        project.add('src/read/queryRouter.ts', this.file(lines));

        // query http aggregator
        lines = ["import { Hono } from 'hono';"];
        const queryMounts: string[] = [];
        for (const context of model.boundedContexts) {
            if (this.resolvableQueries(context).length === 0) {
                continue;
            }
            const httpVar = 'http' + studly(context.name) + 'Queries';
            lines.push('import ' + httpVar + " from './" + context.name + "/http.ts';");
            queryMounts.push("httpQueryRouter.route('/" + context.name + "', " + httpVar + ');');
        }
        lines.push('');
        lines.push('const httpQueryRouter = new Hono();');
        lines.push('');
        for (const mount of queryMounts) {
            lines.push(mount);
        }
        lines.push('');
        lines.push('export default httpQueryRouter;');
        project.add('src/read/http.ts', this.file(lines));
    }

    // ---- 0004 domain-console contract (dev-only surface) -------------------

    private emitDev(project: GeneratedProject, model: Model, options: Record<string, unknown>): void {
        project.add('src/dev/catalog.ts', this.catalogTs(model));
        project.add('src/dev/bpmn.ts', this.bpmnTs(String(options['bpmnSource'] ?? '')));
        project.add('src/dev/http.ts', this.devHttpTs());
    }

    /**
     * The app's self-description for an external domain console (0004): commands,
     * queries and read models with the row keys THIS app serves (camelCase).
     */
    private catalogTs(model: Model): string {
        const contexts: unknown[] = [];
        for (const context of model.boundedContexts) {
            const base = '/' + context.name;

            const commands: unknown[] = [];
            for (const aggregate of context.aggregates) {
                const feelHints = this.feelFieldHints(aggregate);
                for (const command of aggregate.commands) {
                    const fields: unknown[] = [];
                    for (const field of command.data) {
                        fields.push({
                            name: camel(field.name),
                            type: field.jsonType,
                            feel: feelHints[field.name] ?? null,
                        });
                    }
                    let guard: unknown = null;
                    const admit = aggregate.stateMachine?.admitFor(command.name) ?? null;
                    if (admit !== null && (admit.from.length > 0 || admit.when !== null)) {
                        guard = { from: admit.from, when: admit.when };
                    }
                    commands.push({
                        name: command.name,
                        lifecycle: command.lifecycle,
                        path: base + '/' + command.name,
                        fields: fields,
                        guard: guard,
                    });
                }
            }

            const queries: unknown[] = [];
            for (const query of context.queries) {
                const plan = this.plans.get(query);
                if (plan !== undefined) {
                    queries.push(this.plannedCatalogEntry(base, query, plan));
                    continue;
                }
                const params: unknown[] = [];
                for (const field of query.parameters) {
                    params.push({ name: camel(field.name), type: field.jsonType });
                }
                queries.push({
                    name: query.name,
                    path: base + '/' + query.name,
                    kind: query.parameters.fields.length > 0 ? 'get' : 'list',
                    params: params,
                    readModel: query.readModel,
                });
            }

            const readModels: unknown[] = [];
            for (const readModel of context.readModels) {
                const columns: unknown[] = [];
                for (const column of readModel.columns) {
                    // Use the camelCase document key — that is what the query handlers return.
                    columns.push({ name: camel(column.name), type: column.jsonType, identity: column.isIdentity });
                }
                let listPath: string | null = null;
                for (const query of context.queries) {
                    if (query.readModel === readModel.name && query.parameters.fields.length === 0) {
                        listPath = base + '/' + query.name;
                        break;
                    }
                }

                // Attach the aggregate's state machine when this read model carries
                // a `status` column — so a console can show the lifecycle per row.
                let stateMachine: unknown = null;
                let projectedAggregate: Aggregate | null = null;
                for (const projection of readModel.projections) {
                    projectedAggregate = this.aggregateOf(context, projection.aggregate);
                    if (projectedAggregate !== null) {
                        break;
                    }
                }
                if (
                    projectedAggregate !== null && projectedAggregate.stateMachine !== null &&
                    readModel.columns.has('status')
                ) {
                    const machine = projectedAggregate.stateMachine;
                    const admits: unknown[] = [];
                    for (const admit of machine.admits) {
                        const cmd = this.commandOf(projectedAggregate, admit.command);
                        admits.push({
                            command: admit.command,
                            from: admit.from,
                            when: admit.when,
                            to: cmd !== null ? machine.transitionTarget(String(cmd.primaryEvent())) : null,
                        });
                    }
                    stateMachine = {
                        statusColumn: 'status',
                        initial: machine.initial,
                        states: machine.states.map((s) => ({ name: s.name, final: s.final })),
                        admits: admits,
                    };
                }

                readModels.push({
                    name: readModel.name,
                    columns: columns,
                    listPath: listPath,
                    stateMachine: stateMachine,
                });
            }

            contexts.push({
                name: context.name,
                commands: commands,
                queries: queries,
                readModels: readModels,
            });
        }

        // Policies are first-class model reactions, just like the policy.* entries in modules.json.
        // Keep them at the document root because they are not owned by one bounded-context catalog.
        const catalog: Record<string, unknown> = {
            domain: model.domain,
            contexts: contexts,
            policies: [...model.policies].map((policy) => policy.name).sort(),
        };
        if (this.wiring !== null) catalog['externalSystems'] = this.externalCatalog(model, this.wiring);
        const json = JSON.stringify(catalog, null, 4);

        return "// The app's model catalog for the 0004 domain-console contract (GET /_dev/catalog).\n" +
            'export const catalog = ' + json + ';\n';
    }

    /** 0010 §4: per system its direction and wired state, so a reader sees every door the domain has. */
    private externalCatalog(model: Model, wiring: WiringPlan): unknown[] {
        return model.externalSystems.map((system) => {
            const planned = wiring.systems.find((s) => s.name === system.name);
            return {
                name: system.name,
                direction: system.direction,
                calls: (planned?.calls ?? []).map((c) => ({
                    capability: c.capability,
                    method: c.method,
                    path: c.path,
                })),
                stubs: planned?.stubs ?? [],
                routes: wiring.routes
                    .filter((r) => r.system === system.name)
                    .map((r) => ({ capability: r.capability, path: r.path, command: r.command.name })),
            };
        });
    }

    /** 0008 §5 and 0009 §7: a query's catalog entry with its parameter limits and search settings. */
    private plannedCatalogEntry(base: string, query: Query, plan: QueryPlan): Record<string, unknown> {
        const entry: Record<string, unknown> = {
            name: query.name,
            path: base + '/' + query.name,
            kind: plan.list ? 'list' : 'get',
            params: plan.params.map((p) => ({
                name: camel(p.name),
                type: p.type,
                required: p.required,
                default: p.default ?? null,
                maximum: p.maximum ?? null,
                enum: p.enum ?? null,
            })),
            readModel: query.readModel,
        };
        if (plan.search !== null && plan.list) {
            const s = plan.search;
            entry['search'] = {
                fields: s.fields.map((f) => ({ name: camel(f.name), weight: f.weight })),
                settings: {
                    prefix: s.prefix,
                    typos: s.typos,
                    secondSpelling: s.second,
                    synonyms: s.synonyms,
                    stemming: s.stemming ? 'light' : 'off',
                    prefixes: s.branchFields,
                },
                facets: s.facets.map(camel),
                near: s.near,
            };
        }

        return entry;
    }

    /**
     * Derive, per aggregate-state field, value hints from the FEEL guards that
     * reference it — so a console can offer FEEL-conform inputs. A field
     * compared to today()/now() is temporal; literals it is compared to or
     * tested against (`= "x"`, `in [...]`) become suggested values.
     */
    private feelFieldHints(
        aggregate: Aggregate,
    ): Record<string, { temporal: string | null; values: string[]; rules: string[] }> {
        if (aggregate.stateMachine === null) {
            return {};
        }

        const acc: Record<string, { temporal?: string; values: string[]; rules: string[] }> = {};
        for (const admit of aggregate.stateMachine.admits) {
            if (admit.when === null) {
                continue;
            }
            let ast: FeelNode;
            try {
                ast = parseFeel(admit.when);
            } catch {
                continue;
            }
            this.collectFeelHints(ast, admit.when, acc);
        }

        const hints: Record<string, { temporal: string | null; values: string[]; rules: string[] }> = {};
        for (const [field, data] of Object.entries(acc)) {
            hints[field] = {
                temporal: data.temporal ?? null,
                values: [...new Set(data.values)],
                rules: [...new Set(data.rules)],
            };
        }

        return hints;
    }

    private collectFeelHints(
        node: FeelNode,
        rule: string,
        acc: Record<string, { temporal?: string; values: string[]; rules: string[] }>,
    ): void {
        switch (node.t) {
            case 'and':
            case 'or':
                this.collectFeelHints(node.l, rule, acc);
                this.collectFeelHints(node.r, rule, acc);
                break;
            case 'not':
                this.collectFeelHints(node.e, rule, acc);
                break;
            case 'bin':
                this.recordFeelOperand(node.l, node.r, rule, acc);
                this.recordFeelOperand(node.r, node.l, rule, acc);
                break;
            case 'in':
                if (node.e.t === 'id') {
                    for (const item of node.list) {
                        this.addFeelLiteral(acc, node.e.name, item, rule);
                    }
                }
                break;
        }
    }

    private recordFeelOperand(
        field: FeelNode,
        other: FeelNode,
        rule: string,
        acc: Record<string, { temporal?: string; values: string[]; rules: string[] }>,
    ): void {
        if (field.t !== 'id') {
            return;
        }
        if (other.t === 'call') {
            const entry = acc[field.name] ?? (acc[field.name] = { values: [], rules: [] });
            entry.temporal = other.fn === 'now' ? 'datetime' : 'date';
            entry.rules.push(rule);

            return;
        }
        this.addFeelLiteral(acc, field.name, other, rule);
    }

    private addFeelLiteral(
        acc: Record<string, { temporal?: string; values: string[]; rules: string[] }>,
        field: string,
        literal: FeelNode,
        rule: string,
    ): void {
        let value: string | null = null;
        if (literal.t === 'str' || literal.t === 'num') {
            value = String(literal.v);
        } else if (literal.t === 'bool') {
            value = literal.v ? 'true' : 'false';
        }
        if (value === null) {
            return;
        }
        const entry = acc[field] ?? (acc[field] = { values: [], rules: [] });
        entry.values.push(value);
        entry.rules.push(rule);
    }

    private bpmnTs(bpmnSource: string): string {
        return '// The authoring BPMN diagram this app was mapped from (GET /_dev/bpmn).\n' +
            'export const bpmnSource = ' + JSON.stringify(bpmnSource) + ';\n';
    }

    private devHttpTs(): string {
        return `import { type Context, Hono } from 'hono';
import { recent } from '../eventstore/store.ts';
import { bpmnSource } from './bpmn.ts';
import { catalog } from './catalog.ts';

// Dev-only window onto the app for an external domain console (0004): the
// model catalog, the authoring BPMN and the raw event stream. Not part of
// the domain API, never expose it in production.
const httpDevRouter = new Hono();

const devCatalog = (c: Context) => c.json(catalog);

const devBpmn = (c: Context) => c.body(bpmnSource, 200, { 'Content-Type': 'application/xml' });

// Newest 50 events, in the uniform 0004 row shape.
const devEvents = async (c: Context) => c.json(await recent(50));

httpDevRouter.get('/_dev/catalog', devCatalog);
httpDevRouter.get('/_dev/bpmn', devBpmn);
httpDevRouter.get('/_dev/events', devEvents);

export default httpDevRouter;
`;
    }

    // ---- GWT tests (feature/scenario → Deno tests over the pure decider) ----

    private emitTests(project: GeneratedProject, model: Model): void {
        for (const feature of model.features) {
            const aggregate = model.aggregate(feature.boundedContext, feature.aggregate);
            if (aggregate === null) {
                continue;
            }

            const stateType = studly(aggregate.name) + 'State';
            const reducer = 'evolve';
            const idProp = camel(aggregate.identityField);
            const core = '../../src/write/' + aggregate.boundedContext + '/' + aggregate.name + '/core';

            const commandFns = new Map<string, Command>();
            const eventNames = new Set<string>();
            const givenEventNames = new Set<string>();
            let usesFold = false;
            let usesThrows = false;
            let usesEvents = false;

            const bodies: string[] = [];
            for (const scenario of feature.scenarios) {
                const command = this.commandOf(aggregate, scenario.commandName);
                const event = command !== null ? aggregate.event(String(command.primaryEvent())) : null;
                if (command === null || event === null) {
                    continue;
                }
                commandFns.set(camel(command.name), command);
                for (const ex of scenario.given) {
                    eventNames.add(ex.event);
                    givenEventNames.add(ex.event);
                    usesFold = true;
                }
                for (const ex of scenario.thenEvents) {
                    eventNames.add(ex.event);
                }
                if (scenario.isRejection()) {
                    usesThrows = true;
                } else {
                    usesEvents = true;
                }
                bodies.push(
                    ...this.scenarioTest(aggregate, scenario, command, event, idProp, reducer, stateType),
                );
            }

            if (bodies.length === 0) {
                continue;
            }

            const asserts = ['assertEquals'];
            if (usesEvents) {
                asserts.push('assertObjectMatch');
            }
            if (usesThrows) {
                asserts.push('assertThrows');
            }
            const assertNames = asserts.join(', ');
            const coreImports = usesFold ? 'createCommand, createEvent' : 'createCommand';

            const lines: string[] = [
                'import { ' + assertNames + " } from '@std/assert';",
                'import { ' + coreImports + " } from '@nimbus-cqrs/core';",
            ];
            if (usesFold) {
                lines.push('import {');
                lines.push('    ' + reducer + ',');
                lines.push('    ' + stateType + ',');
                lines.push("} from '" + core + '/domain/' + camel(aggregate.name) + ".state.ts';");
            } else {
                lines.push(
                    'import { ' + stateType + " } from '" + core + '/domain/' + camel(aggregate.name) + ".state.ts';",
                );
            }
            for (const [fn, command] of [...commandFns].sort((a, b) => a[0].localeCompare(b[0]))) {
                lines.push('import {');
                lines.push('    decide' + studly(command.name) + ',');
                lines.push('    ' + snake(command.name).toUpperCase() + '_COMMAND_TYPE,');
                lines.push('    ' + studly(command.name) + 'Command,');
                lines.push("} from '" + core + '/commands/' + fn + ".command.ts';");
            }
            for (const evName of [...eventNames].sort()) {
                lines.push('import {');
                lines.push('    ' + snake(evName).toUpperCase() + '_EVENT_TYPE,');
                if (givenEventNames.has(evName)) {
                    lines.push('    ' + studly(evName) + 'Event,');
                }
                lines.push("} from '" + core + '/events/' + camel(evName) + ".event.ts';");
            }
            lines.push('');
            lines.push(...bodies);

            project.add(
                'tests/' + feature.boundedContext + '/' + camel(feature.name) + '.test.ts',
                this.file(lines),
            );
        }
    }

    private scenarioTest(
        aggregate: Aggregate,
        scenario: Scenario,
        command: Command,
        event: Event,
        idProp: string,
        reducer: string,
        stateType: string,
    ): string[] {
        const id = this.scenarioId(aggregate, scenario, event);
        const subject = this.subjectRoot(aggregate) + '/' + id;
        const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
        const cmdType = studly(command.name) + 'Command';

        const lines: string[] = ["Deno.test('" + scenario.name + "', () => {"];
        if (scenario.isRejection() && scenario.rejectionReason !== null) {
            lines.push('    // ' + scenario.rejectionReason);
        }

        // Arrange: seed state with the id, then fold `given` events through the reducer.
        if (scenario.given.length > 0) {
            lines.push('    let state: ' + stateType + ' = { ' + idProp + ': ' + q(id) + ' };');
            for (const ex of scenario.given) {
                const ev = aggregate.event(ex.event);
                if (ev === null) {
                    continue;
                }
                lines.push('    state = ' + reducer + '(');
                lines.push('        state,');
                lines.push('        createEvent<' + studly(ev.name) + 'Event>({');
                lines.push('            type: ' + snake(ev.name).toUpperCase() + '_EVENT_TYPE,');
                lines.push("            source: 'test',");
                lines.push("            correlationid: 'test',");
                lines.push('            subject: ' + q(subject) + ',');
                lines.push('            data: ' + this.dataLiteral(ev.data, ex.data, false) + ',');
                lines.push('        }),');
                lines.push('    );');
            }
        } else {
            lines.push('    const state: ' + stateType + ' = { ' + idProp + ': ' + q(id) + ' };');
        }

        // Act: build the command and run the pure decider.
        lines.push('    const command = createCommand<' + cmdType + '>({');
        lines.push('        type: ' + cmdConst + ',');
        lines.push("        source: 'test',");
        lines.push("        correlationid: 'test',");
        lines.push('        data: ' + this.dataLiteral(command.data, scenario.commandData, true) + ',');
        lines.push('    });');

        // Assert: the emitted events, or a thrown domain rejection (409).
        if (scenario.isRejection()) {
            lines.push('    assertThrows(() => decide' + studly(command.name) + '(state, command));');
        } else {
            lines.push('    const events = decide' + studly(command.name) + '(state, command);');
            lines.push('    assertEquals(events.length, ' + scenario.thenEvents.length + ');');
            // Subset-match each emitted event on the scenario-declared fields only:
            // the event also carries codegen-set fields (status transitions, defaulted
            // optionals) the scenario does not declare, which must not be over-asserted
            // to `null`.
            let evIndex = 0;
            for (const ex of scenario.thenEvents) {
                const ev = aggregate.event(ex.event);
                const evConst = ev !== null ? snake(ev.name).toUpperCase() + '_EVENT_TYPE' : "''";
                const data = ev !== null ? this.dataLiteral(ev.data, ex.data, true) : '{}';
                lines.push('    assertEquals(events[' + evIndex + '].type, ' + evConst + ');');
                lines.push('    assertObjectMatch(events[' + evIndex + '].data, ' + data + ');');
                evIndex++;
            }
        }

        lines.push('});');
        lines.push('');
        return lines;
    }

    /** The aggregate id a scenario operates on: command data, else the then/given events. */
    private scenarioId(aggregate: Aggregate, scenario: Scenario, event: Event): string {
        const idField = aggregate.identityField;
        const fromCmd = scenario.commandData[idField];
        if (fromCmd !== undefined && fromCmd !== null) {
            return String(fromCmd);
        }
        for (const ex of scenario.thenEvents) {
            if (ex.event === event.name && ex.data[idField] !== undefined && ex.data[idField] !== null) {
                return String(ex.data[idField]);
            }
        }
        for (const ex of scenario.given) {
            if (ex.data[idField] !== undefined && ex.data[idField] !== null) {
                return String(ex.data[idField]);
            }
        }
        return '';
    }

    /** A `{ key: value, … }` object literal over a schema's fields (camelCase keys). */
    private dataLiteral(fields: Schema, data: Record<string, unknown>, onlyPresent: boolean): string {
        const parts: string[] = [];
        for (const field of fields) {
            if (onlyPresent && !(field.name in data)) {
                continue;
            }
            parts.push(camel(field.name) + ': ' + this.tsValue(data[field.name]));
        }
        return parts.length === 0 ? '{}' : '{ ' + parts.join(', ') + ' }';
    }

    private tsValue(value: unknown): string {
        if (typeof value === 'boolean') {
            return value ? 'true' : 'false';
        }
        if (typeof value === 'number') {
            return String(value);
        }
        if (value === null || value === undefined) {
            return 'null';
        }
        return q(String(value));
    }

    private emitBootstrap(project: GeneratedProject, model: Model, appName: string): void {
        project.add('deno.json', this.denoJson(model.features.length > 0));
        project.add('.env.example', this.envExample());
        project.add('.dockerignore', '.git/\n.env\n');
        project.add('Dockerfile', this.dockerfile());
        project.add('compose.yaml', this.composeYaml(appName));
        project.add('README.md', this.appReadme(appName));
        project.add('src/mongodb.ts', this.mongoTs(appName, model));
        project.add('src/http.ts', this.httpTs());
        project.add('src/otel.ts', this.otelTs(appName));
        project.add('src/main.ts', this.mainTs());
        project.add('src/workers.ts', this.workersTs());
        project.add('src/worker.ts', this.workerTs());
        project.add('src/readiness.ts', this.readinessTs());
        project.add('src/names.ts', this.namesTs(model));
        project.add('src/wiring.ts', this.wiringTs(model));
        project.add('src/events.ts', this.eventsTs(model));
        for (const [name, path] of SHARED_RUNTIME) project.add(path, runtimeFile(name));
        this.emitStoreBootstrap(project, model);
    }

    /** One entry point for every role (1001 M16): `api` serves HTTP, `worker` runs the feeds, `all` both. */
    private mainTs(): string {
        return `import './otel.ts';
import {
    getLogger,
    jsonLogFormatter,
    parseLogLevel,
    prettyLogFormatter,
    setupLogger,
} from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import '@std/dotenv/load';
import process from 'node:process';
import { close as closeEventStore, connect } from './eventstore/store.ts';
import { startHttpServer } from './http.ts';
import { ensureIndexes, initMongoDB } from './mongodb.ts';
import { initQueryRouter } from './read/queryRouter.ts';
import { atBoot, probeStores, role } from './shared/boot.ts';
import { startWorker } from './wiring.ts';
import { startHttpWorkers } from './workers.ts';
import { initCommandRouter } from './write/commandRouter.ts';

setupLogger({
    logLevel: parseLogLevel(process.env.LOG_LEVEL),
    formatter: process.env.LOG_FORMAT === 'pretty'
        ? prettyLogFormatter
        : jsonLogFormatter,
    useConsoleColors: process.env.LOG_FORMAT === 'pretty',
});

const appRole = role();

connect();
initMongoDB();
await probeStores();
await atBoot('readStore indexes', ensureIndexes);

// Routers must exist before the feeds start (policies and process managers send commands).
initCommandRouter();
initQueryRouter();

if (appRole !== 'api') {
    await startWorker();
}

// With HTTP workers the main isolate keeps its loop for commits and, in role all, the feeds.
const workers = appRole === 'worker' ? [] : startHttpWorkers();
const server = appRole === 'worker' || workers.length > 0 ? null : startHttpServer();

const shutdown = async (signal: string) => {
    getLogger().info({ message: \`Received \${signal}, shutting down...\` });
    for (const worker of workers) worker.terminate();
    await server?.shutdown();
    await closeEventStore();
    await getMongoConnectionManager('default').close();
    process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
`;
    }

    /** Store wiring of each HTTP isolate in the main isolate. */
    protected workerHooks(): { imports: string[]; onWorker: string[] } {
        return { imports: [], onWorker: [] };
    }

    /** Starts the HTTP isolates beside the main one; one deno isolate runs JavaScript on one core. */
    private workersTs(): string {
        const hooks = this.workerHooks();
        return `import { getLogger } from '@nimbus-cqrs/core';
import process from 'node:process';
${hooks.imports.map((line) => line + '\n').join('')}import { gatherListening } from './readiness.ts';

// HTTP_WORKERS isolates serve requests beside the main one. Default: one per core of the container's
// own share (APP_CPUS), at most 8 in all, never the host core count.
export const httpWorkerCount = (): number => {
    const raw = process.env.HTTP_WORKERS;
    if (raw !== undefined && raw !== '') {
        return Math.max(0, Number.parseInt(raw) || 0);
    }

    const cpus = Number.parseFloat(process.env.APP_CPUS ?? '') || 1;
    return Math.max(0, Math.min(Math.ceil(cpus), 8) - 1);
};

export const startHttpWorkers = (): Worker[] => {
    const count = httpWorkerCount();
    const workers = Array.from({ length: count }, (_, i) => {
        const worker = new Worker(new URL('./worker.ts', import.meta.url).href, {
            type: 'module',
            name: 'http-' + (i + 1),
        });
        worker.onerror = (event) => {
            event.preventDefault();
            getLogger().error({
                category: 'HttpWorkers',
                message: \`HTTP worker \${i + 1} failed: \${event.message}\`,
            });
        };
${hooks.onWorker.map((line) => '        ' + line + '\n').join('')}
        return worker;
    });
    gatherListening(workers);

    return workers;
};
`;
    }

    /**
     * Readiness: every HTTP isolate listens, and every subscription has its start fixed (the worker does that), so
     * no command is taken before a feed that starts at the end knows where that end is.
     */
    private readinessTs(): string {
        return `import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { SUBSCRIPTION_IDS } from './names.ts';

const scope = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};

// The main isolate serves alone without workers, so it is ready as soon as it listens.
let listening = true;
let worker = false;
let started = SUBSCRIPTION_IDS.length === 0;

const subscriptionsStarted = async (): Promise<boolean> => {
    if (started) return true;
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    const fixed = await db.collection<{ _id: string }>('subscriptions').countDocuments({ _id: { $in: [...SUBSCRIPTION_IDS] } });
    started = fixed === SUBSCRIPTION_IDS.length;
    return started;
};

/** Ready for traffic: every isolate listens and every subscription knows where it starts. */
export const isReady = async (): Promise<boolean> => listening && await subscriptionsStarted().catch(() => false);

/** Ready to answer /health: every isolate listens. */
export const isListening = (): boolean => listening;

/** In an HTTP worker, before it listens: not ready until every HTTP isolate listens. */
export const awaitAllListening = (): void => {
    listening = false;
    worker = true;
    scope.addEventListener('message', (event: MessageEvent) => {
        if (event.data?.allListening === true) listening = true;
    });
};

export const reportListening = (): void => {
    if (worker) scope.postMessage({ listening: true });
};

/** In the main isolate: tells every worker once the last of them listens. */
export const gatherListening = (workers: Worker[]): void => {
    let count = 0;
    for (const each of workers) {
        each.addEventListener('message', (event: MessageEvent) => {
            if (event.data?.listening !== true || ++count < workers.length) return;
            for (const other of workers) other.postMessage({ allListening: true });
        });
    }
};
`;
    }

    /** Store lines of one HTTP isolate, after the routers. */
    protected isolateStoreLines(): string[] {
        return ['connect();'];
    }

    /** One HTTP isolate: routers and stores, no subscriptions. */
    private workerTs(): string {
        return `import './otel.ts';
import {
    jsonLogFormatter,
    parseLogLevel,
    prettyLogFormatter,
    setupLogger,
} from '@nimbus-cqrs/core';
import process from 'node:process';
import { ${this.isolateStoreImports().join(', ')} } from './eventstore/store.ts';
import { startHttpServer } from './http.ts';
import { awaitAllListening } from './readiness.ts';
import { initMongoDB } from './mongodb.ts';
import { initQueryRouter } from './read/queryRouter.ts';
import { initCommandRouter } from './write/commandRouter.ts';

setupLogger({
    logLevel: parseLogLevel(process.env.LOG_LEVEL),
    formatter: process.env.LOG_FORMAT === 'pretty'
        ? prettyLogFormatter
        : jsonLogFormatter,
    useConsoleColors: process.env.LOG_FORMAT === 'pretty',
});

initMongoDB();
initCommandRouter();
initQueryRouter();
${this.isolateStoreLines().join('\n')}

awaitAllListening();
startHttpServer();
`;
    }

    /** The store functions one HTTP isolate calls. */
    protected isolateStoreImports(): string[] {
        return ['connect'];
    }

    private otelTs(appName: string): string {
        return `import process from 'node:process';
import { context as otelContext, metrics, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';

// Registers an SDK for the framework's built-in @opentelemetry/api spans and
// metrics (${this.otelFrameworks()}), which are no-ops without one.
// Imported first by main.ts and registered synchronously so framework
// module-scope meters bind to a live provider. Active only when
// OTEL_EXPORTER_OTLP_ENDPOINT is set (e.g. http://lgtm:4318).
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\\/$/, '');

if (endpoint) {
    try {
        const resource = resourceFromAttributes({
            'service.name': process.env.OTEL_SERVICE_NAME ?? '${appName}',
        });

        const contextManager = new AsyncLocalStorageContextManager();
        contextManager.enable();
        otelContext.setGlobalContextManager(contextManager);
        propagation.setGlobalPropagator(new W3CTraceContextPropagator());

        trace.setGlobalTracerProvider(
            new BasicTracerProvider({
                resource,
                spanProcessors: [
                    new BatchSpanProcessor(new OTLPTraceExporter({ url: endpoint + '/v1/traces' })),
                ],
            }),
        );

        metrics.setGlobalMeterProvider(
            new MeterProvider({
                resource,
                readers: [
                    new PeriodicExportingMetricReader({
                        exporter: new OTLPMetricExporter({ url: endpoint + '/v1/metrics' }),
                        exportIntervalMillis: 10000,
                    }),
                ],
            }),
        );

        console.log('OpenTelemetry SDK registered, exporting to ' + endpoint);
    } catch (error) {
        // Telemetry must never take the API down.
        console.error('OpenTelemetry setup failed (continuing without): ' + error);
    }
}
`;
    }

    /** The /health status key the previous release gave the event store. */
    protected legacyEventStoreHealthKey(): string {
        return 'eventSourcingDB';
    }

    private httpTs(): string {
        return `import { Exception, getLogger } from '@nimbus-cqrs/core';
import {
    correlationId,
    getCorrelationId,
    handleError,
    logger,
} from '@nimbus-cqrs/hono';
import { getEnv } from '@nimbus-cqrs/utils';
import { type Context, Hono, type Next } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import httpDevRouter from './dev/http.ts';
import { probe as probeEventStore } from './eventstore/store.ts';
import { PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './names.ts';
import { isListening, isReady, reportListening } from './readiness.ts';
import httpQueryRouter from './read/http.ts';
import { probeReadStore } from './shared/boot.ts';
import { healthReport } from './shared/health.ts';
import { classify, describe } from './shared/failure.ts';
import { statuses } from './shared/registry.ts';
import httpCommandRouter from './write/http.ts';

export const app = new Hono();

app.use(correlationId());
app.use(logger({ enableTracing: true, tracerName: 'api' }));
app.use(cors());
app.use(secureHeaders({ crossOriginResourcePolicy: 'cross-origin' }));

// Readiness waits for every HTTP isolate: connections opened earlier would stay on the few that listen.
app.use('/health', async (c: Context, next: Next) => isListening() ? await next() : c.text('starting', 503));
app.use('/_dev/catalog', async (c: Context, next: Next) => await isReady() ? await next() : c.text('starting', 503));

// A store that takes the connection but never answers must not hold /health past its caller's deadline.
const HEALTH_READ_DEADLINE_MS = 2000;

const within = <T>(read: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('no answer within the health deadline')), HEALTH_READ_DEADLINE_MS);
    });
    return Promise.race([read(), deadline]).finally(() => clearTimeout(timer));
};

const answers = async (probe: () => Promise<void>): Promise<'OK' | 'ERROR'> => {
    try {
        await within(probe);
        return 'OK';
    } catch (_error) {
        return 'ERROR';
    }
};

const UNREAD = {
    status: { subscriptions: 'ERROR', processes: 'ERROR' },
    haltedSubscriptions: [],
    haltedProcesses: [],
    degraded: [],
};

// Read from the stores, never from a process's memory: the worker runs the feeds, this role only reads.
const health = async (c: Context) => {
    const [eventStore, readStore, report] = await Promise.all([
        answers(probeEventStore),
        answers(probeReadStore),
        within(() => healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS)).catch(() => UNREAD),
    ]);

    return c.json({
        timestamp: new Date().toISOString(),
        correlationId: getCorrelationId(c),
        status: {
            httpApi: 'OK',
            eventStore,
            readStore,
            subscriptions: report.status.subscriptions,
            processes: report.status.processes,
            // The keys of the previous release, kept for one more.
            mongoDb: readStore,
            ${this.legacyEventStoreHealthKey()}: eventStore,
        },
        haltedSubscriptions: report.haltedSubscriptions,
        haltedProcesses: report.haltedProcesses,
        degraded: report.degraded,
    });
};

// Every event subscription with its state; a halted one names the event it stopped at.
const healthSubscriptions = async (c: Context) => {
    try {
        return c.json({ subscriptions: await within(() => statuses(SUBSCRIPTION_IDS)) });
    } catch (error) {
        return c.json({
            error: 'SERVICE_UNAVAILABLE',
            message: 'the read store gave no subscription states: ' + String(error),
            details: { errorCode: 'STORE_UNAVAILABLE' },
        }, 503);
    }
};

app.get('/health', health);
app.get('/health/subscriptions', healthSubscriptions);

// Commands (POST) and queries (GET) share one /{context}/{action} space, so a
// client can't tell which backend is behind it.
app.route('/', httpCommandRouter);
app.route('/', httpQueryRouter);

// Dev-only 0004 surface for an external domain console.
app.route('/', httpDevRouter);

// Every refusal names its errorCode (0004 envelope); the framework's own input check names only the kind.
app.onError((error, c) => {
    if (error instanceof Exception && typeof error.details?.errorCode !== 'string') {
        error.details = { errorCode: error.name, ...error.details };
    }
    // A store that cannot answer in time fails the request as unavailable, never as a bare 500 (1002 section 10).
    if (!(error instanceof Exception) && classify(error) === 'transient') {
        return c.json({
            error: 'SERVICE_UNAVAILABLE',
            message: 'a store gave no answer in time: ' + describe(error),
            details: { errorCode: 'STORE_UNAVAILABLE' },
        }, 503);
    }
    if (error instanceof Exception) return handleError(error, c);
    getLogger().critical({ category: 'HttpApi', message: 'An unhandled error occurred', error });
    return c.json({
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Internal server error',
        details: { errorCode: 'INTERNAL_SERVER_ERROR' },
    }, 500);
});

export const startHttpServer = () => {
    const env = getEnv({ variables: ['HTTP_PORT'] });
    const port = Number.parseInt(env.HTTP_PORT);

    // Every HTTP isolate listens on the same port; the kernel spreads connections over them.
    return Deno.serve({
        hostname: '0.0.0.0',
        port,
        reusePort: true,
        onListen: ({ port, hostname }) => {
            getLogger().info({
                category: 'HttpApi',
                message: \`Started HTTP API on http://\${hostname}:\${port}\`,
            });
            reportListening();
        },
    }, app.fetch);
};
`;
    }

    private mongoTs(appName: string, model: Model): string {
        const name = this.slugify(appName);
        const imports: string[] = [];
        const definitions: string[] = [];
        const reconciles: string[] = [];
        for (const context of model.boundedContexts) {
            for (const readModel of context.readModels) {
                const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
                imports.push(
                    'import { ' + collConst + " } from './" +
                        this.readBase(context, readModel).slice('src/'.length) + '/projections/' +
                        camel(readModel.name) + ".collection.ts';",
                );
                definitions.push('    ' + collConst + ',');
                if (this.hiddenSpec(context, readModel)?.search != null) {
                    const reconcile = 'reconcile' + studly(readModel.name) + 'Words';
                    imports.push(
                        'import { ' + reconcile + " } from './" +
                            this.readBase(context, readModel).slice('src/'.length) +
                            '/projections/' + camel(readModel.name) + ".hidden.ts';",
                    );
                    reconciles.push(reconcile);
                }
            }
        }
        for (const pm of this.processManagers) {
            definitions.push('    {');
            definitions.push('        name: ' + q('pm_' + pm.name.replaceAll('-', '_')) + ',');
            definitions.push('        indexes: [');
            definitions.push('            { key: { nextDue: 1 } },');
            definitions.push(
                // Halts are rare: /health reads the range beside null; named apart from the partial index of earlier releases.
                "            { key: { halted: 1 }, name: 'halted_any' },",
            );
            definitions.push(
                "            { key: { 'outbox.0': 1 }, partialFilterExpression: { 'outbox.0': { $exists: true } } },",
            );
            definitions.push('            { key: { parked: 1 }, partialFilterExpression: { parked: true } },');
            definitions.push('        ],');
            definitions.push('    },');
            // Parked events of a halted instance, taken in log order after the repair.
            definitions.push('    {');
            definitions.push('        name: ' + q('pm_' + pm.name.replaceAll('-', '_') + '_inbox') + ',');
            definitions.push('        indexes: [{ key: { instance: 1, position: 1 } }],');
            definitions.push('    },');
        }

        return `import {
    getMongoConnectionManager,
    MongoCollectionDefinition,
    setupMongoConnectionManager,
} from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { ServerApiVersion } from 'mongodb';
${imports.join('\n')}${imports.length > 0 ? '\n' : ''}
export const initMongoDB = () => {
    const env = getEnv({ variables: ['MONGO_URL'] });

    setupMongoConnectionManager({
        name: 'default',
        uri: env['MONGO_URL'],
        options: {
            appName: '${name}',
            maxPoolSize: 100,
            serverApi: {
                version: ServerApiVersion.v1,
                strict: false,
                deprecationErrors: true,
            },
        },
    });
};

const COLLECTIONS: MongoCollectionDefinition[] = [
${definitions.join('\n')}${definitions.length > 0 ? '\n' : ''}];

/** Creates every declared index before the projections write; creating an existing one is a no-op. */
export const ensureIndexes = async () => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    for (const definition of COLLECTIONS) {
        if ((definition.indexes ?? []).length === 0) {
            continue;
        }
        // A conflict with an index already there is a configuration error at boot, never skipped.
        await db.collection(definition.name).createIndexes(definition.indexes!);
    }
${reconciles.map((reconcile) => '    await ' + reconcile + '();\n').join('')}};
`;
    }

    /** The packages the event store module needs beside the shared ones. */
    protected storePackages(): Record<string, string> {
        return {};
    }

    private denoJson(hasTests: boolean): string {
        const packages: Record<string, string> = {
            '@nimbus-cqrs/core': 'jsr:@nimbus-cqrs/core@^2.1.2',
            '@nimbus-cqrs/hono': 'jsr:@nimbus-cqrs/hono@^2.1.2',
            '@nimbus-cqrs/mongodb': 'jsr:@nimbus-cqrs/mongodb@^2.1.2',
            '@nimbus-cqrs/utils': 'jsr:@nimbus-cqrs/utils@^2.1.2',
            '@opentelemetry/api': 'npm:@opentelemetry/api@^1.9.1',
            '@opentelemetry/context-async-hooks': 'npm:@opentelemetry/context-async-hooks@^2.1.0',
            '@opentelemetry/core': 'npm:@opentelemetry/core@^2.1.0',
            '@opentelemetry/exporter-metrics-otlp-http': 'npm:@opentelemetry/exporter-metrics-otlp-http@^0.205.0',
            '@opentelemetry/exporter-trace-otlp-http': 'npm:@opentelemetry/exporter-trace-otlp-http@^0.205.0',
            '@opentelemetry/resources': 'npm:@opentelemetry/resources@^2.1.0',
            '@opentelemetry/sdk-metrics': 'npm:@opentelemetry/sdk-metrics@^2.1.0',
            '@opentelemetry/sdk-trace-base': 'npm:@opentelemetry/sdk-trace-base@^2.1.0',
            ...(hasTests ? { '@std/assert': 'jsr:@std/assert@^1.0.6' } : {}),
            '@std/dotenv': 'jsr:@std/dotenv@^0.225.6',
            '@std/ulid': 'jsr:@std/ulid@^1.0.0',
            'hono': 'npm:hono@^4.12.23',
            'mongodb': 'npm:mongodb@7.1.1',
            'zod': 'npm:zod@^4.3.6',
            ...this.storePackages(),
        };
        const imports = Object.keys(packages).sort().map((name) => '        ' + q2(name) + ': ' + q2(packages[name]));
        const testTask = hasTests ? ',\n        "test": "deno test -A"' : '';
        return `{
    "tasks": {
        "dev": "APP_ROLE=all deno run -A --watch src/main.ts",
        "start": "deno run -A src/main.ts",
        "ops": "deno run -A src/ops.ts"${testTask}
    },
    "unstable": ["net"],
    "lint": { "include": ["src/"] },
    "fmt": {
        "include": ["src/"],
        "useTabs": false,
        "lineWidth": 80,
        "indentWidth": 4,
        "semiColons": true,
        "singleQuote": true
    },
    "imports": {
${imports.join(',\n')}
    }
}
`;
    }

    /** The event store's settings, as `NAME=value` lines; the host is the compose service `eventstore`. */
    protected eventStoreEnv(): [string, string][] {
        return [['ESDB_URL', 'http://eventstore:3000'], ['ESDB_API_TOKEN', ESDB_LOCAL_TOKEN]];
    }

    private envExample(): string {
        return `NODE_ENV=development
LOG_LEVEL=debug
LOG_FORMAT=pretty

# api (HTTP), worker (feeds and process managers) or all (both, for local debugging)
APP_ROLE=all
HTTP_PORT=3100

MONGO_DB=app
MONGO_URL=mongodb://readstore:27017

${this.eventStoreEnv().map(([name, value]) => name + '=' + value).join('\n')}

# OpenTelemetry: set the OTLP endpoint to export traces + metrics (off if unset)
# OTEL_EXPORTER_OTLP_ENDPOINT=http://lgtm:4318
# OTEL_SERVICE_NAME=app
`;
    }

    private dockerfile(): string {
        return `FROM denoland/deno:2.9.2

WORKDIR /app
COPY deno.json deno.json
COPY src src

RUN deno cache src/main.ts src/worker.ts src/ops.ts
# The repair CLI of 1001 M16: docker compose exec worker ops status
RUN printf '%s\\n' '#!/bin/sh' 'exec deno run -A --quiet /app/src/ops.ts "$@"' > /usr/local/bin/ops \\
    && chmod +x /usr/local/bin/ops

EXPOSE 3100
CMD ["run", "-A", "src/main.ts"]
`;
    }

    /** The compose service of the event store, under the name `eventstore` (1001 section 4). */
    protected eventStoreService(): string {
        return `  eventstore:
    image: thenativeweb/eventsourcingdb:1.3.0
    restart: unless-stopped
    command:
      - run
      - --api-token=${ESDB_LOCAL_TOKEN}
      # on a volume: a restarted store still holds every event the cursors in the read store point at
      - --data-directory=/var/lib/esdb
      - --http-enabled
      - --https-enabled=false
      - --with-ui
    ports:
      - "3000:3000"
    volumes:
      - eventstore-data:/var/lib/esdb
    healthcheck:
      test: ["CMD", "eventsourcingdb", "diagnostics", "--url", "http://localhost:3000", "--api-token", "${ESDB_LOCAL_TOKEN}"]
${COMPOSE_HEALTH_CADENCE}`;
    }

    /** The volume that keeps the event store's data. */
    protected eventStoreVolume(): string {
        return 'eventstore-data';
    }

    /** The one-line summary of the event store in the compose header. */
    protected eventStoreLabel(): string {
        return 'EventSourcingDB event store + UI';
    }

    private composeYaml(appName: string): string {
        const appService = (role: 'api' | 'worker') => {
            const lines = [
                '  ' + role + ':',
                '    build: .',
                // One tag for both roles: the worker runs the very image the api runs.
                '    image: ${COMPOSE_PROJECT_NAME:-' + appName.toLowerCase().replace(/[^a-z0-9_.-]/g, '-') + '}-app',
                '    restart: unless-stopped',
                // Every app container gets the same share, so the api cannot starve the worker on a busy host.
                '    cpus: "2"',
                '    mem_limit: 1g',
                '    environment:',
                '      APP_ROLE: ' + role,
                '      NODE_ENV: production',
                '      LOG_LEVEL: info',
                '      LOG_FORMAT: pretty',
                ...(role === 'api' ? ['      HTTP_PORT: "3100"', '      APP_CPUS: "2"'] : []),
                '      MONGO_DB: app',
                '      MONGO_URL: "mongodb://readstore:27017"',
                ...this.eventStoreEnv().map(([name, value]) => '      ' + name + ': "' + value + '"'),
                '    # started is not ready: every role probes its stores at boot',
                '    depends_on:',
                '      eventstore:',
                '        condition: service_healthy',
                '      readstore:',
                '        condition: service_healthy',
                '    healthcheck:',
                role === 'api'
                    ? '      test: ["CMD", "deno", "eval", "const r = await fetch(\'http://127.0.0.1:3100/health\'); Deno.exit(r.status === 200 ? 0 : 1)"]'
                    : '      # the heartbeat of the feeds; a halted feed still beats, a dead one does not\n' +
                        '      test: ["CMD", "ops", "status", "--alive"]',
                COMPOSE_HEALTH_CADENCE.trimEnd(),
                ...(role === 'api' ? ['    ports:', '      - "8080:3100"'] : []),
            ];
            return lines.join('\n') + '\n';
        };
        return `# Generated stack: eventstore (${this.eventStoreLabel()}), readstore (MongoDB read models),
# api (Hono HTTP: commands, queries, health) and worker (subscriptions, policies, process managers,
# outbound handlers), one image in two roles.
services:
${this.eventStoreService()}
  readstore:
    image: mongo:7
    restart: unless-stopped
    ports:
      - "27018:27017"
    volumes:
      - readstore-data:/data/db
    healthcheck:
      test: ["CMD", "mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"]
${COMPOSE_HEALTH_CADENCE}
${appService('api')}
${appService('worker')}
# Domain console: this stack serves the 0004 dev contract (/_dev/*); point the
# esdm-vue-reader viewer at http://localhost:8080 for commands / read models / events.

volumes:
  ${this.eventStoreVolume()}:
  readstore-data:
`;
    }

    protected appReadme(appName: string): string {
        return `# ${appName} (generated)

Generated by **esdm-2-nimbus** with the \`nimbus-eventsourcingdb\` target —
a Deno/TypeScript app built on **Nimbus** (\`@nimbus-cqrs\`) with
**EventSourcingDB** as the event store and **MongoDB** for read models.
Do not edit by hand — change the ESDM model and regenerate.

## Architecture

- **Write side**: \`POST /<context>/<command>\` builds a
  Nimbus command, the message router validates it and calls the handler. The
  handler rebuilds aggregate state by replaying events from EventSourcingDB,
  runs the pure core decider, and appends the resulting events
  (subject \`/<aggregate>/<id>\`) with a concurrency precondition.
- **Read side**: Nimbus event observers project events into MongoDB
  collections (\`rm_*\`). \`GET /<context>/<query>\` reads them. Reads are
  eventually consistent with writes.
- **Policies** react to events and dispatch commands across aggregates.

The HTTP surface (\`/<context>/<action>\`) is identical to the other targets, so a
client can't tell which backend is behind it.

## Run

\`\`\`sh
docker compose up -d --build
# EventSourcingDB UI: http://localhost:3000
curl -s localhost:8080/health
curl -s -XPOST localhost:8080/<context>/<create-command> -d '{...}'
curl -s localhost:8080/<context>/<list-query>
curl -s 'localhost:8080/<context>/<get-query>?id=<id>'
\`\`\`

Every service restarts unless stopped, and the events stay on the volume \`esdb-data\`
(\`docker compose down -v\` drops them). The API token in \`compose.yaml\` and
\`.env.example\` is a local default: set your own, at least 32 characters, before deploying.

## Domain console

The app serves the **domain-console contract** (esdm-extensions 0004) in dev:
\`GET /_dev/catalog\` (model catalog), \`GET /_dev/bpmn\` (authoring diagram) and
\`GET /_dev/events\` (newest slice of the event stream), plus CORS. Point the
stack-agnostic **esdm-vue-reader** viewer at \`http://localhost:8080\` to send commands,
watch events and see read models update. The \`/_dev/*\` surface is a dev window — do
not expose it in production.

## Local dev (without Docker)

\`\`\`sh
cp .env.example .env   # point ESDB_URL/MONGO_URL at local services
deno task dev
\`\`\`

## Extending the application

Everything here is derived from the ESDM model — never edit generated code by
hand. To change behavior, change the **model** and regenerate:

- New behavior on the write side → add or extend **commands** and **events**
  (plus state-machine transitions and FEEL guards).
- Reactions ("whenever X happened, do Y") → model a **policy**; it is
  generated as an event observer that dispatches the follow-up command.
- Different views of the data → add or extend **read models**.

Integrations that leave the system (brokers, mail, external APIs) subscribe
to the event store downstream instead of hooking into generated code — every
state change is already an event in EventSourcingDB, so consumers need
nothing from this app but the stream.
`;
    }

    // ---- path helpers ------------------------------------------------------

    private writeBase(aggregate: Aggregate): string {
        return 'src/write/' + aggregate.boundedContext + '/' + aggregate.name;
    }

    private readBase(context: BoundedContext, readModel: ReadModel): string {
        return 'src/read/' + context.name + '/' + readModel.name;
    }

    private readBaseFor(context: BoundedContext, readModel: ReadModel): string {
        return this.readBase(context, readModel);
    }

    protected readModelDir(_context: BoundedContext, readModel: ReadModel): string {
        return readModel.name;
    }

    protected subjectRoot(aggregate: Aggregate): string {
        return '/' + aggregate.name;
    }

    protected projectionSubject(context: BoundedContext, readModel: ReadModel): string {
        const aggregates = new Set<string>();
        for (const event of this.projectedEvents(context, readModel)) {
            aggregates.add(event.aggregate);
        }
        const names = [...aggregates];

        return names.length === 1 ? '/' + names[0] : '/';
    }

    /** Relative import from a read-side projection file to a write-side event module. */
    private eventImportFromRead(_context: BoundedContext, _readModel: ReadModel, event: Event): string {
        // from src/read/<ctx>/<rm>/projections/ -> src/  is four levels up
        return '../../../../write/' + event.boundedContext + '/' + event.aggregate + '/core/events/' +
            camel(event.name) + '.event.ts';
    }

    private queryImportFromRegistry(_context: BoundedContext, readModel: ReadModel, query: Query): string {
        // from src/read/<ctx>/register*.ts -> ./<rm>/queries/<q>.query.ts
        return './' + readModel.name + '/queries/' + camel(query.name) + '.query.ts';
    }

    private queryImportFromHttp(_context: BoundedContext, readModel: ReadModel, query: Query): string {
        return './' + readModel.name + '/queries/' + camel(query.name) + '.query.ts';
    }

    private relFromPolicies(srcPath: string): string {
        // from src/policies/*.ts -> src/...  is one level up
        return './../' + srcPath.slice('src/'.length);
    }

    private relFromSrc(srcPath: string, fromDir: string): string {
        // from src/<fromDir>/*.ts back to a path under src/
        return './' + srcPath.slice(('src/' + fromDir + '/').length);
    }

    // ---- model helpers -----------------------------------------------------

    private cmdType(command: Command): string {
        return command.domain + '.' + command.aggregate + '.' + command.name;
    }

    private queryType(context: BoundedContext, query: Query): string {
        return query.domain + '.' + context.name + '.' + query.name;
    }

    private primaryKey(readModel: ReadModel): string {
        for (const column of readModel.columns) {
            if (column.isIdentity) {
                return column.name;
            }
        }

        return readModel.columns.fields[0]?.name ?? 'id';
    }

    protected projectedEvents(context: BoundedContext, readModel: ReadModel): Event[] {
        const events: Event[] = [];
        if (readModel.projections.length > 0) {
            for (const projection of readModel.projections) {
                const aggregate = this.aggregateOf(context, projection.aggregate);
                const event = aggregate?.event(projection.event) ?? null;
                if (event !== null) {
                    events.push(event);
                }
            }

            return events;
        }

        for (const aggregate of context.aggregates) {
            for (const event of aggregate.events) {
                events.push(event);
            }
        }

        return events;
    }

    private anchorEvent(events: Event[]): Event | null {
        return events.find((e) => e.lifecycle === 'create') ?? events[0] ?? null;
    }

    /** Queries whose read model resolves. */
    private resolvableQueries(context: BoundedContext): [Query, ReadModel][] {
        const out: [Query, ReadModel][] = [];
        for (const query of context.queries) {
            const readModel = context.readModel(query.readModel);
            if (readModel !== null) {
                out.push([query, readModel]);
            }
        }

        return out;
    }

    private aggregateOf(context: BoundedContext, name: string): Aggregate | null {
        return context.aggregates.find((a) => a.name === name) ?? null;
    }

    protected commandOf(aggregate: Aggregate, name: string): Command | null {
        return aggregate.commands.find((c) => c.name === name) ?? null;
    }

    protected slugify(value: string): string {
        return value.toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'app';
    }

    protected file(lines: string[]): string {
        return lines.join('\n') + '\n';
    }
}
