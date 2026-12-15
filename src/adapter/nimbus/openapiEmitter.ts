// The client contract of 1004: one OpenAPI 3.1 document per app, written at generate time and served as the same
// bytes at GET /openapi.json (R15-52). Every operation lists exactly the answers its door can give (R15-53).

import { createHash } from 'node:crypto';
import type { QueryPlan } from '../../model/queryPlan.ts';
import type { Command, Model, Query, ReadModel } from '../../model/types.ts';
import type { RoutePlan } from '../../model/wiring.ts';
import { camel, studly } from '../../support/str.ts';
import { GENERATOR_VERSION } from '../../version.ts';
import { hasAuth, hasSignIn, hasUploads } from './doorEmitter.ts';
import type { NimbusEventSourcingDbAdapter } from './nimbusAdapter.ts';
import { customFieldsColumn } from './readEmitter.ts';

export const OPENAPI_PATH = 'openapi.json';
export const OPENAPI_TS_PATH = 'src/openapi.ts';

type Json = Record<string, unknown>;

/** What each answer means; the codes of draft section A and of the family (1003, 1002). */
export const ANSWERS: Record<string, string> = {
    '200': 'the command is stored, or the query answers',
    '202': 'accepted; the work happens after the answer',
    '204': 'done, nothing to answer',
    '400': 'invalid input (1003)',
    '401': 'no token, or a token that fails a check (0004)',
    '403': 'the caller may not pass this door (0004)',
    '404': 'there is nothing at this path',
    '409': 'a guard, an invariant or a boundary refuses the command',
    '413': 'the body, or a file of an upload field, is above its limit',
    '415': 'a file of an upload field is of the wrong kind (0012)',
    '429': 'too many failed sign-ins; Retry-After says when to try again (0004 section 10)',
    '501': 'the door is switched off by a flag (0002)',
    '503': 'a store is not available, or the app is starting (1002)',
};

const sorted = (codes: Iterable<string>): string[] => [...new Set(codes)].sort();

/** The 403 of 0004: an actor list, an access rule, the acting-as mode or a confirmed account. */
const mayForbid = (model: Model, door: Command['door']): boolean =>
    hasAuth(model) && (door.actors !== null || door.refusesActingAs || door.needsConfirmed) || door.access !== null;

/** The answers a command door can give. */
export const commandAnswers = (model: Model, command: Command): string[] =>
    sorted([
        '200',
        '400',
        '409',
        '413',
        '503',
        ...(hasAuth(model) ? ['401'] : []),
        ...(mayForbid(model, command.door) ? ['403'] : []),
        ...(command.uploadFields().length > 0 ? ['415'] : []),
        ...(command.door.when !== null ? ['501'] : []),
    ]);

/** The answers a query door can give; a query without parameters has no input to refuse. */
export const queryAnswers = (model: Model, query: Query, planned: boolean): string[] =>
    sorted([
        '200',
        '503',
        ...(planned || query.parameters.fields.length > 0 ? ['400'] : []),
        ...(hasAuth(model) ? ['401'] : []),
        ...(mayForbid(model, query.door) ? ['403'] : []),
        ...(query.door.when !== null ? ['501'] : []),
    ]);

/** The answers of an inbound route of 0010: its own token, then one command. */
export const routeAnswers = (route: RoutePlan): string[] =>
    sorted([
        String(route.status),
        '400',
        '401',
        '409',
        '413',
        '503',
        ...(route.command.door.access !== null ? ['403'] : []),
    ]);

/** The doors of own sign-in (0004 section 10): path, fields, the answer on success, the refusals. */
export const SIGN_IN_DOORS: { path: string; fields: string[]; ok: string; answers: string[]; bearer: boolean }[] = [
    {
        path: '/auth/sign-in',
        fields: ['name', 'password'],
        ok: '200',
        answers: ['400', '401', '413', '429', '503'],
        bearer: false,
    },
    {
        path: '/auth/refresh',
        fields: ['refreshToken'],
        ok: '200',
        answers: ['400', '401', '413', '503'],
        bearer: false,
    },
    {
        path: '/auth/sign-out',
        fields: ['refreshToken'],
        ok: '200',
        answers: ['400', '401', '413', '503'],
        bearer: false,
    },
    {
        path: '/auth/change-password',
        fields: ['currentPassword', 'newPassword'],
        ok: '200',
        answers: ['400', '401', '403', '413', '503'],
        bearer: true,
    },
    { path: '/auth/reset-request', fields: ['name'], ok: '202', answers: ['400', '413', '503'], bearer: false },
    {
        path: '/auth/reset',
        fields: ['token', 'password'],
        ok: '200',
        answers: ['400', '401', '413', '503'],
        bearer: false,
    },
    { path: '/auth/confirm', fields: ['token'], ok: '200', answers: ['400', '401', '413', '503'], bearer: false },
];

/** The doors that answer a token pair; the others of section 10 answer `{ ok: true }` or `{ accepted: true }`. */
const TOKEN_DOORS = new Set(['/auth/sign-in', '/auth/refresh']);
const DONE_SCHEMA = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean', const: true } } };

const ERROR_REF = { $ref: '#/components/schemas/Error' };

const responses = (codes: string[], ok: Json | null): Json =>
    Object.fromEntries(codes.map((code) => {
        const description = ANSWERS[code];
        if (code.startsWith('2')) {
            return [
                code,
                ok === null || code === '204'
                    ? { description }
                    : { description, content: { 'application/json': { schema: ok } } },
            ];
        }
        return [code, {
            description,
            ...(code === '429'
                ? { headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'seconds' } } }
                : {}),
            content: { 'application/json': { schema: ERROR_REF } },
        }];
    }));

const rec = (
    value: unknown,
): Json => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {});

/** A model schema as JSON Schema of the wire: camel-case names, no model metadata, secrets write-only (0003). */
const wireSchema = (raw: Json, nullablePersonal = false): Json => {
    const out: Json = {};
    for (const [key, value] of Object.entries(raw)) {
        if (key === 'metadata') continue;
        if (key === 'properties') {
            out.properties = Object.fromEntries(
                Object.entries(rec(value)).map((
                    [name, schema],
                ) => [camel(name), wireSchema(rec(schema), nullablePersonal)]),
            );
        } else if (key === 'required' && Array.isArray(value)) {
            out.required = value.map((name) => camel(String(name)));
        } else if ((key === 'items' || key === 'additionalProperties') && typeof value === 'object' && value !== null) {
            out[key] = wireSchema(rec(value), nullablePersonal);
        } else {
            out[key] = value;
        }
    }
    if (raw['x-data-class'] === 'secret') out.writeOnly = true;
    if (nullablePersonal && raw['x-data-class'] === 'personal' && typeof out.type === 'string') {
        out.type = [out.type, 'null'];
    }
    return out;
};

const commandSchema = (command: Command): Json => {
    const schema = wireSchema(command.data.raw);
    if (command.uploadFields().length === 0) return schema;
    const properties = rec(schema.properties);
    for (const field of command.uploadFields()) {
        properties[camel(field.name)] = {
            type: 'string',
            format: 'binary',
            contentMediaType: 'application/octet-stream',
            description: `a file of kind ${field.upload!.kind}, at most ${field.upload!.maxBytes} bytes`,
        };
    }
    return { ...schema, properties };
};

const rowSchema = (readModel: ReadModel): Json => wireSchema(readModel.columns.raw, true);

const queryParameters = (query: Query, plan: QueryPlan | undefined): Json[] => {
    if (plan === undefined) {
        return query.parameters.fields.length > 0
            ? [{ name: 'id', in: 'query', required: true, schema: { type: 'string' } }]
            : [];
    }
    return plan.params.map((param) => {
        const schema: Json = { type: param.type };
        if (param.items !== null) schema.items = { type: param.items };
        for (const key of ['default', 'minimum', 'maximum', 'enum', 'maxLength', 'format'] as const) {
            if (param[key] !== undefined) schema[key] = param[key];
        }
        return { name: camel(param.name), in: 'query', required: param.required, schema };
    });
};

const queryResponse = (query: Query, plan: QueryPlan | undefined, readModel: ReadModel): Json => {
    if (plan === undefined) return Object.keys(query.result).length > 0 ? wireSchema(query.result, true) : {};
    if (!plan.list) return rowSchema(readModel);
    return {
        type: 'object',
        required: ['items', 'total'],
        properties: {
            items: { type: 'array', items: rowSchema(readModel) },
            total: { type: 'integer', minimum: 0 },
            // R15-81: a list over custom fields counts them under `facets` too.
            ...(plan.search !== null || customFieldsColumn(readModel) !== null ? { facets: { type: 'object' } } : {}),
        },
    };
};

const security = (model: Model, gated: boolean): Json =>
    !hasAuth(model) ? {} : { security: gated ? [{ bearerAuth: [] }] : [{}, { bearerAuth: [] }] };

/** The document as an object; key order follows the model, so the same model gives the same bytes. */
export function openapiDocument(adapter: NimbusEventSourcingDbAdapter, model: Model, appName: string): Json {
    const paths: Record<string, Json> = {};
    const schemas: Record<string, Json> = {
        Error: {
            type: 'object',
            required: ['error', 'message', 'details'],
            properties: {
                error: { type: 'string' },
                message: { type: 'string' },
                details: { type: 'object', required: ['errorCode'], properties: { errorCode: { type: 'string' } } },
            },
        },
    };
    const securitySchemes: Record<string, Json> = {};
    if (hasAuth(model)) securitySchemes.bearerAuth = { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' };

    for (const context of model.boundedContexts) {
        for (const aggregate of context.aggregates) {
            for (const command of aggregate.commands) {
                const name = studly(command.name) + 'Command';
                schemas[name] = commandSchema(command);
                const upload = command.uploadFields().length > 0;
                paths['/' + context.name + '/' + command.name] = {
                    post: {
                        operationId: command.name,
                        tags: [context.name],
                        ...security(model, command.door.actors !== null),
                        requestBody: {
                            required: true,
                            content: upload
                                ? {
                                    'multipart/form-data': {
                                        schema: { $ref: '#/components/schemas/' + name },
                                        encoding: Object.fromEntries(
                                            command.data.fields.filter((f) => f.upload === null).map((f) => [
                                                camel(f.name),
                                                { contentType: 'application/json' },
                                            ]),
                                        ),
                                    },
                                }
                                : { 'application/json': { schema: { $ref: '#/components/schemas/' + name } } },
                        },
                        responses: responses(commandAnswers(model, command), { type: 'object' }),
                        ...(command.door.when !== null ? { 'x-when': command.door.when } : {}),
                    },
                };
            }
        }
        for (const [query, readModel] of adapter.resolvableQueries(context)) {
            const plan = adapter.plans.get(query);
            const name = studly(query.name) + 'Response';
            schemas[name] = queryResponse(query, plan, readModel);
            paths['/' + context.name + '/' + query.name] = {
                get: {
                    operationId: query.name,
                    tags: [context.name],
                    ...security(model, query.door.actors !== null),
                    parameters: queryParameters(query, plan),
                    responses: responses(queryAnswers(model, query, plan !== undefined), {
                        $ref: '#/components/schemas/' + name,
                    }),
                    ...(query.door.when !== null ? { 'x-when': query.door.when } : {}),
                },
            };
        }
    }

    for (const route of adapter.wiring?.routes ?? []) {
        const scheme = camel(route.name) + 'Token';
        securitySchemes[scheme] = { type: 'apiKey', in: 'header', name: route.token.header };
        paths[route.path] = {
            post: {
                operationId: route.name,
                tags: ['inbound'],
                security: [{ [scheme]: [] }],
                requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
                responses: responses(routeAnswers(route), { type: 'object' }),
            },
        };
    }

    if (hasSignIn(model)) {
        schemas.TokenPair = {
            type: 'object',
            required: ['accessToken', 'refreshToken', 'tokenType', 'expiresIn'],
            properties: {
                accessToken: { type: 'string' },
                refreshToken: { type: 'string' },
                tokenType: { type: 'string', enum: ['Bearer'] },
                expiresIn: { type: 'integer' },
            },
        };
        for (const door of SIGN_IN_DOORS) {
            paths[door.path] = {
                post: {
                    operationId: door.path.slice(1).replace('/', '-'),
                    tags: ['auth'],
                    ...(door.bearer ? { security: [{ bearerAuth: [] }] } : {}),
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    required: door.fields,
                                    properties: Object.fromEntries(
                                        door.fields.map((f) => [
                                            f,
                                            { type: 'string', ...(/password/i.test(f) ? { writeOnly: true } : {}) },
                                        ]),
                                    ),
                                },
                            },
                        },
                    },
                    responses: responses(
                        [door.ok, ...door.answers],
                        TOKEN_DOORS.has(door.path)
                            ? { $ref: '#/components/schemas/TokenPair' }
                            : door.ok === '200'
                            ? DONE_SCHEMA
                            : { type: 'object' },
                    ),
                },
            };
        }
        paths['/.well-known/jwks.json'] = {
            get: {
                operationId: 'jwks',
                tags: ['auth'],
                responses: { '200': { description: 'the key set of the tokens this app issues' } },
            },
        };
    }

    if (hasUploads(model)) {
        paths['/files/{id}'] = {
            get: {
                operationId: 'read-file',
                tags: ['files'],
                ...security(model, false),
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
                responses: {
                    '200': { description: 'the file with its detected type' },
                    ...responses(sorted(['403', '404', '503', ...(hasAuth(model) ? ['401'] : [])]), null),
                },
            },
        };
    }

    paths['/openapi.json'] = {
        get: {
            operationId: 'openapi',
            tags: ['contract'],
            responses: { '200': { description: 'this document' } },
        },
    };

    const components: Json = { schemas, ...(Object.keys(securitySchemes).length > 0 ? { securitySchemes } : {}) };
    // The version names the generator and the contract itself, so a changed door is a new version.
    const hash = createHash('sha256').update(JSON.stringify({ paths, components })).digest('hex').slice(0, 12);
    return {
        openapi: '3.1.0',
        info: { title: appName, version: `${GENERATOR_VERSION}+${hash}` },
        paths,
        components,
    };
}

/** The bytes of `openapi.json`. */
export const openapiJson = (adapter: NimbusEventSourcingDbAdapter, model: Model, appName: string): string =>
    JSON.stringify(openapiDocument(adapter, model, appName), null, 2) + '\n';

/** The emitted `src/openapi.ts`: the same bytes, so the image needs no file beside `src/`. */
export const openapiTs = (json: string): string =>
    '// The client contract of 1004, the bytes of openapi.json beside src/ (R15-52).\n' +
    'export const OPENAPI = ' + JSON.stringify(json) + ';\n';
