// Bulk import (1004 amendment, R17-130, R17-132 to R17-138): the door `<command>/import` of each importable command
// (emitted beside the command's own door by doorEmitter.ts), the table `import_rows`, the store view of mode `all`,
// the client contract and the catalog. Used by a model with at least one command marked `esdm-extensions.io/import`.

import {
    columnOf,
    IMPORT_ATOMIC_MAX_ROWS,
    IMPORT_MAX_BYTES,
    IMPORT_MAX_ROWS,
    importedCommands,
    importFields,
    importKey,
    importModes,
} from '../../../lint/v06/imports.ts';
import type { Model } from '../../../model/types.ts';
import { studly } from '../../../support/str.ts';
import { IMPORT_DOOR_PATH } from '../doorEmitter.ts';
import type { OpenapiParts, Part05 } from '../parts.ts';
import { needsPersonalStore } from '../storeEmitter.ts';

const ROWS_PATH = 'src/eventstore/importRows.ts';
const STORE_PATH = 'src/eventstore/importStore.ts';
const DECIDE_PATH = 'src/write/decide.ts';
const BOUNDARY_STORE_PATH = 'src/write/boundaryStore.ts';
const BOUNDARY_IMPORT = "import { type Bound, check, type Instance, type Item, plan, refuse } from './boundaries.ts';";
const BOUNDARY_CHECK = 'check(instance, stored, events, allowed[instance.boundary])';

/** Whether the model has an import door (R17-130). */
export const usesImports = (model: Model): boolean => importedCommands(model).length > 0;

const ERROR = { $ref: '#/components/schemas/Error' };
const answer = (description: string) => ({ description, content: { 'application/json': { schema: ERROR } } });

/** R17-138: the operation `<command>-import` and the component `ImportReport`. */
const openapi = (model: Model, doc: OpenapiParts): void => {
    const result = {
        type: 'object',
        required: ['row', 'status'],
        properties: {
            row: { type: 'integer' },
            line: { type: ['integer', 'null'] },
            key: {},
            status: { type: 'string', enum: ['stored', 'refused', 'passed', 'failed', 'not-run'] },
            id: { type: ['string', 'null'] },
            repeated: { type: 'boolean' },
            error: ERROR,
        },
    };
    doc.schemas['ImportReport'] = {
        type: 'object',
        required: ['mode', 'rows', 'stored', 'refused', 'results'],
        properties: {
            mode: { type: 'string', enum: ['each', 'all'] },
            rows: { type: 'integer' },
            stored: { type: 'integer' },
            refused: { type: 'integer' },
            results: { type: 'array', items: result },
        },
    };
    for (const { context, command } of importedCommands(model)) {
        const own = doc.paths[`/${context.name}/${command.name}`]?.post;
        const schema = { $ref: '#/components/schemas/' + studly(command.name) + 'Command' };
        const modes = importModes(command);
        doc.paths[`/${context.name}/${command.name}/import`] = {
            post: {
                operationId: `${command.name}-import`,
                tags: [context.name],
                ...(own?.security === undefined ? {} : { security: own.security }),
                parameters: [
                    { name: 'mode', in: 'query', required: false, schema: { type: 'string', enum: modes } },
                    { name: 'delimiter', in: 'query', required: false, schema: { type: 'string', enum: [',', ';'] } },
                    { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } },
                ],
                requestBody: {
                    required: true,
                    content: {
                        'text/csv': { schema: { type: 'string' } },
                        'application/json': {
                            schema: {
                                oneOf: [
                                    { type: 'array', items: schema },
                                    {
                                        type: 'object',
                                        required: ['items'],
                                        properties: { items: { type: 'array', items: schema } },
                                    },
                                ],
                            },
                        },
                    },
                },
                responses: {
                    '200': {
                        description: 'a report per row',
                        content: { 'application/json': { schema: { $ref: '#/components/schemas/ImportReport' } } },
                    },
                    '400': answer('invalid input, a refused row in mode all (the report in details.report)'),
                    '401': answer('no token, or a token that fails a check (0004)'),
                    '403': answer('the caller may not pass this door (0004)'),
                    '409': answer('mode all lost its precondition every time'),
                    '413': answer('the file is above IMPORT_MAX_BYTES or has too many rows'),
                    '415': answer('the body is neither text/csv nor application/json'),
                    '429': answer('too many requests'),
                    '503': answer('a store failed (the report so far in details.report), or the app is starting'),
                },
            },
        };
    }
};

/** The write module reads and appends through the store view of the imports (R17-134). */
const throughImportStore = (_model: Model, files: ReadonlyMap<string, string>): [string, string][] => {
    const decide = files.get(DECIDE_PATH);
    if (decide === undefined) return [];
    const changed: [string, string][] = [[
        DECIDE_PATH,
        decide.replace("} from '../eventstore/store.ts';", "} from '../eventstore/importStore.ts';"),
    ]];
    const boundaries = files.get(BOUNDARY_STORE_PATH);
    if (boundaries !== undefined) changed.push([BOUNDARY_STORE_PATH, decidedInBoundaries(boundaries)]);
    return changed;
};

/** A boundary in mode `all` sees the rows decided before it in the same file as stored (R17-136). */
const decidedInBoundaries = (text: string): string => {
    if (!text.includes(BOUNDARY_IMPORT) || !text.includes(BOUNDARY_CHECK)) {
        throw new Error('the boundary store has changed: the import cannot add the decided rows to its check');
    }
    return text
        .replace(BOUNDARY_IMPORT, `${BOUNDARY_IMPORT}\nimport { decidedItems } from '../eventstore/importStore.ts';`)
        .replace(BOUNDARY_CHECK, 'check(instance, [...stored, ...decidedItems()], events, allowed[instance.boundary])');
};

const README = `## Imports

- \`POST /<context>/<command>/import\` takes a CSV file (\`text/csv\`, \`,\` or \`?delimiter=;\`, with or without a byte
  order mark) or JSON (\`application/json\`: a list of rows, or the export's \`{"items": [...]}\`) and runs every row
  through the checks and the handler of the command's own door. The header \`Idempotency-Key\` is required; the same
  file sent again with the same key stores no row twice (\`"repeated": true\`).
- \`?mode=each\` stores every row that passes; \`?mode=all\` stores all rows or none (400 IMPORT_REFUSED with the report).
  The answer is a report per row (\`stored\`, \`refused\` with the error of the single door), which never names a cell
  value. A file takes at most ${IMPORT_MAX_BYTES} bytes and ${IMPORT_MAX_ROWS} rows (${IMPORT_ATOMIC_MAX_ROWS} in mode \`all\`).
- The rows an import stored are noted in the PostgreSQL table \`import_rows\` (causation, event, record).`;

export const importsPart: Part05 = {
    release: '0.6',
    moduleNames: ['imports'],
    used: usesImports,
    needsPostgres: usesImports,
    runtime: (model) => [
        ['cells.ts', 'src/shared/cells.ts'],
        ['importDoor.ts', IMPORT_DOOR_PATH],
        ['importRows.ts', ROWS_PATH],
        ['importStore.ts', STORE_PATH],
        ...(needsPersonalStore(model) ? [] : [['pgDb.ts', 'src/eventstore/db.ts'] as [string, string]]),
    ],
    bootLines: () => ({
        imports: ["import { prepareImportRows } from './eventstore/importRows.ts';"],
        lines: [
            '// R17-135: the rows of the imports in PostgreSQL before a door stores one (exit 78 without it).',
            "await atBoot('import rows', prepareImportRows);",
        ],
    }),
    finish: throughImportStore,
    systemDoors: (model) => importedCommands(model).map(({ command }) => `${command.name}/import`),
    moduleFiles: () => ({ imports: [IMPORT_DOOR_PATH, ROWS_PATH, STORE_PATH], cells: ['src/shared/cells.ts'] }),
    catalog: (model) => ({
        imports: importedCommands(model).map(({ context, command }) => ({
            context: context.name,
            command: command.name,
            modes: importModes(command),
            key: importKey(command),
            columns: importFields(command).map(columnOf),
        })),
    }),
    openapi,
    readme: () => README,
};
