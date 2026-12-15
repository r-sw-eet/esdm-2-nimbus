import { hasFeelPrefix, withoutFeelPrefix } from '../feel/feel.ts';
import { placementFindings05 } from '../lint/v05Placement.ts';
import { placementFindings06 } from '../lint/v06Placement.ts';
import { type RawDocument, sourceOf } from './documentLoader.ts';
import { FIELD_TYPES_API, FIELD_TYPES_KIND, parseFieldTypes, resolveFieldType } from './fieldTypes.ts';
import { ANNOTATION, ANONYMOUS_ACTOR, flag, names, UPLOAD_STORES, type UploadStore } from './marks.ts';
import {
    Actor,
    Admit,
    Aggregate,
    type AuditMarks,
    Boundary,
    BoundaryKey,
    BoundedContext,
    Command,
    CommandRef,
    Consult,
    type Door,
    Event,
    EventExample,
    EventHandler,
    EventRef,
    ExternalSystem,
    Feature,
    Field,
    Findings,
    Lifecycle,
    lifecycleFromName,
    Model,
    NamedRule,
    PmReaction,
    PmTimer,
    Policy,
    ProcessManager,
    Projection,
    Query,
    type RateMarks,
    ReadModel,
    Scenario,
    Schema,
    SideEffect,
    type SignInRegister,
    State,
    StateMachine,
    Transition,
} from './types.ts';

const LIFECYCLE_ANNOTATION = 'esdm-extensions.io/lifecycle';
const MAPPING_ANNOTATION = 'esdm-extensions.io/mapping';
const ALLOWED_ANNOTATION = 'esdm-extensions.io/allowed-while-broken';
const LANG_ANNOTATION = 'esdm-extensions.io/lang';

/** Kinds that carry no behaviour a generated app could have. */
const DESCRIPTIVE = ['subdomain', 'context-mapping', 'entity', 'value-object', 'domain-service', 'actor', 'story'];
const COMPILED = [
    'domain',
    'bounded-context',
    'aggregate',
    'event',
    'command',
    'state-machine',
    'read-model',
    'query',
    'feature',
    'policy',
    'dynamic-consistency-boundary',
    'process-manager',
    'external-system',
    'event-handler',
    FIELD_TYPES_KIND,
];

/** Rules that no generator compiles (0002), by kind. */
const NOT_COMPILED: Record<string, string[]> = {
    'command': ['constraints'],
    'value-object': ['invariants', 'constraints'],
    'entity': ['invariants', 'constraints'],
    'domain-service': ['rules'],
    'process-manager': ['invariants', 'constraints'],
};

const NAMESPACE = 'esdm-extensions.io/';
/** The kinds a flag gate `when` may sit on (0002 flags §3, §4). */
const GATED = ['command', 'query', 'policy', 'event-handler', 'process-manager'];
/** Where an annotation of the namespace is read; an empty list is every kind. A misplaced mapping is an error of 0005. */
const ANNOTATIONS: Record<string, string[]> = {
    'lang': [],
    'mapping': [],
    'lifecycle': ['command', 'event'],
    'allowed-while-broken': ['command'],
    'facets': ['query'],
    ...Object.fromEntries(
        [
            'search-fields',
            'geo-point',
            'search-prefix',
            'search-typos',
            'search-second-spelling',
            'search-synonyms',
            'search-stemming',
            'search-prefixes',
        ].map((name) => [name, ['read-model']]),
    ),
    // 0004; acting-as and role-admins on the domain name actors, acting-as on a door says refuse.
    'actors': ['command', 'query'],
    'access': ['command'],
    'rows': ['query'],
    'acting-as': ['domain', 'command', 'query'],
    'role-admins': ['domain'],
    'grantable': ['command', 'query'],
    'needs-confirmed': ['command', 'query'],
    'sign-in': ['command'],
    'sign-in-actors': ['command'],
    // 0003, 0012; the lint of 0012 E2 and of the flags E4 name a misplaced one.
    'forget': ['command'],
    'upload-store': [],
    'flags': ['domain'],
    'when': [],
    // 0.5: the 1002 amendment (rate limits, challenge), 0004 second factor, 0003 audit log; the lint checks values.
    'rate-limit': ['domain', 'command', 'query'],
    'rate-burst': ['domain', 'command', 'query'],
    'rate-key': ['domain', 'command', 'query'],
    'challenge': ['command', 'query'],
    'needs-factor': ['command', 'query'],
    'audit': ['aggregate'],
    'audit-access': ['aggregate'],
    // 0.6 drafts (R17-1, R17-139): known here, checked by the lint modules of src/lint/v06/.
    'schedule': ['actor'],
    'runs': ['actor'],
    'runs-over': ['actor'],
    'delivers': ['domain', 'event'],
    'webhook-actors': ['domain'],
    'stream-actors': ['domain'],
    'stream-access': ['domain'],
    'export': ['query'],
    'export-pdf': ['query'],
    'export-max': ['query'],
    'import': ['command'],
    'import-key': ['command'],
    'personal-export': ['domain'],
    'personal-export-access': ['domain'],
    'custom': ['command', 'policy'],
    'custom-errors': ['command'],
    'audit-personal': ['aggregate'],
    'audit-callers': ['domain'],
    'audit-callers-access': ['domain'],
};

const MACHINE_KEYS = {
    document: [
        'apiVersion',
        'kind',
        'name',
        'description',
        'metadata',
        'scope',
        'initial',
        'states',
        'transitions',
        'admits',
        'neutral',
    ],
    scope: ['domain', 'boundedContext', 'aggregate'],
    states: ['name', 'final', 'description'],
    transitions: ['on', 'to', 'description'],
    admits: ['command', 'from', 'when', 'description'],
};

/** What the generator config adds to the documents: `options.rules.lang` (0002) and `options.reactions` (0005). */
export interface ModelOptions {
    rules?: unknown;
    reactions?: unknown;
    /** 0002 flags: `env` (default) or `url`. */
    flags?: unknown;
    /** 1006 (R17-78): `off` (default) or `signals`. */
    telemetry?: unknown;
    /** 1007 (R17-172): `true` emits the MCP server; default false. */
    mcp?: unknown;
}

/** The kinds of the 0.6 drafts the model reads as written (lane P06); their parts resolve them. */
const KINDS_06 = ['notification', 'versions'];

/** 0020: a `*.notice.yaml` is a template beside the model, no model document (R17-1, the 0002-W2 amendment). */
const NOTICE_FILE = /\.notice\.ya?ml$/;

/**
 * Turns raw ESDM documents into a resolved {@linkcode Model}: groups by kind,
 * builds typed nodes and wires every cross-reference (command -> event, event ->
 * aggregate, read-model -> events, query -> read-model). This is the "parse +
 * map" stage; it knows nothing about any target framework.
 */
export const createModel = (documents: RawDocument[], options: ModelOptions = {}): Model => {
    const findings: Findings = { errors: [], warnings: [] };
    const projectLang = record(options.rules)['lang'];
    if (projectLang != null && projectLang !== 'feel') {
        findings.errors.push(`0002 E5: options.rules.lang: "${projectLang}" is not a known language, only "feel" is`);
    }
    /** Whether the whole document is FEEL: by the config of the project or by its annotation. */
    const declared = (document: RawDocument): boolean =>
        projectLang === 'feel' || annotation(document, LANG_ANNOTATION) === 'feel';
    const rules = (document: RawDocument, key: string, field = 'rule'): NamedRule[] =>
        list(document[key]).map((raw) => {
            const rule = String(record(raw)[field] ?? '');

            return new NamedRule(
                String(record(raw)['name'] ?? ''),
                withoutFeelPrefix(rule),
                declared(document) || hasFeelPrefix(rule),
            );
        });

    const byKind = new Map<string, RawDocument[]>();
    const documented = new Set<string>();
    const notices = new Map<string, RawDocument>();
    for (const document of documents) {
        const file = sourceOf(document);
        if (file !== null && NOTICE_FILE.test(file)) {
            notices.set(file, document);
            continue;
        }
        const kind = String(document['kind'] ?? '');
        const { boundedContext, aggregate } = record(document['scope']);
        const identity = JSON.stringify([kind, boundedContext ?? null, aggregate ?? null, document['name']]);
        // Two domains have an error of their own.
        if (documented.has(identity) && kind !== '' && kind !== 'domain') {
            findings.errors.push(`core: ${kind} "${document['name']}": the model has this document twice`);
            continue;
        }
        documented.add(identity);
        byKind.set(kind, [...(byKind.get(kind) ?? []), document]);
        const at = `${kind} "${document['name']}"`;
        const lang = annotation(document, LANG_ANNOTATION);
        if (lang !== null && lang !== 'feel') {
            findings.errors.push(`0002 E5: ${at}: "${lang}" is not a known language, only "feel" is`);
        }
        for (const name of Object.keys(annotations(document)).filter((n) => n.startsWith(NAMESPACE))) {
            const kinds = ANNOTATIONS[name.slice(NAMESPACE.length)];
            if (kinds === undefined || !(kinds.length === 0 || kinds.includes(kind))) {
                findings.warnings.push(`0002 W3: ${at}: the annotation "${name}" means nothing here`);
            }
        }
        const store = annotation(document, ANNOTATION.uploadStore);
        if (store !== null && kind !== 'command' && kind !== 'domain') {
            findings.errors.push(`0012-E2: ${at}: upload-store sits on a document that is no command and no domain`);
        } else if (store !== null && !(UPLOAD_STORES as string[]).includes(store)) {
            findings.errors.push(`0012-E2: ${at}: upload-store "${store}" is none of ${UPLOAD_STORES.join(', ')}`);
        }
        if (annotation(document, ANNOTATION.when) !== null && !GATED.includes(kind)) {
            findings.errors.push(`0002-flags-E4: ${at}: when gates a door or a reaction, and a ${kind} is neither`);
        }
        findings.errors.push(...placementFindings05(kind, at, annotations(document)));
        findings.errors.push(...placementFindings06(kind, at, annotations(document), document));
        if (!COMPILED.includes(kind) && !KINDS_06.includes(kind)) {
            if (String(document['apiVersion'] ?? '').includes('/state-machine/')) {
                findings.errors.push(`0001 E10: ${at}: the kind is not state-machine`);
            } else if (!DESCRIPTIVE.includes(kind)) {
                findings.warnings.push(`0002 W2: ${at}: the kind is not known, the document is not compiled`);
            }
        }
        for (const [on, keys] of Object.entries(NOT_COMPILED)) {
            if (kind !== on) continue;
            for (const key of keys) {
                for (const raw of list(document[key])) {
                    const rule = record(raw);
                    if (declared(document) || hasFeelPrefix(String(rule['rule'] ?? ''))) {
                        findings.warnings.push(`0002 W2: ${at}: ${key} "${rule['name']}" is FEEL and is not compiled`);
                    }
                }
            }
        }
    }

    const domainName = singleDomainName(byKind.get('domain') ?? []);
    const domainDocument = (byKind.get('domain') ?? [])[0] ?? {};
    const domainStore = annotation(domainDocument, ANNOTATION.uploadStore);
    const uploadStore = (UPLOAD_STORES as (string | null)[]).includes(domainStore) ? domainStore as UploadStore : null;
    const flagSource = options.flags ?? 'env';
    if (flagSource !== 'env' && flagSource !== 'url') {
        findings.errors.push(`core: options.flags: "${flagSource}" is not env or url`);
    }
    const telemetry = options.telemetry ?? 'off';
    if (telemetry !== 'off' && telemetry !== 'signals') {
        findings.errors.push(`core: options.telemetry: "${telemetry}" is not off or signals`);
    }
    const mcp = options.mcp ?? false;
    if (typeof mcp !== 'boolean') findings.errors.push(`core: options.mcp: "${mcp}" is not true or false`);

    const contexts = new Map<string, BoundedContext>();
    for (const document of byKind.get('bounded-context') ?? []) {
        const name = String(document['name']);
        contexts.set(name, new BoundedContext(name, domainName));
    }

    const context = (name: string): BoundedContext => {
        let found = contexts.get(name);
        if (found === undefined) {
            found = new BoundedContext(name, domainName);
            contexts.set(name, found);
        }

        return found;
    };

    /** Rows and refusals name no context, so a name stands for one thing in the whole model. */
    const meet = (what: string, name: string, own: string, has: (context: BoundedContext) => boolean) => {
        const other = [...contexts.values()].find((c) => c.name !== own && has(c));
        if (other !== undefined) {
            findings.errors.push(`core: ${what} "${name}": the contexts "${other.name}" and "${own}" both have it`);
        }
    };

    // Aggregates, indexed by "context/aggregate" so events/commands can attach.
    const aggregateIndex = new Map<string, Aggregate>();
    const rejected = rejectedBy(byKind.get('feature') ?? []);
    for (const document of byKind.get('aggregate') ?? []) {
        const scope = record(document['scope']);
        const contextName = String(scope['boundedContext'] ?? 'default');
        const identityField = String(record(document['identifiedBy'])['field'] ?? 'id');
        const state = schemaWithIdentity(Schema.fromRaw(record(document['state'])), identityField);

        const aggregate = new Aggregate(
            String(document['name']),
            domainName,
            contextName,
            identityField,
            state,
            [],
            [],
            // One in prose that a scenario proves is enforced elsewhere, such as by the state machine.
            rules(document, 'invariants').filter((i) => i.feel || !rejected.has(`${document['name']}/${i.name}`)),
        );

        const namesake = [...aggregateIndex.values()].find((a) => a.name === aggregate.name);
        if (namesake !== undefined) {
            findings.errors.push(
                `core: aggregate "${aggregate.name}": the contexts "${namesake.boundedContext}" and "${contextName}" ` +
                    'both have it, and event types and subjects name no context, so the streams would meet',
            );
        }
        aggregate.audit = auditOf(document);
        context(contextName).aggregates.push(aggregate);
        aggregateIndex.set(`${contextName}/${aggregate.name}`, aggregate);
    }

    // The free-standing events of a context and the commands bound to its boundaries live in one unit of its name.
    const free = (contextName: string, at: string): Aggregate | undefined => {
        const key = `${contextName}/${contextName}`;
        const found = aggregateIndex.get(key);
        const namesake = [...aggregateIndex.values()].find((a) => !a.free && a.name === contextName);
        if (namesake !== undefined) {
            findings.errors.push(
                `0007 E10: ${at}: the context "${contextName}" has the name of an aggregate of ` +
                    `"${namesake.boundedContext}", so the streams would meet`,
            );
            return undefined;
        }
        if (found !== undefined) return found;
        const unit = new Aggregate(contextName, domainName, contextName, 'id', new Schema([]), [], [], [], true);
        context(contextName).aggregates.push(unit);
        aggregateIndex.set(key, unit);
        return unit;
    };
    const unitOf = (document: RawDocument, bound: boolean): Aggregate | undefined => {
        const scope = record(document['scope']);
        const contextName = String(scope['boundedContext'] ?? 'default');
        const at = `${document['kind']} "${document['name']}"`;
        if (scope['aggregate'] == null) {
            if (!bound || scope['dynamicConsistencyBoundary'] != null) return free(contextName, at);
            findings.errors.push(`0007 E7: ${at}: the scope names neither an aggregate nor a boundary`);
            return undefined;
        }
        const found = aggregateIndex.get(`${contextName}/${scope['aggregate']}`);
        if (found === undefined || found.free) {
            findings.errors.push(
                `core: ${at}: the aggregate "${scope['aggregate']}" does not exist in "${contextName}"`,
            );
            return undefined;
        }
        return found;
    };

    // Commands first: they tell us which events are create/delete.
    const rawCommands = byKind.get('command') ?? [];
    const publishers = new Map<string, { command: string; lifecycle: Lifecycle }[]>();
    for (const document of rawCommands) {
        const scope = record(document['scope']);
        const lifecycle = lifecycleFromName(String(document['name']), annotation(document, LIFECYCLE_ANNOTATION));
        const names = list(document['publishes']).map(String);
        names.forEach((name, index) => {
            const key = `${scope['boundedContext']}/${scope['aggregate']}/${name}`;
            // Of several events the first creates and the last deletes; the others change what is there.
            const own = lifecycle === 'create' && index > 0 || lifecycle === 'delete' && index < names.length - 1
                ? 'mutate'
                : lifecycle;
            publishers.set(key, [...publishers.get(key) ?? [], { command: String(document['name']), lifecycle: own }]);
        });
    }

    // Events.
    for (const document of byKind.get('event') ?? []) {
        const aggregate = unitOf(document, false);
        if (aggregate === undefined) {
            continue;
        }

        const name = String(document['name']);
        const annotated = annotation(document, LIFECYCLE_ANNOTATION);
        const published = publishers.get(`${aggregate.boundedContext}/${aggregate.name}/${name}`) ?? [];
        const lifecycle = annotated !== null
            ? lifecycleFromName(name, annotated)
            : aggregate.free
            ? 'create'
            : published[0]?.lifecycle ?? 'mutate';
        const other = published.find((p) => p.lifecycle !== lifecycle);
        if (annotated === null && !aggregate.free && other !== undefined) {
            findings.errors.push(
                `core: event "${name}": "${
                    published[0].command
                }" publishes it as ${lifecycle}, "${other.command}" as ` +
                    `${other.lifecycle}; the annotation "${LIFECYCLE_ANNOTATION}" on the event decides`,
            );
        }

        aggregate.events.push(
            Object.assign(
                new Event(
                    name,
                    domainName,
                    aggregate.boundedContext,
                    aggregate.name,
                    aggregate.free
                        ? Schema.fromRaw(record(document['data']))
                        : schemaWithIdentity(Schema.fromRaw(record(document['data'])), aggregate.identityField),
                    lifecycle,
                    annotation(document, 'cloudevents.type') ?? `${domainName}.${aggregate.name}.${name}`,
                ),
                { annotations: annotations(document) },
            ),
        );
    }

    const typed = new Map<string, Event>();
    for (const event of [...aggregateIndex.values()].flatMap((a) => a.events)) {
        const other = typed.get(event.type);
        // The same event of an aggregate that stands in two contexts has the error of the aggregate.
        if (other !== undefined && !(other.aggregate === event.aggregate && other.name === event.name)) {
            findings.errors.push(`core: event "${event.name}": "${other.name}" has the type "${event.type}" too`);
        }
        typed.set(event.type, other ?? event);
    }

    // Commands -> aggregates (now that events exist).
    for (const document of rawCommands) {
        const aggregate = unitOf(document, true);
        if (aggregate === undefined) {
            continue;
        }

        const publishes = list(document['publishes']).map((e) => String(e));
        for (const name of publishes.filter((e) => aggregate.event(e) === null)) {
            findings.errors.push(
                aggregate.free
                    ? `0007 E7: command "${
                        document['name']
                    }": "${name}" is not a free-standing event of "${aggregate.name}"`
                    : `core: command "${
                        document['name']
                    }": "${name}" is not an event of the aggregate "${aggregate.name}"`,
            );
        }
        if (publishes.length === 0) {
            findings.errors.push(`core: command "${document['name']}": it publishes no event, so it would do nothing`);
        }
        const lifecycle = aggregate.free
            ? 'create'
            : lifecycleFromName(String(document['name']), annotation(document, LIFECYCLE_ANNOTATION));
        if (
            lifecycle !== 'create' &&
            record(record(document['data'])['properties'])[aggregate.identityField] === undefined
        ) {
            findings.errors.push(
                `core: command "${
                    document['name']
                }": its lifecycle is ${lifecycle} and it has no "${aggregate.identityField}", ` +
                    `so it names no ${aggregate.name}`,
            );
        }
        const data = Schema.fromRaw(record(document['data']));
        const namesake = [...aggregateIndex.values()].some((a) =>
            a.boundedContext === aggregate.boundedContext && a.commands.some((c) => c.name === document['name'])
        );
        if (namesake) {
            findings.errors.push(
                `core: command "${document['name']}": "${aggregate.boundedContext}" has a second command of this name`,
            );
        }
        aggregate.commands.push(
            new Command(
                String(document['name']),
                domainName,
                aggregate.boundedContext,
                aggregate.name,
                data,
                publishes,
                lifecycle,
                aggregate.free ? String(record(document['scope'])['dynamicConsistencyBoundary']) : null,
                (annotation(document, ALLOWED_ANNOTATION)?.split(',') ?? []).map((name) => name.trim()),
                annotations(document),
                doorOf(document),
                signInOf(document, data),
                flag(annotation(document, ANNOTATION.forget)) === true,
                storeOf(document, data, uploadStore),
            ),
        );
    }

    // State machines (extension): attach an aggregate lifecycle.
    for (const document of byKind.get('state-machine') ?? []) {
        attachStateMachine(document, aggregateIndex, findings);
    }

    // Read models.
    for (const document of byKind.get('read-model') ?? []) {
        const scope = record(document['scope']);
        const contextName = String(scope['boundedContext'] ?? 'default');
        const projections = list(document['projections']).map((projection) => {
            const raw = record(projection);

            const producer = String(raw['boundedContext'] ?? contextName);

            return new Projection(
                producer,
                String(raw['aggregate'] ?? producer),
                String(raw['event'] ?? ''),
                raw['rule'] != null ? String(raw['rule']) : null,
            );
        });

        meet(
            'read model',
            String(document['name']),
            contextName,
            (c) => c.readModel(String(document['name'])) !== null,
        );
        context(contextName).readModels.push(
            new ReadModel(
                String(document['name']),
                domainName,
                contextName,
                document['paradigm'] != null ? String(document['paradigm']) : null,
                Schema.fromRaw(record(document['schema'])),
                projections,
                annotations(document),
            ),
        );
    }

    // Queries.
    for (const document of byKind.get('query') ?? []) {
        const scope = record(document['scope']);
        const contextName = String(scope['boundedContext'] ?? 'default');
        context(contextName).queries.push(
            new Query(
                String(document['name']),
                domainName,
                contextName,
                String(document['readModel'] ?? ''),
                Schema.fromRaw(record(document['parameters'])),
                annotations(document),
                rules(document, 'constraints'),
                record(document['result']),
                doorOf(document),
            ),
        );
    }

    const eventRef = (raw: unknown): EventRef => {
        const r = record(raw);
        const contextName = String(r['boundedContext'] ?? '');

        return new EventRef(contextName, String(r['aggregate'] ?? unitName(contextName)), String(r['event'] ?? ''));
    };
    const commandRef = (raw: unknown): CommandRef => {
        const r = record(raw);
        const contextName = String(r['boundedContext'] ?? '');
        const boundary = r['dynamicConsistencyBoundary'] ?? null;

        return new CommandRef(
            contextName,
            String(r['aggregate'] ?? unitName(contextName)),
            String(r['command'] ?? ''),
            boundary === null ? null : String(boundary),
        );
    };
    /** Where a reference without an aggregate leads: the free unit of the context, if it has one. */
    const unitName = (contextName: string): string =>
        aggregateIndex.get(`${contextName}/${contextName}`)?.free ? contextName : '';

    const mappings = record(options.reactions);
    for (const name of Object.keys(mappings)) {
        if (!(byKind.get('policy') ?? []).some((d) => d['name'] === name)) {
            findings.errors.push(`0005 E7: options.reactions: "${name}" is not a policy of the model`);
        } else if (typeof mappings[name] !== 'string') {
            findings.errors.push(`0005 E4: policy "${name}": the mapping in options.reactions is not a text`);
        }
    }
    for (const [kind, text] of byKind.entries()) {
        if (kind === 'policy') continue;
        for (const document of text) {
            // R17-1: a scheduled actor maps its query rows to its command (0013), so the mapping is its own.
            const scheduled = kind === 'actor' && annotation(document, ANNOTATION.schedule) !== null;
            if (annotation(document, MAPPING_ANNOTATION) !== null && !scheduled) {
                findings.errors.push(`0005 E6: ${kind} "${document['name']}": a mapping belongs to a policy only`);
            }
        }
    }
    const policies = (byKind.get('policy') ?? []).map((d) => {
        const name = String(d['name']);

        return Object.assign(
            new Policy(
                name,
                domainName,
                list(d['handles']).map(eventRef),
                list(d['emits']).map(commandRef),
                typeof mappings[name] === 'string' ? mappings[name] : annotation(d, MAPPING_ANNOTATION) ?? '',
                rules(d, 'constraints'),
                annotation(d, ANNOTATION.when),
            ),
            { annotations: annotations(d) },
        );
    });
    const features = byKind.get('feature') ?? [];
    for (const document of features.filter((d) => !('aggregate' in record(d['scope'])))) {
        findings.warnings.push(
            `core: feature "${
                document['name']
            }": only a feature of an aggregate becomes a test, the document is not compiled`,
        );
    }

    const boundaryDocuments = byKind.get('dynamic-consistency-boundary') ?? [];
    for (const document of boundaryDocuments) {
        const contextName = String(record(document['scope'])['boundedContext'] ?? 'default');
        meet(
            'boundary',
            String(document['name']),
            contextName,
            (c) =>
                boundaryDocuments.some((d) =>
                    d['name'] === document['name'] && record(d['scope'])['boundedContext'] === c.name &&
                    c.name < contextName
                ),
        );
    }

    const model = new Model(
        domainName,
        [...contexts.values()],
        parseFeatures(features, domainName),
        policies,
        boundaryDocuments.map((document) =>
            new Boundary(
                String(document['name']),
                String(record(document['scope'])['boundedContext'] ?? 'default'),
                isCompiled(document, declared, ['consults.criteria', 'invariants.rule'], findings),
                list(document['identifiedBy']).map((raw) => {
                    const key = record(raw);
                    const text = (name: string) => key[name] != null ? String(key[name]) : null;

                    return new BoundaryKey(
                        String(key['name'] ?? ''),
                        String(key['source'] ?? ''),
                        text('field'),
                        text('value'),
                        text('generator'),
                    );
                }),
                list(document['consults']).map((raw) => {
                    const ref = eventRef(raw);
                    const criteria = withoutFeelPrefix(String(record(raw)['criteria'] ?? ''));

                    return new Consult(ref.boundedContext, ref.aggregate, ref.event, criteria);
                }),
                rules(document, 'invariants'),
            )
        ),
        (byKind.get('process-manager') ?? []).map((document) => {
            const correlated = record(document['correlatedBy']);

            return new ProcessManager(
                String(document['name']),
                isCompiled(document, declared, ['reactions.rule', 'endsWhen.condition'], findings),
                String(document['deliveryGuarantee'] ?? ''),
                String(record(document['idempotency'])['owner'] ?? ''),
                String(correlated['source'] ?? ''),
                String(correlated['field'] ?? ''),
                Schema.fromRaw(record(document['state'])),
                list(document['startsWhen']).map(eventRef),
                rules(document, 'endsWhen', 'condition'),
                list(document['timers']).map((raw) => {
                    const t = record(raw);
                    const after = record(t['after']);

                    return new PmTimer(
                        String(t['name'] ?? ''),
                        t['after'] != null
                            ? { value: Number(after['value'] ?? 0), unit: String(after['unit'] ?? '') }
                            : null,
                        t['at'] != null ? String(t['at']) : null,
                    );
                }),
                list(document['reactions']).map((raw) => {
                    const r = record(raw);
                    const when = record(r['when']);

                    return new PmReaction(
                        'event' in when ? eventRef(when) : null,
                        when['timer'] != null ? String(when['timer']) : null,
                        withoutFeelPrefix(String(r['rule'] ?? '')),
                        list(r['setTimers']).map(String),
                        list(r['cancelTimers']).map(String),
                        list(r['emits']).map(commandRef),
                    );
                }),
                annotation(document, ANNOTATION.when),
            );
        }),
        (byKind.get('external-system') ?? []).map((d) =>
            new ExternalSystem(
                String(d['name']),
                String(d['direction'] ?? ''),
                typeof d['category'] === 'string' ? d['category'] : null,
                list(d['capabilities']).map(String),
            )
        ),
        (byKind.get('event-handler') ?? []).map((d) =>
            new EventHandler(
                String(d['name']),
                String(d['deliveryGuarantee'] ?? ''),
                list(d['handles']).map(eventRef),
                list(d['sideEffects']).map((raw) => {
                    const r = record(raw);
                    return new SideEffect(
                        String(r['type'] ?? ''),
                        String(r['externalSystem'] ?? ''),
                        String(r['rule'] ?? ''),
                    );
                }),
                rules(d, 'constraints'),
                annotation(d, ANNOTATION.when),
            )
        ),
    );
    model.findings = findings;
    model.annotations = annotations(domainDocument);
    model.actors = (byKind.get('actor') ?? []).map((d) =>
        Object.assign(
            new Actor(
                String(d['name'] ?? ''),
                String(record(d['scope'])['boundedContext'] ?? ''),
                String(d['type'] ?? ''),
            ),
            { annotations: annotations(d) },
        )
    );
    model.options = { telemetry: telemetry === 'signals' ? 'signals' : 'off', mcp: mcp === true };
    model.v06 = {
        ...model.v06,
        notifications: byKind.get('notification') ?? [],
        notices,
        versions: byKind.get('versions') ?? [],
    };
    model.access = {
        roleAdmins: names(annotation(domainDocument, ANNOTATION.roleAdmins)),
        actingAs: names(annotation(domainDocument, ANNOTATION.actingAs)),
    };
    model.flags = {
        names: names(annotation(domainDocument, ANNOTATION.flags)),
        source: flagSource === 'url' ? 'url' : 'env',
    };
    model.uploadStore = uploadStore;
    model.rate = rateOf(domainDocument);
    const auditCallers = annotation(domainDocument, ANNOTATION.auditCallers);
    model.auditCallers = auditCallers === null
        ? null
        : { actors: names(auditCallers), access: annotation(domainDocument, ANNOTATION.auditCallersAccess) };
    for (const document of byKind.get(FIELD_TYPES_KIND) ?? []) {
        if (document['apiVersion'] !== FIELD_TYPES_API) {
            findings.errors.push(`0017-E7: field-types: the apiVersion is not "${FIELD_TYPES_API}"`);
        }
        if (document['domain'] !== domainName) {
            findings.errors.push(`0017-E7: field-types: the domain "${document['domain']}" is not "${domainName}"`);
        }
        for (const [name, type] of parseFieldTypes(document)) {
            if (model.fieldTypes.has(name)) findings.errors.push(`0017-E7: field-types: "${name}" is defined twice`);
            model.fieldTypes.set(name, type);
        }
    }
    resolveFieldTypes(model);

    return model;
};

/**
 * Process managers and boundaries are compiled as a whole: by the declaration of the document, or when every one of
 * their strings has the prefix. A mix is an error, because half a rule set is none.
 */
const isCompiled = (
    document: RawDocument,
    declared: (document: RawDocument) => boolean,
    strings: string[],
    findings: Findings,
): boolean => {
    if (declared(document)) return true;
    const marked = strings.flatMap((path) => {
        const [key, field] = path.split('.');
        return list(document[key]).map((raw) => hasFeelPrefix(String(record(raw)[field] ?? '')));
    });
    if (!marked.includes(true)) return false;
    if (marked.includes(false)) {
        findings.errors.push(
            `0002 E6: ${document['kind']} "${document['name']}": some rules have the prefix "feel: " and some have not`,
        );
    }

    return true;
};

/** Resolves a state-machine document (0001); what it cannot attach is an error, never a skipped document. */
const attachStateMachine = (document: RawDocument, aggregates: Map<string, Aggregate>, findings: Findings): void => {
    const name = String(document['name'] ?? '');
    const fail = (code: string, message: string) =>
        findings.errors.push(`0001 ${code}: state machine "${name}": ${message}`);
    const scope = record(document['scope']);
    const contextName = String(scope['boundedContext'] ?? 'default');
    const aggregateName = String(scope['aggregate'] ?? '');

    const unknown = (where: string, raw: unknown, keys: string[]) => {
        for (const key of Object.keys(record(raw)).filter((k) => !keys.includes(k))) {
            fail('E10', `${where} has the unknown key "${key}"`);
        }
    };
    unknown('the document', document, MACHINE_KEYS.document);
    unknown('scope', scope, MACHINE_KEYS.scope);
    for (const part of ['states', 'transitions', 'admits'] as const) {
        list(document[part]).forEach((raw, i) => unknown(`${part}[${i}]`, raw, MACHINE_KEYS[part]));
    }
    list(document['admits']).forEach((raw, i) => {
        const admit = record(raw);
        if (list(admit['from']).length === 0) {
            fail('E7', `admits[${i}] "${admit['command']}" has no "from"`);
        }
    });

    const aggregate = aggregates.get(`${contextName}/${aggregateName}`);
    if (aggregate === undefined || aggregate.free) {
        fail('E1', `the aggregate "${aggregateName}" does not exist in the context "${contextName}"`);
        return;
    }
    if (aggregate.stateMachine !== null) {
        fail('E9', `the aggregate "${aggregateName}" has the state machine "${aggregate.stateMachine.name}" already`);
        return;
    }

    aggregate.stateMachine = new StateMachine(
        contextName,
        aggregateName,
        String(document['initial'] ?? ''),
        list(document['states']).map((raw) => {
            const state = record(raw);

            return new State(String(state['name'] ?? ''), state['final'] === true);
        }),
        list(document['transitions']).map((raw) => {
            const transition = record(raw);

            return new Transition(String(transition['on'] ?? ''), String(transition['to'] ?? ''));
        }),
        list(document['admits']).map((raw) => {
            const admit = record(raw);
            const when = admit['when'];

            return new Admit(
                String(admit['command'] ?? ''),
                list(admit['from']).map(String),
                when != null ? withoutFeelPrefix(String(when)) : null,
            );
        }),
        list(document['neutral']).map(String),
        name,
    );
};

/** The invariant a rejection names (ESDM 0.15), or the reason of an older model. */
const rejection = (then: Record<string, unknown>): string => {
    const raw = record(then['rejection']);

    return String(raw['invariant'] ?? raw['reason'] ?? 'rejected');
};

/** The invariants that rejections name, as "aggregate/invariant". */
const rejectedBy = (featureDocs: RawDocument[]): Set<string> =>
    new Set(
        featureDocs.flatMap((document) =>
            list(document['scenarios']).map((raw) => record(record(raw)['then'])).filter((then) => 'rejection' in then)
                .map((then) => `${record(document['scope'])['aggregate']}/${rejection(then)}`)
        ),
    );

const parseFeatures = (featureDocs: RawDocument[], domainName: string): Feature[] => {
    const features: Feature[] = [];
    for (const document of featureDocs) {
        const scope = record(document['scope']);
        if (!('aggregate' in scope)) {
            continue;
        }

        const scenarios = list(document['scenarios']).map((raw) => {
            const scenario = record(raw);
            const when = record(scenario['when']);
            const then = record(scenario['then']);

            return new Scenario(
                String(scenario['name'] ?? ''),
                parseExamples(scenario['given']),
                String(when['command'] ?? ''),
                record(when['data']),
                parseExamples(then['events']),
                'rejection' in then ? rejection(then) : null,
            );
        });

        features.push(
            new Feature(
                String(document['name']),
                domainName,
                String(scope['boundedContext'] ?? 'default'),
                String(scope['aggregate']),
                scenarios,
            ),
        );
    }

    return features;
};

const parseExamples = (raw: unknown): EventExample[] =>
    list(raw).map((entry) => {
        const example = record(entry);

        return new EventExample(String(example['event'] ?? ''), record(example['data']));
    });

const singleDomainName = (domainDocs: RawDocument[]): string => {
    if (domainDocs.length === 0) {
        throw new Error('Model contains no `domain` document.');
    }
    if (domainDocs.length > 1) {
        throw new Error(
            `the model has ${domainDocs.length} domains (${
                domainDocs.map((d) => d['name']).join(', ')
            }), an app has one`,
        );
    }

    return String(domainDocs[0]['name']);
};

const schemaWithIdentity = (schema: Schema, identityField: string): Schema =>
    new Schema(schema.fields.map((f: Field) => f.withIdentity(f.name === identityField)), schema.raw);

const annotation = (document: RawDocument, key: string): string | null => {
    const value = record(record(document['metadata'])['annotations'])[key];

    return value == null ? null : String(value);
};

const annotations = (document: RawDocument): Record<string, string> =>
    Object.fromEntries(
        Object.entries(record(record(document['metadata'])['annotations'])).map(([k, v]) => [k, String(v)]),
    );

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value == null ? [] : [value]);

/** The three rate annotations of a document as written (R16-5). */
const rateOf = (document: RawDocument): RateMarks => ({
    limit: annotation(document, ANNOTATION.rateLimit),
    burst: annotation(document, ANNOTATION.rateBurst),
    key: annotation(document, ANNOTATION.rateKey),
});

/** The audit marks of an aggregate document (R16-28); null without `audit`. */
const auditOf = (document: RawDocument): AuditMarks | null => {
    const actors = annotation(document, ANNOTATION.audit);
    return actors === null ? null : {
        actors: names(actors),
        access: annotation(document, ANNOTATION.auditAccess),
        personal: annotation(document, ANNOTATION.auditPersonal),
    };
};

/** The 0004, 0002-flags and 0.5 marks of a command or query document. */
const doorOf = (document: RawDocument): Door => {
    const actors = annotation(document, ANNOTATION.actors);
    // `actors: [anonymous]` is open on purpose: anonymous matches every caller, so the door is public.
    const listed = actors === null ? null : names(actors);
    const openOnPurpose = listed !== null && listed.includes(ANONYMOUS_ACTOR);
    return {
        actors: listed === null || openOnPurpose ? null : listed,
        access: annotation(document, ANNOTATION.access),
        rows: annotation(document, ANNOTATION.rows),
        refusesActingAs: annotation(document, ANNOTATION.actingAs) === 'refuse',
        grantable: flag(annotation(document, ANNOTATION.grantable)) !== false,
        needsConfirmed: flag(annotation(document, ANNOTATION.needsConfirmed)) === true,
        when: annotation(document, ANNOTATION.when),
        rate: rateOf(document),
        challenge: flag(annotation(document, ANNOTATION.challenge)) === true,
        needsFactor: flag(annotation(document, ANNOTATION.needsFactor)) === true,
        openOnPurpose,
    };
};

/** The register command of own sign-in (0004 section 10), or null. */
const signInOf = (document: RawDocument, data: Schema): SignInRegister | null => {
    if (annotation(document, ANNOTATION.signIn) !== 'register') return null;
    const marked = (mark: string) => data.fields.find((f) => f.signIn === mark)?.name ?? null;

    return {
        actors: names(annotation(document, ANNOTATION.signInActors)),
        name: marked('name'),
        password: marked('password'),
        tenant: marked('tenant'),
        actorsField: marked('actors'),
    };
};

/** The command's own store, else the domain's; `local` for a command with files and no store (0012 §1). */
const storeOf = (document: RawDocument, data: Schema, domain: UploadStore | null): UploadStore | null => {
    const own = annotation(document, ANNOTATION.uploadStore);
    if ((UPLOAD_STORES as (string | null)[]).includes(own)) return own as UploadStore;
    return domain ?? (data.fields.some((f) => f.upload !== null) ? 'local' : null);
};

/** Sets `fieldType` on every typed property of state, commands, events and read models, nested ones too. */
const resolveFieldTypes = (model: Model): void => {
    const visit = (field: Field): void => {
        field.fieldType = resolveFieldType(field.schema, model.fieldTypes);
        field.nested.forEach(visit);
        if (field.element !== null) visit(field.element);
    };
    for (const aggregate of model.aggregates()) {
        aggregate.state.fields.forEach(visit);
        aggregate.commands.forEach((c) => c.data.fields.forEach(visit));
        aggregate.events.forEach((e) => e.data.fields.forEach(visit));
    }
    for (const context of model.boundedContexts) context.readModels.forEach((r) => r.columns.fields.forEach(visit));
};
