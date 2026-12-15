// Model versioning (0018, R17-90 to R17-107): the generated tables `src/versions.ts` (upcast steps, `was` names, API
// versions and the older client contracts), the door mappings `src/versionDoors.ts`, `ops versions`, the console
// fields of R17-98, `openapi.v<n>.json` and the lock file of R17-104 in the model folder.

import type { Command, Model, Query } from '../../../model/types.ts';
import { camel, studly } from '../../../support/str.ts';
import { doorShapes, eventShapes } from '../../../lint/v06/versions.ts';
import {
    type ApiVersions,
    parseStepExpression,
    type Shape,
    type Step,
    usesVersions,
    type VersionsPlan,
    versionsPlan,
} from '../../../lint/v06/versionsPlan.ts';
import { VERSIONS_LOCK_FILE } from '../../../lint/v06Placement.ts';
import { compileFeel } from '../feelTs.ts';
import { OPENAPI_PATH, OPENAPI_TS_PATH, openapiTs } from '../openapiEmitter.ts';
import type { DoorMapping, OpsVerb, Part05 } from '../parts.ts';
import { q } from '../quote.ts';

export const VERSIONS_PATH = 'src/versions.ts';
export const VERSION_DOORS_PATH = 'src/versionDoors.ts';
const MAP_PATH = 'src/shared/versionMap.ts';

// ---- src/versions.ts ---------------------------------------------------------------------------------------

const CONVERT: Record<string, string> = { string: 'asText', number: 'asNumber' };

/** A step expression as TypeScript over its one root (`data`, or `row` for `back`). */
const compiled = (source: string, root: 'data' | 'row'): string => {
    const { convert, node } = parseStepExpression(source);
    const body = compileFeel(node, (name) => name === root ? root : undefined);
    const param = new RegExp(`\\b${root}\\b`).test(body) ? root : '_' + root;
    return `(${param}) => ${convert === null ? body : `${CONVERT[convert]}(${body})`}`;
};

const stepTs = (step: Step): string | null => {
    switch (step.op) {
        case 'rename':
            return `{ op: 'rename', from: ${q(step.from)}, to: ${q(step.to)} }`;
        case 'add':
            return `{ op: 'add', field: ${q(step.field)}, value: ${compiled(step.value, 'data')} }`;
        case 'remove':
            return `{ op: 'remove', field: ${q(step.field)}${
                step.back === null ? '' : `, back: ${compiled(step.back, 'row')}`
            } }`;
        case 'convert':
            return `{ op: 'convert', field: ${q(step.field)}, type: ${q(step.type)}, value: ${
                compiled(step.value, 'data')
            }${step.back === null ? '' : `, back: ${compiled(step.back, 'row')}`} }`;
        case 'was':
            return null;
    }
};

const stepsTs = (steps: Map<number, Step[]>, indent: string): string[] => {
    const out: string[] = [];
    for (const [version, list] of [...steps].sort(([a], [b]) => a - b)) {
        const items = list.map(stepTs).filter((s): s is string => s !== null);
        out.push(`${indent}${version}: [`, ...items.map((s) => `${indent}    ${s},`), `${indent}],`);
    }
    return out;
};

/** The emitted `src/versions.ts`: every table of the model's `versions` documents. */
export const versionsTs = (model: Model, openapi: Record<number, string> = {}): string =>
    versionsTableTs(versionsPlan(model), openapi);

/** `src/versions.ts` of a plan's events and API. */
export const versionsTableTs = (
    plan: Pick<VersionsPlan, 'events' | 'api'>,
    openapi: Record<number, string> = {},
): string => {
    const lines: string[] = ['export const VERSIONS: Versions = {', '    events: {'];
    for (const event of plan.events) {
        const prefix = event.type.slice(0, event.type.lastIndexOf('.') + 1);
        lines.push(
            `        ${q(event.type)}: {`,
            `            name: ${q(event.event)},`,
            `            current: ${event.current},`,
            `            was: [${event.was.map((was) => q(prefix + was)).join(', ')}],`,
            '            steps: {',
            ...stepsTs(event.steps, '                '),
            '            },',
            '        },',
        );
    }
    lines.push('    },');
    const api = plan.api;
    if (api === null) lines.push('    api: null,');
    else {
        lines.push('    api: {', `        current: ${api.current},`, '        versions: {');
        for (const [version, dates] of [...api.versions].sort(([a], [b]) => a - b)) {
            const date = (d: string | null) => d === null ? 'null' : q(d);
            lines.push(
                `            ${version}: { deprecated: ${date(dates.deprecated)}, sunset: ${date(dates.sunset)} },`,
            );
        }
        lines.push('        },', '        doors: {');
        for (const [door, steps] of api.doors) {
            lines.push(`            ${q(door)}: {`, ...stepsTs(steps, '                '), '            },');
        }
        lines.push('        },', '        openapi: {');
        for (const [version, text] of Object.entries(openapi)) {
            lines.push(`            ${version}: ${JSON.stringify(text)},`);
        }
        lines.push('        },', '    },');
    }
    lines.push('};');
    const body = lines.join('\n');
    const helpers = ['asNumber', 'asText'].filter((name) => body.includes(name + '('));
    return [
        '// The versions of the model (0018): the steps of every event and of the API, generated from its `versions`',
        '// documents. Every reader of the event store upcasts through them; nothing stored is ever rewritten.',
        '',
        ...(body.includes('feel.') ? ["import * as feel from './shared/feel.ts';"] : []),
        `import { ${[...helpers, 'type Versions'].join(', ')} } from './shared/upcast.ts';`,
        '',
        body,
        '',
    ].join('\n');
};

// ---- src/versionDoors.ts -----------------------------------------------------------------------------------

/** The doors whose requests or answers the API's steps map: those with at least one step. */
const mappedDoors = (api: ApiVersions | null): Set<string> =>
    new Set(
        [...(api?.doors ?? new Map())].filter(([, steps]) => [...steps.values()].some((s) => s.length > 0)).map(([d]) =>
            d
        ),
    );

const requestName = (door: string): string => camel(door) + 'Request';
const answerName = (door: string): string => camel(door) + 'Answer';

/** The emitted `src/versionDoors.ts`: one mapping per door with steps, as the door modules import it. */
const versionDoorsTs = (model: Model): string => {
    const doors = mappedDoors(versionsPlan(model).api);
    const lines: string[] = [
        '// The door mappings of the API versions (0018 section 7): an older request up to the current door, the',
        '// answer back to the shape the client asked for.',
        '',
        "import type { Context } from 'hono';",
        "import { mapAnswer, mapRequest } from './shared/versionMap.ts';",
        '',
    ];
    for (const door of model.doors()) {
        if (door.kind === 'command' && doors.has(door.command.name)) {
            lines.push(
                `export const ${requestName(door.command.name)} = <T>(c: Context, body: T): T =>`,
                `    mapRequest(c, ${q(door.command.name)}, body as Record<string, unknown>, [${
                    [...door.command.data].filter((f) => f.required).map((f) => q(f.name)).join(', ')
                }]) as T;`,
            );
        } else if (door.kind === 'query' && doors.has(door.query.name)) {
            lines.push(
                `export const ${answerName(door.query.name)} = <T>(c: Context, answer: T): T =>`,
                `    mapAnswer(c, ${q(door.query.name)}, answer) as T;`,
            );
        }
    }
    return lines.join('\n') + '\n';
};

// ---- openapi (R17-103) -------------------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
type Json = any;

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];
const UNVERSIONED = /^\/(openapi\.json|health|_dev\/|\.well-known\/)/;

const RETIRED = {
    description: 'the API version is retired (0018)',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
};

const HEADER = {
    name: 'Api-Version',
    in: 'header',
    required: false,
    schema: { type: 'integer', minimum: 1 },
    description: 'the API version the client speaks (0018); without it the current one',
};

/** Every door of a document takes the header and may answer 410; `deprecated` marks an older version's operations. */
const versioned = (doc: Json, version: number, deprecated: boolean): Json => {
    const out = structuredClone(doc);
    out.info = { ...out.info, 'x-api-version': version };
    for (const [path, item] of Object.entries<Json>(out.paths ?? {})) {
        if (UNVERSIONED.test(path)) continue;
        for (const method of METHODS) {
            const operation = item[method];
            if (operation === undefined) continue;
            operation.parameters = [...(operation.parameters ?? []), HEADER];
            operation.responses = { ...operation.responses, '410': RETIRED };
            if (deprecated) operation.deprecated = true;
        }
    }
    return out;
};

/** Steps undone on a JSON Schema of an object: the shape one version earlier (a hidden type becomes any). */
const undoSchema = (schema: Json, steps: readonly Step[]): Json => {
    if (schema === undefined || schema === null || typeof schema.properties !== 'object') return schema;
    const out = structuredClone(schema);
    const required = new Set<string>(out.required ?? []);
    for (const step of [...steps].reverse()) {
        if (step.op === 'rename') {
            if (out.properties[step.to] === undefined) continue;
            out.properties[step.from] = out.properties[step.to];
            delete out.properties[step.to];
            if (required.delete(step.to)) required.add(step.from);
        } else if (step.op === 'add') {
            delete out.properties[step.field];
            required.delete(step.field);
        } else if (step.op === 'remove' || step.op === 'convert') {
            const kept = out.properties[step.field]?.['x-data-class'];
            out.properties[step.field] = kept === undefined ? {} : { 'x-data-class': kept };
        }
    }
    if (out.required !== undefined || required.size > 0) out.required = [...required];
    return out;
};

/** The client contract of an older served version: the current one with each door's steps undone down to it. */
const olderDocument = (doc: Json, model: Model, api: ApiVersions, version: number): Json => {
    const out = versioned(doc, version, true);
    const schemas = out.components?.schemas ?? {};
    for (const [door, steps] of api.doors) {
        const later = [...steps].filter(([v]) => v > version).sort(([a], [b]) => b - a);
        const command = model.doors().find((d) => d.kind === 'command' && d.command.name === door);
        for (const [, list] of later) {
            if (command !== undefined) {
                const name = studly(door) + 'Command';
                schemas[name] = undoSchema(schemas[name], list);
            } else {
                const name = studly(door) + 'Response';
                const answer = schemas[name];
                if (answer?.properties?.items?.items !== undefined) {
                    answer.properties.items.items = undoSchema(answer.properties.items.items, list);
                } else if (answer !== undefined) schemas[name] = undoSchema(answer, list);
            }
        }
    }
    return out;
};

const servedOlder = (api: ApiVersions): number[] => {
    const today = new Date().toISOString().slice(0, 10);
    return [...api.versions].filter(([, d]) => d.sunset === null || d.sunset > today).map(([v]) => v).sort((a, b) =>
        a - b
    );
};

// ---- the lock file (R17-104) -------------------------------------------------------------------------------

type Lock = { format: number; events: Record<string, Record<string, Shape>>; api: Record<string, Json> };

const sortedKeys = (value: Json): Json =>
    Array.isArray(value)
        ? value.map(sortedKeys)
        : value !== null && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys(value[key])]))
        : value;

/** The lock with the shapes of the model's current versions added; a locked shape is never changed. */
export const nextLock = (model: Model): Lock => {
    const plan = versionsPlan(model);
    const raw = model.v06.versionsLock as Json;
    const lock: Lock = {
        format: 1,
        events: structuredClone(raw?.events ?? {}),
        api: structuredClone(raw?.api ?? {}),
    };
    for (const [name, shape] of eventShapes(model)) {
        const version = String(plan.events.find((e) => e.event === name)?.current ?? 1);
        lock.events[name] ??= {};
        lock.events[name][version] ??= shape;
    }
    const version = String(plan.api?.current ?? 1);
    lock.api[version] ??= {};
    for (const [door, shapes] of doorShapes(model)) lock.api[version][door] ??= shapes;
    return sortedKeys(lock);
};

// ---- the part ----------------------------------------------------------------------------------------------

const VERBS = "import { opsVersions } from './shared/versionMap.ts';";

const mapping = (model: Model, name: string, as: string): DoorMapping | null =>
    mappedDoors(versionsPlan(model).api).has(name) ? { from: VERSION_DOORS_PATH, name: as } : null;

export const versionsPart: Part05 = {
    release: '0.6',
    moduleNames: ['versions'],
    used: usesVersions,
    runtime: (): [string, string][] => [['versionMap.ts', MAP_PATH]],
    files: (model: Model): [string, string][] => [
        [VERSIONS_PATH, versionsTs(model)],
        ...(mappedDoors(versionsPlan(model).api).size > 0
            ? [[VERSION_DOORS_PATH, versionDoorsTs(model)]] as [
                string,
                string,
            ][]
            : []),
    ],
    requestMapping: (model: Model, command: Command) => mapping(model, command.name, requestName(command.name)),
    rowMapping: (model: Model, query: Query) => mapping(model, query.name, answerName(query.name)),
    opsVerbs: (): OpsVerb[] => [{ name: 'versions', usage: 'versions', imports: [VERBS], run: 'opsVersions' }],
    devEventFields: () => ({
        imports: ["import { devEventShape } from '../shared/versionMap.ts';"],
        map: 'devEventShape',
    }),
    catalog: (model: Model) => {
        const plan = versionsPlan(model);
        return {
            versions: {
                events: Object.fromEntries(plan.events.map((e) => [e.event, { current: e.current, was: e.was }])),
                api: plan.api === null ? null : {
                    current: plan.api.current,
                    versions: Object.fromEntries(plan.api.versions),
                    served: [...servedOlder(plan.api), plan.api.current],
                },
            },
        };
    },
    moduleFiles: (): Record<string, string[]> => ({
        versions: [
            VERSIONS_PATH,
            VERSION_DOORS_PATH,
            'src/shared/upcast.ts',
            'src/shared/apiVersion.ts',
            MAP_PATH,
            'openapi.json',
        ],
    }),
    finish: (model: Model, files: ReadonlyMap<string, string>): [string, string][] => {
        const api = versionsPlan(model).api;
        const current = files.get(OPENAPI_PATH);
        if (api === null || current === undefined) return [];
        const doc = JSON.parse(current);
        const contract = JSON.stringify(versioned(doc, api.current, false), null, 2) + '\n';
        const older: Record<number, string> = {};
        const out: [string, string][] = [[OPENAPI_PATH, contract], [OPENAPI_TS_PATH, openapiTs(contract)]];
        for (const version of servedOlder(api)) {
            older[version] = JSON.stringify(olderDocument(doc, model, api, version), null, 2) + '\n';
            out.push([`openapi.v${version}.json`, older[version]]);
        }
        out.push([VERSIONS_PATH, versionsTs(model, older)]);
        const http = files.get('src/http.ts');
        if (http !== undefined) out.push(['src/http.ts', withVersionedContract(http)]);
        return out;
    },
    ownFiles: (model: Model): Promise<[string, string][]> => {
        const dir = model.v06.modelDir;
        if (dir === null) return Promise.resolve([]);
        const next = JSON.stringify(nextLock(model), null, 2) + '\n';
        const before = model.v06.versionsLock === null ? null : JSON.stringify(sortedKeys(model.v06.versionsLock));
        return Promise.resolve(
            before === JSON.stringify(JSON.parse(next)) ? [] : [[`${dir}/${VERSIONS_LOCK_FILE}`, next]],
        );
    },
};

/** R17-103: `/openapi.json?version=<n>` answers the contract of a served older version. */
const withVersionedContract = (http: string): string =>
    http
        .replace(
            "import { apiVersionHeaders, apiVersionStep } from './shared/apiVersion.ts';",
            "import { apiVersionHeaders, apiVersionStep, openapiOf } from './shared/apiVersion.ts';",
        )
        .replace('c.body(OPENAPI, 200,', 'c.body(openapiOf(c, OPENAPI), 200,');
