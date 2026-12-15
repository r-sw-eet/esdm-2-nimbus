/**
 * The resolved, framework-agnostic ESDM model: a domain with its bounded
 * contexts and the aggregates/events/commands/read-models/queries inside them,
 * with all cross-references already wired. Adapters consume this; they never
 * touch raw YAML.
 */

import type { NamedFieldType, ResolvedFieldType } from './fieldTypes.ts';
import {
    customFieldsOf,
    type CustomFieldsSpec,
    DATA_CLASSES,
    type DataClass,
    markOf,
    propertyAnnotations,
    SECRET_KINDS,
    type SecretKind,
    SIGN_IN_MARKS,
    type SignInMark,
    uploadOf,
    type UploadSpec,
    type UploadStore,
} from './marks.ts';

export type { CustomFieldsSpec, DataClass, SecretKind, SignInMark, UploadSpec, UploadStore };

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

    /** The 0017 type after R15-56, set by the model factory; null without `x-field-type` or for an unknown one. */
    fieldType: ResolvedFieldType | null = null;

    withIdentity(isIdentity: boolean): Field {
        const copy = new Field(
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
        copy.fieldType = this.fieldType;
        return copy;
    }

    /** 0003 `x-data-class`; null when unmarked or not one of the three (the lint names it). */
    get dataClass(): DataClass | null {
        const mark = markOf(this.schema, 'x-data-class');
        return (DATA_CLASSES as (string | null)[]).includes(mark) ? mark as DataClass : null;
    }

    /** 0003 `x-secret` of a secret field. */
    get secretKind(): SecretKind | null {
        const mark = markOf(this.schema, 'x-secret');
        return (SECRET_KINDS as (string | null)[]).includes(mark) ? mark as SecretKind : null;
    }

    /** 0003 `x-data-subject`: the field holding the id of the person a personal value belongs to. */
    get dataSubject(): string | null {
        return markOf(this.schema, 'x-data-subject');
    }

    /** 0004 section 10 `x-sign-in`. */
    get signIn(): SignInMark | null {
        const mark = markOf(this.schema, 'x-sign-in');
        return (SIGN_IN_MARKS as (string | null)[]).includes(mark) ? mark as SignInMark : null;
    }

    /** 0003 section 8 `x-custom-fields`. */
    get customFields(): CustomFieldsSpec | null {
        return customFieldsOf(this.schema);
    }

    /** 0012 upload, or a 0017 `file` / `image` field; only a command field turns into a file part. */
    get upload(): UploadSpec | null {
        return uploadOf(this.schema);
    }

    /** The raw `x-field-type`, a type of 0017 section 1 or a named type. */
    get fieldTypeName(): string | null {
        return markOf(this.schema, 'x-field-type');
    }

    /** The annotations under the property's own `metadata.annotations` (0012). */
    get annotations(): Record<string, string> {
        return propertyAnnotations(this.schema);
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

    /** The annotations of the event document (0.6: `delivers` of 0015 and 0016). */
    annotations: Record<string, string> = {};
}

/** Who may pass a command or query, and when it is switched on (0004 sections 1 to 7, 0002 flags). */
export interface Door {
    /** Actor names of `esdm-extensions.io/actors`; null without the annotation: public by intent (0004 W1). */
    actors: string[] | null;
    /** 0004 section 4: one FEEL predicate over `caller`, `data`, `state`. Commands only. */
    access: string | null;
    /** 0004 section 5: one FEEL predicate over `row`, `caller`. Queries only. */
    rows: string | null;
    /** `acting-as: refuse` (0004 section 7). */
    refusesActingAs: boolean;
    /** `grantable: false` keeps the door out of every custom role (0004 section 6). Default true. */
    grantable: boolean;
    /** `needs-confirmed: true` refuses an unconfirmed account (0004 section 10). */
    needsConfirmed: boolean;
    /** 0002 flags `when`: one FEEL predicate over `flags` and, on a command, `data`. */
    when: string | null;
    /** 1002 amendment: `rate-limit`, `rate-burst`, `rate-key` as written (R16-5); the lint checks them. */
    rate: RateMarks;
    /** `challenge: "true"` (R16-15). */
    challenge: boolean;
    /** `needs-factor: "true"` (R16-35). */
    needsFactor: boolean;
    /** `actors: [anonymous]`: open on purpose; `actors` is then null, as anonymous matches every caller. */
    openOnPurpose: boolean;
}

/** The three rate annotations of a door or of the domain, as written; null where absent. */
export interface RateMarks {
    limit: string | null;
    burst: string | null;
    key: string | null;
}

export const NO_RATE: RateMarks = { limit: null, burst: null, key: null };

export const PUBLIC_DOOR: Door = {
    actors: null,
    access: null,
    rows: null,
    refusesActingAs: false,
    grantable: true,
    needsConfirmed: false,
    when: null,
    rate: NO_RATE,
    challenge: false,
    needsFactor: false,
    openOnPurpose: false,
};

/** 0003 audit log amendment: `audit`, `audit-access`, `audit-personal` of an aggregate (R16-28), as written. */
export interface AuditMarks {
    actors: string[];
    access: string | null;
    personal: string | null;
}

/** `audit-callers` and `audit-callers-access` of the domain (R16-28), as written. */
export interface AuditCallersMarks {
    actors: string[];
    access: string | null;
}

/** The `rate-limits.yaml` the CLI found beside the model (R16-9): its path and raw content. */
export interface RateLimitsFile {
    path: string | null;
    raw: Record<string, unknown> | null;
}

/** The register command of own sign-in (0004 section 10). */
export interface SignInRegister {
    /** `sign-in-actors`: the actors a new account gets when the command sets none. */
    actors: string[];
    /** The command fields by their `x-sign-in` mark; tenant and actors are optional. */
    name: string | null;
    password: string | null;
    tenant: string | null;
    actorsField: string | null;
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
        readonly annotations: Record<string, string> = {},
        /** 0004 actors, access rule, acting-as mode; the 0002 flag gate. */
        readonly door: Door = PUBLIC_DOOR,
        /** 0004 section 10: set on the one register command of own sign-in. */
        readonly signIn: SignInRegister | null = null,
        /** 0003 section 7 `forget: "true"`: the generator writes the body. */
        readonly forget: boolean = false,
        /** 0012: the store of the command's files, from the command or else the domain; null without one. */
        readonly uploadStore: UploadStore | null = null,
    ) {}

    /** The fields that take a file part (0012, 0017 file and image). */
    uploadFields(): Field[] {
        return this.data.fields.filter((f) => f.upload !== null);
    }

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
    /** The audit marks of 0.5 (R16-28); null without `audit`. */
    audit: AuditMarks | null = null;
    /** The model the aggregate belongs to; set by the model, so a rule of the aggregate knows its callers (R15-13). */
    owner: Model | null = null;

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
        /** 0004 actors and row rule, the 0002 flag gate. */
        readonly door: Door = PUBLIC_DOOR,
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
        /** 0002 flags `when` over `flags` and `event`. */
        readonly when: string | null = null,
    ) {}

    /** The annotations of the policy document (0.6: `custom` of 1005). */
    annotations: Record<string, string> = {};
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
        /** 0002 flags `when` over `flags` and `state`; it and every reaction's own condition must hold. */
        readonly when: string | null = null,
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
        /** 0002 flags `when` over `flags` and `event`. */
        readonly when: string | null = null,
    ) {}
}

/** The 0010 wiring files, keyed by system; `errors` and `warnings` are those of the loader. */
export interface Wiring {
    outbound: Map<string, Record<string, unknown>>;
    inbound: Map<string, Record<string, unknown>>;
    /** 0014: the mail templates `outbound/<name>.mail.yaml`, by file name; absent in a wiring of 0.5. */
    mailTemplates?: Map<string, Record<string, unknown>>;
    errors: string[];
    warnings: string[];
}

/** The messages of a gate; each begins with the code of its rule, such as `0007 E2: `. */
export interface Findings {
    errors: string[];
    warnings: string[];
}

/** A core `actor` (0004 section 1); names are unique in a domain (0004 E4). */
export class Actor {
    constructor(
        readonly name: string,
        readonly boundedContext: string,
        /** `human`, `system` or what else the model says. */
        readonly type: string,
    ) {}

    /** The annotations of the actor document (0.6: `schedule`, `runs`, `runs-over`, `mapping` of 0013). */
    annotations: Record<string, string> = {};

    /** 0013: an actor with `schedule` is a scheduled actor. */
    get scheduled(): boolean {
        return this.annotations['esdm-extensions.io/schedule'] !== undefined;
    }
}

/** The domain's 0004 annotations. Empty lists: no custom roles, no acting as. */
export interface DomainAccess {
    roleAdmins: string[];
    actingAs: string[];
}

/** 0002 flags: the declared names and where the values come from (`options.flags`). */
export interface FlagConfig {
    names: string[];
    source: 'env' | 'url';
}

/** The token config of `auth.yaml` (0004 section 2, 0011, 0004 section 10). Values may be `${ENV}` references. */
export interface AuthConfig {
    mode: 'key' | 'issuer' | 'issue';
    key: string | null;
    issuer: string | null;
    issue: { privateKey: string; accessMinutes: number; refreshDays: number } | null;
    audience: string;
    /** Claim names, dotted paths allowed; defaults `sub`, `tenant`, `roles`. */
    claims: { subject: string; tenant: string; actors: string };
    /** `claims.factor` as written (R16-36): `{amr: [...]}` or `{acr: [...]}`; absent without it. */
    factor?: Record<string, unknown>;
    /** `issue.passkeys` as written (R16-43); absent without it. */
    passkeys?: Record<string, unknown>;
    /** `logout` as written (R16-49): `backChannel`, `clientId`; absent without it. */
    logout?: Record<string, unknown>;
    /** `hosts` as written (0011 host platforms amendment, R17-140): one entry per host; absent without it. */
    hosts?: Record<string, unknown>[];
}

/** The `auth.yaml` the CLI found: its path, its raw content, and the config when it is valid. */
export interface AuthFile {
    path: string | null;
    raw: Record<string, unknown> | null;
    config: AuthConfig | null;
}

/** The generator options of 0.6 (`options.telemetry`, `options.mcp` of `esdmgen.yaml`). */
export interface GeneratorOptions {
    telemetry: 'off' | 'signals';
    mcp: boolean;
}

/** The documents of the 0.6 drafts, as written: parsed, not resolved (lane P06); each part reads its own. */
export interface V06Documents {
    /** 0020: the documents of kind `notification` (`*.notify.yaml`). */
    notifications: Record<string, unknown>[];
    /** 0020: the templates `*.notice.yaml`, by file name relative to the model folder. */
    notices: Map<string, Record<string, unknown>>;
    /** 0018: the documents of kind `versions` (`*.versions.yaml`). */
    versions: Record<string, unknown>[];
    /** 0018: `<model>/versions.lock.json` as read (R17-104), null without one; set by the CLI. */
    versionsLock: unknown | null;
    /** 0008 amendment: the folder of `templates/*.pdf.yaml` beside the model, null without one; set by the CLI. */
    templatesDir: string | null;
    /** The model folder the CLI read; null for a model a test builds in memory. */
    modelDir: string | null;
}

export const emptyV06 = (): V06Documents => ({
    notifications: [],
    notices: new Map(),
    versions: [],
    versionsLock: null,
    templatesDir: null,
    modelDir: null,
});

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
    ) {
        for (const context of boundedContexts) context.aggregates.forEach((aggregate) => aggregate.owner = this);
    }

    /** Set by the CLI from the wiring directory; empty means no wiring files (0010). */
    wiring: Wiring = { outbound: new Map(), inbound: new Map(), errors: [], warnings: [] };

    /** What the factory could not resolve or does not compile, so no document is dropped without a word. */
    findings: Findings = { errors: [], warnings: [] };

    /** The annotations of the domain document. */
    annotations: Record<string, string> = {};
    actors: Actor[] = [];
    access: DomainAccess = { roleAdmins: [], actingAs: [] };
    flags: FlagConfig = { names: [], source: 'env' };
    /** 0012 `upload-store` of the domain document. */
    uploadStore: UploadStore | null = null;
    /** 0017 named types of `<domain>.fieldtypes.yaml`. */
    fieldTypes: Map<string, NamedFieldType> = new Map();
    /** Set by the CLI from `auth.yaml` beside the model (0004, 0011). */
    auth: AuthFile = { path: null, raw: null, config: null };
    /** The domain's rate annotations, the default of every door without its own (R16-5). */
    rate: RateMarks = NO_RATE;
    /** The domain's caller audit door (R16-28); null without `audit-callers`. */
    auditCallers: AuditCallersMarks | null = null;
    /** Set by the CLI from `rate-limits.yaml` beside the model (R16-9). */
    rateLimits: RateLimitsFile = { path: null, raw: null };
    /** The generator options of 0.6 from `esdmgen.yaml` (R17-78, R17-172); both off by default. */
    options: GeneratorOptions = { telemetry: 'off', mcp: false };
    /** The documents of the 0.6 drafts the model reads but does not resolve; their parts read them. */
    v06: V06Documents = emptyV06();

    actor(name: string): Actor | null {
        return this.actors.find((a) => a.name === name) ?? null;
    }

    /** Every command and query with its door, in model order. */
    doors(): ({ kind: 'command'; command: Command; aggregate: Aggregate } | { kind: 'query'; query: Query })[] {
        return [
            ...this.aggregates().flatMap((aggregate) =>
                aggregate.commands.map((command) => ({ kind: 'command' as const, command, aggregate }))
            ),
            ...this.boundedContexts.flatMap((c) => c.queries.map((query) => ({ kind: 'query' as const, query }))),
        ];
    }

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
