// Outbound webhooks (0015, R17-49 to R17-66, R17-186): the deliverable events of the model, the four webhook doors
// of `webhook-actors`, the subscription `webhooks` that fans each event out into the signed delivery queue, and the
// worker loop that sends it. The queue (runtime/webhookQueue.ts) and the URL check (runtime/urlCheck.ts) are shared
// with 0020's webhook channel.

import { deliverableEvents, deliveredNotifications, webhookActors } from '../../../lint/v06/webhooks.ts';
import type { Event, Field, Model } from '../../../model/types.ts';
import { hasSignIn } from '../doorEmitter.ts';
import type { NimbusEventSourcingDbAdapter, SubscriptionSpec } from '../nimbusAdapter.ts';
import type { EnvEntry, OpenapiParts, Part05 } from '../parts.ts';
import { q } from '../quote.ts';
import { LOCAL_SECRETS_KEY, needsPersonalStore, needsSecretsKey } from '../storeEmitter.ts';

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

export const WEBHOOK_MODEL_PATH = 'src/webhookModel.ts';
const SYSTEM_MODEL_PATH = 'src/system/systemModel.ts';
const OPENAPI_PATH = 'openapi.json';
const OPENAPI_TS_PATH = 'src/openapi.ts';

/** Whether the app has the webhook doors and the queue: deliverable events or notifications (R17-44), and doors. */
export const usesWebhooks = (model: Model): boolean =>
    (deliverableEvents(model).length > 0 || deliveredNotifications(model).length > 0) && webhookActors(model) !== null;

/** R17-44: the deliverable types of the notifications, `notification.<name>`, sorted. */
export const notificationTypes = (model: Model): string[] =>
    [...new Set(deliveredNotifications(model).map((name) => `notification.${name}`))].sort();

/** R17-44, decision 139: the `data` of a notification's CloudEvent. */
export const NOTIFICATION_DATA: Json = {
    type: 'object',
    required: ['notification', 'title', 'text', 'link', 'locale', 'recipients'],
    properties: {
        notification: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
        link: { type: ['string', 'null'] },
        locale: { type: 'string' },
        recipients: { type: 'array', items: { type: 'string' } },
    },
};

/** The data fields the envelope leaves out: personal, secret and custom fields (R17-59). */
const hiddenFields = (event: Event): string[] =>
    event.data.fields.filter((field) =>
        field.customFields !== null || field.dataClass === 'personal' || field.dataClass === 'secret'
    ).map((field) => field.name);

/** A field's JSON Schema without the model's own keywords. */
const plain = (schema: Json): Json =>
    Object.fromEntries(
        Object.entries(schema).filter(([key]) => !key.startsWith('x-') && key !== 'metadata').map(([key, value]) => [
            key,
            key === 'properties' && value !== null && typeof value === 'object'
                ? Object.fromEntries(Object.entries(value as Json).map(([k, v]) => [k, plain(v as Json)]))
                : key === 'items' && value !== null && typeof value === 'object'
                ? plain(value as Json)
                : value,
        ]),
    );

/** R17-65: the `data` schema of an envelope: the fields it carries. */
export const envelopeData = (event: Event): Json => {
    const hidden = new Set(hiddenFields(event));
    const kept: Field[] = event.data.fields.filter((field) => !hidden.has(field.name));
    const required = kept.filter((field) => field.required).map((field) => field.name);
    return {
        type: 'object',
        properties: Object.fromEntries(kept.map((field) => [field.name, plain(field.schema)])),
        ...(required.length > 0 ? { required } : {}),
    };
};

/** The deliverable events by stored type, sorted, each type once. */
export const deliverableTypes = (model: Model): Event[] => {
    const seen = new Map<string, Event>();
    for (const event of deliverableEvents(model)) if (!seen.has(event.type)) seen.set(event.type, event);
    return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, event]) => event);
};

/** The generated `src/webhookModel.ts`: the actors, the deliverable types and the feed of the subscription. */
export const webhookModelTs = (model: Model): string =>
    [
        '// The webhooks of the model (R17-49 to R17-59): who may register, what is deliverable, the feed; generated.',
        '',
        "import { load, recent, type StoreEvent, storeEventToNimbusEvent } from './eventstore/store.ts';",
        "import { configureWebhooks, feedWebhookEvent } from './eventstore/webhookQueue.ts';",
        '',
        '/** The actors of the webhook doors (`webhook-actors`, R17-50). */',
        `export const WEBHOOK_ACTORS: readonly string[] = [${webhookActors(model)!.map(q).join(', ')}];`,
        '',
        '/** Each deliverable stored type with the data fields its envelope leaves out (R17-59). */',
        'export const DELIVERABLE: Readonly<Record<string, readonly string[]>> = {',
        ...deliverableTypes(model).map((event) => `    ${q(event.type)}: [${hiddenFields(event).map(q).join(', ')}],`),
        '};',
        '',
        'configureWebhooks({',
        '    deliverable: Object.keys(DELIVERABLE),',
        '    newestPosition: async () => {',
        '        const [newest] = await recent(1);',
        '        return newest === undefined ? -1 : Number(newest.id);',
        '    },',
        '});',
        '',
        "/** The record tenant: the caller tenant of the record's first event (R15-67, R17-57). */",
        'const recordTenant = async (subject: string): Promise<string | null> => {',
        '    for await (const stored of load(subject)) {',
        '        const first = storeEventToNimbusEvent(stored) as { caller?: { tenant?: string | null } };',
        '        return first.caller?.tenant ?? null;',
        '    }',
        '    return null;',
        '};',
        '',
        "/** One lane: every subscription's rows are written in store order (R17-61). */",
        "export const webhookFeedKey = (_stored: StoreEvent): string | null => 'webhooks';",
        '',
        'export const webhookFeed = async (stored: StoreEvent): Promise<void> => {',
        '    const event = storeEventToNimbusEvent(stored);',
        '    const hidden = DELIVERABLE[event.type];',
        '    if (hidden === undefined) return;',
        '    await feedWebhookEvent({',
        '        id: String(event.id),',
        '        source: event.source,',
        '        type: event.type,',
        '        subject: event.subject,',
        '        time: event.time,',
        '        data: (event.data ?? {}) as Record<string, unknown>,',
        '    }, hidden, await recordTenant(event.subject));',
        '};',
        '',
    ].join('\n');

/** R17-50: a custom role opens the webhook doors as the door `webhooks`, so the role doors list it. */
export const withWebhookDoor = (systemModel: string, model: Model): string => {
    const end = '\n    ],\n    roleAdmins:';
    if (!systemModel.includes(end)) return systemModel;
    const door = JSON.stringify({ path: 'webhooks', actors: webhookActors(model), grantable: true }, null, 4)
        .split('\n').map((line) => '        ' + line).join('\n');
    const listed = /\[\s*$/.test(systemModel.slice(0, systemModel.indexOf(end)));
    return systemModel.replace(end, (listed ? '\n' : ',\n') + door + end);
};

// ---- the client contract (R17-66) ----

const ERROR = { $ref: '#/components/schemas/Error' };
const errorAnswer = (description: string): Json => ({
    description,
    content: { 'application/json': { schema: ERROR } },
});
const okAnswer = (schema: Json): Json => ({
    description: 'done',
    headers: { 'Cache-Control': { schema: { type: 'string', const: 'private, no-store' } } },
    content: { 'application/json': { schema } },
});
const ANSWERS: Json = {
    '400': errorAnswer(
        'invalid input: an issue with its path and rule (url, types, secret, attempts, signatureHeader)',
    ),
    '401': errorAnswer('no token, or a token that fails a check (0004)'),
    '403': errorAnswer('the caller may not pass this door, or the id is unknown or of another tenant'),
    '409': errorAnswer('the tenant holds WEBHOOK_MAX_PER_TENANT subscriptions (LIMIT_REACHED)'),
    '429': {
        description: 'too many requests; Retry-After says when to try again',
        headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'seconds' } },
        content: { 'application/json': { schema: ERROR } },
    },
    '503': errorAnswer('a store is not available, or the app is starting (1002)'),
};
const answers = (ok: Json, codes: string[]): Json => ({
    '200': okAnswer(ok),
    ...Object.fromEntries(codes.map((code) => [code, ANSWERS[code]])),
});
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const ID = [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }];
const SECURITY = [{ bearerAuth: [] }];

/** The component name of a deliverable type's envelope. */
export const envelopeName = (type: string): string => `WebhookEnvelope.${type}`;

const TEXT = { type: 'string' };
const TEXTS = { type: 'array', items: TEXT };

const addOpenapi = (model: Model, doc: OpenapiParts): void => {
    const types = [...deliverableTypes(model).map((event) => event.type), ...notificationTypes(model)];
    doc.schemas.WebhookRegistration = {
        type: 'object',
        required: ['url', 'types'],
        additionalProperties: false,
        properties: {
            url: { type: 'string', format: 'uri', maxLength: 2048 },
            types: {
                type: 'array',
                minItems: 1,
                maxItems: 50,
                uniqueItems: true,
                items: { type: 'string', enum: types },
            },
            secret: { type: 'string', minLength: 32, maxLength: 256, writeOnly: true },
            secretEnv: { type: 'string', pattern: '^WEBHOOK_SECRET_' },
            signatureHeader: { type: 'string', pattern: "^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$", default: 'X-Signature' },
            attempts: { type: 'integer', minimum: 1, maximum: 10, default: 6 },
        },
    };
    doc.schemas.WebhookCreated = {
        type: 'object',
        required: ['id', 'url', 'types', 'signatureHeader', 'attempts', 'createdAt'],
        properties: {
            id: TEXT,
            url: TEXT,
            types: TEXTS,
            signatureHeader: TEXT,
            attempts: { type: 'integer' },
            createdAt: { type: 'string', format: 'date-time' },
            secret: { type: 'string', description: 'the minted secret, only in this answer' },
        },
    };
    doc.schemas.Webhook = {
        type: 'object',
        required: ['id', 'url', 'types', 'signatureHeader', 'attempts', 'state', 'position', 'lastError', 'since'],
        properties: {
            id: TEXT,
            url: TEXT,
            types: TEXTS,
            signatureHeader: TEXT,
            attempts: { type: 'integer' },
            state: { type: 'string', enum: ['running', 'retrying', 'halted', 'disabled'] },
            position: { type: ['integer', 'null'] },
            lastError: { type: ['string', 'null'] },
            since: { type: ['string', 'null'], format: 'date-time' },
            createdAt: { type: 'string', format: 'date-time' },
        },
    };
    doc.schemas.WebhookList = {
        type: 'object',
        required: ['items'],
        properties: { items: { type: 'array', items: ref('Webhook') } },
    };
    doc.schemas.WebhookResumed = { type: 'object', required: ['id', 'state'], properties: { id: TEXT, state: TEXT } };
    for (const event of deliverableTypes(model)) {
        doc.schemas[envelopeName(event.type)] = {
            type: 'object',
            required: ['specversion', 'id', 'source', 'type', 'subject', 'time', 'datacontenttype', 'data'],
            properties: {
                specversion: { type: 'string', const: '1.0' },
                id: TEXT,
                source: TEXT,
                type: { type: 'string', const: event.type },
                subject: TEXT,
                time: { type: 'string', format: 'date-time' },
                datacontenttype: { type: 'string', const: 'application/json' },
                dataversion: { type: 'integer', minimum: 2 },
                data: envelopeData(event),
            },
        };
    }
    for (const type of notificationTypes(model)) {
        doc.schemas[envelopeName(type)] = {
            type: 'object',
            required: ['specversion', 'id', 'source', 'type', 'subject', 'time', 'datacontenttype', 'data'],
            properties: {
                specversion: { type: 'string', const: '1.0' },
                id: TEXT,
                source: TEXT,
                type: { type: 'string', const: type },
                subject: TEXT,
                time: { type: 'string', format: 'date-time' },
                datacontenttype: { type: 'string', const: 'application/json' },
                data: NOTIFICATION_DATA,
            },
        };
    }
    const tag = { tags: ['webhooks'], security: SECURITY };
    doc.paths['/webhooks'] = {
        post: {
            operationId: 'register-webhook',
            ...tag,
            requestBody: { required: true, content: { 'application/json': { schema: ref('WebhookRegistration') } } },
            responses: answers(ref('WebhookCreated'), ['400', '401', '403', '409', '429', '503']),
        },
        get: {
            operationId: 'list-webhooks',
            ...tag,
            responses: answers(ref('WebhookList'), ['401', '403', '429', '503']),
        },
    };
    doc.paths['/webhooks/{id}'] = {
        delete: {
            operationId: 'delete-webhook',
            ...tag,
            parameters: ID,
            responses: answers(
                { type: 'object', required: ['id'], properties: { id: TEXT } },
                ['401', '403', '429', '503'],
            ),
        },
    };
    doc.paths['/webhooks/{id}/resume'] = {
        post: {
            operationId: 'resume-webhook',
            ...tag,
            parameters: ID,
            responses: answers(ref('WebhookResumed'), ['401', '403', '429', '503']),
        },
    };
};

const HEADERS: Json[] = [
    {
        name: 'X-Signature',
        in: 'header',
        required: true,
        description: 'the signature header of the subscription (signatureHeader): lowercase hex HMAC-SHA256 of the ' +
            'raw body under its secret',
        schema: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    },
    {
        name: 'Idempotency-Key',
        in: 'header',
        required: true,
        description: 'the delivery id: the store event id',
        schema: TEXT,
    },
    {
        name: 'Webhook-Attempt',
        in: 'header',
        required: true,
        description: 'the attempt, 1 for the first',
        schema: { type: 'integer', minimum: 1 },
    },
];

/** R17-44: a notification's delivery id is its delivery key and the subscription id. */
const NOTIFICATION_HEADERS: Json[] = HEADERS.map((header) =>
    header.name === 'Idempotency-Key'
        ? { ...header, description: 'the delivery id: the delivery key of the notification and the subscription id' }
        : header
);

const delivery = (type: string, parameters: Json[]): [string, Json] => [type, {
    post: {
        operationId: `deliver-${type}`,
        parameters,
        requestBody: {
            required: true,
            content: { 'application/cloudevents+json': { schema: ref(envelopeName(type)) } },
        },
        responses: { '2XX': { description: 'delivered; any other answer fails the attempt' } },
    },
}];

/** R17-66: the top-level `webhooks` object, one POST per deliverable type with the envelope and the three headers. */
export const webhooksObject = (model: Model): Json =>
    Object.fromEntries([
        ...deliverableTypes(model).map((event) => delivery(event.type, HEADERS)),
        ...notificationTypes(model).map((type) => delivery(type, NOTIFICATION_HEADERS)),
    ]);

/** Adds the `webhooks` object after `components`, in `openapi.json` and in the same bytes of `src/openapi.ts`. */
const withWebhooksObject = (model: Model, files: ReadonlyMap<string, string>): [string, string][] => {
    const text = files.get(OPENAPI_PATH);
    if (text === undefined) return [];
    const json = JSON.stringify({ ...JSON.parse(text), webhooks: webhooksObject(model) }, null, 2) + '\n';
    return [
        [OPENAPI_PATH, json],
        [
            OPENAPI_TS_PATH,
            '// The client contract of 1004, the bytes of openapi.json beside src/ (R15-52).\n' +
            'export const OPENAPI = ' + JSON.stringify(json) + ';\n',
        ],
    ];
};

// ---- the part ----

/** The app seals the secrets with SECRETS_KEY; a model with no `encrypt` secret and no sign-in adds it here. */
const ownKey = (model: Model): boolean => !needsSecretsKey(model) && !hasSignIn(model);

const README = `## Outbound webhooks

- \`POST /webhooks\` registers a URL of the caller's tenant for deliverable event types (\`GET /_dev/catalog\`
  lists them under \`deliverable\`): \`{url, types, secret?, secretEnv?, signatureHeader?, attempts?}\`. Without
  \`secret\` or \`secretEnv\` the app mints a secret and answers it once. \`GET /webhooks\` lists the tenant's
  subscriptions, \`DELETE /webhooks/{id}\` removes one, \`POST /webhooks/{id}/resume\` starts a halted one again.
- Each event goes out as a CloudEvent (\`application/cloudevents+json\`), signed in the signature header (default
  \`X-Signature\`) with the lowercase hex HMAC-SHA256 of the raw body, with \`Idempotency-Key\` (the event id) and
  \`Webhook-Attempt\`. A subscription's events go one at a time, in order; after a failure the next attempt waits
  10 s, 60 s, 5 min, 30 min, then 2 h; after \`attempts\` failures it halts. Halted for 30 days, it is disabled and
  its rows are removed.
- Only https URLs; private addresses are refused at registration and at each send. \`WEBHOOK_PRIVATE_HOSTS\`
  (comma list) names hosts inside the deployment that may be reached, also over http. \`secretEnv\` names a
  variable \`WEBHOOK_SECRET_*\` of the app's environment.
- \`ops status\` lists every subscription under \`webhook\`; \`ops retry webhook:<id>\` clears a halt;
  \`ops skip webhook:<id> <delivery id>\` drops the head row of a halted one. \`/health\` lists halted and disabled
  subscriptions under \`status.webhooks\`; they never change its status.`;

const MODULE_FILES = [
    WEBHOOK_MODEL_PATH,
    'src/shared/webhooks.ts',
    'src/shared/urlCheck.ts',
    'src/eventstore/webhookQueue.ts',
];

export const webhooksPart: Part05 = {
    release: '0.6',
    moduleNames: ['webhooks'],
    used: usesWebhooks,
    needsPostgres: usesWebhooks,
    runtime: (model) => [
        ['webhooks.ts', 'src/shared/webhooks.ts'],
        ['urlCheck.ts', 'src/shared/urlCheck.ts'],
        ['webhookQueue.ts', 'src/eventstore/webhookQueue.ts'],
        // Without personal data the queue brings the PostgreSQL module and the secrets module itself.
        ...(needsPersonalStore(model) ? [] : [
            ['pgDb.ts', 'src/eventstore/db.ts'] as [string, string],
            ['secrets.ts', 'src/eventstore/secrets.ts'] as [string, string],
            ['argon.ts', 'src/shared/argon.ts'] as [string, string],
        ]),
    ],
    files: (model: Model, _adapter: NimbusEventSourcingDbAdapter) => [[WEBHOOK_MODEL_PATH, webhookModelTs(model)]],
    routes: () => ({
        imports: [
            "import { WEBHOOK_ACTORS } from './webhookModel.ts';",
            "import { webhookRoutes } from './shared/webhooks.ts';",
        ],
        beforeReady: [],
        afterReady: ['webhookRoutes(app, WEBHOOK_ACTORS);'],
    }),
    bootLines: () => ({
        imports: [
            "import './webhookModel.ts';",
            "import { checkSecretsKey as checkWebhookKey } from './eventstore/secrets.ts';",
            "import { prepareWebhooks } from './eventstore/webhookQueue.ts';",
        ],
        lines: [
            '// R17-51, R17-54: the webhook tables in PostgreSQL (exit 78 without it), the key that seals their secrets.',
            "await atBoot('webhooks', prepareWebhooks);",
            "await atBoot('webhook secrets', () => checkWebhookKey(true));",
        ],
    }),
    healthLines: () => ({
        imports: ["import { webhookHealth } from './eventstore/webhookQueue.ts';"],
        status: ["webhooks: await within(webhookHealth).catch(() => 'ERROR'),"],
    }),
    // A model whose deliverable types are notifications alone has no event to feed (R17-44).
    subscriptions: (model): SubscriptionSpec[] =>
        deliverableTypes(model).length === 0 ? [] : [{
            id: 'webhooks',
            kind: 'part',
            item: 'webhooks',
            start: 'end',
            subject: '/',
            types: deliverableTypes(model).map((event) => event.type),
            module: './webhookModel.ts',
            key: 'webhookFeedKey',
            handle: 'webhookFeed',
        }],
    workerLoops: () => ({
        imports: ["import { startWebhookSender } from './eventstore/webhookQueue.ts';"],
        starts: ['startWebhookSender()'],
    }),
    opsTargets: () => [{
        prefix: 'webhook',
        imports: ["import { webhookOps } from './eventstore/webhookQueue.ts';"],
        handler: 'webhookOps',
    }],
    systemDoors: () => ['webhooks'],
    devRoutes: () => ({
        imports: ["import { devWebhooks } from '../shared/webhooks.ts';"],
        lines: ["httpDevRouter.get('/_dev/webhooks', devWebhooks);"],
    }),
    catalog: (model) => ({
        deliverable: [
            ...deliverableTypes(model).map((event) => ({ type: event.type, data: envelopeData(event) })),
            ...notificationTypes(model).map((type) => ({ type, data: NOTIFICATION_DATA })),
        ],
    }),
    openapi: addOpenapi,
    moduleFiles: () => ({ webhooks: MODULE_FILES }),
    envNames: (model): EnvEntry[] => [
        { name: 'WEBHOOK_PRIVATE_HOSTS', value: '', comment: 'Webhook hosts inside the deployment (comma list)' },
        ...(ownKey(model)
            ? [{ name: 'SECRETS_KEY', value: '', comment: 'Seals the webhook secrets: 32 bytes, base64 or hex' }]
            : []),
    ],
    composeEnv: (model) => ['WEBHOOK_PRIVATE_HOSTS', ...(ownKey(model) ? ['SECRETS_KEY'] : [])],
    composeLocal: (model) => (ownKey(model) ? [['SECRETS_KEY', LOCAL_SECRETS_KEY]] : []),
    finish: (model, files) => {
        const system = files.get(SYSTEM_MODEL_PATH);
        return [
            ...(system === undefined ? [] : [[SYSTEM_MODEL_PATH, withWebhookDoor(system, model)] as [string, string]]),
            ...withWebhooksObject(model, files),
        ];
    },
    readme: () => README,
};
