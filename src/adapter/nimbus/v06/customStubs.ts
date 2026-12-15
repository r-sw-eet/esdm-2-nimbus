// Custom code stubs (1005, R17-158 to R17-171): a command or a policy names a stub; the generator emits its interface
// in the generated tree and a body in `custom/` that it writes only while nobody touched it (see src/cli/stubLedger.ts).

import { createHash } from 'node:crypto';
import { knowsCallers } from '../../../model/callers.ts';
import { ANNOTATION } from '../../../model/marks.ts';
import type { Aggregate, Command, Event, Field, Model, Policy, Schema } from '../../../model/types.ts';
import { camel, studly } from '../../../support/str.ts';
import { driftOf, type Seat, settleLedger, type StubFile } from '../../../cli/stubLedger.ts';
import type { OpenapiParts, Part05 } from '../parts.ts';
import { q } from '../quote.ts';

/** CUSTOM_DIR: the folder of the bodies beside `src/`. */
export const CUSTOM_DIR = 'custom';
export const STUB_RUNTIME = 'src/shared/customStub.ts';

/** One stub of the model: its seat and what the seat reads and answers. */
export interface Stub {
    name: string;
    seat: Seat;
    /** `src/custom/<camelName>.interface.ts`, part of the generated tree. */
    iface: string;
    /** `custom/<camelName>.ts`, never in `.generated-files`. */
    body: string;
    /** The exported const of the body and the type of the interface. */
    constName: string;
    typeName: string;
    errors: string[];
    command: { aggregate: Aggregate; command: Command } | null;
    policy: { policy: Policy; events: Event[]; emits: { aggregate: Aggregate; command: Command } } | null;
}

/** The codes of `custom-errors`, as written. */
export const customErrors = (annotations: Record<string, string>): string[] =>
    (annotations[ANNOTATION.customErrors] ?? '').split(',').map((code) => code.trim()).filter((code) => code !== '');

/** The command a reference of a policy names, with its aggregate (the free one of a boundary command). */
export const commandOf = (
    model: Model,
    ref: { boundedContext: string; aggregate: string; command: string; boundary: string | null },
): { aggregate: Aggregate; command: Command } | null => {
    for (const aggregate of model.aggregates()) {
        if (aggregate.boundedContext !== ref.boundedContext) continue;
        if (ref.boundary === null ? aggregate.name !== ref.aggregate : !aggregate.free) continue;
        const command = aggregate.commands.find((c) =>
            c.name === ref.command && (ref.boundary === null || c.boundary === ref.boundary)
        );
        if (command !== undefined) return { aggregate, command };
    }
    return null;
};

const eventOf = (model: Model, ref: { boundedContext: string; aggregate: string; event: string }): Event | null =>
    model.aggregates().find((a) => a.boundedContext === ref.boundedContext && a.name === ref.aggregate)
        ?.event(ref.event) ?? null;

const named = (name: string, seat: Seat, errors: string[]): Omit<Stub, 'command' | 'policy'> => ({
    name,
    seat,
    iface: `src/custom/${camel(name)}.interface.ts`,
    body: `${CUSTOM_DIR}/${camel(name)}.ts`,
    constName: camel(name),
    typeName: studly(name),
    errors: [...errors].sort(),
});

/** Every stub of the model, by name; a policy whose events or command do not resolve has none (the lint says why). */
export const stubsOf = (model: Model): Stub[] => {
    const stubs: Stub[] = [];
    for (const aggregate of model.aggregates()) {
        for (const command of aggregate.commands) {
            const name = command.annotations[ANNOTATION.custom];
            if (name === undefined) continue;
            stubs.push({
                ...named(name, 'command', customErrors(command.annotations)),
                command: { aggregate, command },
                policy: null,
            });
        }
    }
    for (const policy of model.policies) {
        const name = policy.annotations[ANNOTATION.custom];
        if (name === undefined || policy.emits.length !== 1) continue;
        const events = policy.handles.map((ref) => eventOf(model, ref));
        const emits = commandOf(model, policy.emits[0]);
        if (emits === null || events.length === 0 || events.some((e) => e === null)) continue;
        stubs.push({
            ...named(name, 'policy', []),
            command: null,
            policy: { policy, events: events as Event[], emits },
        });
    }
    return stubs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
};

/** Keys sorted, no white space (R17-160). */
export const canonicalJson = (value: unknown): string => {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    if (value !== null && typeof value === 'object') {
        const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
        return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}';
    }
    return JSON.stringify(value);
};

/** R17-160: `{seat, name, inputs, output, errors}` of the stub, each schema as the model writes it. */
export const signatureOf = (stub: Stub): Record<string, unknown> => {
    if (stub.command !== null) {
        const { aggregate, command } = stub.command;
        return {
            seat: stub.seat,
            name: stub.name,
            inputs: { data: command.data.raw, state: aggregate.free ? null : aggregate.state.raw },
            output: null,
            errors: stub.errors,
        };
    }
    const { events, emits } = stub.policy!;
    return {
        seat: stub.seat,
        name: stub.name,
        inputs: { event: events.length === 1 ? events[0].data.raw : events.map((e) => e.data.raw) },
        output: emits.command.data.raw,
        errors: [],
    };
};

/** The first 16 lower-case hex digits of the SHA-256 of the canonical signature. */
export const signatureId = (stub: Stub): string =>
    createHash('sha256').update(new TextEncoder().encode(canonicalJson(signatureOf(stub)))).digest('hex').slice(0, 16);

// ---- the emitted pair --------------------------------------------------------------------------------------------

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** R17-169: a plain data type of a field, never a class or a function. */
const plainType = (field: Field): string => {
    switch (field.jsonType) {
        case 'string':
            return 'string';
        case 'boolean':
            return 'boolean';
        case 'integer':
        case 'number':
            return 'number';
        case 'array':
            return 'readonly ' + (field.element === null ? 'unknown' : wrapped(plainType(field.element))) + '[]';
        case 'object':
            return field.nested.length === 0 ? 'Readonly<Record<string, unknown>>' : objectType(field.nested);
        default:
            return 'unknown';
    }
};

const wrapped = (type: string): string => (/[ |]/.test(type) ? `(${type})` : type);

const objectType = (fields: readonly Field[]): string =>
    '{ ' + fields.map((f) => {
        const key = IDENT.test(camel(f.name)) ? camel(f.name) : q(camel(f.name));
        return `readonly ${key}${f.required ? '' : '?'}: ${plainType(f)}`;
    }).join('; ') + ' }';

const schemaType = (schema: Schema): string => (schema.fields.length === 0 ? '{}' : objectType(schema.fields));

const CALLER_TYPE = [
    '/** The caller as a stub sees it: plain values only; null in an app that knows no callers. */',
    'export interface StubCaller {',
    '    readonly subject: string | null;',
    '    readonly tenant: string | null;',
    '    readonly actors: readonly string[];',
    '    readonly roles: readonly string[];',
    '    readonly system: string | null;',
    '}',
];

/** The interface file: always generated, rewritten on every generation (R17-159). */
export const interfaceText = (stub: Stub): string => {
    const head = [
        `// The seat of the custom code stub ${stub.name} (1005), generated from the model and rewritten on every`,
        `// generation. The body is ${stub.body}; its marker line names the signature ${signatureId(stub)}.`,
        '',
        ...CALLER_TYPE,
        '',
    ];
    if (stub.command !== null) {
        const { aggregate, command } = stub.command;
        const refusals = stub.errors.map((code) => `{ readonly code: ${q(code)}; readonly message: string }`);
        return [
            ...head,
            '/** What the stub reads: the request, the state (null on a create), the caller and the app clock. */',
            `export interface ${stub.typeName}Input {`,
            `    readonly data: ${schemaType(command.data)};`,
            `    readonly state: ${aggregate.free ? 'null' : schemaType(aggregate.state) + ' | null'};`,
            '    readonly caller: StubCaller | null;',
            '    /** The app clock as ISO 8601 text. */',
            '    readonly now: string;',
            '}',
            '',
            `/** \`'ok'\` lets ${command.name} go on; a refusal answers 409 CUSTOM_REFUSAL with its code. */`,
            `export type ${stub.typeName}Answer = ${["'ok'", ...refusals].join(' | ')};`,
            '',
            `export type ${stub.typeName} = (input: ${stub.typeName}Input) => Promise<${stub.typeName}Answer>;`,
            '',
        ].join('\n');
    }
    const { events, emits } = stub.policy!;
    return [
        ...head,
        '/** What the stub reads: the event as the feed holds it, the caller of the reaction and the app clock. */',
        `export interface ${stub.typeName}Input {`,
        `    readonly event: ${[...new Set(events.map((e) => schemaType(e.data)))].join(' | ')};`,
        '    readonly caller: StubCaller | null;',
        '    /** The app clock as ISO 8601 text. */',
        '    readonly now: string;',
        '}',
        '',
        `/** The data of ${emits.command.name}, which the policy sends. */`,
        `export type ${stub.typeName}Data = ${schemaType(emits.command.data)};`,
        '',
        "/** `'skip'` sends no command. */",
        `export type ${stub.typeName} = (input: ${stub.typeName}Input) => Promise<${stub.typeName}Data | 'skip'>;`,
        '',
    ].join('\n');
};

/** R17-161: the fresh body, with the marker of the current signature on its first line. */
export const freshBody = (stub: Stub): string =>
    [
        `// esdm-stub: ${stub.name} ${signatureId(stub)}`,
        `// The body of the custom code stub ${stub.name} (1005). Write it here: once its bytes change, the generator`,
        '// never writes it again. After a model change that moves the signature, set the marker line to the new id.',
        `import type { ${stub.typeName} } from '../${stub.iface}';`,
        `import { notImplemented } from '../${STUB_RUNTIME}';`,
        '',
        `export const ${stub.constName}: ${stub.typeName} = () => notImplemented(${q(stub.name)});`,
        '',
    ].join('\n');

export const stubFiles = (model: Model): StubFile[] =>
    stubsOf(model).map((stub) => ({
        name: stub.name,
        seat: stub.seat,
        body: stub.body,
        signature: signatureId(stub),
        fresh: freshBody(stub),
    }));

// ---- the seats in the generated code -------------------------------------------------------------------------------

/**
 * R17-166: the stub call of a command's decide. Import lines name app paths from the app root; the decide wiring
 * makes them relative. `command`, and in a mutate `state` and `loaded`, are in scope; `caller` with callers.
 */
export const commandSteps = (model: Model, command: Command): string[] => {
    const stub = stubsOf(model).find((s) => s.command?.command === command);
    if (stub === undefined) return [];
    // A create has no state yet; a subject without events has none either (its absence guard answers after).
    const state = command.lifecycle === 'create' || stub.command!.aggregate.free
        ? 'null'
        : 'loaded.length === 0 ? null : state';
    return [
        `import { callCommandStub } from '${STUB_RUNTIME}';`,
        `import { ${stub.constName} } from '${stub.body}';`,
        `await callCommandStub(${q(stub.name)}, ${stub.constName}, [${stub.errors.map(q).join(', ')}], {`,
        '    data: command.data,',
        `    state: ${state},`,
        `    caller: ${knowsCallers(model) ? 'caller' : 'null'},`,
        '});',
    ];
};

/**
 * R17-168: the body that replaces a policy's mapping. It binds `data`, the data of the one command the policy sends,
 * or returns no command. `event`, `stubDataCheck` (the command's input schema) and, with callers, `sentBy` are in
 * scope; import lines name app paths from the app root.
 */
export const policySteps = (model: Model, policy: Policy): string | null => {
    const stub = stubsOf(model).find((s) => s.policy?.policy === policy);
    if (stub === undefined) return null;
    const caller = knowsCallers(model) ? `sentBy(${q(policy.name)}, event).caller` : 'null';
    return [
        `import { callPolicyStub } from '${STUB_RUNTIME}';`,
        `import { ${stub.constName} } from '${stub.body}';`,
        `const data = await callPolicyStub(${q(stub.name)}, ${stub.constName}, stubDataCheck, {`,
        '    event: event.data,',
        `    caller: ${caller},`,
        '});',
        "if (data === 'skip') {",
        '    return [];',
        '}',
    ].join('\n');
};

// ---- client contract and catalog -----------------------------------------------------------------------------------

const ERROR_REF = { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } };

type Responses = Record<string, { description: string; content?: unknown }>;

/** R17-171: 409 CUSTOM_REFUSAL with the declared codes and 501 STUB_EMPTY on every operation of a stub command. */
const openapi = (model: Model, doc: OpenapiParts): void => {
    for (const stub of stubsOf(model)) {
        if (stub.command === null) continue;
        const { command } = stub.command;
        const operations = Object.values(doc.paths[`/${command.boundedContext}/${command.name}`] ?? {}) as {
            responses?: Responses;
        }[];
        const refusal = `the custom stub ${stub.name} refuses (CUSTOM_REFUSAL` +
            (stub.errors.length === 0 ? ')' : `, details.errorCode ${stub.errors.join(', ')})`);
        const empty = `the custom stub ${stub.name} is not written yet (STUB_EMPTY)`;
        for (const operation of operations) {
            const responses: Responses = operation.responses ??= {};
            for (const [status, text] of [['409', refusal], ['501', empty]]) {
                const known = responses[status];
                responses[status] = known === undefined
                    ? { description: text, content: ERROR_REF }
                    : { ...known, description: `${known.description}; or ${text}` };
            }
        }
    }
};

const CATALOG_HEAD = 'export const catalog = ';

/** R17-171: `custom: {name, seat}` on a command entry of the 1003 catalog, and per policy in `policyStubs`. */
const catalogWithStubs = (model: Model, text: string): string | null => {
    const at = text.indexOf(CATALOG_HEAD);
    if (at < 0 || !text.endsWith(';\n')) return null;
    const catalog = JSON.parse(text.slice(at + CATALOG_HEAD.length, -2));
    for (const stub of stubsOf(model)) {
        const custom = { name: stub.name, seat: stub.seat };
        if (stub.command !== null) {
            const { command } = stub.command;
            const context = (catalog.contexts ?? []).find((c: { name: string }) => c.name === command.boundedContext);
            const entry = (context?.commands ?? []).find((c: { name: string }) => c.name === command.name);
            if (entry !== undefined) entry.custom = custom;
        } else {
            // 1003 lists policies by name only, so their stubs get a map of their own beside the list.
            catalog.policyStubs = { ...catalog.policyStubs, [stub.policy!.policy.name]: custom };
        }
    }
    return text.slice(0, at) + CATALOG_HEAD + JSON.stringify(catalog, null, 4) + ';\n';
};

export const customStubsPart: Part05 = {
    release: '0.6',
    moduleNames: ['customStubs'],
    used: (model: Model): boolean => stubsOf(model).length > 0,
    files: (model) => stubsOf(model).map((stub) => [stub.iface, interfaceText(stub)]),
    runtime: () => [['customStub.ts', STUB_RUNTIME]],
    dockerCopies: () => [CUSTOM_DIR],
    moduleFiles: (model) => ({ customStubs: [...stubsOf(model).map((stub) => stub.iface), STUB_RUNTIME] }),
    openapi,
    finish: (model, files) => {
        const changed: [string, string][] = [];
        const catalog = files.get('src/dev/catalog.ts');
        const next = catalog === undefined ? null : catalogWithStubs(model, catalog);
        if (next !== null) changed.push(['src/dev/catalog.ts', next]);
        // Every stage that builds from `src/` needs the bodies too: `src/` imports them (the SBOM stage of R16-53).
        const docker = files.get('Dockerfile');
        const copied = docker?.replace(
            /^COPY src src\n(?!COPY custom custom\n)/gm,
            'COPY src src\nCOPY custom custom\n',
        );
        if (copied !== undefined && copied !== docker) changed.push(['Dockerfile', copied]);
        return changed;
    },
    decideSteps: commandSteps,
    policyBody: policySteps,
    beforeWrite: (model, outDir) => driftOf(outDir, stubFiles(model)),
    ownFiles: (model, outDir) => settleLedger(outDir, stubFiles(model)),
};
