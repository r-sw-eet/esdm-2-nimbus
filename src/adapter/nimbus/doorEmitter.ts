import { parseFeel } from '../../feel/feel.ts';
import type { Aggregate, BoundedContext, Command, Door, Field, Model, Query, ReadModel } from '../../model/types.ts';
import { valueRules } from '../../model/valueRules.ts';
import { holdsFile } from '../../model/marks.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { GeneratedProject } from '../adapter.ts';
import { relImport, ROW_HELPERS, rowRuleExpression } from './queryEmitter.ts';
import { collectionNameOf } from './readEmitter.ts';
import { BODY_PATH, bodyModule } from './bodyEmitter.ts';
import { compilePredicate, FEEL_PATH, feelImport } from './feelTs.ts';
import { q } from './quote.ts';
import type { NimbusEventSourcingDbAdapter } from './nimbusAdapter.ts';
import { CUSTOM_DEFS_PATH, customProperty, systemParts } from './systemEmitter.ts';
import { activeParts, type DoorMapping, partList } from './parts.ts';

/** R17-101: the request mapping of a command's HTTP door, from the first part that gives one. */
const requestMappingOf = (model: Model | null, command: Command): DoorMapping | null =>
    model === null ? null : activeParts().map((part) => part.requestMapping?.(model, command) ?? null)
        .find((m) => m !== null) ?? null;

/** R17-102: the answer mapping of a query's HTTP door, from the first part that gives one. */
const rowMappingOf = (model: Model | null, query: Query): DoorMapping | null =>
    model === null ? null : activeParts().map((part) => part.rowMapping?.(model, query) ?? null)
        .find((m) => m !== null) ?? null;

/** The import lines of the mappings a door module calls. */
const mappingImports = (path: string, mappings: (DoorMapping | null)[]): string[] => {
    const byModule = new Map<string, Set<string>>();
    for (const m of mappings) if (m !== null) byModule.set(m.from, (byModule.get(m.from) ?? new Set()).add(m.name));
    return [...byModule].map(([from, names]) =>
        'import { ' + [...names].sort().join(', ') + " } from '" + relImport(path, from) + "';"
    );
};

export const GATE_PATH = 'src/shared/gate.ts';
export const CALLER_PATH = 'src/shared/caller.ts';
export const FLAGS_PATH = 'src/shared/flags.ts';
export const FIELDS_PATH = 'src/shared/fields.ts';
export const LINKS_PATH = 'src/shared/links.ts';
export const SIGN_IN_PATH = 'src/shared/signIn.ts';
export const DOOR_CHECKS_PATH = 'src/shared/doorChecks.ts';
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

/** Whether the app checks tokens: the model has an `auth.yaml` (0004 section 2). */
export const hasAuth = (model: Model | null): boolean => model?.auth.config != null;

/** Whether the app signs people in itself (0004 section 10). */
export const hasSignIn = (model: Model | null): boolean => model?.auth.config?.mode === 'issue';

/** Whether the app reads flags: the domain declares some, or a door or reaction has a `when` (0002 flags). */
export const hasFlags = (model: Model | null): boolean =>
    model !== null &&
    (model.flags.names.length > 0 ||
        model.doors().some((door) => (door.kind === 'command' ? door.command.door : door.query.door).when !== null) ||
        model.policies.some((p) => p.when !== null) || model.processManagers.some((p) => p.when !== null) ||
        model.eventHandlers.some((h) => h.when !== null));

const FLAG_SCOPE = (name: string) => name === 'flags' || name === 'data' ? name : undefined;

/** The const name of a door's flag predicate. */
const whenConst = (name: string): string => snake(name).toUpperCase() + '_WHEN';

/** A door's `when` as a predicate over the flags now and, on a command, the request's data (0002 flags). */
const whenConsts = (entries: [string, Door][]): string[] =>
    entries.filter(([, door]) => door.when !== null).flatMap(([name, door]) => {
        const body = compilePredicate(parseFeel(door.when!), FLAG_SCOPE);
        const param = (root: string) => (new RegExp('\\b' + root + '\\b').test(body) ? '' : '_') + root;
        return [
            'const ' + whenConst(name) + ' = (' + param('flags') + ': Record<string, boolean>, ' + param('data') +
            ': unknown): boolean =>',
            '    ' + body + ';',
            '',
        ];
    });

/** R15-1: the flag gate runs after the body and before the token. */
const flagLine = (name: string, door: Door, data: string): string[] =>
    door.when === null ? [] : ['    flagGate(' + q(name) + ', ' + q(door.when) + ', ' + whenConst(name) + data + ');'];

/** The marks the 0.5 parts give a door (Part05.doorMarks), each as `name: value`. */
const doorMarks = (model: Model | null, door: Door): string[] =>
    model === null ? [] : partList((part) => part.doorMarks?.(model, door));

/** The gate's view of a door (R15-1). */
const doorSpec = (name: string, door: Door, context: string, model: Model | null = null): string =>
    '{ name: ' + q(name) + ', path: ' + q(context + '/' + name) + ', actors: ' +
    (door.actors === null ? 'null' : JSON.stringify(door.actors)) +
    ', refusesActingAs: ' + door.refusesActingAs + ', needsConfirmed: ' + door.needsConfirmed +
    doorMarks(model, door).map((mark) => ', ' + mark).join('') + ' }';

const doorsConst = (entries: [string, Door][], context: string, model: Model | null = null): string[] => [
    'const DOORS: Record<string, DoorSpec> = {',
    ...entries.map(([name, door]) => '    ' + q(name) + ': ' + doorSpec(name, door, context, model) + ','),
    '};',
    '',
];

/** R16-1 in an app without a gate: whether a part checks the door after the (absent) token. */
const openChecked = (model: Model | null, door: Door): boolean =>
    model !== null && activeParts().some((part) => part.doorChecked?.(model, door) === true);

/** The doors of an app without a gate that a part checks, with their marks (doorChecks.ts DoorMarks). */
const openDoorsConst = (entries: [string, Door][], context: string, model: Model | null): string[] => [
    'const OPEN_DOORS: Record<string, DoorMarks> = {',
    ...entries.map(([name, door]) =>
        '    ' + q(name) + ': { name: ' + q(name) + ', path: ' + q(context + '/' + name) +
        doorMarks(model, door).map((mark) => ', ' + mark).join('') + ' },'
    ),
    '};',
    '',
];

/** The call of the checks after the token on an open door of an app without a gate. */
const openCheckLine = (name: string): string => '    await afterToken(c, OPEN_DOORS[' + q(name) + '], ANONYMOUS);';

/** Whether a command's fields are checked at the door before the router: typed fields (0017) or own sign-in. */
export const checksFields = (model: Model | null, command: Command): boolean =>
    command.signIn !== null && hasSignIn(model) ||
    [...command.data].some((field) => field.fieldType !== null && field.upload === null);

const VALUE_SCOPE = (name: string) => name === 'value' ? 'value' : undefined;

/** One field of 0017 section 2 as the runtime checks it. */
const fieldSpec = (command: Command, field: Field, rules: ReturnType<typeof valueRules>): string => {
    const password = command.signIn?.password === field.name;
    const json = password
        ? { type: 'string', minLength: PASSWORD_MIN, maxLength: PASSWORD_MAX }
        : { type: field.jsonType, ...(rules.get(field.name) ?? {}) };
    const type = field.fieldType;
    const checks = (type?.checks ?? []).map((check) =>
        '(value: unknown) => ' + compilePredicate(parseFeel(check), VALUE_SCOPE)
    );
    const typed = type === null || password
        ? 'null'
        : '{ base: ' + q(type.base) + ', named: ' + (type.named === null ? 'null' : q(type.named)) +
            ', message: ' + (type.message === null ? 'null' : q(type.message)) + ', options: ' +
            JSON.stringify(type.options) + ', checks: [' + checks.join(', ') + '] }';
    return '    { name: ' + q(camel(field.name)) + ', required: ' + field.required + ', json: ' +
        JSON.stringify(json) + ', typed: ' + typed + ' },';
};

const fieldsConst = (aggregate: Aggregate, command: Command): string[] => {
    const rules = valueRules(aggregate, command);
    // The identity is judged by its own rule in the write step (1002); an upload field holds the id the app mints.
    const fields = [...command.data].filter((field) =>
        (aggregate.free || field.name !== aggregate.identityField) && field.upload === null
    );
    return [
        'const ' + snake(command.name).toUpperCase() + '_FIELDS: FieldSpec[] = [',
        ...fields.map((field) => fieldSpec(command, field, rules)),
        '];',
        '',
    ];
};

const registerConst = (aggregate: Aggregate, command: Command): string[] => {
    const signIn = command.signIn!;
    const name = (field: string | null) => field === null ? 'null' : q(camel(field));
    return [
        'const REGISTER: RegisterSpec = {',
        '    identity: ' + q(camel(aggregate.identityField)) + ',',
        '    name: ' + name(signIn.name) + ',',
        '    password: ' + name(signIn.password) + ',',
        '    tenant: ' + name(signIn.tenant) + ',',
        '    actors: ' + name(signIn.actorsField) + ',',
        '    defaultActors: ' + JSON.stringify(signIn.actors) + ',',
        '};',
        '',
    ];
};

export const FILES_PATH = 'src/shared/files.ts';

/** Whether a model has upload fields (0012): its app reads multipart bodies and keeps files. */
export const hasUploads = (model: Model | null): boolean =>
    model !== null &&
    model.aggregates().some((aggregate) => aggregate.commands.some((c) => c.uploadFields().length > 0));

/** The store of a command's files; only `local` is built, the others are refused by name. */
const uploadStoreOf = (command: Command): string => {
    const store = command.uploadStore ?? 'local';
    if (store !== 'local') {
        throw new Error(
            `0012: command "${command.name}" keeps its files in the "${store}" store, which this generator does not ` +
                'build yet; use upload-store: local',
        );
    }
    return store;
};

/** A file is public when every command of the aggregate that sets the field is public (0012 section 5). */
const publicFile = (aggregate: Aggregate, field: string): boolean =>
    aggregate.commands.filter((c) => c.uploadFields().some((f) => f.name === field)).every((c) =>
        c.door.actors === null
    );

const uploadsConst = (aggregate: Aggregate, command: Command): string[] => {
    uploadStoreOf(command);
    const personal = command.uploadFields().find((f) => f.dataClass === 'personal') ?? null;
    const subject = personal === null ? null : personal.dataSubject ?? aggregate.identityField;
    const mint = personal !== null && personal.dataSubject === null && command.lifecycle === 'create';
    return [
        'const ' + snake(command.name).toUpperCase() + '_UPLOADS: UploadSpec = {',
        '    fields: {',
        ...command.uploadFields().map((field) =>
            '        ' + q(camel(field.name)) + ': { kind: ' + q(field.upload!.kind) + ', max: ' +
            field.upload!.maxBytes +
            ', public: ' + publicFile(aggregate, field.name) + ', personal: ' + (field.dataClass === 'personal') + ' },'
        ),
        '    },',
        '    subject: ' + (subject === null ? 'null' : q(camel(subject))) + ',',
        ...(mint ? ['    mint: true,'] : []),
        '};',
        '',
    ];
};

/** Whether a door's `when` reads the request's data: then the body is read before the flag gate (R15-1). */
const whenReadsData = (door: Door): boolean =>
    door.when !== null && /\bdata\b/.test(compilePredicate(parseFeel(door.when), FLAG_SCOPE));

export function emitCommandHttp(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    _context: BoundedContext,
    aggregate: Aggregate,
    source: string,
): void {
    const path = adapter.writeBase(aggregate) + '/shell/http.ts';
    const model = adapter.model;
    const auth = hasAuth(model);
    const checked = aggregate.commands.filter((command) => checksFields(model, command));
    const register = hasSignIn(model) ? aggregate.commands.find((command) => command.signIn !== null) ?? null : null;
    const uploading = aggregate.commands.filter((command) => command.uploadFields().length > 0);
    const flagged = aggregate.commands.filter((command) => command.door.when !== null);
    // R15-39: a command with custom fields answers their issues together with those of its model fields.
    const customOf = (command: Command): string | null =>
        auth && model !== null && checksFields(model, command) && systemParts(model).fields
            ? customProperty(command)
            : null;
    const custom = aggregate.commands.some((command) => customOf(command) !== null);
    // R15-90: a multipart door also takes the files of the tenant's custom file and image fields.
    const customFilesOf = (command: Command): boolean =>
        customOf(command) !== null && command.uploadFields().length > 0 && !whenReadsData(command.door);
    // 0017 section 4: a link field names records of its `to`; the check reads the event store.
    const linksOf = (command: Command): boolean =>
        checksFields(model, command) &&
        [...command.data].some((field) => field.fieldType?.base === 'link' && field.upload === null);
    const linked = aggregate.commands.some(linksOf);
    const openDoors = auth ? [] : aggregate.commands.filter((command) => openChecked(model, command.door));
    if (register !== null && register.uploadFields().length > 0) {
        throw new Error(`0012: the register command "${register.name}" of own sign-in takes no file`);
    }
    // The body module reads multipart only in an app that takes files.
    if (hasUploads(model)) project.add(BODY_PATH, bodyModule(true));
    const lines = [
        "import { createCommand, getRouter } from '@nimbus-cqrs/core';",
        "import { getCorrelationId } from '@nimbus-cqrs/hono';",
        "import { Hono } from 'hono';",
        ...((uploading.length > 0 || openDoors.length > 0) && !auth
            ? ["import { ANONYMOUS } from '" + relImport(path, CALLER_PATH) + "';"]
            : []),
        ...(openDoors.length > 0
            ? ["import { afterToken, type DoorMarks } from '" + relImport(path, DOOR_CHECKS_PATH) + "';"]
            : []),
        "import { DOOR } from '" + relImport(path, 'src/shared/door.ts') + "';",
        ...(checked.length > 0
            ? ["import { checkFields, type FieldSpec } from '" + relImport(path, FIELDS_PATH) + "';"]
            : []),
        ...(uploading.length > 0
            ? [
                'import { sniffed, storePending, type UploadSpec, withFiles } from ' + "'" +
                relImport(path, FILES_PATH) + "';",
            ]
            : []),
        ...(flagged.length > 0 ? ["import { flagGate } from '" + relImport(path, FLAGS_PATH) + "';"] : []),
        ...(auth ? ["import { type DoorSpec, gate } from '" + relImport(path, GATE_PATH) + "';"] : []),
        ...(custom
            ? [
                'import { ' +
                (aggregate.commands.some(customFilesOf) ? 'customUploads, ' : '') +
                "withCustomIssues } from '" + relImport(path, CUSTOM_DEFS_PATH) + "';",
            ]
            : []),
        ...(linked ? ["import { checkLinked } from '" + relImport(path, LINKS_PATH) + "';"] : []),
        ...(register !== null
            ? [
                'import { type RegisterSpec, registered, reserveName, unreserve, withNfcPassword } from ' + "'" +
                relImport(path, SIGN_IN_PATH) + "';",
            ]
            : []),
        'import { ' + [
            ...(uploading.length < aggregate.commands.length ? ['commandBody'] : []),
            ...(uploading.length > 0 ? ['multipartBody'] : []),
        ].join(', ') + " } from '" + relImport(path, BODY_PATH) + "';",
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
    const consts: string[] = [];
    if (auth) {
        consts.push(
            ...doorsConst(
                aggregate.commands.map((command) => [command.name, command.door]),
                aggregate.boundedContext,
                model,
            ),
        );
    }
    if (openDoors.length > 0) {
        consts.push(
            ...openDoorsConst(
                openDoors.map((command) => [command.name, command.door]),
                aggregate.boundedContext,
                model,
            ),
        );
    }
    consts.push(...whenConsts(flagged.map((command) => [command.name, command.door])));
    for (const command of checked) consts.push(...fieldsConst(aggregate, command));
    for (const command of uploading) consts.push(...uploadsConst(aggregate, command));
    if (register !== null) consts.push(...registerConst(aggregate, register));
    lines.unshift(...feelImport(consts.join('\n'), relImport(path, FEEL_PATH)));
    lines.push('');
    lines.push(...consts);
    lines.push('const httpCommandRouter = new Hono();');
    lines.push('');
    for (const command of aggregate.commands) {
        const cmdClass = studly(command.name);
        const cmdConst = snake(command.name).toUpperCase() + '_COMMAND_TYPE';
        const upper = snake(command.name).toUpperCase();
        const isRegister = command === register;
        const fields = checksFields(model, command);
        const upload = command.uploadFields().length > 0;
        const gateLine = auth
            ? ['    const caller = await gate(c, DOORS[' + q(command.name) + ']);']
            : openDoors.includes(command)
            ? [openCheckLine(command.name)]
            : [];
        lines.push("httpCommandRouter.post('/" + command.name + "', async (c) => {");
        if (upload) {
            // 0012 section 3: the caller is checked before the body is read, unless the flag gate needs the body.
            const limits = '{ ' + command.uploadFields().map((f) => q(camel(f.name)) + ': ' + f.upload!.maxBytes)
                .join(', ') +
                ' }';
            const customFiles = customFilesOf(command);
            const read = customFiles
                ? [
                    '    const custom = await customUploads(' + q(aggregate.name) + ', ' + q(customOf(command)!) +
                    ', caller, ' + (command.door.actors === null) + ');',
                    '    const { body, files } = await multipartBody(c, { ...' + limits + ', ...custom.limits });',
                    '    const uploads: UploadSpec = { ...' + upper + '_UPLOADS, fields: { ...' + upper +
                    '_UPLOADS.fields, ...custom.fields } };',
                ]
                : ['    const { body, files } = await multipartBody(c, ' + limits + ');'];
            if (whenReadsData(command.door)) {
                lines.push(...read, ...flagLine(command.name, command.door, ', body'), ...gateLine);
            } else {
                lines.push(
                    ...flagLine(command.name, command.door, ''),
                    ...gateLine,
                    ...read,
                );
            }
            lines.push(
                '    const sniffedFiles = sniffed(' + (customFiles ? 'uploads' : upper + '_UPLOADS') + ', files);',
            );
        } else {
            const mapping = requestMappingOf(model, command);
            lines.push(
                mapping === null
                    ? '    const body = await commandBody(c);'
                    : '    const body = ' + mapping.name + '(c, await commandBody(c));',
            );
            // R15-1: the body, then the flag gate, then the gate (token, actors, acting-as, confirmed), then the fields.
            lines.push(...flagLine(command.name, command.door, ', body'), ...gateLine);
        }
        if (fields) {
            const input = isRegister ? 'withNfcPassword(body, REGISTER.password)' : 'body';
            const property = customOf(command);
            const plain = 'checkFields(' + upper + '_FIELDS, ' + input + ')';
            const check = linksOf(command)
                ? 'await checkLinked(' + upper + '_FIELDS, ' + input + ', () => ' + plain + ')'
                : plain;
            lines.push(
                property === null
                    ? '    const data = ' + check + ';'
                    : '    const data = await withCustomIssues(' + (linksOf(command) ? 'async ' : '') + '() => ' +
                        check + ', { record: ' + q(aggregate.name) + ', create: ' + (command.lifecycle === 'create') +
                        ', property: ' + q(property) + ' }, body, caller);',
            );
        } else if (upload) {
            lines.push('    const data = body;');
        }
        if (upload) {
            lines.push(
                '    const pending = await storePending(' + (customFilesOf(command) ? 'uploads' : upper + '_UPLOADS') +
                    ', ' + (auth ? 'caller' : 'ANONYMOUS') +
                    ', data, sniffedFiles);',
            );
        }
        if (isRegister) lines.push('    const reservation = await reserveName(REGISTER, data, c);');
        lines.push('    const correlationId = getCorrelationId(c);');
        lines.push('');
        lines.push('    const command = createCommand<' + cmdClass + 'Command>({');
        lines.push('        type: ' + cmdConst + ',');
        lines.push('        source: ' + q(source) + ',');
        lines.push('        correlationid: correlationId,');
        lines.push('        data: ' + (fields || upload ? 'data' : 'body') + ',');
        lines.push('        ...DOOR,');
        if (auth) lines.push('        ...{ caller },');
        lines.push('    });');
        lines.push('');
        if (isRegister) {
            lines.push('    let result: unknown;');
            lines.push('    try {');
            lines.push("        result = await getRouter('commandRouter').route(command);");
            lines.push('    } catch (error) {');
            lines.push('        await unreserve(reservation);');
            lines.push('        throw error;');
            lines.push('    }');
            lines.push('    await registered(reservation);');
        } else if (upload) {
            // R15-49: kept once the event is stored, dropped when the command is refused.
            lines.push("    const result = await withFiles(pending, () => getRouter('commandRouter').route(command));");
        } else {
            lines.push("    const result = await getRouter('commandRouter').route(command);");
        }
        lines.push('');
        lines.push('    return c.json(result);');
        lines.push('});');
        lines.push('');
    }
    lines.push('export default httpCommandRouter;');

    lines.unshift(
        ...mappingImports(
            path,
            aggregate.commands.filter((c) => c.uploadFields().length === 0).map((c) => requestMappingOf(model, c)),
        ),
    );
    project.add(path, adapter.file(lines));
}

/** A query answers per caller when it is gated or has a row rule: no shared cache may keep it (R15-4). */
const isPrivate = (query: Query): boolean => query.door.actors !== null || query.door.rows !== null;

export function emitQueryHttp(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
    source: string,
): void {
    const queries = adapter.resolvableQueries(context);
    const auth = hasAuth(adapter.model) && queries.length > 0;
    const path = 'src/read/' + context.name + '/http.ts';
    const flagged = queries.filter(([query]) => query.door.when !== null);
    const whens = whenConsts(flagged.map(([query]) => [query.name, query.door]));
    const model = adapter.model;
    const openDoors = auth || hasAuth(model) ? [] : queries.filter(([query]) => openChecked(model, query.door));

    const lines = [
        ...(queries.length > 0
            ? [
                "import { createQuery, getRouter } from '@nimbus-cqrs/core';",
                "import { getCorrelationId } from '@nimbus-cqrs/hono';",
            ]
            : []),
        "import { Hono } from 'hono';",
        ...(flagged.length > 0 ? ["import { flagGate } from '" + relImport(path, FLAGS_PATH) + "';"] : []),
        ...(auth
            ? [
                'import { type DoorSpec, gate' +
                (queries.some(([query]) => isPrivate(query)) ? ', privateAnswer' : '') +
                " } from '" + relImport(path, GATE_PATH) + "';",
            ]
            : []),
        ...(openDoors.length > 0
            ? [
                "import { ANONYMOUS } from '" + relImport(path, CALLER_PATH) + "';",
                "import { afterToken, type DoorMarks } from '" + relImport(path, DOOR_CHECKS_PATH) + "';",
            ]
            : []),
    ];
    for (const [query, readModel] of queries) {
        const queryClass = studly(query.name);
        const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
        const rel = adapter.queryImportFromHttp(context, readModel, query);
        lines.push('import {');
        lines.push('    ' + queryConst + ',');
        lines.push('    ' + queryClass + 'Query,');
        lines.push("} from '" + rel + "';");
    }
    lines.unshift(...feelImport(whens.join('\n'), relImport(path, FEEL_PATH)));
    lines.push('');
    if (auth) lines.push(...doorsConst(queries.map(([query]) => [query.name, query.door]), context.name, model));
    if (openDoors.length > 0) {
        lines.push(...openDoorsConst(openDoors.map(([query]) => [query.name, query.door]), context.name, model));
    }
    lines.push(...whens);
    lines.push('const httpQueryRouter = new Hono();');
    lines.push('');
    for (const [query] of queries) {
        const queryClass = studly(query.name);
        const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
        const byId = query.parameters.fields.length > 0;
        const route = '/' + query.name;
        lines.push(
            "httpQueryRouter.get('" + route + "', " + (auth && isPrivate(query) ? 'privateAnswer, ' : '') +
                'async (c) => {',
        );
        lines.push(...flagLine(query.name, query.door, ''));
        if (auth) lines.push('    const caller = await gate(c, DOORS[' + q(query.name) + ']);');
        if (openDoors.some(([open]) => open === query)) lines.push(openCheckLine(query.name));
        lines.push('    const correlationId = getCorrelationId(c);');
        lines.push('');
        lines.push('    const query = createQuery<' + queryClass + 'Query>({');
        lines.push('        type: ' + queryConst + ',');
        lines.push('        source: ' + q(source) + ',');
        lines.push('        correlationid: correlationId,');
        if (adapter.plans.has(query)) {
            lines.push('        data: { params: [...new URL(c.req.url).searchParams] },');
        } else if (byId) {
            lines.push("        data: { id: c.req.query('id') ?? '' },");
        } else {
            lines.push('        data: {},');
        }
        if (auth) lines.push('        ...{ caller },');
        lines.push('    });');
        lines.push('');
        lines.push("    const result = await getRouter('queryRouter').route(query);");
        lines.push('');
        const mapping = rowMappingOf(model, query);
        lines.push(
            mapping === null ? '    return c.json(result);' : '    return c.json(' + mapping.name + '(c, result));',
        );
        lines.push('});');
        lines.push('');
    }
    lines.push('export default httpQueryRouter;');

    lines.unshift(...mappingImports(path, queries.map(([query]) => rowMappingOf(model, query))));
    project.add(path, adapter.file(lines));
}

export const FILE_ROUTES_PATH = 'src/files.ts';

/** The columns of a read model marked as holding a file id (R15-65). */
const fileColumns = (readModel: ReadModel): string[] =>
    readModel.columns.fields.filter((column) => holdsFile(column.schema)).map((column) => camel(column.name));

/** The emitted `src/files.ts`: GET /files/<id> with the queries that may show a file (R15-50). */
export function filesTs(adapter: NimbusEventSourcingDbAdapter, model: Model): string {
    const readers: string[] = [];
    for (const context of model.boundedContexts) {
        for (const [query, readModel] of adapter.resolvableQueries(context)) {
            const fields = fileColumns(readModel);
            if (fields.length === 0) continue;
            const rows = query.door.rows === null ? null : rowRuleExpression(query.door.rows, readModel);
            readers.push(
                '    {',
                '        collection: ' + q(collectionNameOf(readModel)) + ',',
                '        fields: ' + JSON.stringify(fields) + ',',
                '        actors: ' + (query.door.actors === null ? 'null' : JSON.stringify(query.door.actors)) + ',',
                '        rows: ' + (rows === null ? 'null' : '(caller: Caller) => ' + rows) + ',',
                '    },',
            );
        }
    }
    const text = readers.join('\n');
    const rowNames = ROW_HELPERS.filter((name) => text.includes(name + '('));
    const auth = hasAuth(model);
    return [
        ...feelImport(text, './shared/feel.ts'),
        "import type { Context } from 'hono';",
        "import { Hono } from 'hono';",
        "import { ANONYMOUS, type Caller } from './shared/caller.ts';",
        "import { fileAnswer, type FileReader } from './shared/files.ts';",
        ...(auth ? ["import { bearer, callerOfToken } from './shared/gate.ts';"] : []),
        ...(rowNames.length > 0 ? ['import { ' + rowNames.join(', ') + " } from './shared/rowRules.ts';"] : []),
        '',
        '// Every query whose read model holds file ids: a caller it shows the file to may read it (0012 section 5).',
        'const FILE_READERS: FileReader[] = [',
        ...readers,
        '];',
        '',
        auth
            ? 'const callerOf = async (c: Context): Promise<Caller> => (await callerOfToken(bearer(c))) ?? ANONYMOUS;'
            : 'const callerOf = (_c: Context): Promise<Caller> => Promise.resolve(ANONYMOUS);',
        '',
        'const httpFileRouter = new Hono();',
        '',
        "httpFileRouter.get('/files/:id', (c) => fileAnswer(c, FILE_READERS, callerOf));",
        '',
        'export default httpFileRouter;',
        '',
    ].join('\n');
}
