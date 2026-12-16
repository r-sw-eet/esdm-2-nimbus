// The client contract of 1004: one OpenAPI 3.1 document per app, written at generate time and served as the same
// bytes at GET /openapi.json (R15-52). Every operation lists exactly the answers its door can give (R15-53).

import { createHash } from 'node:crypto';
import type { QueryPlan } from '../../model/queryPlan.ts';
import { parseRateBurst, parseRateKey, parseRateLimit } from '../../model/marks.ts';
import type { Command, Model, Query, RateMarks, ReadModel } from '../../model/types.ts';
import type { RoutePlan } from '../../model/wiring.ts';
import { camel, studly } from '../../support/str.ts';
import { GENERATOR_VERSION } from '../../version.ts';
import { hasAuth, hasSignIn, hasUploads } from './doorEmitter.ts';
import type { NimbusEventSourcingDbAdapter } from './nimbusAdapter.ts';
import { activeParts, v05On, v06On } from './parts.ts';
import { hasLockDoors, systemParts } from './systemEmitter.ts';
import { versionsPlan } from '../../lint/v06/versionsPlan.ts';
import { usesPasskeys } from './v05/passkeys.ts';
import { backChannel } from './v05/tokenEnd.ts';
import { customFieldsColumn, openGeoFields } from './readEmitter.ts';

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

const rowSchema = (readModel: ReadModel, openGeo: readonly string[]): Json => {
    const schema = wireSchema(readModel.columns.raw, true);
    for (const name of openGeo) {
        const field = rec(rec(schema.properties)[camel(name)]);
        field.type = [field.type, 'null'];
    }
    return schema;
};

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

const queryResponse = (
    query: Query,
    plan: QueryPlan | undefined,
    readModel: ReadModel,
    openGeo: readonly string[],
): Json => {
    if (plan === undefined) return Object.keys(query.result).length > 0 ? wireSchema(query.result, true) : {};
    if (!plan.list) return rowSchema(readModel, openGeo);
    return {
        type: 'object',
        required: ['items', 'total'],
        properties: {
            items: { type: 'array', items: rowSchema(readModel, openGeo) },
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
            schemas[name] = queryResponse(query, plan, readModel, openGeoFields(adapter, context, readModel));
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

    if (v05On()) addV05(adapter, model, paths, schemas);
    // Decision 1 of 0.6: each part writes its own paths, schemas, security schemes and answers.
    for (const part of activeParts()) part.openapi?.(model, { paths, schemas, securitySchemes });
    if (v06On()) addV06(model, paths);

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

// ---- 0.5 (R16-2): the answers of limits, challenges, the second factor and the scan, and the doors of 0.5 ----

const partOn = (module: string): boolean => activeParts().some((part) => part.moduleNames.includes(module));

/** A door's limit as the app applies it at boot from the model and the settings file (R16-5, R16-9, A1, A2). */
interface DoorLimit {
    count: number;
    windowS: number;
    burst: number;
    key: readonly string[];
}

interface Layer {
    limit: { count: number; windowS: number } | null;
    burst: number | null;
    key: readonly string[] | null;
}

const layerOf = (rate: RateMarks): Layer => ({
    limit: parseRateLimit(rate.limit),
    burst: parseRateBurst(rate.burst),
    key: parseRateKey(rate.key),
});

const settingsLayer = (entry: unknown): Layer | 'off' | undefined => {
    if (entry === undefined || entry === null) return undefined;
    const e = rec(entry);
    if (e['limit'] === 'off') return 'off';
    const key = Array.isArray(e['key']) ? e['key'].map(String).join(', ') : e['key'];
    return layerOf({
        limit: e['limit'] == null ? null : String(e['limit']),
        burst: e['burst'] == null ? null : String(e['burst']),
        key: key == null ? null : String(key),
    });
};

/** CHALLENGE_RATE (R16-16): the limit of `GET /challenge` unless the settings name the door `challenge`. */
const CHALLENGE_RATE: Layer = { limit: { count: 30, windowS: 60 }, burst: 30, key: ['address'] };

/** The limits and challenge doors of the app, null when the limits part is off. */
const limitsOf = (model: Model) => {
    if (!partOn('rateLimit')) return null;
    const root = rec(model.rateLimits.raw?.['rate-limits']);
    const doors = rec(root['doors']);
    const settingsDefault = typeof root['default'] === 'string' ? parseRateLimit(root['default']) : null;
    const domain = layerOf(model.rate);
    const base: Layer = settingsDefault !== null ? { limit: settingsDefault, burst: null, key: domain.key } : domain;
    const challengeDoors = (rec(root['challenge'])['doors'] as unknown[] | undefined ?? []).map(String);
    const limit = (name: string, own: RateMarks | null, inbound = false): DoorLimit | null => {
        const entry = settingsLayer(doors[name]);
        if (entry === 'off') return null;
        const layers = [entry, own === null ? undefined : layerOf(own), name === 'challenge' ? CHALLENGE_RATE : base]
            .filter((l): l is Layer => l !== undefined);
        const at = layers.findIndex((l) => l.limit !== null);
        if (at < 0) return null;
        const { count, windowS } = layers[at].limit!;
        const burst = layers.slice(0, at + 1).find((l) => l.burst !== null)?.burst ?? count;
        const key = inbound ? ['address'] : layers.find((l) => l.key !== null)?.key ?? ['caller'];
        return { count, windowS, burst, key };
    };
    return { limit, challenge: (name: string, marked: boolean) => marked || challengeDoors.includes(name) };
};

const ERROR_CONTENT = { 'application/json': { schema: ERROR_REF } };
const RATE_HEADERS: Json = {
    'RateLimit': {
        schema: { type: 'string' },
        description: '"<door>";r=<tokens left>;t=<seconds until the next token> (1002 amendment)',
    },
    'RateLimit-Policy': { schema: { type: 'string' }, description: '"<door>";q=<count>;w=<window in seconds>' },
};
const RETRY_AFTER: Json = { 'Retry-After': { schema: { type: 'integer' }, description: 'seconds' } };

/** The answers of 0.5 that are no 0.4 answer, by code; added beside the 0.4 meaning where a door has both. */
const ANSWERS_05 = {
    rate: 'too many requests: the rate limit of the door (RATE_LIMITED); Retry-After says when to try again (1002)',
    '428': 'the door needs a solved proof of work in X-Challenge (CHALLENGE_REQUIRED, 1002)',
    challenge403: 'the proof of work in X-Challenge is wrong, expired, used or for another door (CHALLENGE_FAILED)',
    busy: 'the used-challenge map is full (BUSY); Retry-After says when to try again',
    factor: 'the token shows no second factor (FACTOR_REQUIRED, RFC 9470 WWW-Authenticate)',
    '422': 'a file is infected (FILE_INFECTED, 0012); no file is kept',
    scan: 'the upload scan is not available (SCAN_UNAVAILABLE, 0012); Retry-After says when to try again',
};

const joined = (before: unknown, added: string): string =>
    typeof before === 'string' && before !== '' ? `${before}; or ${added}` : added;

/** Adds one error answer, or widens the meaning and headers of the one the door has already. */
const widen = (responses: Json, code: string, description: string, headers: Json = {}): void => {
    const before = rec(responses[code]);
    responses[code] = {
        description: joined(before['description'], description),
        headers: { ...rec(before['headers']), ...headers },
        content: before['content'] ?? ERROR_CONTENT,
    };
};

const withSortedCodes = (responses: Json): Json =>
    Object.fromEntries(Object.keys(responses).sort().map((code) => [code, responses[code]]));

interface DoorPatch {
    door: string;
    own?: RateMarks | null;
    inbound?: boolean;
    challenge?: boolean;
    factor?: boolean;
    upload?: boolean;
}

/** R16-2: the new answers and headers of one operation. */
const patchOperation = (operation: Json, patch: DoorPatch, limits: ReturnType<typeof limitsOf>): void => {
    const responses = rec(operation['responses']);
    const limit = limits?.limit(patch.door, patch.own ?? null, patch.inbound === true) ?? null;
    if (limit !== null) {
        widen(responses, '429', ANSWERS_05.rate, { ...RETRY_AFTER, ...RATE_HEADERS });
        for (const code of Object.keys(responses).filter((c) => c.startsWith('2'))) {
            responses[code] = {
                ...rec(responses[code]),
                headers: { ...rec(rec(responses[code])['headers']), ...RATE_HEADERS },
            };
        }
        operation['x-rate-limit'] = {
            door: patch.door,
            count: limit.count,
            windowS: limit.windowS,
            burst: limit.burst,
            key: limit.key,
        };
    }
    if (limits !== null && limits.challenge(patch.door, patch.challenge === true)) {
        operation['parameters'] = [
            ...((operation['parameters'] as Json[] | undefined) ?? []),
            {
                name: 'X-Challenge',
                in: 'header',
                required: true,
                description: 'base64 of the solved ALTCHA challenge of GET /challenge?door=' + patch.door,
                schema: { type: 'string' },
            },
        ];
        widen(responses, '428', ANSWERS_05['428']);
        widen(responses, '403', ANSWERS_05.challenge403);
        widen(responses, '503', ANSWERS_05.busy, RETRY_AFTER);
    }
    if (patch.factor === true) {
        widen(responses, '401', ANSWERS_05.factor, {
            'WWW-Authenticate': { schema: { type: 'string' }, description: 'insufficient_user_authentication' },
        });
    }
    if (patch.upload === true && partOn('fileScan')) {
        widen(responses, '422', ANSWERS_05['422']);
        widen(responses, '503', ANSWERS_05.scan, RETRY_AFTER);
    }
    operation['responses'] = withSortedCodes(responses);
};

const objectSchema = (properties: Record<string, Json>, required: string[] = Object.keys(properties)): Json => ({
    type: 'object',
    required,
    properties,
});

const TEXT = { type: 'string' };
const CODE_BODY = objectSchema({ code: { type: 'string', pattern: '^[0-9]{6}$' } });
const RECOVERY_CODES = objectSchema({ recoveryCodes: { type: 'array', items: TEXT } });
const BEARER = { security: [{ bearerAuth: [] }] };

/** One door of 0.5: its path, method, body, success answer and refusals (section A). */
interface Door05 {
    path: string;
    door: string;
    method?: 'post' | 'get';
    tag: string;
    bearer: boolean;
    body?: Json | null;
    form?: Json;
    ok: Json | null;
    answers: string[];
    factor?: boolean;
    parameters?: Json[];
    description?: string;
}

const operationOf = (d: Door05): Json => ({
    operationId: d.path.slice(1).replaceAll('/', '-').replaceAll(/[{}]/g, ''),
    tags: [d.tag],
    ...(d.description === undefined ? {} : { description: d.description }),
    ...(d.bearer ? BEARER : {}),
    ...(d.parameters === undefined ? {} : { parameters: d.parameters }),
    ...(d.form !== undefined
        ? { requestBody: { required: true, content: { 'application/x-www-form-urlencoded': { schema: d.form } } } }
        : d.body === undefined
        ? {}
        : {
            requestBody: { required: true, content: { 'application/json': { schema: d.body ?? { type: 'object' } } } },
        }),
    responses: responses(sorted(d.answers), d.ok),
});

const TOKEN_PAIR_REF = { $ref: '#/components/schemas/TokenPair' };

/** The doors of the second factor (R16-37 to R16-40, R16-42), with own sign-in. */
const factorDoors = (): Door05[] => [
    {
        path: '/auth/sign-in/factor',
        door: 'auth/sign-in/factor',
        tag: 'auth',
        bearer: false,
        body: {
            type: 'object',
            required: ['challenge'],
            properties: { challenge: TEXT, code: TEXT, recoveryCode: { type: 'string', writeOnly: true } },
        },
        ok: TOKEN_PAIR_REF,
        answers: ['200', '400', '401', '413', '429', '503'],
    },
    {
        path: '/auth/factor/totp/start',
        door: 'auth/factor/totp/start',
        tag: 'auth',
        bearer: true,
        ok: objectSchema({ uri: { type: 'string', format: 'uri' } }),
        answers: ['200', '401', '403', '409', '503'],
        factor: true,
    },
    {
        path: '/auth/factor/totp/confirm',
        door: 'auth/factor/totp/confirm',
        tag: 'auth',
        bearer: true,
        body: CODE_BODY,
        ok: RECOVERY_CODES,
        answers: ['200', '400', '401', '403', '409', '413', '503'],
    },
    {
        path: '/auth/factor/totp/remove',
        door: 'auth/factor/totp/remove',
        tag: 'auth',
        bearer: true,
        body: CODE_BODY,
        ok: DONE_SCHEMA,
        answers: ['200', '400', '401', '403', '409', '413', '503'],
    },
    {
        path: '/auth/factor/recovery/renew',
        door: 'auth/factor/recovery/renew',
        tag: 'auth',
        bearer: true,
        body: CODE_BODY,
        ok: RECOVERY_CODES,
        answers: ['200', '400', '401', '403', '409', '413', '503'],
        factor: true,
    },
];

/** The passkey doors (R16-43): WebAuthn Level 3 options and credentials as JSON. */
const passkeyDoors = (): Door05[] => [
    {
        path: '/auth/passkey/register-options',
        door: 'auth/passkey/register-options',
        tag: 'auth',
        bearer: true,
        body: { type: 'object' },
        ok: { type: 'object', description: 'PublicKeyCredentialCreationOptionsJSON (WebAuthn Level 3)' },
        answers: ['200', '401', '403', '413', '503'],
        factor: true,
    },
    {
        path: '/auth/passkey/register',
        door: 'auth/passkey/register',
        tag: 'auth',
        bearer: true,
        body: { type: 'object', description: 'RegistrationResponseJSON (WebAuthn Level 3)' },
        ok: objectSchema({ credentialId: TEXT }),
        answers: ['200', '400', '401', '403', '413', '503'],
        factor: true,
    },
    {
        path: '/auth/passkey/sign-in-options',
        door: 'auth/passkey/sign-in-options',
        tag: 'auth',
        bearer: false,
        body: { type: 'object' },
        ok: { type: 'object', description: 'PublicKeyCredentialRequestOptionsJSON (WebAuthn Level 3)' },
        answers: ['200', '413', '503'],
    },
    {
        path: '/auth/passkey/sign-in',
        door: 'auth/passkey/sign-in',
        tag: 'auth',
        bearer: false,
        body: { type: 'object', description: 'AuthenticationResponseJSON (WebAuthn Level 3)' },
        ok: TOKEN_PAIR_REF,
        answers: ['200', '400', '401', '413', '429', '503'],
    },
];

/** The lock doors of the `access` context (R16-45). */
const lockDoors = (): Door05[] =>
    ['lock-account', 'unlock-account'].map((name) => ({
        path: '/access/' + name,
        door: 'access/' + name,
        tag: 'access',
        bearer: true,
        body: objectSchema({ account: TEXT, reason: { type: 'string', minLength: 1, maxLength: 500 } }),
        ok: objectSchema({ account: TEXT }),
        answers: ['200', '400', '401', '403', '413', '503'],
    }));

const AUDIT_PARAMETERS: Json[] = [
    { name: 'types', in: 'query', required: false, description: 'a comma list of event names', schema: TEXT },
    { name: 'from', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
    { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
    {
        name: 'sort',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['-time', 'time'], default: '-time' },
    },
    { name: 'page', in: 'query', required: false, schema: { type: 'integer', minimum: 1, default: 1 } },
    {
        name: 'pageSize',
        in: 'query',
        required: false,
        schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
    },
];

const pathParameter = (name: string): Json => ({ name, in: 'path', required: true, schema: TEXT });

/** The audit doors (R16-28 to R16-31). */
const auditDoors = (model: Model): Door05[] => {
    const page = { $ref: '#/components/schemas/AuditPage' };
    const answers = ['200', '400', '401', '403', '503'];
    return [
        ...(model.auditCallers === null ? [] : [{
            path: '/audit/callers/{subject}',
            door: 'audit-callers',
            method: 'get' as const,
            tag: 'audit',
            bearer: true,
            ok: page,
            answers,
            parameters: [pathParameter('subject'), ...AUDIT_PARAMETERS],
        }]),
        ...model.aggregates().filter((a) => a.audit !== null).map((aggregate) => ({
            path: `/audit/${aggregate.boundedContext}/${aggregate.name}/{id}`,
            door: 'audit',
            method: 'get' as const,
            tag: 'audit',
            bearer: true,
            ok: page,
            answers,
            parameters: [pathParameter('id'), ...AUDIT_PARAMETERS],
        })),
    ];
};

const AUDIT_SCHEMAS: Record<string, Json> = {
    AuditEntry: {
        type: 'object',
        required: ['event', 'time', 'type', 'version', 'caller', 'changes'],
        properties: {
            event: TEXT,
            time: { type: 'string', format: 'date-time' },
            type: TEXT,
            version: { type: 'integer' },
            caller: {
                type: 'object',
                properties: { subject: TEXT, tenant: TEXT, realSubject: TEXT, system: TEXT },
            },
            changes: { type: 'array', items: { type: 'object' } },
            record: objectSchema({ context: TEXT, aggregate: TEXT, id: TEXT }),
        },
    },
    AuditPage: objectSchema({
        items: { type: 'array', items: { $ref: '#/components/schemas/AuditEntry' } },
        total: { type: 'integer', minimum: 0 },
    }),
};

const FACTOR_CHALLENGE: Json = {
    type: 'object',
    required: ['error', 'message', 'details'],
    properties: {
        error: { type: 'string', const: 'UNAUTHORIZED' },
        message: TEXT,
        details: objectSchema({
            errorCode: { type: 'string', const: 'FACTOR_REQUIRED' },
            challenge: TEXT,
            methods: { type: 'array', items: TEXT },
        }),
    },
};

const CHALLENGE_SCHEMA = objectSchema({
    algorithm: { type: 'string', const: 'SHA-256' },
    challenge: TEXT,
    maxnumber: { type: 'integer' },
    salt: TEXT,
    signature: TEXT,
});

const FILE_HEADERS: Json = {
    'Content-Security-Policy': { schema: TEXT, description: 'FILE_CSP: the API policy with sandbox' },
    'X-Content-Type-Options': { schema: { type: 'string', enum: ['nosniff'] } },
    'Content-Disposition': {
        schema: TEXT,
        description: 'attachment; filename="<id>.<ext>", on every file that is not an inline image (R16-50)',
    },
    'Cross-Origin-Resource-Policy': { schema: { type: 'string', enum: ['same-origin', 'cross-origin'] } },
};

/** The 0.5 part of the document: new doors and schemas, then the answers of each operation's door (R16-2). */
const addV05 = (
    adapter: NimbusEventSourcingDbAdapter,
    model: Model,
    paths: Record<string, Json>,
    schemas: Record<string, Json>,
): void => {
    const limits = limitsOf(model);
    const patches: [Json, DoorPatch][] = [];
    const op = (path: string, method = 'post'): Json => rec(rec(paths[path])[method]);

    for (const context of model.boundedContexts) {
        for (const aggregate of context.aggregates) {
            for (const command of aggregate.commands) {
                patches.push([op(`/${context.name}/${command.name}`), {
                    door: command.name,
                    own: command.door.rate,
                    challenge: command.door.challenge,
                    factor: command.door.needsFactor,
                    upload: command.uploadFields().length > 0,
                }]);
            }
        }
        for (const [query] of adapter.resolvableQueries(context)) {
            patches.push([op(`/${context.name}/${query.name}`, 'get'), {
                door: query.name,
                own: query.door.rate,
                challenge: query.door.challenge,
                factor: query.door.needsFactor,
            }]);
        }
    }
    for (const route of adapter.wiring?.routes ?? []) {
        patches.push([op(route.path), { door: `inbound/${route.name}`, inbound: true }]);
    }

    const doors: Door05[] = [];
    if (hasSignIn(model)) {
        for (const door of SIGN_IN_DOORS) patches.push([op(door.path), { door: door.path.slice(1) }]);
        if (partOn('factor')) {
            schemas.FactorChallenge = FACTOR_CHALLENGE;
            const signIn = rec(op('/auth/sign-in')['responses']);
            signIn['401'] = {
                ...rec(signIn['401']),
                description: joined(
                    rec(signIn['401'])['description'],
                    'the account has a second factor: ' +
                        'FACTOR_REQUIRED with a challenge for POST /auth/sign-in/factor',
                ),
                content: {
                    'application/json': {
                        schema: { anyOf: [ERROR_REF, { $ref: '#/components/schemas/FactorChallenge' }] },
                    },
                },
            };
            doors.push(...factorDoors());
        }
        if (partOn('passkeys') && usesPasskeys(model)) doors.push(...passkeyDoors());
    }
    if (hasLockDoors(model)) doors.push(...lockDoors());
    if (partOn('audit')) {
        const audit = auditDoors(model);
        if (audit.length > 0) Object.assign(schemas, AUDIT_SCHEMAS);
        doors.push(...audit);
    }
    if (partOn('tokenEnd') && backChannel(model)) {
        doors.push({
            path: '/auth/backchannel-logout',
            door: 'auth/backchannel-logout',
            tag: 'auth',
            bearer: false,
            form: objectSchema({ logout_token: TEXT }),
            ok: null,
            answers: ['200', '400', '413', '503'],
            description: 'OIDC Back-Channel Logout 1.0; every refusal is 400 LOGOUT_TOKEN_INVALID',
        });
    }
    if (limits !== null) {
        doors.push({
            path: '/challenge',
            door: 'challenge',
            method: 'get',
            tag: 'contract',
            bearer: false,
            ok: CHALLENGE_SCHEMA,
            answers: ['200', '400'],
            parameters: [{ name: 'door', in: 'query', required: true, schema: TEXT }],
        });
    }
    for (const door of doors) {
        const operation = operationOf(door);
        paths[door.path] = { ...rec(paths[door.path]), [door.method ?? 'post']: operation };
        patches.push([operation, { door: door.door, factor: door.factor }]);
    }

    if (hasUploads(model)) {
        const read = op('/files/{id}', 'get');
        const answers = rec(read['responses']);
        if (partOn('fileScan')) answers['200'] = { ...rec(answers['200']), headers: FILE_HEADERS };
        patches.push([read, { door: 'files' }]);
    }

    for (const [operation, patch] of patches) {
        if (Object.keys(operation).length > 0) patchOperation(operation, patch, limits);
    }
};

// ---- 0.6: the answers every door of the parts shares (rate, acting) and the API version (R17-103) ----------

/**
 * The doors of 0.6 that refuse an acting token: the inbox doors but the read (R17-37), the push doors, the personal
 * export (R17-122) and the six link doors (R17-151); an import door follows its command.
 */
const ACTING_REFUSED_06 = new Set([
    'notifications/read',
    'notifications/preferences',
    'notifications/push-key',
    'notifications/push-subscriptions',
    'personal-data',
    'access/start-host-link',
    'access/complete-host-link',
    'access/start-account-link',
    'access/complete-account-link',
    'access/unlink-host-tenant',
    'access/unlink-host-account',
]);

const ACTING_ANSWER = 'an acting token (ACTING_AS_REFUSED, 0004 section 7)';

/** Paths that never read `Api-Version` (R17-99). */
const UNVERSIONED = /^\/(openapi\.json|health|_dev\/|\.well-known\/)/;

const API_VERSION_HEADER: Json = {
    name: 'Api-Version',
    in: 'header',
    required: false,
    schema: { type: 'integer', minimum: 1 },
    description: 'the API version the client speaks (0018); without it the current one',
};

const API_VERSION_RETIRED: Json = {
    description: 'the API version is retired (API_VERSION_RETIRED, 0018)',
    content: ERROR_CONTENT,
};

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];

/**
 * The door name (R16-5) of an operation a part of 0.6 added: the longest system door the path is, begins with, or
 * (for `<name>/export` and `<name>/import`) ends with; a door name with `-` also matches its path with `/`.
 */
const doorOfPath = (path: string, doors: readonly string[]): string | null => {
    const at = path.slice(1);
    let found: string | null = null;
    let length = 0;
    for (const door of doors) {
        for (const form of new Set([door, door.replaceAll('-', '/')])) {
            const hit = at === form || at.startsWith(form + '/') || (form.includes('/') && at.endsWith('/' + form));
            if (hit && form.length > length) [found, length] = [door, form.length];
        }
    }
    return found;
};

/** The parts of 0.6 for every operation: rate answers and headers of the limits, the acting refusal, Api-Version. */
const addV06 = (model: Model, paths: Record<string, Json>): void => {
    const parts = activeParts().filter((part) => part.release === '0.6');
    const doors = parts.flatMap((part) => part.systemDoors?.(model) ?? []);
    const rates: Record<string, RateMarks> = Object.assign({}, ...parts.map((part) => part.systemRates?.(model) ?? {}));
    const limits = limitsOf(model);
    const acting = systemParts(model).acting;
    const refusing = new Set([
        ...ACTING_REFUSED_06,
        ...model.doors().flatMap((d) =>
            d.kind === 'command' && d.command.door.refusesActingAs ? [`${d.command.name}/import`] : []
        ),
    ]);
    const api = versionsPlan(model).api !== null;
    for (const [path, item] of Object.entries(paths)) {
        const door = doorOfPath(path, doors);
        for (const method of METHODS) {
            const operation = rec(item)[method] as Json | undefined;
            if (operation === undefined) continue;
            if (door !== null) {
                const responses = rec(operation['responses']);
                if (
                    acting && refusing.has(door) &&
                    !/acting|acts as/i.test(String(rec(responses['403'])['description']))
                ) {
                    widen(responses, '403', ACTING_ANSWER);
                }
                operation['responses'] = responses;
                if (limits !== null) patchOperation(operation, { door, own: rates[door] ?? null }, limits);
            }
            // R17-103: with an `api` document every door reads the header and may answer 410.
            if (api && !UNVERSIONED.test(path)) {
                operation['parameters'] = [
                    ...((operation['parameters'] as Json[] | undefined) ?? []),
                    API_VERSION_HEADER,
                ];
                operation['responses'] = withSortedCodes({
                    ...rec(operation['responses']),
                    '410': API_VERSION_RETIRED,
                });
            }
        }
    }
};
