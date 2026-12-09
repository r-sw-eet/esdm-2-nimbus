/**
 * The resolved, framework-agnostic ESDM model: a domain with its bounded
 * contexts and the aggregates/events/commands/read-models/queries inside them,
 * with all cross-references already wired. Adapters consume this; they never
 * touch raw YAML.
 */

/**
 * Aggregate-lifecycle role of a command/event. ESDM is descriptive and does not
 * encode this, so it is derived from a `esdm-extensions.io/lifecycle` annotation,
 * falling back to a verb heuristic on the document name.
 */
export type Lifecycle = 'create' | 'mutate' | 'delete';

const CREATE_VERBS = [
    'add',
    'create',
    'register',
    'open',
    'start',
    'new',
    'init',
    'submit',
    'draft',
    'place',
    'raise',
    'issue',
    'request',
    // "list a company" in a directory creates the listing.
    'list',
];
const DELETE_VERBS = ['delete', 'remove', 'archive', 'close', 'cancel', 'discard', 'withdraw'];

export const lifecycleFromName = (name: string, annotation: string | null): Lifecycle => {
    if (annotation !== null) {
        if (annotation !== 'create' && annotation !== 'mutate' && annotation !== 'delete') {
            throw new Error(`${name}: "${annotation}" is not a valid lifecycle (create, mutate or delete)`);
        }

        return annotation;
    }

    const verb = name.split(/[-_]/)[0] ?? '';

    if (CREATE_VERBS.includes(verb)) {
        return 'create';
    }
    if (DELETE_VERBS.includes(verb)) {
        return 'delete';
    }

    return 'mutate';
};

/**
 * One property of a JSON-Schema `object` (an aggregate's `state`, a command's
 * `data`, an event's `data` or a read-model column).
 */
/** Keeps an object's own properties and an array's element, which FEEL needs to bind against. */
const buildField = (name: string, definition: unknown, required: boolean): Field => {
    const def = (definition !== null && typeof definition === 'object' ? definition : {}) as Record<string, unknown>;
    const type = String(def['type'] ?? 'mixed');
    let nested: Field[] = [];
    let element: Field | null = null;

    if (type === 'object') {
        const properties = (def['properties'] ?? {}) as Record<string, unknown>;
        const innerRequired = Array.isArray(def['required']) ? def['required'] : [];
        nested = Object.entries(properties).map(([n, d]) => buildField(n, d, innerRequired.includes(n)));
    }
    if (type === 'array' && def['items'] !== undefined) {
        element = buildField('item', def['items'], true);
    }

    return new Field(
        name,
        type,
        required,
        def['default'] ?? null,
        Object.hasOwn(def, 'default'),
        false,
        nested,
        element,
        def,
    );
};

export class Field {
    constructor(
        readonly name: string,
        readonly jsonType: string,
        readonly required: boolean,
        readonly default_: unknown,
        readonly hasDefault: boolean,
        readonly isIdentity: boolean = false,
        // An object's `properties` and an array's `items`. Both used to be discarded here, which
        // is why FEEL could not bind a path or a collection element - the parser was never it.
        readonly nested: Field[] = [],
        readonly element: Field | null = null,
        // The raw JSON Schema of the property, for the keywords a query validates (min, max, enum).
        readonly schema: Record<string, unknown> = {},
    ) {}

    withIdentity(isIdentity: boolean): Field {
        return new Field(
            this.name,
            this.jsonType,
            this.required,
            this.default_,
            this.hasDefault,
            isIdentity,
            this.nested,
            this.element,
            this.schema,
        );
    }

    /** The field reached by `a.b`, or null when this field has no such property. */
    property(propertyName: string): Field | null {
        return this.nested.find((field) => field.name === propertyName) ?? null;
    }

    get isCollection(): boolean {
        return this.jsonType === 'array';
    }
}

/**
 * A parsed JSON-Schema `object` ({type, properties, required}). ESDM uses these
 * for aggregate state, command/event data and read-model rows.
 */
export class Schema implements Iterable<Field> {
    constructor(readonly fields: Field[], readonly raw: Record<string, unknown> = {}) {}

    static fromRaw(raw: Record<string, unknown>): Schema {
        const properties = (raw['properties'] ?? {}) as Record<string, unknown>;
        const required = Array.isArray(raw['required']) ? raw['required'] : [];
        const fields: Field[] = [];

        for (const [name, definition] of Object.entries(properties)) {
            fields.push(buildField(name, definition, required.includes(name)));
        }

        return new Schema(fields, raw);
    }

    field(name: string): Field | null {
        return this.fields.find((f) => f.name === name) ?? null;
    }

    has(name: string): boolean {
        return this.field(name) !== null;
    }

    [Symbol.iterator](): Iterator<Field> {
        return this.fields[Symbol.iterator]();
    }
}

export class Event {
    constructor(
        readonly name: string,
        readonly domain: string,
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly data: Schema,
        readonly lifecycle: Lifecycle,
        readonly type: string,
    ) {}
}

export class Command {
    constructor(
        readonly name: string,
        readonly domain: string,
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly data: Schema,
        readonly publishes: string[],
        readonly lifecycle: Lifecycle,
        /** The boundary a command is bound to (0007 section 8); null for a command of an aggregate. */
        readonly boundary: string | null = null,
        /** The invariants that do not stop the command while they are broken already (0002). */
        readonly allowedWhileBroken: string[] = [],
    ) {}

    primaryEvent(): string | null {
        return this.publishes[0] ?? null;
    }
}

export class State {
    constructor(
        readonly name: string,
        readonly final: boolean,
    ) {}
}

/** evolve: an event moves the machine to a state. */
export class Transition {
    constructor(
        readonly event: string,
        readonly to: string,
    ) {}
}

/** decide: a command is admissible from these states, optionally under a FEEL guard. */
export class Admit {
    constructor(
        readonly command: string,
        readonly from: string[],
        readonly when: string | null,
    ) {}
}

/**
 * Aggregate lifecycle (proposal 0001): states + transitions (evolve) + admits
 * (decide). `admits[].when` carries an optional FEEL predicate (proposal 0002).
 */
export class StateMachine {
    constructor(
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly initial: string,
        readonly states: State[],
        readonly transitions: Transition[],
        readonly admits: Admit[],
        /** Events that leave the machine where it is. */
        readonly neutral: string[] = [],
        readonly name: string = '',
    ) {}

    /** Target state for an event, or null if the event is state-neutral. */
    transitionTarget(event: string): string | null {
        return this.transitions.find((t) => t.event === event)?.to ?? null;
    }

    admitFor(command: string): Admit | null {
        return this.admits.find((a) => a.command === command) ?? null;
    }

    /** The states a command is allowed in: its `from`, or every state that is not final (0001 section 2). */
    admittedIn(command: string): string[] {
        const from = this.admitFor(command)?.from ?? [];

        return from.length > 0 ? from : this.states.filter((s) => !s.final).map((s) => s.name);
    }

    stateNames(): string[] {
        return this.states.map((s) => s.name);
    }
}

export class Aggregate {
    stateMachine: StateMachine | null = null;

    constructor(
        readonly name: string,
        readonly domain: string,
        readonly boundedContext: string,
        readonly identityField: string,
        readonly state: Schema,
        public events: Event[] = [],
        public commands: Command[] = [],
        readonly invariants: NamedRule[] = [],
        /** The free-standing events of a context and the commands bound to its boundaries (0007 section 8). */
        readonly free: boolean = false,
    ) {}

    /** State fields excluding the identity field. */
    nonIdentityState(): Field[] {
        return this.state.fields.filter((f) => f.name !== this.identityField);
    }

    event(name: string): Event | null {
        return this.events.find((e) => e.name === name) ?? null;
    }

    createEvent(): Event | null {
        return this.events.find((e) => e.lifecycle === 'create') ?? this.events[0] ?? null;
    }
}

/** One entry of a read-model's `projections`: which event feeds the read model. */
export class Projection {
    constructor(
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly event: string,
        readonly rule: string | null,
    ) {}
}

export class ReadModel {
    constructor(
        readonly name: string,
        readonly domain: string,
        readonly boundedContext: string,
        readonly paradigm: string | null,
        readonly columns: Schema,
        readonly projections: Projection[],
        readonly annotations: Record<string, string> = {},
    ) {}

    /** The column that addresses a row: the identity, else the first one. */
    get key(): string {
        return (this.columns.fields.find((c) => c.isIdentity) ?? this.columns.fields[0])?.name ?? 'id';
    }

    projectsEvent(event: string): boolean {
        return this.projections.some((p) => p.event === event);
    }
}

export class Query {
    constructor(
        readonly name: string,
        readonly domain: string,
        readonly boundedContext: string,
        readonly readModel: string,
        readonly parameters: Schema,
        readonly annotations: Record<string, string> = {},
        readonly constraints: NamedRule[] = [],
        readonly result: Record<string, unknown> = {},
    ) {}

    /** A list query (0008 §1): `result.type: array`; anything else answers one row. */
    get isList(): boolean {
        return this.result['type'] === 'array';
    }
}

/** A `namedRule` (core ESDM): a query constraint, a FEEL selector under 0008. */
export class NamedRule {
    constructor(
        readonly name: string,
        readonly rule: string,
        /** Whether the rule is FEEL (0002); the others are prose. */
        readonly feel: boolean = true,
    ) {}
}

export class BoundedContext {
    constructor(
        readonly name: string,
        readonly domain: string,
        public aggregates: Aggregate[] = [],
        public readModels: ReadModel[] = [],
        public queries: Query[] = [],
    ) {}

    readModel(name: string): ReadModel | null {
        return this.readModels.find((r) => r.name === name) ?? null;
    }
}

/** An ESDM `policy`: a stateless reaction that sends its commands for each event it handles (0005). */
export class Policy {
    constructor(
        readonly name: string,
        readonly domain: string,
        readonly handles: EventRef[],
        readonly emits: CommandRef[],
        /** Raw mapping (0005), from the config or the annotation; empty = the default convention. */
        readonly mapping: string = '',
        readonly constraints: NamedRule[] = [],
    ) {}
}

/** One reference to an event with concrete data, used in scenario given/then. */
export class EventExample {
    constructor(
        readonly event: string,
        readonly data: Record<string, unknown>,
    ) {}
}

/**
 * A Given-When-Then scenario (ESDM GWT extension, aggregate variant): replay
 * `given` events, apply the `when` command, expect either `then` events or a
 * rejection.
 */
export class Scenario {
    constructor(
        readonly name: string,
        readonly given: EventExample[],
        readonly commandName: string,
        readonly commandData: Record<string, unknown>,
        readonly thenEvents: EventExample[],
        readonly rejectionReason: string | null,
    ) {}

    isRejection(): boolean {
        return this.rejectionReason !== null;
    }
}

/**
 * A GWT `feature` document (aggregate variant): a set of scenarios about one
 * aggregate. Extension documents never enter the core cross-reference graph;
 * they are resolved against it by name at emit time.
 */
export class Feature {
    constructor(
        readonly name: string,
        readonly domain: string,
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly scenarios: Scenario[],
    ) {}
}

/** One `consults` entry of a dynamic consistency boundary (0007): an event and its selector. */
export class Consult {
    constructor(
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly event: string,
        readonly criteria: string,
    ) {}
}

/** One `identifiedBy` entry of a dynamic consistency boundary. */
export class BoundaryKey {
    constructor(
        readonly name: string,
        readonly source: string,
        readonly field: string | null,
        readonly value: string | null = null,
        readonly generator: string | null = null,
    ) {}
}

/** A core `dynamic-consistency-boundary`; FEEL semantics (0007) apply when `lang: feel` is set. */
export class Boundary {
    constructor(
        readonly name: string,
        readonly boundedContext: string,
        readonly feel: boolean,
        readonly keys: BoundaryKey[],
        readonly consults: Consult[],
        readonly invariants: NamedRule[],
    ) {}
}

/** An event reference `{ boundedContext, aggregate, event }`. */
export class EventRef {
    constructor(
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly event: string,
    ) {}
}

/** A command reference `{ boundedContext, aggregate, command }`, or with a boundary in place of the aggregate. */
export class CommandRef {
    constructor(
        readonly boundedContext: string,
        readonly aggregate: string,
        readonly command: string,
        readonly boundary: string | null = null,
    ) {}
}

export class PmTimer {
    constructor(
        readonly name: string,
        readonly after: { value: number; unit: string } | null,
        readonly at: string | null,
    ) {}
}

export class PmReaction {
    constructor(
        readonly event: EventRef | null,
        readonly timer: string | null,
        readonly rule: string,
        readonly setTimers: string[],
        readonly cancelTimers: string[],
        readonly emits: CommandRef[],
    ) {}
}

/** A core `process-manager`; FEEL semantics (0006) apply when `lang: feel` is set. */
export class ProcessManager {
    constructor(
        readonly name: string,
        readonly feel: boolean,
        readonly deliveryGuarantee: string,
        readonly idempotencyOwner: string,
        readonly correlationSource: string,
        readonly correlationField: string,
        readonly state: Schema,
        readonly startsWhen: EventRef[],
        readonly endsWhen: NamedRule[],
        readonly timers: PmTimer[],
        readonly reactions: PmReaction[],
    ) {}
}

/** A core `external-system` catalog entry (0010 §1). */
export class ExternalSystem {
    constructor(
        readonly name: string,
        readonly direction: string,
        readonly category: string | null,
        readonly capabilities: string[],
    ) {}
}

export class SideEffect {
    constructor(
        readonly type: string,
        readonly externalSystem: string,
        readonly rule: string,
    ) {}
}

/** A core `event-handler`: side effects on handled events, no command. */
export class EventHandler {
    constructor(
        readonly name: string,
        readonly deliveryGuarantee: string,
        readonly handles: EventRef[],
        readonly sideEffects: SideEffect[],
        readonly constraints: NamedRule[] = [],
    ) {}
}

/** The 0010 wiring files, keyed by system; `errors` and `warnings` are those of the loader. */
export interface Wiring {
    outbound: Map<string, Record<string, unknown>>;
    inbound: Map<string, Record<string, unknown>>;
    errors: string[];
    warnings: string[];
}

/** The messages of a gate; each begins with the code of its rule, such as `0007 E2: `. */
export interface Findings {
    errors: string[];
    warnings: string[];
}

export class Model {
    constructor(
        readonly domain: string,
        readonly boundedContexts: BoundedContext[],
        readonly features: Feature[] = [],
        readonly policies: Policy[] = [],
        readonly boundaries: Boundary[] = [],
        readonly processManagers: ProcessManager[] = [],
        readonly externalSystems: ExternalSystem[] = [],
        readonly eventHandlers: EventHandler[] = [],
    ) {}

    /** Set by the CLI from the wiring directory; empty means no wiring files (0010). */
    wiring: Wiring = { outbound: new Map(), inbound: new Map(), errors: [], warnings: [] };

    /** What the factory could not resolve or does not compile, so no document is dropped without a word. */
    findings: Findings = { errors: [], warnings: [] };

    aggregate(boundedContext: string, name: string): Aggregate | null {
        for (const context of this.boundedContexts) {
            if (context.name !== boundedContext) {
                continue;
            }
            for (const aggregate of context.aggregates) {
                if (aggregate.name === name) {
                    return aggregate;
                }
            }
        }

        return null;
    }

    event(ref: EventRef): Event | null {
        return this.aggregate(ref.boundedContext, ref.aggregate)?.event(ref.event) ?? null;
    }

    command(ref: CommandRef): { aggregate: Aggregate; command: Command } | null {
        const aggregate = this.aggregate(ref.boundedContext, ref.aggregate);
        const command = aggregate?.commands.find((c) => c.name === ref.command && c.boundary === ref.boundary);

        return aggregate == null || command === undefined ? null : { aggregate, command };
    }

    aggregates(): Aggregate[] {
        return this.boundedContexts.flatMap((context) => context.aggregates);
    }
}
