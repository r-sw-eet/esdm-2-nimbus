// Personal data export (0019, R17-121 to R17-129): the door `personal-data`, the document and its ZIP, the record of
// each export in the generated context `privacy`, and what the door needs that another part may not bring: the audit
// index (R16-32) and the background jobs of the 0008 export amendment.

import { readFeel } from '../../../feel/feel.ts';
import {
    OWN_SUBJECT_RULE,
    PERSONAL_EXPORT_SCOPE,
    personalExportActors,
    personalExportRule,
    PRIVACY_AGGREGATE,
    PRIVACY_CONTEXT,
} from '../../../lint/v06/personalExport.ts';
import type { Model } from '../../../model/types.ts';
import { hasSignIn, hasUploads } from '../doorEmitter.ts';
import { compileFeel } from '../feelTs.ts';
import type { NimbusEventSourcingDbAdapter } from '../nimbusAdapter.ts';
import type { OpenapiParts, Part05, PartLines } from '../parts.ts';
import { q } from '../quote.ts';
import { needsPersonalStore, needsSecretsKey } from '../storeEmitter.ts';
import { auditPart, usesAudit } from '../v05/audit.ts';
import { exportsPart, usesExports } from './exports.ts';

export const PERSONAL_EXPORT_PATH = 'src/personalExport.ts';
const RUNTIME_PATH = 'src/shared/personalExport.ts';
const ZIP_PATH = 'src/shared/zip.ts';
const RULES_PATH = 'src/shared/personalRules.ts';
const JOBS_PATH = 'src/eventstore/jobs.ts';

/** Whether the model opens the door (R17-121). */
export const usesPersonalExport = (model: Model): boolean => personalExportActors(model) !== null;

/** The jobs come from the export part when the model also exports a query; else this part brings them. */
const ownJobs = (model: Model): boolean => !usesExports(model);
/** The audit index comes from the audit part when the model has an audit door; else this part brings it. */
const ownAudit = (model: Model): boolean => !usesAudit(model);

/** `personal-export-access` as a function `(subject, caller) => unknown`. */
const ruleTs = (model: Model): string => {
    const text = personalExportRule(model);
    const { node, errors } = readFeel(text, PERSONAL_EXPORT_SCOPE, 'predicate');
    if (node === null) throw new Error(`personal-export-access "${text}" does not parse: ${errors.join('; ')}`);
    const scope = PERSONAL_EXPORT_SCOPE;
    const code = compileFeel(node, (name) => (Object.hasOwn(scope, name) ? name : undefined));
    const used = code.replace(/'(?:[^'\\]|\\.)*'/g, '');
    const args = ['subject', 'caller'].map((p) => (new RegExp(`\\b${p}\\b`).test(used) ? p : '_' + p));
    return `(${args.join(', ')}) => ${code}`;
};

/** The generated `src/personalExport.ts`: the door's model, the job door, the readers of files and the account. */
export const personalExportTs = (model: Model, adapter: NimbusEventSourcingDbAdapter): string => {
    const uploads = hasUploads(model);
    const signIn = hasSignIn(model);
    const sealed = needsSecretsKey(model) && ownJobs(model);
    const source = adapter.source === '' ? 'https://esdm-extensions.io/' + model.domain : adapter.source;
    return [
        '// The personal data export of the model (0019): its door, its job door and the stores it reads; generated.',
        '',
        "import { AUDIT } from './auditModel.ts';",
        "import { append } from './eventstore/store.ts';",
        "import { type PersonalExportModel, registerPersonalExport } from './shared/personalExport.ts';",
        "import * as feel from './shared/feel.ts';",
        ...(uploads ? ["import { fileBytes, personalFiles } from './shared/files.ts';"] : []),
        ...(signIn ? ["import { signInSql } from './shared/signInStore.ts';"] : []),
        ...(sealed
            ? [
                "import { useJobKeys } from './eventstore/jobs.ts';",
                "import { keyOf, ring } from './eventstore/secrets.ts';",
            ]
            : []),
        '',
        ...(sealed
            ? [
                '// R17-113: the files and requests of the jobs are sealed under the AEAD subkey of the ring.',
                'useJobKeys({',
                '    current: async () => {',
                '        const { current } = await ring();',
                '        return { id: current.id, key: current.aead };',
                '    },',
                '    keyOf: async (id) => (await keyOf(id))?.aead ?? null,',
                '});',
                '',
            ]
            : []),
        'export const PERSONAL_EXPORT: PersonalExportModel = {',
        `    domain: ${q(model.domain)},`,
        `    source: ${q(source)},`,
        '    door: {',
        "        name: 'personal-data',",
        "        path: 'personal-data',",
        `        actors: [${personalExportActors(model)!.map(q).join(', ')}],`,
        '        refusesActingAs: true,',
        `        needsConfirmed: ${signIn},`,
        '    },',
        `    rule: ${ruleTs(model)},`,
        '    audit: AUDIT,',
        `    personal: ${needsPersonalStore(model)},`,
        '    append,',
        `    files: ${uploads ? '{ list: personalFiles, bytes: fileBytes }' : 'null'},`,
        ...(signIn
            ? [
                '    account: async (subject) => {',
                '        const sql = await signInSql();',
                '        const [row] = await sql`SELECT name, tenant, actors, created_at, confirmed_at',
                '            FROM sign_in_accounts WHERE account = ${subject}`;',
                '        return row === undefined ? null : {',
                '            name: String(row.name),',
                '            tenant: row.tenant == null ? null : String(row.tenant),',
                '            actors: Array.isArray(row.actors) ? row.actors.map(String) : [],',
                '            createdAt: new Date(row.created_at).toISOString(),',
                '            confirmedAt: row.confirmed_at == null ? null : new Date(row.confirmed_at).toISOString(),',
                '        };',
                '    },',
            ]
            : ['    account: null,']),
        '    notifications: null,',
        '};',
        '',
        'registerPersonalExport(PERSONAL_EXPORT);',
        '',
    ].join('\n');
};

const ERROR = { $ref: '#/components/schemas/Error' };
const answer = (description: string) => ({ description, content: { 'application/json': { schema: ERROR } } });

/** R17-129: the two paths with JSON and ZIP, 202, 406, 429, and the component `PersonalDataExport`. */
const openapi = (_model: Model, doc: OpenapiParts): void => {
    const list = { type: 'array', items: { type: 'object' } };
    doc.schemas['PersonalDataExport'] = {
        type: 'object',
        required: [
            'subject',
            'exportedAt',
            'forgotten',
            'values',
            'secrets',
            'customFields',
            'files',
            'account',
            'notifications',
            'events',
            'exports',
        ],
        properties: {
            subject: { type: 'string' },
            exportedAt: { type: 'string', format: 'date-time' },
            forgotten: { type: 'boolean' },
            forgottenAt: { type: 'string', format: 'date-time' },
            values: list,
            secrets: list,
            customFields: list,
            files: list,
            account: { type: ['object', 'null'] },
            notifications: { type: ['object', 'null'] },
            events: list,
            exports: list,
            complete: { type: 'boolean', enum: [true] },
        },
    };
    doc.schemas['ExportJob'] ??= {
        type: 'object',
        required: ['job', 'door', 'format', 'status', 'total', 'createdAt'],
        properties: {
            job: { type: 'string', pattern: '^job_[0-9A-HJKMNP-TV-Z]{26}$' },
            door: { type: 'string' },
            format: { type: 'string' },
            status: { type: 'string', enum: ['queued', 'running', 'ready', 'failed', 'expired'] },
            total: { type: 'integer' },
            createdAt: { type: 'string', format: 'date-time' },
        },
    };
    const operation = (id: string, parameters: unknown[]) => ({
        get: {
            operationId: id,
            tags: [PRIVACY_CONTEXT],
            security: [{ bearerAuth: [] }],
            parameters: [
                ...parameters,
                { name: 'Accept', in: 'header', required: false, schema: { type: 'string' } },
                { name: 'Prefer', in: 'header', required: false, schema: { type: 'string' } },
            ],
            responses: {
                '200': {
                    description: 'everything the app holds about the data subject',
                    content: {
                        'application/json': { schema: { $ref: '#/components/schemas/PersonalDataExport' } },
                        'application/zip': { schema: { type: 'string', format: 'binary' } },
                    },
                },
                '202': {
                    description: 'the export runs in the background',
                    content: { 'application/json': { schema: { $ref: '#/components/schemas/ExportJob' } } },
                },
                '401': answer('no token, or a token that fails a check (0004)'),
                '403': answer('the caller may not export this subject, or acts as another user (0004)'),
                '406': answer('an Accept other than application/json or application/zip'),
                '429': answer('too many exports of this subject by this caller, or too many open exports'),
                '503': answer('a store is not available, or the app is starting (1002)'),
            },
        },
    });
    doc.paths['/personal-data/me'] = operation('personal-data-me', []);
    doc.paths['/personal-data/{subject}'] = operation('personal-data', [
        { name: 'subject', in: 'path', required: true, schema: { type: 'string' } },
    ]);
};

const README = `## Personal data export

- \`GET /personal-data/<subject>\` and \`GET /personal-data/me\` answer one JSON document of everything the app holds
  about one data subject: every personal value with its history and source, secrets as "exists" only, custom fields,
  files, the sign-in account, and every event that names the person, with other people's values masked. \`Accept:
  application/zip\` adds the files. The caller passes the actors of \`personal-export\` and its rule; acting as another
  user is refused. Three exports per hour per subject and caller.
- Large exports, and any with \`Prefer: respond-async\`, run as a job (\`/exports/<job>\`). Each export appends
  \`personal-data-exported\` (ids, format, counts, hash) to the context \`privacy\`; \`forget\` keeps those events.`;

const merged = (a: PartLines | undefined, b: PartLines | undefined): PartLines => ({
    imports: [...a?.imports ?? [], ...b?.imports ?? []],
    lines: [...a?.lines ?? [], ...b?.lines ?? []],
});

export const personalExportPart: Part05 = {
    release: '0.6',
    // The export runs as a job of M44 (R17-108), so the app uses that module too.
    moduleNames: ['personalExport', 'jobs'],
    used: usesPersonalExport,
    needsPostgres: usesPersonalExport,
    runtime: (model) => [
        ['personalExport.ts', RUNTIME_PATH],
        ['personalRules.ts', RULES_PATH],
        ['zip.ts', ZIP_PATH],
        ['jobs.ts', JOBS_PATH],
        ...(ownAudit(model) ? auditPart.runtime!(model) : []),
        ...(needsPersonalStore(model) ? [] : [['pgDb.ts', 'src/eventstore/db.ts'] as [string, string]]),
    ],
    files: (model, adapter) => [
        [PERSONAL_EXPORT_PATH, personalExportTs(model, adapter)],
        ...(ownAudit(model) ? auditPart.files!(model, adapter) : []),
    ],
    routes: (model) => ({
        imports: [
            "import { PERSONAL_EXPORT } from './personalExport.ts';",
            "import { personalExportRoutes } from './shared/personalExport.ts';",
            ...(ownJobs(model) ? ["import { jobRoutes } from './eventstore/jobs.ts';"] : []),
        ],
        beforeReady: [],
        afterReady: [
            'personalExportRoutes(app, PERSONAL_EXPORT);',
            ...(ownJobs(model) ? ['jobRoutes(app);'] : []),
        ],
    }),
    bootLines: (model) =>
        merged(
            ownAudit(model) ? auditPart.bootLines!(model) : undefined,
            {
                imports: [
                    "import './personalExport.ts';",
                    ...(ownJobs(model) ? ["import { prepareJobs } from './eventstore/jobs.ts';"] : []),
                ],
                lines: ownJobs(model)
                    ? [
                        '// R17-113: the jobs of the personal export in PostgreSQL before the door makes one (exit 78).',
                        "await atBoot('export jobs', prepareJobs);",
                    ]
                    : [],
            },
        ),
    workerLoops: (model) =>
        ownJobs(model)
            ? { imports: ["import { startJobs } from './eventstore/jobs.ts';"], starts: ['startJobs()'] }
            : { imports: [], starts: [] },
    forgetLines: (model) =>
        ownJobs(model)
            ? {
                imports: ["import { forgetJobs } from './jobs.ts';"],
                lines: [
                    '    // R17-113: the jobs of the forgotten subject go, row and file.',
                    '    await forgetJobs(subject);',
                ],
            }
            : { imports: [], lines: [] },
    subscriptions: (model, adapter) => (ownAudit(model) ? auditPart.subscriptions!(model, adapter) : []),
    opsVerbs: (model) => (ownAudit(model) ? auditPart.opsVerbs!(model) : []),
    systemDoors: (model) => ['personal-data', ...(ownJobs(model) ? ['exports'] : [])],
    moduleFiles: () => ({
        personalExport: [RUNTIME_PATH, RULES_PATH, ZIP_PATH, PERSONAL_EXPORT_PATH],
        jobs: [JOBS_PATH],
    }),
    catalog: (model) => ({
        personalExport: {
            door: 'personal-data',
            paths: ['/personal-data/{subject}', '/personal-data/me'],
            actors: personalExportActors(model),
            access: personalExportRule(model),
            ownRule: personalExportRule(model) === OWN_SUBJECT_RULE,
            formats: ['json', 'zip'],
            record: { context: PRIVACY_CONTEXT, aggregate: PRIVACY_AGGREGATE, event: 'personal-data-exported' },
        },
    }),
    openapi,
    finish: (model, files) => (ownJobs(model) ? exportsPart.finish!(model, files) : []),
    readme: () => README,
};
