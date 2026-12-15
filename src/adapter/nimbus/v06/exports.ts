// Background jobs, cells and the export door (0008 export amendment, R17-108 to R17-117, R17-119, R17-120, R17-131):
// the door of each exportable query, the job routes, the runner of the worker, the table `export_jobs` and the file
// store folder of the jobs. Used by a model with at least one query marked `esdm-extensions.io/export`.

import {
    EXPORT_MAX_ROWS,
    exportedQueries,
    exportFormats,
    exportMax,
    joinsPersonal,
    readPdfTemplate,
} from '../../../lint/v06/exports.ts';
import { ANNOTATION } from '../../../model/marks.ts';
import type { Field, Model } from '../../../model/types.ts';
import { camel } from '../../../support/str.ts';
import { hasUploads } from '../doorEmitter.ts';
import type { NimbusEventSourcingDbAdapter } from '../nimbusAdapter.ts';
import type { OpenapiParts, Part05 } from '../parts.ts';
import { exported } from '../queryEmitter.ts';
import { q } from '../quote.ts';
import { searchConfig } from '../../../model/queryPlan.ts';
import { needsPersonalStore, needsSecretsKey } from '../storeEmitter.ts';

export const EXPORTS_PATH = 'src/exports.ts';
const JOBS_PATH = 'src/eventstore/jobs.ts';
const DOOR_PATH = 'src/shared/exportDoor.ts';

/** The exportable list queries the generator builds a door for: planned, not a search, with a read model. */
const doors = (model: Model) =>
    exportedQueries(model).filter(({ query, readModel }) =>
        exported(query) && query.isList && readModel !== null && searchConfig(readModel) === null
    );

/** Whether the model has an export door (R17-114). */
export const usesExports = (model: Model): boolean => doors(model).length > 0;

/** A column's name in a file: `esdm-extensions.io/column`, else the field path (R17-116). */
const columnName = (field: Field): string => {
    const annotations = (field.schema.metadata as { annotations?: Record<string, unknown> } | undefined)?.annotations;
    const named = annotations?.[ANNOTATION.column];
    return typeof named === 'string' && named.trim() !== '' ? named.trim() : field.name;
};

const json = (value: unknown): string => JSON.stringify(value);

/** The generated `src/exports.ts`: one spec per export door, the key ring of the files, the job doors. */
export const exportsTs = (model: Model, adapter: NimbusEventSourcingDbAdapter): string => {
    const sealed = needsSecretsKey(model);
    const imports: string[] = [];
    const specs: string[] = [];
    for (const { context, query, readModel } of doors(model)) {
        const fn = camel(query.name) + 'Export';
        const rel = adapter.queryImportFromHttp(context, readModel!, query).replace(/^\.\//, '');
        imports.push(`import { ${fn} } from './read/${context.name}/${rel}';`);
        const template = query.annotations[ANNOTATION.exportPdf] === undefined ? null : readPdfTemplate(model, query);
        const pdf = template !== null && 'template' in template ? template.template : null;
        const door = query.door;
        specs.push(
            [
                '    {',
                `        query: ${q(query.name)},`,
                `        door: { name: ${q(query.name + '/export')}, path: ${
                    q(context.name + '/' + query.name)
                }, actors: ${
                    door.actors === null ? 'null' : json(door.actors)
                }, refusesActingAs: ${door.refusesActingAs}, needsConfirmed: ${door.needsConfirmed} },`,
                `        formats: ${json(exportFormats(query))},`,
                `        max: ${exportMax(query) ?? EXPORT_MAX_ROWS},`,
                `        columns: ${
                    json(
                        readModel!.columns.fields.map((field) => ({
                            name: columnName(field),
                            field: camel(field.name),
                        })),
                    )
                },`,
                `        pdf: ${pdf === null ? 'null' : json(pdf)},`,
                `        source: ${fn},`,
                '    },',
            ].join('\n'),
        );
    }
    return [
        '// The exports of the model (0008 export amendment): one door per exportable query and its background jobs;',
        '// generated.',
        '',
        "import { type ExportSpec, registerExportJobs } from './shared/exportDoor.ts';",
        ...(sealed ? ["import { useJobKeys } from './eventstore/jobs.ts';"] : []),
        ...(sealed ? ["import { keyOf, ring } from './eventstore/secrets.ts';"] : []),
        ...imports,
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
        'export const EXPORTS: ExportSpec[] = [',
        ...specs,
        '];',
        '',
        'registerExportJobs(EXPORTS);',
        '',
    ].join('\n');
};

const ERROR = { $ref: '#/components/schemas/Error' };
const answer = (description: string) => ({ description, content: { 'application/json': { schema: ERROR } } });

/** R17-120: the operation `<query>-export`, the two job paths and the component `ExportJob`. */
const openapi = (model: Model, doc: OpenapiParts): void => {
    doc.schemas['ExportJob'] = {
        type: 'object',
        required: ['job', 'door', 'format', 'status', 'total', 'createdAt'],
        properties: {
            job: { type: 'string', pattern: '^job_[0-9A-HJKMNP-TV-Z]{26}$' },
            door: { type: 'string' },
            format: { type: 'string', enum: ['csv', 'json', 'pdf'] },
            status: { type: 'string', enum: ['queued', 'running', 'ready', 'failed', 'expired'] },
            total: { type: 'integer' },
            createdAt: { type: 'string', format: 'date-time' },
            startedAt: { type: ['string', 'null'], format: 'date-time' },
            finishedAt: { type: ['string', 'null'], format: 'date-time' },
            expiresAt: { type: ['string', 'null'], format: 'date-time' },
            size: { type: ['integer', 'null'] },
            sha256: { type: ['string', 'null'] },
            file: { type: 'string' },
        },
    };
    const files = {
        'text/csv': { schema: { type: 'string' } },
        'application/json': {
            schema: {
                type: 'object',
                required: ['total', 'items', 'snapshot'],
                properties: {
                    total: { type: 'integer' },
                    items: { type: 'array', items: { type: 'object' } },
                    snapshot: { type: 'boolean' },
                    complete: { type: 'boolean' },
                },
            },
        },
        'application/pdf': { schema: { type: 'string', format: 'binary' } },
    };
    const job = {
        description: 'the export runs in the background',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ExportJob' } } },
    };
    const refusals = {
        '400': answer('invalid input, or more rows than the export allows (1003)'),
        '401': answer('no token, or a token that fails a check (0004)'),
        '403': answer('the caller may not pass this door (0004)'),
        '410': answer('the file of the job has expired'),
        '429': answer('too many requests, or too many open exports of the caller'),
        '503': answer('a store is not available, or the app is starting (1002)'),
    };
    for (const { context, query } of doors(model)) {
        const own = doc.paths[`/${context.name}/${query.name}`]?.get;
        const params = ((own?.parameters ?? []) as { name: string }[])
            .filter((p) => p.name !== 'page' && p.name !== 'pageSize');
        const formats = exportFormats(query);
        doc.paths[`/${context.name}/${query.name}/export`] = {
            get: {
                operationId: `${query.name}-export`,
                tags: [context.name],
                ...(own?.security === undefined ? {} : { security: own.security }),
                parameters: [
                    { name: 'format', in: 'query', required: true, schema: { type: 'string', enum: formats } },
                    ...params,
                    { name: 'columns', in: 'query', required: false, schema: { type: 'string' } },
                    { name: 'delimiter', in: 'query', required: false, schema: { type: 'string', enum: [',', ';'] } },
                    { name: 'bom', in: 'query', required: false, schema: { type: 'boolean' } },
                    { name: 'locale', in: 'query', required: false, schema: { type: 'string' } },
                    { name: 'Prefer', in: 'header', required: false, schema: { type: 'string' } },
                ],
                responses: {
                    '200': {
                        description: 'every row of the query as one file',
                        content: Object.fromEntries(
                            Object.entries(files).filter(([type]) =>
                                formats.some((f) => type.endsWith(f === 'json' ? 'json' : f))
                            ),
                        ),
                    },
                    '202': job,
                    ...refusals,
                },
            },
        };
    }
    const security = [{ bearerAuth: [] }];
    const jobParam = { name: 'job', in: 'path', required: true, schema: { type: 'string' } };
    doc.paths['/exports/{job}'] = {
        get: {
            operationId: 'export-job',
            tags: ['exports'],
            security,
            parameters: [jobParam],
            responses: {
                '200': { description: 'the state of the job', content: job.content },
                '401': refusals['401'],
                '403': refusals['403'],
                '429': refusals['429'],
            },
        },
    };
    doc.paths['/exports/{job}/file'] = {
        get: {
            operationId: 'export-job-file',
            tags: ['exports'],
            security,
            parameters: [jobParam],
            responses: {
                '200': { description: 'the file of the job', content: files },
                '401': refusals['401'],
                '403': refusals['403'],
                '409': answer('the job is not ready'),
                '410': refusals['410'],
                '429': refusals['429'],
            },
        },
    };
};

/** Docker and compose of an app without uploads: the file store folder the api reads and the worker writes. */
const withFileStore = (model: Model, files: ReadonlyMap<string, string>): [string, string][] => {
    if (hasUploads(model)) return [];
    const out: [string, string][] = [];
    const docker = files.get('Dockerfile');
    if (docker !== undefined) {
        out.push([
            'Dockerfile',
            docker.replaceAll('--allow-write=', '--allow-write=/app/files,').replace(
                '\nUSER deno\n',
                '\n# The file store of the export jobs (R17-113): a new volume takes the owner of this folder.\n' +
                    'RUN mkdir -p /app/files && chown deno:deno /app/files\n\nUSER deno\n',
            ),
        ]);
    }
    const compose = files.get('compose.yaml');
    if (compose !== undefined) {
        const volume = '    volumes:\n      - files-data:/app/files\n';
        out.push([
            'compose.yaml',
            compose
                .replace('    ports:\n      - "127.0.0.1:8080:3100"\n', (ports) => ports + volume)
                .replace(/(\n {2}worker:\n[\s\S]*?start_interval: 1s\n)/, (worker) => worker + volume)
                .replace('\n  readstore-data:\n', '\n  readstore-data:\n  files-data:\n'),
        ]);
    }
    return out;
};

const README = `## Exports

- \`GET /<context>/<query>/export?format=csv|json|pdf\` answers every row of an exportable query in its order, with
  the same parameters, row rule and joined personal values; \`page\` and \`pageSize\` are refused. CSV takes
  \`columns\`, \`delimiter\` (\`,\` or \`;\`) and \`bom\`; a text cell that starts with \`=\`, \`+\`, \`-\`, \`@\`, a tab or a
  carriage return gets a leading \`'\`. JSON is \`{"total", "items", "snapshot", "complete"}\`; without \`"complete": true\`
  the stream was cut after five minutes. Above \`export-max\` the answer is 400 EXPORT_TOO_LARGE.
- With \`Prefer: respond-async\`, or above 10 000 rows (500 for a PDF), the export runs in the worker: 202 with
  \`Location: /exports/<job>\`. \`GET /exports/<job>\` answers its state, \`GET /exports/<job>/file\` the file, only to
  the caller who asked for it. A file is kept 24 hours. The jobs live in the PostgreSQL table \`export_jobs\`, the files
  in the file store (\`UPLOAD_ENDPOINT\`, default \`files/\`), sealed with the key ring when the app has one.
- Every export writes one log line (door, caller subject, row count, format), never a value. An exported file is out
  of reach of \`forget\`.`;

export const exportsPart: Part05 = {
    release: '0.6',
    moduleNames: ['jobs', 'cells', 'exports'],
    used: usesExports,
    needsPostgres: usesExports,
    runtime: (model) => [
        ['cells.ts', 'src/shared/cells.ts'],
        ['exportDoor.ts', DOOR_PATH],
        ['exportPdf.ts', 'src/shared/exportPdf.ts'],
        ['jobs.ts', JOBS_PATH],
        ...(needsPersonalStore(model) ? [] : [['pgDb.ts', 'src/eventstore/db.ts'] as [string, string]]),
    ],
    files: (model, adapter) => [[EXPORTS_PATH, exportsTs(model, adapter)]],
    routes: () => ({
        imports: [
            "import { EXPORTS } from './exports.ts';",
            "import { exportRoutes } from './shared/exportDoor.ts';",
            "import { jobRoutes } from './eventstore/jobs.ts';",
        ],
        beforeReady: [],
        afterReady: ['exportRoutes(app, EXPORTS);', 'jobRoutes(app);'],
    }),
    bootLines: () => ({
        imports: ["import './exports.ts';", "import { prepareJobs } from './eventstore/jobs.ts';"],
        lines: [
            '// R17-113: the export jobs in PostgreSQL before a door makes one (exit 78 without it).',
            "await atBoot('export jobs', prepareJobs);",
        ],
    }),
    workerLoops: () => ({ imports: ["import { startJobs } from './eventstore/jobs.ts';"], starts: ['startJobs()'] }),
    forgetLines: () => ({
        imports: ["import { forgetJobs } from './jobs.ts';"],
        lines: [
            '    // R17-113: the jobs of the forgotten subject go, row and file.',
            '    await forgetJobs(subject);',
        ],
    }),
    systemDoors: (model) => ['exports', ...doors(model).map(({ query }) => `${query.name}/export`)],
    moduleFiles: () => ({
        jobs: [JOBS_PATH],
        cells: ['src/shared/cells.ts'],
        exports: [DOOR_PATH, 'src/shared/exportPdf.ts', EXPORTS_PATH],
    }),
    catalog: (model) => ({
        exports: doors(model).map(({ context, query, readModel }) => ({
            context: context.name,
            query: query.name,
            formats: exportFormats(query),
            max: exportMax(query) ?? EXPORT_MAX_ROWS,
            snapshot: false,
            personal: joinsPersonal(model, readModel!),
        })),
    }),
    openapi,
    finish: withFileStore,
    readme: () => README,
};
