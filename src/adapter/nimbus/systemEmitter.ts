// The parts of an app the model does not spell out as documents: the `access` context of 0004 (custom roles, acting
// sessions), the `custom-fields` context of 0003 section 8 with the tenant types of 0017 section 3, and the steps
// around a command handler (0002 flag gates of reactions, custom field values).

import { type FeelType, readFeel } from '../../feel/feel.ts';
import { objectOf } from '../../lint/accessRules.ts';
import type { Aggregate, Command, Model } from '../../model/types.ts';
import { snake } from '../../support/str.ts';
import type { GeneratedProject } from '../adapter.ts';
import { callerAware } from './decideEmitter.ts';
import { compilePredicate, FEEL_PATH, feelImport } from './feelTs.ts';
import { relImport } from './queryEmitter.ts';
import { q } from './quote.ts';
import { hooked, v05On, v06On } from './parts.ts';

export const FLAGS_PATH = 'src/shared/flags.ts';
export const WRITE_PATH = 'src/shared/writePath.ts';
export const SYSTEM_DIR = 'src/system/';
export const SYSTEM_BOOT_PATH = 'src/system/boot.ts';
export const SYSTEM_HTTP_PATH = 'src/system/http.ts';
export const CUSTOM_DEFS_PATH = 'src/system/customFieldDefs.ts';

/** `flags` as FEEL sees it: one boolean per declared flag. */
const flagsType = (model: Model): FeelType => ({
    is: 'object',
    of: Object.fromEntries(model.flags.names.map((name) => [name, { is: 'boolean' } as FeelType])),
});

/**
 * One 0002 `when` as a TypeScript predicate over `flags` and the other roots, each given with its type and the name
 * it has in the emitted code.
 */
export const whenPredicate = (
    model: Model,
    when: string,
    roots: Record<string, { type: FeelType; ts: string }>,
): string => {
    const scope = Object.fromEntries(Object.entries(roots).map(([name, root]) => [name, root.type]));
    const { node } = readFeel(when, { flags: flagsType(model), ...scope }, 'predicate');
    if (node === null) throw new Error(`the when "${when}" is checked before it is compiled`);
    return compilePredicate(node, (name) => name === 'flags' ? 'flags' : roots[name]?.ts);
};

/** The flag values the reaction and write gates read. */
export const flagsLiteral = '{ ready: flagsReady, values: flagValues }';
export const flagsImport = (file: string): string =>
    `import { flagsReady, flagValues } from '${relImport(file, FLAGS_PATH)}';`;

/** The aggregate's property of 0003 `x-custom-fields` on a command, or null. */
export const customProperty = (command: Command): string | null =>
    command.data.fields.find((field) => field.customFields !== null)?.name ?? null;

/** The steps around one command handler, or null when it needs none (then the registry stays as before 0.4). */
export const writeSpec = (
    model: Model,
    aggregate: Aggregate,
    command: Command,
    file: string,
): { imports: string[]; spec: string } | null => {
    const parts: string[] = [];
    const imports: string[] = [];
    if (command.door.when !== null) {
        const holds = whenPredicate(model, command.door.when, {
            data: { type: objectOf(command.data.fields), ts: 'data' },
        });
        parts.push(
            `    gate: { needs: ${q(command.door.when)}, holds: (flags, ${
                /\bdata\b/.test(holds) ? 'data' : '_data'
            }) => ${holds}, flags: ${flagsLiteral} },`,
        );
        imports.push(flagsImport(file), ...feelImport(holds, relImport(file, FEEL_PATH)));
    }
    const custom = customProperty(command);
    if (custom !== null && systemParts(model).fields) {
        parts.push(
            `    custom: (data, caller) => checkCustomValues(${q(aggregate.name)}, ${command.lifecycle === 'create'}, ${
                q(custom)
            }, data, caller),`,
        );
        imports.push(`import { checkCustomValues } from '${relImport(file, CUSTOM_DEFS_PATH)}';`);
    } else if (custom !== null) {
        // R15-88: without a definitions context no custom field is defined, so every value is unknown.
        parts.push(`    custom: (data) => noCustomValues(${q(custom)}, data),`);
    }
    if (parts.length === 0) return null;
    return {
        imports: [...new Set(imports)],
        spec: [`{`, `    door: ${q(command.name)},`, ...parts, `}`].join('\n'),
    };
};

/** The const a registry gives the spec of one command. */
export const writeSpecName = (command: Command): string => snake(command.name).toUpperCase() + '_WRITE';

/** Whether a document's reaction gate is compiled: a `when` on it. */
export const reactionWhen = (when: string | null): when is string => when !== null && when !== '';

// ---- the contexts of the generator's own -------------------------------------------------------

/** The aggregates with 0003 custom fields, each with the `endEvents` its commands and events name. */
export const customRecords = (model: Model): Map<string, string[]> => {
    const out = new Map<string, string[]>();
    for (const aggregate of model.aggregates()) {
        const fields = [...aggregate.commands.map((c) => c.data), ...aggregate.events.map((e) => e.data)]
            .flatMap((schema) => schema.fields.filter((f) => f.customFields !== null));
        if (fields.length === 0) continue;
        out.set(aggregate.name, [...new Set(fields.flatMap((f) => f.customFields!.endEvents))]);
    }
    return out;
};

/** Which contexts of its own an app gets: custom roles, acting sessions, custom field definitions, host links. */
export const systemParts = (model: Model): { roles: boolean; acting: boolean; fields: boolean; hosts: boolean } => ({
    roles: model.access.roleAdmins.length > 0,
    acting: model.access.actingAs.length > 0,
    // Definitions belong to a tenant, and only a token names one (0004): an app without callers has no definitions.
    fields: customRecords(model).size > 0 && callerAware(model),
    // R17-146: the link doors of the host platforms are in the `access` context also without custom roles.
    hosts: hasHosts(model),
});

/** Whether `auth.yaml` names host platforms (0011 host platforms amendment). */
export const hasHosts = (model: Model): boolean => (model.auth.config?.hosts?.length ?? 0) > 0;

/** R16-45: the lock doors of the `access` context, with own sign-in and role admins, in an app of 0.5. */
export const hasLockDoors = (model: Model): boolean =>
    systemParts(model).roles && model.auth.config?.mode === 'issue' && v05On();

/** Whether the app has a context of the generator's own: then main.ts boots it and http.ts mounts its doors. */
export const needsSystem = (model: Model): boolean => Object.values(systemParts(model)).some((on) => on);

const runtime = (name: string): string =>
    hooked(Deno.readTextFileSync(new URL('./runtime/' + name, import.meta.url)), v05On(), v06On());
const feelSource = (name: string): string =>
    hooked(Deno.readTextFileSync(new URL('../../feel/' + name, import.meta.url)), v05On(), v06On());

const systemModelTs = (model: Model, source: string): string => {
    const doors = model.doors().map((door) => {
        const { name, door: spec } = door.kind === 'command' ? door.command : door.query;
        const context = door.kind === 'command' ? door.aggregate.boundedContext : door.query.boundedContext;
        return { path: context + '/' + name, actors: spec.actors, grantable: spec.grantable };
    });
    const modelTypes = Object.fromEntries(
        [...model.fieldTypes].map(([name, t]) => [name, {
            name,
            base: t.base,
            options: t.options,
            label: t.label,
            message: t.message,
        }]),
    );
    const json = (value: unknown) => JSON.stringify(value, null, 4).replaceAll('\n', '\n    ');
    return `// What the contexts of the generator's own read of the model; generated.

import type { SystemModel } from './systemCore.ts';

export const SYSTEM: SystemModel = {
    domain: ${q(model.domain)},
    source: ${q(source)},
    doors: ${json(doors)},
    roleAdmins: ${JSON.stringify(model.access.roleAdmins)},
    actingAs: ${JSON.stringify(model.access.actingAs)},
    records: ${json(Object.fromEntries(customRecords(model)))},
    aggregates: ${JSON.stringify(model.aggregates().map((a) => a.name))},
    actors: ${JSON.stringify(model.actors.map((a) => a.name))},
    modelTypes: ${json(modelTypes)},
};
`;
};

const systemHttpTs = (parts: ReturnType<typeof systemParts>, lock = false): string =>
    [
        "import { Hono } from 'hono';",
        "import { mount } from './systemCore.ts';",
        ...(parts.roles ? ["import { ROLE_DOORS } from './roles.ts';"] : []),
        ...(lock ? ["import { LOCK_DOORS } from './accountLock.ts';"] : []),
        ...(parts.acting ? ["import { ACTING_DOORS } from './acting.ts';"] : []),
        ...(parts.fields ? ["import { FIELD_DOORS } from './customFieldDefs.ts';"] : []),
        ...(parts.hosts ? ["import { mountHostLinks } from './hostLinks.ts';"] : []),
        '',
        '/** The doors of the `access` context (0004) and the `custom-fields` context (0003 section 8). */',
        'const httpSystemRouter = new Hono();',
        '',
        // R15-20: the commands of the access context refuse an acting token.
        ...(parts.roles ? ["mount(httpSystemRouter, 'access', ROLE_DOORS, true);"] : []),
        ...(lock ? ["mount(httpSystemRouter, 'access', LOCK_DOORS, true);"] : []),
        ...(parts.acting ? ["mount(httpSystemRouter, 'access', ACTING_DOORS, true);"] : []),
        ...(parts.fields ? ["mount(httpSystemRouter, 'custom-fields', FIELD_DOORS, false);"] : []),
        ...(parts.hosts ? ['mountHostLinks(httpSystemRouter);'] : []),
        '',
        'export default httpSystemRouter;',
        '',
    ].join('\n');

const systemBootTs = (parts: ReturnType<typeof systemParts>): string => {
    const contexts = [
        ...(parts.roles ? ['ROLES'] : []),
        ...(parts.acting ? ['ACTING'] : []),
        ...(parts.fields ? ['FIELDS'] : []),
        ...(parts.hosts ? ['HOST_TENANTS', 'HOST_ACCOUNTS'] : []),
    ];
    return [
        "import { role } from '../shared/boot.ts';",
        ...(parts.roles || parts.acting
            ? [
                'import { ' +
                [...(parts.acting ? ['setActingSessionCheck'] : []), ...(parts.roles ? ['setRoleLookup'] : [])]
                    .join(', ') +
                " } from '../shared/gate.ts';",
            ]
            : []),
        "import { startSystemFeeds, type SystemContext } from './systemCore.ts';",
        ...(parts.roles ? ["import { ROLES, roleLookup } from './roles.ts';"] : []),
        ...(parts.acting ? ["import { ACTING, actingOpen } from './acting.ts';"] : []),
        ...(parts.fields ? ["import { FIELDS, useDefinitions } from './customFieldDefs.ts';"] : []),
        ...(parts.hosts ? ["import { HOST_ACCOUNTS, HOST_TENANTS, useHostLinks } from './hostLinks.ts';"] : []),
        '',
        '/** The hooks of the gate, the reads and the store; every isolate that serves doors or writes calls it. */',
        'export const registerSystem = (): void => {',
        ...(parts.roles ? ['    setRoleLookup(roleLookup);'] : []),
        ...(parts.acting
            ? ['    setActingSessionCheck((realSubject, subject) => actingOpen(realSubject, subject));']
            : []),
        ...(parts.fields ? ['    useDefinitions();'] : []),
        ...(parts.hosts ? ['    useHostLinks();'] : []),
        '};',
        '',
        '/** Boot: the hooks, and in a role that runs feeds the feeds of the read models of these contexts. */',
        'export const bootSystem = async (): Promise<void> => {',
        '    registerSystem();',
        "    if (role() !== 'api') {",
        '        await startSystemFeeds([' + contexts.join(', ') + '] as SystemContext<unknown>[]);',
        '    }',
        '};',
        '',
    ].join('\n');
};

/** The files of the contexts of the generator's own; none for a model that needs none. */
export const systemFiles = (model: Model, source: string): Map<string, string> => {
    const files = new Map<string, string>();
    const parts = systemParts(model);
    if (!needsSystem(model)) return files;
    files.set(SYSTEM_DIR + 'systemModel.ts', systemModelTs(model, source));
    files.set(SYSTEM_DIR + 'systemCore.ts', runtime('systemCore.ts'));
    if (parts.roles) files.set(SYSTEM_DIR + 'roles.ts', runtime('roles.ts'));
    if (hasLockDoors(model)) files.set(SYSTEM_DIR + 'accountLock.ts', runtime('accountLock.ts'));
    if (parts.acting) files.set(SYSTEM_DIR + 'acting.ts', runtime('acting.ts'));
    if (parts.hosts) {
        files.set(SYSTEM_DIR + 'hostLinks.ts', runtime('hostLinks.ts'));
        files.set(SYSTEM_DIR + 'linkCodes.ts', runtime('linkCodes.ts'));
    }
    if (parts.fields) {
        files.set(SYSTEM_DIR + 'customFieldDefs.ts', runtime('customFieldDefs.ts'));
        files.set(SYSTEM_DIR + 'typeRules.ts', runtime('typeRules.ts'));
        // R15-89: a tenant's `check` is parsed while the app runs, with the generator's own FEEL parser.
        files.set(SYSTEM_DIR + 'customCheck.ts', runtime('customCheck.ts'));
        files.set(SYSTEM_DIR + 'feel/lexer.ts', feelSource('lexer.ts'));
        files.set(SYSTEM_DIR + 'feel/parser.ts', feelSource('parser.ts'));
    }
    files.set(SYSTEM_HTTP_PATH, systemHttpTs(parts, hasLockDoors(model)));
    files.set(SYSTEM_BOOT_PATH, systemBootTs(parts));
    return files;
};

/** Adds the files to the app; the adapter calls it once in `generate()`. */
export const emitSystem = (project: GeneratedProject, model: Model, source: string): void => {
    for (const [path, text] of systemFiles(model, source)) project.add(path, text);
};
