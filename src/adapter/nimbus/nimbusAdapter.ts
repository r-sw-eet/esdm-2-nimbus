import { planPolicy, type PolicyPlan } from '../../model/policyPlan.ts';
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
import { planQuery, type QueryPlan } from '../../model/queryPlan.ts';
import { FEEL_PATH } from './feelTs.ts';
import { modulesJson } from './modulesJson.ts';
import { derivedDefinition, RUNTIME_PATH, runtimeSource } from './queryEmitter.ts';
import { type BoundaryPlan, planBoundary } from '../../model/boundaryPlan.ts';
import {
    BOUNDARIES_PATH,
    boundariesModule,
    BOUNDARY_STORE_PATH,
    comparesPersonal,
    esdbBoundaryStore,
} from './boundaryEmitter.ts';
import { planProcessManager, type PmPlan } from '../../model/pmPlan.ts';
import { PM_CORE_PATH, PM_ENGINE_PATH, pmCoreSource, pmDefinition, pmEngine, pmWhen, pmWhens } from './pmEmitter.ts';
import { emitSystem } from './systemEmitter.ts';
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
    callerAware,
    DECIDE_PATH,
    decideModule,
    type DecideStore,
    REACTION_PATH,
    reactionModule,
} from './decideEmitter.ts';
import { BODY_PATH, bodyModule } from './bodyEmitter.ts';
import { q } from './quote.ts';
import {
    APP_ROLE_PATH,
    APP_ROLE_SCRIPT,
    APP_ROLE_VOLUME,
    appRoleEnv,
    classesTs,
    LOCAL_SECRETS_KEY,
    needsPersonalStore,
    needsSecretsKey,
    opsWithRebuildIndex,
    storedFields,
} from './storeEmitter.ts';
import { defaultLiteral } from './types.ts';
import { usesTemplates } from '../../lint/v06/mailTemplate.ts';
import { usesNotifications } from '../../lint/v06/notifications.ts';
import { MAIL_RENDER_PATH } from './v06/mailTemplate.ts';
import { COMPOSE_HEALTH_CADENCE, emitBootstrap, emitDev, emitRouters, ESDB_LOCAL_TOKEN } from './appEmitter.ts';
import { emitCommandHttp, emitQueryHttp, hasSignIn } from './doorEmitter.ts';
import { emitPolicy } from './policyEmitter.ts';
import {
    collectionNameOf,
    customFieldsColumn,
    emitCollection,
    emitHidden,
    emitProjection,
    emitQuery,
    emitQueryRegistry,
    emitRepository,
    hiddenSpec,
} from './readEmitter.ts';
import { emitCommandRegistry, emitCoreCommands, emitEvents, emitShellCommands, emitState } from './writeEmitter.ts';
import { RUNTIME as DOORS_RUNTIME } from './runtimeLists/doors.ts';
import { RUNTIME as DECIDE_RUNTIME } from './runtimeLists/decide.ts';
import { RUNTIME as STORES_RUNTIME } from './runtimeLists/stores.ts';
import { RUNTIME as READS_RUNTIME } from './runtimeLists/reads.ts';
import { RUNTIME as V05_RUNTIME } from './runtimeLists/v05.ts';
import { RUNTIME as V06_RUNTIME } from './runtimeLists/v06.ts';
import { activeParts, beginParts, hooked, needsPostgres, type Part05, partList, v05On, v06On } from './parts.ts';

/** A runtime module of the app from ./runtime/ (real TypeScript, the same on both targets), its hooks on or off. */
export const runtimeFile = (name: string): string =>
    hooked(Deno.readTextFileSync(new URL('./runtime/' + name, import.meta.url)), v05On(), v06On());

/** The shared runtime modules (1001 M4 to M9, M16) and where each lands in the app. */
export const SHARED_RUNTIME: readonly [string, string][] = [
    ['errors.ts', 'src/shared/errors.ts'],
    ['openValue.ts', 'src/shared/openValue.ts'],
    ['values.ts', 'src/shared/values.ts'],
    ['door.ts', 'src/shared/door.ts'],
    ['failure.ts', 'src/shared/failure.ts'],
    ['registry.ts', 'src/shared/registry.ts'],
    ['cursor.ts', 'src/shared/cursor.ts'],
    ['rows.ts', 'src/shared/rows.ts'],
    ['subscription.ts', 'src/shared/subscription.ts'],
    ['health.ts', 'src/shared/health.ts'],
    ['heartbeat.ts', 'src/shared/heartbeat.ts'],
    ['boot.ts', 'src/shared/boot.ts'],
    ...DOORS_RUNTIME,
    ...DECIDE_RUNTIME,
    ...STORES_RUNTIME,
    ...READS_RUNTIME,
    ...V05_RUNTIME,
    ...V06_RUNTIME,
];

/** The variable of the password of the PostgreSQL beside EventSourcingDB: never the event store's token. */
export const PERSONAL_PASSWORD = 'PG_PASSWORD';

/** The PostgreSQL password in the form of the given store secret: the deployment's variable, or the local one. */
const personalPassword = (secret: string): string => secret.startsWith('${') ? '${' + PERSONAL_PASSWORD + ':-}' : 'app';

/** `part`: a subscription of a 0.5 part (Part05.subscriptions), such as the audit index. */
export type SubscriptionKind = 'projection' | 'policy' | 'process' | 'handler' | 'part';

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

export class NimbusEventSourcingDbAdapter implements Adapter {
    // 0008/0009 plans of the model being generated; a query without one keeps the legacy emission.
    plans = new Map<Query, QueryPlan>();
    boundaries: BoundaryPlan[] = [];
    private policies: PolicyPlan[] = [];
    processManagers: PmPlan[] = [];
    wiring: WiringPlan | null = null;
    source = '';
    model: Model | null = null;

    name(): string {
        return 'nimbus-eventsourcingdb';
    }

    description(): string {
        return 'Deno + Nimbus (@nimbus-cqrs) + EventSourcingDB + MongoDB read models (CQRS, event-sourced, Hono HTTP).';
    }

    slug(): string {
        return 'nimbus-esdb';
    }

    generate(model: Model, options: Record<string, unknown>): GeneratedProject {
        const appName = String(options['appName'] ?? model.domain);
        const source = String(options['source'] ?? 'https://esdm-extensions.io/' + model.domain);

        const project = new GeneratedProject();

        this.model = model;
        // Before anything is emitted: the runtime modules carry the hooks of 0.5 only when a part is used.
        beginParts(model);
        this.plans = new Map();
        for (const context of model.boundedContexts) {
            for (const query of context.queries) {
                const readModel = context.readModel(query.readModel);
                const plan = readModel === null ? null : planQuery(query, readModel, readModel.key).plan;
                if (plan !== null) {
                    this.plans.set(query, plan);
                }
            }
        }
        // 1001 M14 is part of every app, with or without a query that reads parameters.
        project.add(RUNTIME_PATH, runtimeSource());
        project.add(FEEL_PATH, runtimeFile('feel.ts'));
        this.source = source;
        this.wiring = planWiring(model).plan;
        if (this.wiring !== null) {
            project.add(EXTERNAL_RUNTIME_PATH, externalRuntimeSource());
            project.add(REACTION_PATH, reactionModule());
            const calls = externalCalls(this.wiring, model);
            project.add(EXTERNAL_CALLS_PATH, calls);
            // The parts of templates and notifications bring the module themselves.
            if (calls.includes('joinPersonal(') && !usesTemplates(model) && !usesNotifications(model)) {
                project.add(MAIL_RENDER_PATH, runtimeFile('mailRender.ts'));
            }
            if (this.wiring.routes.length > 0) project.add(EXTERNAL_ROUTES_PATH, externalRoutes(this.wiring, source));
            for (const handler of this.wiring.handlers) {
                const base = 'src/external/handlers/' + camel(handler.name);
                project.add(
                    base + '.handler.ts',
                    externalHandler(this.wiring, handler, {
                        imports: this.policyStoreImports().map((l) => l.replace("'../", "'../../")),
                        eventVar: this.storeEventVar(),
                        eventType: this.storeEventType(),
                        toNimbus: this.toNimbusEventFn(),
                    }, model),
                );
                project.add(base + '.feed.ts', this.externalFeedTs(handler));
            }
        }
        this.processManagers = model.processManagers.map((pm) => planProcessManager(pm, model).plan)
            .filter((p): p is PmPlan => p !== null);
        if (this.processManagers.length > 0) {
            project.add(PM_CORE_PATH, pmCoreSource(pmWhens(model)));
            project.add(PM_ENGINE_PATH, pmEngine(callerAware(model), pmWhens(model)));
            project.add(REACTION_PATH, reactionModule());
            for (const pm of this.processManagers) {
                const base = 'src/process/' + camel(pm.name);
                project.add(base + '.process.ts', pmDefinition(pm, base + '.process.ts', pmWhen(model, pm.name)));
                project.add(base + '.feed.ts', this.pmFeedTs(pm));
            }
        }
        this.policies = model.policies.map((policy) => planPolicy(policy, model).plan);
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
                emitState(this, project, aggregate);
                emitEvents(this, project, aggregate);
                emitCoreCommands(this, project, aggregate);
                emitShellCommands(this, project, aggregate);
                emitCommandRegistry(this, project, aggregate);
                emitCommandHttp(this, project, context, aggregate, source);
            }
            for (const readModel of context.readModels) {
                emitCollection(this, project, context, readModel);
                emitRepository(this, project, context, readModel);
                emitProjection(this, project, context, readModel);
                emitHidden(this, project, context, readModel);
            }
            for (const query of context.queries) {
                emitQuery(this, project, context, query);
            }
            emitQueryRegistry(this, project, context);
            emitQueryHttp(this, project, context, source);
        }

        for (const policy of this.policies) emitPolicy(this, project, policy, source);
        emitRouters(this, project, model);
        emitDev(this, project, model, options);
        this.emitTests(project, model);
        // Before the bootstrap: its runtime step adds the shared files these import.
        emitSystem(project, model, source);
        emitBootstrap(this, project, model, appName);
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
                            '// Dev-only 1003 surface',
                            "// Inbound webhooks of external systems (0010), token checked per route.\napp.route('/', httpWebhookRouter);\n\n// Dev-only 1003 surface",
                        ),
                );
            }
        }
        for (const part of activeParts()) {
            for (const [path, text] of part.files?.(model, this) ?? []) project.add(path, text);
        }
        const readme = activeParts().map((part) => part.readme?.(model)).filter((r): r is string => r !== undefined);
        if (readme.length > 0) {
            project.add(
                'README.md',
                [(project.files().get('README.md') ?? '').trimEnd(), ...readme].join('\n\n') + '\n',
            );
        }
        const last = (part: Part05): number => (part.finishLast === true ? 1 : 0);
        for (const part of [...activeParts()].sort((a, b) => last(a) - last(b))) {
            for (const [path, text] of part.finish?.(model, project.files()) ?? []) project.add(path, text);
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
        return 'nimbus-esdb';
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
            "import { key, Rec } from './core.ts';",
            "import { getLogger } from '@nimbus-cqrs/core';",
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
            // A spread, since the feed event type of the core has no caller; the engine reads it from the trigger.
            ...(callerAware(this.model) ? ['        ...{ caller: (event as { caller?: unknown }).caller },'] : []),
            '    });',
            '};',
            '',
            '/** The instance an event belongs to: its lane, so one instance sees its events in order. */',
            'export const ' + fn + 'FeedKey = (storeEvent: StoreEvent): string | null => {',
            '    const event = storeEventToNimbusEvent(storeEvent);',
            '    const instance = key(' + fn + 'ProcessManager, { data: (event.data ?? {}) as Rec });',
            '    if (instance !== null) return instance;',
            '    getLogger().warn({',
            '        category: ' + fn + 'ProcessManager.name,',
            '        message: `${event.type} ${event.id} has no ${' + fn +
            'ProcessManager.correlationField}, so it belongs to no instance`,',
            '    });',
            '    return null;',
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
        return esdbBoundaryStore(comparesPersonal(this.boundaries));
    }

    /** The store the emitted decide-then-append module targets. */
    protected decideStore(): DecideStore {
        return 'eventsourcingdb';
    }

    /** The framework import of a replay-then-decide handler: the event type, and Exception for the absence guard. */
    coreImport(withException: boolean): string {
        return 'import { ' + (withException ? 'Event, Exception' : 'Event') + " } from '@nimbus-cqrs/core';";
    }

    /** Store imports of the replay-then-decide command handler (the store calls live in decide.ts). */
    mutateHandlerHeader(): string[] {
        return ["import { storeEventToNimbusEvent } from '../../../../../eventstore/store.ts';"];
    }

    /** Parameter name for a raw store event in handlers/projections/policies. */
    storeEventVar(): string {
        return 'storeEvent';
    }

    /** Type of a raw store event as imported by projections/policies. */
    storeEventType(): string {
        return 'StoreEvent';
    }

    /** Function converting a raw store event into a Nimbus event. */
    toNimbusEventFn(): string {
        return 'storeEventToNimbusEvent';
    }

    /** Store imports of a projection file (converter + raw event type). */
    projectionStoreImports(): string[] {
        return ["import { type StoreEvent, storeEventToNimbusEvent } from '../../../../eventstore/store.ts';"];
    }

    /** The key of an event no branch of a projection names: its stream. */
    rowKeyFallback(): string {
        return this.storeEventVar() + '.subject';
    }

    /** Store imports of a policy file (converter + raw event type). */
    policyStoreImports(): string[] {
        return ["import { type StoreEvent, storeEventToNimbusEvent } from '../eventstore/store.ts';"];
    }

    /** The frameworks whose built-in @opentelemetry/api spans the app carries. */
    otelFrameworks(): string {
        return 'Hono / MongoDB / EventSourcingDB';
    }

    /** The store module (1001 M1) and the store's own files beside it. */
    emitStoreBootstrap(project: GeneratedProject, model: Model): void {
        this.emitOps(project, model);
        if (!needsPersonalStore(model)) {
            project.add('src/eventstore/store.ts', runtimeFile('esdbStore.ts'));
            project.add('src/eventstore/legacy.ts', this.legacyCursorsTs());
            // A part's PostgreSQL service (R16-3) mounts the init script of its app role like the personal one.
            if (needsPostgres(model)) project.add(APP_ROLE_PATH, this.roleScript());
            return;
        }
        // 0003: the events still go to EventSourcingDB; their personal values, secrets and the outbox to PostgreSQL.
        project.add('src/eventstore/raw.ts', runtimeFile('esdbStore.ts'));
        project.add('src/eventstore/store.ts', runtimeFile('classedEsdbStore.ts'));
        project.add('src/eventstore/db.ts', runtimeFile('pgDb.ts'));
        project.add('src/eventstore/legacy.ts', this.legacyCursorsTs());
        this.emitPersonalStore(project, model);
    }

    /** The repair CLI (M16); with `rebuild-index` when a read model has custom fields (R15-42). */
    protected emitOps(project: GeneratedProject, model: Model): void {
        const ops = runtimeFile('ops.ts');
        project.add('src/ops.ts', this.customIndexesTs(model).length > 0 ? opsWithRebuildIndex(ops) : ops);
    }

    /** The init script of the target's PostgreSQL service. */
    protected roleScript(): string {
        return APP_ROLE_SCRIPT;
    }

    /** The store side of 0003 beside either event store: the split, the chains, the secrets and the field marks. */
    protected emitPersonalStore(project: GeneratedProject, model: Model): void {
        project.add(APP_ROLE_PATH, this.roleScript());
        project.add('src/eventstore/personalStore.ts', runtimeFile('personalStore.ts'));
        project.add('src/eventstore/secrets.ts', runtimeFile('secrets.ts'));
        project.add('src/eventstore/classes.ts', classesTs(model));
    }

    /** Where an earlier release kept each cursor: the Mongo collection projection_cursors. */
    protected legacyCursorsTs(): string {
        return `// Cursors of an earlier release, read once at boot and carried over to the ids of 1001 section 4.

import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/core';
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
            case 'part':
                return null;
        }
    }

    /** Every subscription of the app (1001 sections 4 and M8), in one order for wiring, names and modules.json. */
    subscriptionSpecs(model: Model): SubscriptionSpec[] {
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
        for (const policy of this.policies) {
            const type = studly(policy.name);
            specs.push({
                id: 'policy_' + snake(policy.name) + '_1',
                kind: 'policy',
                item: policy.name,
                start: 'end',
                subject: this.subjectOf(policy.handles.map(({ event }) => event)),
                types: [...new Set(policy.handles.map(({ event }) => event.type))].sort(),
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
        specs.push(...partList((part) => part.subscriptions?.(model, this)));
        return specs;
    }

    /** `src/names.ts`: the ids an operator sees, apart from the code they name, so `ops` loads nothing else. */
    namesTs(model: Model): string {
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
            '/** The collections whose rows hold derived fields, and the definition those follow in this release. */',
            'export const DERIVED_FIELDS: Readonly<Record<string, string>> = {',
            ...model.boundedContexts.flatMap((context) =>
                context.readModels.flatMap((readModel) => {
                    const spec = hiddenSpec(this, context, readModel);
                    if (spec === null) return [];
                    return [
                        '    ' + collectionNameOf(readModel) + ': ' +
                        q(derivedDefinition(spec.sortFields, spec.search, spec.selects)) + ',',
                    ];
                })
            ),
            '};',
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
            ...this.customIndexesTs(model),
            ...(v06On()
                ? [
                    '',
                    "/** R15-35 with 0.6: the tables of the parts the app's role may also delete from. */",
                    'export const PG_GRANTS: readonly string[] = [',
                    ...[...new Set(partList((part) => part.pgGrants?.(model)))].sort().map((t) => '    ' + q(t) + ','),
                    '];',
                ]
                : []),
        ]);
    }

    /** `ops rebuild-index`: each read model with custom fields and the rebuild of its index (R15-42). */
    protected customIndexesTs(model: Model): string[] {
        const rows = model.boundedContexts.flatMap((context) =>
            context.readModels.filter((readModel) => customFieldsColumn(readModel) !== null).map((readModel) => {
                const path = this.readBase(context, readModel).replace(/^src\//, './') + '/projections/' +
                    camel(readModel.name) + '.customIndex.ts';
                return '    ' + q(readModel.name) + ': () => import(' + q(path) + ').then((m) => m.rebuild' +
                    studly(readModel.name) + 'Index()),';
            })
        );
        if (rows.length === 0) return [];
        return [
            '',
            '/** The read models with custom fields, each with the rebuild of its index from personal_events. */',
            'export const CUSTOM_INDEXES: Readonly<Record<string, () => Promise<number>>> = {',
            ...rows,
            '};',
        ];
    }

    /** `src/wiring.ts`: every M8 subscription of the app and the worker role that runs them. */
    /** Every event type with its data schema: a stored event that breaks it is never applied (1002 section 15). */
    eventsTs(model: Model): string {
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
            'type Issues = { issues: { path: PropertyKey[]; message: string }[] };',
            '',
            '/** Every broken field with its path, such as `branchCodes[1]`. */',
            'const broken = (error: Issues | undefined): string =>',
            '    (error?.issues ?? []).map(({ path, message }) =>',
            "        path.map((p, i) => typeof p === 'number' ? `[${p}]` : (i > 0 ? '.' : '') + String(p)).join('') + ': ' + message",
            "    ).join('; ');",
            '',
            'const SCHEMAS: Record<string, { safeParse(data: unknown): { success: boolean; error?: Issues } }> = {',
            ...unique.map(({ aggregate, event }) =>
                '    ' + q(event.type) + ': ' + camel(aggregate.name + '-' + event.name) + ','
            ),
            '};',
            '',
            ...this.storedSchemas(
                model,
                unique.map(({ aggregate, event }) => [event.type, camel(aggregate.name + '-' + event.name)]),
            ),
            '/** A stored event whose data its type does not admit; it is never transient, so it counts and halts. */',
            'export class MalformedEvent extends Error {',
            "    override name = 'MalformedEvent';",
            '}',
            '',
            'export const checkEvent = (event: StoreEvent): void => {',
            this.model !== null && storedFields(this.model).size > 0
                ? '    const schema = STORED[event.type] ?? SCHEMAS[event.type];'
                : '    const schema = SCHEMAS[event.type];',
            '    if (schema === undefined) return;',
            '    const parsed = schema.safeParse(storeEventToNimbusEvent(event).data);',
            '    if (!parsed.success) {',
            '        throw new MalformedEvent(`event ${event.id} (${event.type}) breaks its schema: ${broken(parsed.error)}`);',
            '    }',
            '};',
            '',
            '/** The write side stores only what the readers decode: the same schema, checked before the append. */',
            'export const checkWritten = (events: readonly { type: string; data: unknown }[]): void => {',
            '    for (const event of events) {',
            '        const parsed = SCHEMAS[event.type]?.safeParse(event.data);',
            '        if (parsed !== undefined && !parsed.success) {',
            '            throw invalidInput(`${event.type} breaks its event schema: ${broken(parsed.error)}`, {',
            "                errorCode: 'SCHEMA_MISMATCH',",
            '                eventType: event.type,',
            '            });',
            '        }',
            '    }',
            '};',
        ];
        return this.file(lines);
    }

    /** 0003: personal, secret and custom fields hold references in the store, so a stored event is checked without them. */
    private storedSchemas(model: Model, schemas: [string, string][]): string[] {
        const stored = storedFields(model);
        if (stored.size === 0) return [];
        const names = new Map(schemas);
        return [
            'const STORED: typeof SCHEMAS = {',
            ...[...stored].filter(([type]) => names.has(type)).sort(([a], [b]) => (a < b ? -1 : 1)).map((
                [type, fields],
            ) => '    ' + q(type) + ': ' + names.get(type) + '.omit({ ' +
                fields.map((f) => q(f) + ': true').join(', ') + ' }),'
            ),
            '};',
            '',
        ];
    }

    // ---- GWT tests (feature/scenario → Deno tests over the pure decider) ----

    private emitTests(project: GeneratedProject, model: Model): void {
        for (const feature of model.features) {
            const aggregate = model.aggregate(feature.boundedContext, feature.aggregate);
            if (aggregate === null) {
                continue;
            }

            const reducer = 'evolve';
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
                    ...this.scenarioTest(aggregate, scenario, command, event, reducer),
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
                lines.push('    initial,');
                lines.push("} from '" + core + '/domain/' + camel(aggregate.name) + ".state.ts';");
            } else {
                lines.push(
                    "import { initial } from '" + core + '/domain/' + camel(aggregate.name) + ".state.ts';",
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
        reducer: string,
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
            lines.push('    let state = initial(' + q(id) + ');');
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
            lines.push('    const state = initial(' + q(id) + ');');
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
            const present = field.name in data;
            if (!present && (onlyPresent || !field.required && !field.hasDefault)) {
                continue;
            }
            parts.push(
                camel(field.name) + ': ' +
                    (present || !field.hasDefault ? this.tsValue(data[field.name]) : defaultLiteral(field)),
            );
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
        if (Array.isArray(value)) {
            return `[${value.map((item) => this.tsValue(item)).join(', ')}]`;
        }
        if (typeof value === 'object') {
            return `{ ${Object.entries(value).map(([key, part]) => `${q(key)}: ${this.tsValue(part)}`).join(', ')} }`;
        }
        return q(String(value));
    }

    /** Store wiring of each HTTP isolate in the main isolate. */
    workerHooks(): { imports: string[]; onWorker: string[] } {
        return { imports: [], onWorker: [] };
    }

    /** Store lines of one HTTP isolate, after the routers. */
    isolateStoreLines(): string[] {
        return ['connect();'];
    }

    /** What these lines need beside the store. */
    isolateImports(): string[] {
        return [];
    }

    /** The store functions one HTTP isolate calls. */
    isolateStoreImports(): string[] {
        return ['connect'];
    }

    /** The /health status key the previous release gave the event store. */
    legacyEventStoreHealthKey(): string {
        return 'eventSourcingDB';
    }

    /** The packages the event store module needs beside the shared ones. */
    storePackages(): Record<string, string> {
        return this.personalStore() ? { postgres: 'npm:postgres@^3.4.9' } : {};
    }

    /** Whether the model keeps personal values, secrets or custom fields (0003) or own sign-in: PostgreSQL then. */
    protected personalStore(): boolean {
        return this.model !== null && needsPostgres(this.model);
    }

    /** SECRETS_KEY for an \`encrypt\` secret: the deployment's own, a known one on the local stack (R15-34). */
    protected secretsKeyEnv(secret: string): [string, string][] {
        if (this.model === null || !needsSecretsKey(this.model)) return [];
        return [['SECRETS_KEY', secret.startsWith('${') ? '${SECRETS_KEY:-}' : LOCAL_SECRETS_KEY]];
    }

    /** Each compose secret with the variable it comes from; compose starts nothing while one is missing. */
    composeSecrets(): [string, string][] {
        return [
            ['eventstore', 'ESDB_API_TOKEN'],
            ...(this.personalStore() ? [['personal', PERSONAL_PASSWORD]] : []),
        ] as [
            string,
            string,
        ][];
    }

    /** The compose secrets the service `eventstore` waits for. */
    eventStoreSecrets(): string[] {
        return ['eventstore'];
    }

    /** A one-shot service that runs before api and worker, or none. */
    migrateService(_image: string): string {
        return '';
    }

    /** What the local stack changes of the one-shot service. */
    localMigrate(): string {
        return '';
    }

    /** The variable a deployment gives the secret of the event store in, and the value of the local stack. */
    storeSecret(): { name: string; local: string } {
        return { name: 'ESDB_API_TOKEN', local: ESDB_LOCAL_TOKEN };
    }

    /** The event store's settings with its secret in place; the host is the compose service `eventstore`. */
    eventStoreEnv(secret: string): [string, string][] {
        return [
            ['ESDB_URL', 'http://eventstore:3000'],
            ['ESDB_API_TOKEN', secret],
            ...(this.personalStore()
                ? [['PG_URL', `postgres://app:${personalPassword(secret)}@personal:5432/app`] as [string, string]]
                : []),
            ...this.secretsKeyEnv(secret),
        ];
    }

    /** The PostgreSQL that holds personal values, secrets and the outbox beside EventSourcingDB (0003 section 3). */
    private personalService(secret: string): string {
        return `  personal:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
${appRoleEnv(personalPassword(secret))}    volumes:
      - personal-data:/var/lib/postgresql/data
${APP_ROLE_VOLUME}    healthcheck:
      # over TCP: the init-time server answers on the socket only, then restarts
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U app -d app"]
${COMPOSE_HEALTH_CADENCE}    secrets: [personal]
`;
    }

    private esdbCommand(secret: string, more: string[]): string {
        return [
            'run',
            `--api-token=${secret}`,
            '--data-directory=/var/lib/esdb',
            '--http-enabled',
            '--https-enabled=false',
        ]
            .concat(more).map((part) => '      - ' + part + '\n').join('');
    }

    private esdbHealthTest(secret: string): string {
        return `      test: ["CMD", "eventsourcingdb", "diagnostics", "--url", "http://localhost:3000", "--api-token", "${secret}"]\n`;
    }

    /** The compose service of the event store, under the name `eventstore` (1001 section 4). */
    eventStoreService(secret: string): string {
        return `${this.personalStore() ? this.personalService(secret) : ''}  eventstore:
    image: thenativeweb/eventsourcingdb:1.3.0
    restart: unless-stopped
    # the data is on a volume: a restarted store still holds every event the cursors in the read store point at
    command:
${this.esdbCommand(secret, [])}    volumes:
      - eventstore-data:/var/lib/esdb
${this.personalStore() ? '    depends_on:\n      personal:\n        condition: service_healthy\n' : ''}    healthcheck:
${this.esdbHealthTest(secret)}${COMPOSE_HEALTH_CADENCE}`;
    }

    /** What the local stack changes of it: its own secret, the UI and a port on this machine. */
    localEventStore(secret: string): string {
        return `    command:
${this.esdbCommand(secret, ['--with-ui'])}    healthcheck:
${this.esdbHealthTest(secret)}    ports:
      - "127.0.0.1:3000:3000"
${
            this.personalStore()
                ? `  personal:\n    secrets: !reset []\n    environment:\n${
                    appRoleEnv(personalPassword(secret))
                }    ports:\n      - "127.0.0.1:5434:5432"\n`
                : ''
        }`;
    }

    /** The volume that keeps the event store's data. */
    eventStoreVolume(): string {
        return this.personalStore() ? 'eventstore-data:\n  personal-data' : 'eventstore-data';
    }

    /** The one-line summary of the event store in the compose header. */
    eventStoreLabel(): string {
        return 'EventSourcingDB event store';
    }

    /** What an operator has to know about the two compose files. */
    protected deployReadme(form: string): string {
        const { name } = this.storeSecret();

        return `## Deploy

\`docker compose up\` is for local work: it also reads \`compose.override.yaml\`, which has a known \`${name}\`,
opens the ports of both stores on 127.0.0.1 and switches the domain console on. To deploy, name the one file:

\`\`\`sh
export ${name}=...   # ${form}; or a line in the file .env
docker compose -f compose.yaml up -d --build
\`\`\`

- Without \`${name}\` compose refuses to start. The \`.env\` you copied from \`.env.example\` is for local work, do not deploy it.
- Only the api has a port, 8080 on 127.0.0.1. Put a proxy with TLS and a login in front of it: the app has neither. The
  proxy also ends slow clients: the server ends a body read after \`BODY_READ_TIMEOUT_MS\` (60 s; \`BODY_IDLE_TIMEOUT_MS\`,
  10 s, without a byte), but it has no timeout for the headers or an idle connection.
- MongoDB takes the login \`app\` with \`MONGO_PASSWORD\`; set it beside \`${name}\`. The user is made when the volume
  is new, so a volume of an older release without a login keeps none: make the user there with \`mongosh\`, or start empty.
- The image is built from \`deno.lock\` with \`--frozen\`. Write it once with \`deno install --entrypoint src/main.ts
  src/worker.ts src/ops.ts\` and keep it with the app; a package changes only when the lock does. The container runs as the
  user \`deno\` and may reach the network, read the environment and \`/app\`, and write its files and heartbeat only.
- An outbound call whose key is not set is not sent: its handler stops and names the variable (\`ops status\`).
- On \`docker compose stop\` the api answers the requests it has before it ends, for up to 8 s, and the worker finishes the
  events it has and saves how far it is. The compose file gives them 15 s (\`stop_grace_period\`).
- Run one worker. With several every event still has its effect once, but an outbound call may go out once per worker, with
  the same \`Idempotency-Key\`.
- Restore both stores from the same moment, or a read store that is older than the event store, never a newer one: the worker
  then ends with exit 78, since it would pass over new events it takes for read.
- When only the newer read store is left (a failover lost the last events): stop api and worker, drop the database \`app\` in
  MongoDB and start them. The read models are built again from the first event. Policies, process managers and outbound handlers
  begin at the newest event, as on a first start: they send nothing again, but events they had not handled are passed over,
  and running process manager instances are gone with their timers.
- A command that answers 503 \`STORE_UNAVAILABLE\` may be stored all the same. Send a create again only with its own id, the same one
  (409 \`SUBJECT_NOT_PRISTINE\` says it was stored), and read before you repeat a change.
- \`GET /health\` answers 200 also when something is wrong: read \`status\`. \`worker\` is \`DEGRADED\` when no worker
  has been heard of for 60 s.
- The health routes are for the operator: they name subscriptions, events and the error they stand at. A public proxy passes on
  only \`/health/ready\`.
${this.storeReadme()}`;
    }

    /** What the operator has to know about this event store. */
    protected storeReadme(): string {
        return `- The app speaks the v2 API of EventSourcingDB, so the store is 1.3.0 or newer, and a proxy in front of the store lets the
  HTTP method \`QUERY\` through.
${this.personalReadme()}`;
    }

    /** The variable of the PostgreSQL password, its own beside the event store's secret. */
    protected personalPasswordReadme(): string {
        return `- \`${PERSONAL_PASSWORD}\` is the password of the app's role in \`personal\`; set it beside \`ESDB_API_TOKEN\`.
  Without it the service \`personal\` does not start.
`;
    }

    /** The role the app runs under in its PostgreSQL. */
    protected roleReadme(): string {
        return `- The app runs under the PostgreSQL role \`app\`, which is no superuser. \`${APP_ROLE_PATH}\` makes the role when the volume
  is new and leaves the image's superuser without a password (\`docker compose exec\` still reaches it).
`;
    }

    /** What the operator has to know about the tables of 0003. */
    protected personalReadme(): string {
        if (!this.personalStore()) return '';
        const where = this.decideStore() === 'postgres'
            ? "in the event store's database"
            : 'in the PostgreSQL service `personal` (`PG_URL`; the app does not start without it)';
        return `- Personal values, secrets and custom fields are kept ${where}, never in the event store. Back up \`personal_events\`
  and \`personal_newest\` together, with a shorter retention; after a restore the app erases the forgotten ids again
  before it serves. \`PERSONAL_WRITES_PER_MIN\` (default 300, 0 turns it off) limits the personal writes per data subject.
${this.personalPasswordReadme()}${this.roleReadme()}${
            this.model !== null && needsSecretsKey(this.model)
                ? '- `SECRETS_KEY` (32 bytes, base64 or hex) encrypts the secrets kept with `x-secret: encrypt` and keys the hashes a boundary over a personal field looks up; without it the app does not start.\n'
                : ''
        }${
            hasSignIn(this.model)
                ? '- Own sign-in: `TRUSTED_PROXIES` (CIDR list) names the proxies whose `X-Forwarded-For` counts for the failure and mail limits; `AUTH_ISSUE_KEY_OLD` keeps the previous signing key valid for one access-token lifetime after a key change.\n'
                : ''
        }`;
    }

    appReadme(appName: string): string {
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

Every service restarts unless stopped, and the events stay on the volume \`eventstore-data\`
(\`docker compose down -v\` drops them).

${this.deployReadme('at least 32 characters, no spaces')}
## Domain console

With \`DEV_CONSOLE=true\` the app serves the **domain-console contract** (esdm-extensions 1003):
\`GET /_dev/catalog\` (model catalog), \`GET /_dev/bpmn\` (authoring diagram) and
\`GET /_dev/events\` (newest slice of the event stream), plus CORS. Point the
stack-agnostic **esdm-vue-reader** viewer at \`http://localhost:8080\` to send commands,
watch events and see read models update. \`compose.override.yaml\` and \`.env.example\` set it for local
work. Without it \`/_dev/*\` answers 404 and no CORS header is sent.

\`GET /health/ready\` answers 200 once the app takes traffic, and 503 before.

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

    writeBase(aggregate: Aggregate): string {
        return 'src/write/' + aggregate.boundedContext + '/' + aggregate.name;
    }

    readBase(context: BoundedContext, readModel: ReadModel): string {
        return 'src/read/' + context.name + '/' + readModel.name;
    }

    readBaseFor(context: BoundedContext, readModel: ReadModel): string {
        return this.readBase(context, readModel);
    }

    protected readModelDir(_context: BoundedContext, readModel: ReadModel): string {
        return readModel.name;
    }

    subjectRoot(aggregate: Aggregate): string {
        return '/' + aggregate.name;
    }

    protected projectionSubject(context: BoundedContext, readModel: ReadModel): string {
        return this.subjectOf(this.projectedEvents(context, readModel));
    }

    /** The subject a subscription observes: the one aggregate of its events, else the whole log. */
    private subjectOf(events: Event[]): string {
        const names = [...new Set(events.map((event) => event.aggregate))];

        return names.length === 1 ? '/' + names[0] : '/';
    }

    /** Relative import from a read-side projection file to a write-side event module. */
    eventImportFromRead(_context: BoundedContext, _readModel: ReadModel, event: Event): string {
        // from src/read/<ctx>/<rm>/projections/ -> src/  is four levels up
        return '../../../../write/' + event.boundedContext + '/' + event.aggregate + '/core/events/' +
            camel(event.name) + '.event.ts';
    }

    queryImportFromRegistry(_context: BoundedContext, readModel: ReadModel, query: Query): string {
        // from src/read/<ctx>/register*.ts -> ./<rm>/queries/<q>.query.ts
        return './' + readModel.name + '/queries/' + camel(query.name) + '.query.ts';
    }

    queryImportFromHttp(_context: BoundedContext, readModel: ReadModel, query: Query): string {
        return './' + readModel.name + '/queries/' + camel(query.name) + '.query.ts';
    }

    relFromPolicies(srcPath: string): string {
        // from src/policies/*.ts -> src/...  is one level up
        return './../' + srcPath.slice('src/'.length);
    }

    relFromSrc(srcPath: string, fromDir: string): string {
        // from src/<fromDir>/*.ts back to a path under src/
        return './' + srcPath.slice(('src/' + fromDir + '/').length);
    }

    // ---- model helpers -----------------------------------------------------

    cmdType(command: Command): string {
        return command.domain + '.' + command.aggregate + '.' + command.name;
    }

    queryType(context: BoundedContext, query: Query): string {
        return query.domain + '.' + context.name + '.' + query.name;
    }

    projectedEvents(context: BoundedContext, readModel: ReadModel): Event[] {
        return readModel.projections.length > 0
            ? readModel.projections.map((p) => this.model!.event(p)).filter((e): e is Event => e !== null)
            : context.aggregates.flatMap((aggregate) => aggregate.events);
    }

    /** What the emitted code calls an event: its name, with the aggregate in front when two events share it. */
    eventClasses(events: Event[]): Map<Event, string> {
        const shared = (event: Event) => events.some((e) => e !== event && e.name === event.name);

        return new Map(
            events.map((e) => [e, studly(shared(e) ? e.boundedContext + '-' + e.aggregate + '-' + e.name : e.name)]),
        );
    }

    /** The imports of the type and the predicate of an event, under the names of `eventClasses`. */
    eventImport(event: Event, as: string, path: string): string[] {
        const own = studly(event.name);
        const alias = (name: string, wanted: string) =>
            '    ' + (name === wanted ? name : name + ' as ' + wanted) + ',';

        return [
            'import {',
            alias('is' + own + 'Event', 'is' + as + 'Event'),
            alias(own + 'Event', as + 'Event'),
            "} from '" + path + "';",
        ];
    }

    /** The anchor of a read model writes a whole row, and so does every free-standing event that creates. */
    insertsRow(event: Event, events: Event[]): boolean {
        const anchor = events.find((e) => e.lifecycle === 'create') ?? events[0];

        return event === anchor ||
            event.lifecycle === 'create' && this.model!.aggregate(event.boundedContext, event.aggregate)?.free === true;
    }

    /** Queries whose read model resolves. */
    resolvableQueries(context: BoundedContext): [Query, ReadModel][] {
        const out: [Query, ReadModel][] = [];
        for (const query of context.queries) {
            const readModel = context.readModel(query.readModel);
            if (readModel !== null) {
                out.push([query, readModel]);
            }
        }

        return out;
    }

    commandOf(aggregate: Aggregate, name: string): Command | null {
        return aggregate.commands.find((c) => c.name === name) ?? null;
    }

    slugify(value: string): string {
        return value.toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'app';
    }

    file(lines: string[]): string {
        return lines.join('\n') + '\n';
    }
}
