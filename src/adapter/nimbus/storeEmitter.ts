// The store side of 0003 data classes: which events carry personal, secret or custom field values, and what that
// changes in the emitted store (a PostgreSQL beside EventSourcingDB, the split before the append).

import { planBoundary } from '../../model/boundaryPlan.ts';
import { partLines } from './parts.ts';
import type { Field, Model } from '../../model/types.ts';
import { snake } from '../../support/str.ts';
import { hasUploads } from './doorEmitter.ts';
import { q } from './quote.ts';

/** The marks of one event type, as the emitted `src/eventstore/classes.ts` holds them. */
export interface EventMarks {
    aggregate: string;
    personal: Record<string, string | null>;
    secrets: Record<string, 'hash' | 'encrypt'>;
    custom: string | null;
    forget: boolean;
    /** Personal fields a boundary compares, each with how its value is compared (R15-59). */
    lookup: Record<string, LookupKind>;
}

export type LookupKind = 'email' | 'text';

/** An e-mail field ignores case in a lookup; every other value is compared as it is, after NFC. */
export const lookupKind = (field: Field): LookupKind =>
    field.fieldType?.base === 'email' || field.schema.format === 'email' ? 'email' : 'text';

/** Per event type the personal fields a 0007 boundary compares: their values get a keyed hash (R15-59). */
export const lookupFields = (model: Model): Map<string, Record<string, LookupKind>> => {
    const out = new Map<string, Record<string, LookupKind>>();
    for (const boundary of model.boundaries) {
        for (const consult of planBoundary(boundary, model).plan?.consults ?? []) {
            for (const comparison of consult.conjuncts.flat()) {
                const field = consult.event.data.field(comparison.field);
                if (field?.dataClass !== 'personal') continue;
                out.set(consult.event.type, { ...out.get(consult.event.type), [field.name]: lookupKind(field) });
            }
        }
    }
    return out;
};

/** Every event type with a personal, secret or custom field, or published by a `forget` command. */
export const eventMarks = (model: Model): Map<string, EventMarks> => {
    const marks = new Map<string, EventMarks>();
    const lookups = lookupFields(model);
    for (const aggregate of model.aggregates()) {
        const forgetting = new Set(aggregate.commands.filter((c) => c.forget).flatMap((c) => c.publishes));
        for (const event of aggregate.events) {
            const fields = event.data.fields;
            const mark: EventMarks = {
                aggregate: aggregate.name,
                personal: Object.fromEntries(
                    fields.filter((f) => f.dataClass === 'personal').map((f) => [f.name, f.dataSubject]),
                ),
                secrets: Object.fromEntries(
                    fields.filter((f) => f.dataClass === 'secret').map((f) => [f.name, f.secretKind ?? 'hash']),
                ),
                custom: fields.find((f) => f.customFields !== null)?.name ?? null,
                forget: forgetting.has(event.name),
                lookup: lookups.get(event.type) ?? {},
            };
            const used = Object.keys(mark.personal).length + Object.keys(mark.secrets).length > 0 ||
                mark.custom !== null || mark.forget;
            if (used) marks.set(event.type, mark);
        }
    }
    return marks;
};

/** The index table of custom fields per record aggregate: `cf_<read model>` of each read model that projects it. */
export const customTables = (model: Model): Map<string, string[]> => {
    const tables = new Map<string, string[]>();
    for (const context of model.boundedContexts) {
        for (const readModel of context.readModels) {
            if (!readModel.columns.fields.some((f) => f.customFields !== null)) continue;
            for (const aggregate of new Set(readModel.projections.map((p) => p.aggregate))) {
                const table = 'cf_' + snake(readModel.name);
                tables.set(aggregate, [...new Set([...(tables.get(aggregate) ?? []), table])]);
            }
        }
    }
    return tables;
};

/** Own sign-in keeps sessions and tokens in PostgreSQL (0004 section 10). */
const signsIn = (model: Model): boolean => model.aggregates().some((a) => a.commands.some((c) => c.signIn !== null));

/** Section D: the app needs PostgreSQL beside EventSourcingDB, and the store splits before it appends. */
export const needsPersonalStore = (model: Model): boolean => eventMarks(model).size > 0 || signsIn(model);

/** An `encrypt` secret needs SECRETS_KEY (R15-34), and so does the keyed hash of a looked-up value (R15-59). */
export const needsSecretsKey = (model: Model): boolean =>
    [...eventMarks(model).values()].some((m) =>
        Object.values(m.secrets).includes('encrypt') || Object.keys(m.lookup).length > 0
    );

/** The secret that holds the sign-in password (R15-62): the register command's aggregate and event field. */
export const passwordSecret = (model: Model): { aggregate: string; field: string } | null => {
    for (const aggregate of model.aggregates()) {
        for (const command of aggregate.commands) {
            if (command.signIn?.password == null) continue;
            for (const event of aggregate.events.filter((e) => command.publishes.includes(e.name))) {
                const field = event.data.fields.find((f) => f.signIn === 'password') ??
                    event.data.field(command.signIn.password);
                if (field?.dataClass === 'secret') return { aggregate: aggregate.name, field: field.name };
            }
        }
    }
    return null;
};

/** The emitted `src/eventstore/classes.ts`. */
export const classesTs = (model: Model): string => {
    const json = (value: unknown) => JSON.stringify(value).replaceAll('"', "'");
    const rows = [...eventMarks(model)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([type, m]) =>
        `    ${q(type)}: {
        aggregate: ${q(m.aggregate)},
        personal: ${json(m.personal)},
        secrets: ${json(m.secrets)},
        custom: ${m.custom === null ? 'null' : q(m.custom)},
        forget: ${m.forget},${Object.keys(m.lookup).length === 0 ? '' : `\n        lookup: ${json(m.lookup)},`}
    },`
    );
    const tables = [...customTables(model)].sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([aggregate, list]) => `    ${q(aggregate)}: ${json(list)},`);
    const signIn = signsIn(model);
    const files = hasUploads(model);
    const password = passwordSecret(model);
    // 0.5: the parts erase what they keep of a subject (passkeys, factor secrets, the not-before row, ...).
    const parts = partLines((part) => part.forgetLines?.(model));
    const forget = [
        ...(signIn ? ['    await prepareSignInStore();', '    await forgetAccount(subject);'] : []),
        ...(files ? ['    await forgetFiles(subject);'] : []),
        ...parts.lines,
    ];
    return `// The field marks of 0003 per event type, from the model: the store splits every write by them.

import type { EventClasses } from './personalStore.ts';
${files ? "import { forgetFiles } from '../shared/files.ts';\n" : ''}${
        signIn ? "import { forgetAccount, prepareSignInStore } from '../shared/signInStore.ts';\n" : ''
    }${parts.imports.map((line) => line + '\n').join('')}
export type Classes = Record<string, EventClasses>;

export const CLASSES: Classes = {
${rows.join('\n')}
};

/** The erasable index tables of custom fields, per record aggregate. */
export const CUSTOM_TABLES: Record<string, string[]> = {
${tables.join('\n')}
};

/** Whether SECRETS_KEY is needed: a secret kept with \`x-secret: encrypt\`, or a boundary over a personal field. */
export const NEEDS_SECRETS_KEY = ${needsSecretsKey(model)};

/** The secret that owns the sign-in password hash: \`<aggregate>/<account>/<field>\` in \`secrets\`. */
export const SIGN_IN_PASSWORD: { aggregate: string; field: string } | null = ${
        password === null ? 'null' : `{ aggregate: ${q(password.aggregate)}, field: ${q(password.field)} }`
    };

/** Outside the event store a forgotten id loses its sign-in account, sessions and tokens, and its files (0012). */
export const FORGET_SUBJECT: ((subject: string) => Promise<void>) | null = ${
        forget.length === 0 ? 'null' : 'async (subject) => {\n' + forget.join('\n') + '\n}'
    };
`;
};

/** The store's schema for stored events: the classed fields hold references, so only the others are checked. */
export const storedFields = (model: Model): Map<string, string[]> =>
    new Map(
        [...eventMarks(model)].map(([type, m]) => [
            type,
            [...Object.keys(m.personal), ...Object.keys(m.secrets), ...(m.custom === null ? [] : [m.custom])],
        ]),
    );

/** A local key for SECRETS_KEY (32 bytes, base64): for the local stack only. */
export const LOCAL_SECRETS_KEY = 'bG9jYWwtb25seS1rZXktZG8tbm90LWRlcGxveS0zMmI=';

const patched = (text: string, from: string, to: string): string => {
    if (text.split(from).length !== 2) throw new Error(`ops.ts has not exactly one "${from}"`);
    return text.replace(from, to);
};

/** `ops rebuild-index <read model>` (R15-42), only in an app whose names.ts has CUSTOM_INDEXES. */
export const opsWithRebuildIndex = (ops: string): string =>
    [
        [
            "import { PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './names.ts';",
            "import { CUSTOM_INDEXES, PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './names.ts';",
        ],
        [
            '       ops skip-instance <pm> <instance> <commandId>`',
            '       ops skip-instance <pm> <instance> <commandId>\n       ops rebuild-index <read model>`',
        ],
        [
            'const COMMANDS: Record<string, (rest: string[]) => Promise<never>> = {',
            `const opsRebuildIndex = async (rest: string[]): Promise<never> => {
    if (rest.length !== 1) return usage();
    const [readModel] = rest;
    const rebuild = Object.hasOwn(CUSTOM_INDEXES, readModel) ? CUSTOM_INDEXES[readModel] : undefined;
    if (rebuild === undefined) {
        return refuse(2, 'UNKNOWN_READ_MODEL', \`no read model \${readModel} with custom fields\`);
    }
    return answer(0, { rebuilt: readModel, records: await rebuild() });
};

const COMMANDS: Record<string, (rest: string[]) => Promise<never>> = {`,
        ],
        ['    verify: opsVerify,\n', "    verify: opsVerify,\n    'rebuild-index': opsRebuildIndex,\n"],
    ].reduce((text, [from, to]) => patched(text, from, to), ops);

/**
 * `ops migrate` of the PostgreSQL target (R15-35): the schema made with the owner's credentials. With `keyFree` it
 * connects past the SECRETS_KEY check: migrate only changes the schema and gets no key (decision S1).
 */
export const opsWithMigrate = (ops: string, keyFree = false): string =>
    [
        [
            "import { initMongoDB } from './mongodb.ts';",
            "import { migrateSchema } from './eventstore/db.ts';\n" +
            (keyFree ? "import { connect as connectSchema } from './eventstore/raw.ts';\n" : '') +
            "import { initMongoDB } from './mongodb.ts';",
        ],
        [
            "` + (verify === null ? '' : '\\n       ops verify');",
            "\n       ops migrate` + (verify === null ? '' : '\\n       ops verify');",
        ],
        [
            'const COMMANDS: Record<string, (rest: string[]) => Promise<never>> = {',
            `// Run once per release before api and worker, as the owner of the schema; APP_DB_ROLE names the app's role.
const opsMigrate = async (rest: string[]): Promise<never> => {
    if (rest.length !== 0) return usage();
    ${keyFree ? 'connectSchema' : 'connect'}();
    return answer(0, await migrateSchema(process.env.APP_DB_ROLE || 'app'));
};

const COMMANDS: Record<string, (rest: string[]) => Promise<never>> = {`,
        ],
        ['    verify: opsVerify,\n', '    verify: opsVerify,\n    migrate: opsMigrate,\n'],
        [
            "if (args[0] !== 'verify' && !(args[0] === 'status' && args[1] === '--alive')) initMongoDB();",
            "if (!['verify', 'migrate'].includes(args[0]) && !(args[0] === 'status' && args[1] === '--alive')) initMongoDB();",
        ],
    ].reduce((text, [from, to]) => patched(text, from, to), ops);

/** The init script of the PostgreSQL event store (R15-35): the owner of the schema and the app's role beside it. */
export const OWNER_ROLE_SCRIPT = `#!/bin/sh
# Runs once, when the volume is new: two roles, no superuser. The owner makes the schema (ops migrate), the app
# reads and appends events under its own role and cannot give itself more.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \\
    --set=owner="\${OWNER_USER:-owner}" --set=owner_password="$OWNER_PASSWORD" \\
    --set=role="\${APP_USER:-app}" --set=password="$APP_PASSWORD" --set=db="$POSTGRES_DB" <<'SQL'
CREATE ROLE :"owner" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'owner_password';
CREATE ROLE :"role" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'password';
ALTER DATABASE :"db" OWNER TO :"owner";
ALTER SCHEMA public OWNER TO :"owner";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO :"role";
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c 'ALTER ROLE CURRENT_USER PASSWORD NULL'
`;

/** The event store's settings for the script: the superuser for the init only, the owner and the app's role. */
export const ownerRoleEnv = (app: string, owner: string): string =>
    `      POSTGRES_PASSWORD: "${owner}"
      OWNER_PASSWORD: "${owner}"
      APP_PASSWORD: "${app}"
      POSTGRES_DB: app
`;

/** The init script of the PostgreSQL service, beside compose.yaml. */
export const APP_ROLE_PATH = 'postgres/app-role.sh';

/**
 * R15-35 holds only for a role that is no superuser: the app's role owns its database and makes its tables, so it
 * can give up DELETE on `eventstore`. The superuser of the image keeps no password; `docker compose exec` still works.
 */
export const APP_ROLE_SCRIPT = `#!/bin/sh
# Runs once, when the volume is new: the app's own role, no superuser, owner of the database.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \\
    --set=role="\${APP_USER:-app}" --set=password="$APP_PASSWORD" --set=db="$POSTGRES_DB" <<'SQL'
CREATE ROLE :"role" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'password';
ALTER DATABASE :"db" OWNER TO :"role";
ALTER SCHEMA public OWNER TO :"role";
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c 'ALTER ROLE CURRENT_USER PASSWORD NULL'
`;

/** The service's settings for the script: the image's superuser for the init only, the app's role beside it. */
export const appRoleEnv = (password: string): string =>
    `      POSTGRES_PASSWORD: "${password}"
      APP_PASSWORD: "${password}"
      POSTGRES_DB: app
`;

export const APP_ROLE_VOLUME = `      - ./${APP_ROLE_PATH}:/docker-entrypoint-initdb.d/app-role.sh:ro\n`;
