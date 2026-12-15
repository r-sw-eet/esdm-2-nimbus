// Notifications: the outside channels and the delivery worker (0020, R17-30, R17-31, R17-38 to R17-44, R17-156). The
// generated src/notifyChannels.ts hands the worker the mail and feed calls, the address queries and the host reads;
// src/notifyStream.ts adds the reserved stream type `notifications`.

import {
    mailCall,
    notificationsOf,
    type NotifyDoc,
    queryNamed,
    signInByEmail,
    usesNotifications,
} from '../../../lint/v06/notifications.ts';
import { usesStream } from '../../../lint/v06/stream.ts';
import type { Model } from '../../../model/types.ts';
import { planWiring } from '../../../model/wiring.ts';
import { camel, snake } from '../../../support/str.ts';
import { hasSignIn } from '../doorEmitter.ts';
import { callFn } from '../externalEmitter.ts';
import type { NimbusEventSourcingDbAdapter } from '../nimbusAdapter.ts';
import type { EnvEntry, OpenapiParts, Part05 } from '../parts.ts';
import { q } from '../quote.ts';
import { LOCAL_SECRETS_KEY, needsPersonalStore, needsSecretsKey } from '../storeEmitter.ts';
import { handlerName, NOTIFY_MODEL_PATH } from './notifications.ts';
import { usesWebhooks } from './webhooks.ts';

export const NOTIFY_CHANNELS_PATH = 'src/notifyChannels.ts';
export const NOTIFY_STREAM_PATH = 'src/notifyStream.ts';
const DELIVERY_PATH = 'src/eventstore/notifyDelivery.ts';
const PUSH_PATH = 'src/shared/pushSubscriptions.ts';
const CHAT_PATH = 'src/shared/chatTargets.ts';
const WEB_PUSH_PATH = 'src/shared/webPush.ts';

/** A fixed key pair for local runs only (compose.override.yaml); a deployment sets its own. */
const LOCAL_VAPID_KEY = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
const LOCAL_VAPID_SUBJECT = 'mailto:push@localhost.test';

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => (value !== null && typeof value === 'object' ? value as Rec : {});

const has = (model: Model, channel: string): NotifyDoc[] =>
    notificationsOf(model).filter((doc) => doc.event !== null && doc.channels.some((c) => c.name === channel));

export const usesPush = (model: Model): boolean => has(model, 'push').length > 0;
export const usesChat = (model: Model): boolean => has(model, 'chat').length > 0;
/** A sealed URL needs the `secrets` table and SECRETS_KEY (R17-46). */
const sealsUrls = (model: Model): boolean => usesPush(model) || usesChat(model);
/** The app has no other part that brings SECRETS_KEY. */
const ownKey = (model: Model): boolean => !needsSecretsKey(model) && !hasSignIn(model) && !usesWebhooks(model);

const channelOf = (doc: NotifyDoc, name: string) => doc.channels.find((c) => c.name === name);

/** The host of a `host-feed` channel and its `feed` call from auth.yaml. */
const hostFeedOf = (model: Model, doc: NotifyDoc): { host: string; system: string; call: string } | null => {
    const host = channelOf(doc, 'host-feed')?.raw['host'];
    if (typeof host !== 'string') return null;
    const found = (model.auth.config?.hosts ?? []).map(rec).find((h) => h['name'] === host);
    const feed = rec(found?.['feed']);
    return typeof feed['system'] === 'string' && typeof feed['call'] === 'string'
        ? { host, system: feed['system'], call: feed['call'] }
        : null;
};

const plainName = (name: string): string => name.replace(/^type /, '');

/** The generated `src/notifyChannels.ts`. */
export const notifyChannelsTs = (model: Model, adapter: NimbusEventSourcingDbAdapter): string => {
    const docs = notificationsOf(model).filter((doc) => doc.event !== null);
    const wiring = adapter.wiring ?? planWiring(model).plan;
    const imports = new Map<string, Set<string>>();
    const use = (from: string, name: string): string => {
        imports.set(from, new Set([...(imports.get(from) ?? []), name]));
        return plainName(name);
    };
    use('./eventstore/notifyDelivery.ts', 'configureChannels');
    use('./eventstore/store.ts', 'head');
    use('./eventstore/store.ts', 'observe');
    use('./shared/upcast.ts', 'typesOf');
    const signIn = signInByEmail(model);
    const mail: string[] = [];
    const feed: string[] = [];
    for (const doc of docs) {
        const channel = channelOf(doc, 'mail');
        const call = channel === undefined ? null : mailCall(channel);
        if (channel !== undefined && call !== null && wiring !== null) {
            const send = use('./external/calls.ts', callFn(wiring, call.system, call.call));
            const address = rec(channel.raw['address']);
            const query = typeof address['query'] === 'string' ? queryNamed(model, address['query']) : null;
            let reads = 'null';
            if (query !== null && typeof address['field'] === 'string') {
                const context = model.boundedContexts.find((c) => c.name === query.boundedContext)!;
                const readModel = context.readModels.find((r) => r.name === query.readModel)!;
                const type = use(
                    './' + adapter.readBaseFor(context, readModel).slice('src/'.length) + '/queries/' +
                        camel(query.name) + '.query.ts',
                    snake(query.name).toUpperCase() + '_QUERY_TYPE',
                );
                reads = `{ type: ${type}, field: ${q(camel(address['field']))} }`;
            }
            mail.push(`        ${q(doc.name)}: mailChannel(${send}, ${reads}),`);
        }
        const host = hostFeedOf(model, doc);
        if (host !== null && wiring !== null) {
            const send = use('./external/calls.ts', callFn(wiring, host.system, host.call));
            feed.push(`        ${q(doc.name)}: hostFeed(${q(host.host)}, ${send}),`);
        }
    }
    const handlers = docs.map((doc) => use('./' + NOTIFY_MODEL_PATH.slice('src/'.length), handlerName(doc.name)));
    const hooked = docs.filter((doc) => channelOf(doc, 'webhook') !== undefined);
    const webhooks = usesWebhooks(model) && hooked.length > 0;
    if (mail.length > 0) {
        use('@nimbus-cqrs/core', 'createQuery');
        use('@nimbus-cqrs/core', 'getRouter');
        use('@nimbus-cqrs/core', 'type Query');
        use('./shared/caller.ts', 'ANONYMOUS');
        use('./eventstore/notifyDelivery.ts', 'type MailChannel');
        use('./eventstore/notifyDelivery.ts', 'type Recipient');
        if (signIn) use('./shared/signInStore.ts', 'signInSql');
    }
    if (feed.length > 0) {
        use('./system/hostLinks.ts', 'HOST_ACCOUNTS');
        use('./system/hostLinks.ts', 'HOST_TENANTS');
        use('./system/systemCore.ts', 'findRows');
        use('./eventstore/notifyDelivery.ts', 'type FeedChannel');
    }
    if (webhooks) {
        use('./eventstore/webhookQueue.ts', 'addDeliverableTypes');
        use('./eventstore/webhookQueue.ts', 'enqueue');
    }
    const chat = has(model, 'chat').map((doc) => doc.name);
    const body = [
        '',
        'type Rec = Record<string, unknown>;',
        '',
        `const SOURCE = ${q(adapter.source)};`,
        '',
        '/** The role admins who register chat targets (R17-42), and the notifications with a chat channel. */',
        `export const CHAT_ADMINS: readonly string[] = [${model.access.roleAdmins.map(q).join(', ')}];`,
        `export const CHAT_NOTIFICATIONS: readonly string[] = [${chat.map(q).join(', ')}];`,
        ...(mail.length === 0 ? [] : [
            '',
            '/** R17-39: the address is the field of the first row of the query called as the recipient. */',
            'const mailChannel = (',
            '    send: (input: { mail: Rec; key: string }) => Promise<number>,',
            '    reads: { type: string; field: string } | null,',
            '): MailChannel => ({',
            '    send,',
            '    address: async (recipient: Recipient): Promise<string | null> => {',
            '        if (reads !== null) {',
            "            const answer = await getRouter('queryRouter').route(",
            '                createQuery<Query<{ params: [string, string][] }>>({',
            '                    type: reads.type,',
            '                    source: SOURCE,',
            '                    data: { params: [] },',
            '                    ...{ caller: { ...ANONYMOUS, ...recipient } },',
            '                }),',
            '            ) as { items?: Rec[] };',
            '            const value = answer.items?.[0]?.[reads.field];',
            "            if (typeof value === 'string' && value !== '') return value;",
            '        }',
            ...(signIn
                ? [
                    '        // Else the own sign-in name, when it is an e-mail (0017 `email`).',
                    '        const sql = await signInSql();',
                    '        const [row] = await sql`SELECT name FROM sign_in_accounts WHERE account = ${recipient.subject}`;',
                    "        const name = row === undefined ? '' : String(row.name);",
                    '        if (/^[^@\\s]+@[^@\\s]+$/.test(name)) return name;',
                ]
                : []),
            '        return null;',
            '    },',
            '});',
        ]),
        ...(feed.length === 0 ? [] : [
            '',
            '/** R17-156: the host user of a recipient and the organisation of the tenant, from the two link read models. */',
            'const hostFeed = (host: string, send: (input: { feed: Rec; key: string }) => Promise<number>): FeedChannel => ({',
            '    host,',
            '    send,',
            '    user: async (subject) => {',
            "        if (subject.startsWith(host + ':')) return subject.slice(host.length + 1);",
            "        const [row] = await findRows(HOST_ACCOUNTS, { 'state.link.host': host, 'state.link.subject': subject });",
            '        return row?.state.link?.user ?? null;',
            '    },',
            '    organisation: async (tenant) => {',
            '        if (tenant === null) return null;',
            "        const [row] = await findRows(HOST_TENANTS, { 'state.link.host': host, 'state.link.tenant': tenant });",
            '        return row?.state.link?.organisation ?? null;',
            '    },',
            '    reachable: async (subjects) => {',
            '        const rows = await findRows(HOST_ACCOUNTS, {',
            "            'state.link.host': host,",
            "            'state.link.subject': { $in: [...subjects] },",
            '        });',
            '        const linked = new Set(rows.flatMap((row) => row.state.link === null ? [] : [row.state.link.subject]));',
            "        return new Set(subjects.filter((subject) => subject.startsWith(host + ':') || linked.has(subject)));",
            '    },',
            '});',
        ]),
        ...(webhooks
            ? [
                '',
                '// R17-44: a subscription may list the notifications with a webhook channel.',
                `addDeliverableTypes([${hooked.map((doc) => q('notification.' + doc.name)).join(', ')}]);`,
            ]
            : []),
        '',
        'configureChannels({',
        '    source: SOURCE,',
        '    mail: {',
        ...mail,
        '    },',
        '    feed: {',
        ...feed,
        '    },',
        '    chat: CHAT_NOTIFICATIONS,',
        `    push: ${usesPush(model)},`,
        `    enqueue: ${webhooks ? 'enqueue' : 'null'},`,
        '    feeds: {',
        ...docs.map((doc, i) =>
            `        ${q(doc.name)}: { types: typesOf(${q(doc.event!.type)}), handle: (stored) => ${
                handlers[i]
            }(stored as never) },`
        ),
        '    },',
        '    observe,',
        '    head,',
        '});',
        '',
    ];
    const external = (from: string) => !from.startsWith('.');
    const sources = [...imports.keys()].sort((a, b) =>
        external(a) !== external(b) ? (external(a) ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0
    );
    return [
        '// The outside channels of the notifications (0020, R17-30 to R17-44, R17-156): the calls, the address queries',
        '// and the host reads the delivery worker uses; generated.',
        '',
        ...sources.map((from) =>
            `import { ${
                [...imports.get(from)!].sort((a, b) => plainName(a) < plainName(b) ? -1 : 1).join(', ')
            } } from '${from}';`
        ),
        ...body,
    ].join('\n');
};

/** The generated `src/notifyStream.ts`: the reserved stream type `notifications` (R17-38), for HTTP isolates. */
export const notifyStreamTs = (): string =>
    [
        '// The reserved stream type `notifications` (0020, R17-38): each new inbox item, rendered, to its recipient;',
        '// generated.',
        '',
        "import { inboxItems, inboxVisible } from './eventstore/notifyDelivery.ts';",
        "import { registerStreamType } from './shared/streamHub.ts';",
        '',
        "registerStreamType('notifications', {",
        "    event: 'notification',",
        '    visible: (item, caller) => inboxVisible(item.audience, caller),',
        '    feed: async function* (signal) {',
        '        for await (const item of inboxItems(signal)) {',
        '            yield { id: null, subject: null, tenant: item.audience.tenant, data: item.data, audience: item.audience };',
        '        }',
        '    },',
        '});',
        '',
    ].join('\n');

// ---- the client contract (R17-47) ----

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

const ERROR = { $ref: '#/components/schemas/Error' };
const errorAnswer = (description: string): Json => ({
    description,
    content: { 'application/json': { schema: ERROR } },
});
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const ANSWERS: Json = {
    '400': errorAnswer('invalid input: an issue with its path and rule'),
    '401': errorAnswer('no token, or a token that fails a check (0004)'),
    '403': errorAnswer('an acting token, an actor the door is not open to, or a token without a tenant'),
    '404': errorAnswer('There is nothing at this path'),
    '409': errorAnswer('the limit is reached (LIMIT_REACHED)'),
    '429': {
        description: 'too many requests; Retry-After says when to try again',
        headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'seconds' } },
        content: { 'application/json': { schema: ERROR } },
    },
    '503': errorAnswer('a store is not available, or the app is starting (1002)'),
};
const answers = (ok: Json, codes: string[]): Json => ({
    '200': {
        description: 'done',
        headers: { 'Cache-Control': { schema: { type: 'string', const: 'private, no-store' } } },
        content: { 'application/json': { schema: ok } },
    },
    ...Object.fromEntries(codes.map((code) => [code, ANSWERS[code]])),
});
const TEXT = { type: 'string' };
const ID = { type: 'string', format: 'uuid' };
const IDENT = { type: 'object', required: ['id'], properties: { id: ID } };
const page = (item: string): Json => ({
    type: 'object',
    required: ['items', 'total'],
    properties: { items: { type: 'array', items: ref(item) }, total: { type: 'integer', minimum: 0 } },
});
const json = (schema: Json): Json => ({ required: true, content: { 'application/json': { schema } } });
const idParam = { name: 'id', in: 'path', required: true, schema: ID };

/** R17-47: the push and chat target doors with PushSubscription and ChatTarget. */
export const addChannelsOpenapi = (model: Model, doc: OpenapiParts): void => {
    const tag = { tags: ['notifications'], security: [{ bearerAuth: [] }] };
    if (usesPush(model)) {
        doc.schemas.PushSubscription = {
            type: 'object',
            required: ['id', 'origin', 'createdAt'],
            properties: { id: ID, origin: TEXT, createdAt: { type: 'string', format: 'date-time' } },
        };
        doc.paths['/notifications/push-key'] = {
            get: {
                operationId: 'get-push-key',
                ...tag,
                responses: answers(
                    { type: 'object', required: ['key'], properties: { key: TEXT } },
                    ['401', '403', '429', '503'],
                ),
            },
        };
        doc.paths['/notifications/push-subscriptions'] = {
            get: {
                operationId: 'list-push-subscriptions',
                ...tag,
                responses: answers(page('PushSubscription'), ['401', '403', '429', '503']),
            },
            post: {
                operationId: 'add-push-subscription',
                ...tag,
                requestBody: json({
                    type: 'object',
                    required: ['endpoint', 'keys'],
                    additionalProperties: false,
                    properties: {
                        endpoint: { type: 'string', format: 'uri', maxLength: 2048 },
                        keys: {
                            type: 'object',
                            required: ['p256dh', 'auth'],
                            properties: { p256dh: TEXT, auth: TEXT },
                        },
                    },
                }),
                responses: answers(IDENT, ['400', '401', '403', '409', '429', '503']),
            },
        };
        doc.paths['/notifications/push-subscriptions/{id}'] = {
            delete: {
                operationId: 'delete-push-subscription',
                ...tag,
                parameters: [idParam],
                responses: answers(IDENT, ['401', '403', '404', '429', '503']),
            },
        };
    }
    if (usesChat(model)) {
        const names = { type: 'string', enum: has(model, 'chat').map((d) => d.name) };
        const platform = { type: 'string', enum: ['slack', 'teams', 'mattermost'] };
        doc.schemas.ChatTarget = {
            type: 'object',
            required: ['id', 'platform', 'notifications', 'createdAt'],
            properties: {
                id: ID,
                platform,
                notifications: { type: 'array', items: names },
                createdAt: { type: 'string', format: 'date-time' },
            },
        };
        doc.paths['/notifications/chat-targets'] = {
            get: {
                operationId: 'list-chat-targets',
                ...tag,
                responses: answers(page('ChatTarget'), ['401', '403', '429', '503']),
            },
            post: {
                operationId: 'add-chat-target',
                ...tag,
                requestBody: json({
                    type: 'object',
                    required: ['platform', 'url', 'notifications'],
                    additionalProperties: false,
                    properties: {
                        platform,
                        url: { type: 'string', format: 'uri', maxLength: 2048 },
                        notifications: { type: 'array', minItems: 1, uniqueItems: true, items: names },
                    },
                }),
                responses: answers(IDENT, ['400', '401', '403', '409', '429', '503']),
            },
        };
        doc.paths['/notifications/chat-targets/{id}'] = {
            delete: {
                operationId: 'delete-chat-target',
                ...tag,
                parameters: [idParam],
                responses: answers(IDENT, ['401', '403', '404', '429', '503']),
            },
        };
    }
};

// ---- the part ----

const README = `## Notification channels

- The worker role sends the outside deliveries the notification subscriptions write: \`mail\` through the outbound
  call of the channel, \`push\` as Web Push, \`chat\` to the registered team chats, \`host-feed\` through the host's
  feed call and \`webhook\` into the signed queue. Each is rendered when it is sent and carries its delivery key as
  \`Idempotency-Key\`; a transient failure is tried again for up to a day, any other up to five times.
  \`/health\` shows \`notifications: {pending, failed}\`.
- \`ops notifications retry <delivery key>\` or \`retry --failed\` sends failed rows again;
  \`ops notifications rewind <notification>\` reads that notification's feed again from the start, which writes and
  sends nothing twice. \`GET /_dev/notifications\` shows how far each subscription is behind.
- \`GET /notifications/push-key\` answers the VAPID public key, \`/notifications/push-subscriptions\` keeps a
  browser's subscriptions (\`PUSH_VAPID_PRIVATE_KEY\`, \`PUSH_VAPID_SUBJECT\`). The role admins register team chats
  of their tenant at \`/notifications/chat-targets\`. Push endpoints and chat URLs are sealed with \`SECRETS_KEY\`
  and never answered or logged; a host in \`WEBHOOK_PRIVATE_HOSTS\` may be reached over plain HTTP.
- A stream opened with \`types=notifications\` gets each new inbox item of its caller as an event \`notification\`.`;

const MODULE_FILES = {
    webPush: [WEB_PUSH_PATH, PUSH_PATH, DELIVERY_PATH, NOTIFY_CHANNELS_PATH],
    chatTargets: [CHAT_PATH, DELIVERY_PATH, NOTIFY_CHANNELS_PATH],
};

export const notifyChannelsPart: Part05 = {
    release: '0.6',
    moduleNames: ['webPush', 'chatTargets'],
    used: usesNotifications,
    needsPostgres: usesNotifications,
    runtime: (model) => [
        ['notifyDelivery.ts', DELIVERY_PATH],
        ['webPush.ts', WEB_PUSH_PATH],
        ...(usesPush(model) ? [['pushSubscriptions.ts', PUSH_PATH] as [string, string]] : []),
        ...(usesChat(model) ? [['chatTargets.ts', CHAT_PATH] as [string, string]] : []),
        // Without the webhook part the channels bring the URL check and the secrets module themselves.
        ...(usesWebhooks(model) ? [] : [['urlCheck.ts', 'src/shared/urlCheck.ts'] as [string, string]]),
        ...(usesWebhooks(model) || needsPersonalStore(model) ? [] : [
            ['secrets.ts', 'src/eventstore/secrets.ts'] as [string, string],
            ['argon.ts', 'src/shared/argon.ts'] as [string, string],
        ]),
    ],
    files: (model, adapter) => [
        [NOTIFY_CHANNELS_PATH, notifyChannelsTs(model, adapter)],
        ...(usesStream(model) ? [[NOTIFY_STREAM_PATH, notifyStreamTs()] as [string, string]] : []),
    ],
    routes: (model) => ({
        imports: [
            "import './notifyChannels.ts';",
            ...(usesStream(model) ? ["import './notifyStream.ts';"] : []),
            ...(usesPush(model) ? ["import { pushRoutes } from './shared/pushSubscriptions.ts';"] : []),
            ...(usesChat(model)
                ? [
                    "import { chatRoutes } from './shared/chatTargets.ts';",
                    "import { CHAT_ADMINS, CHAT_NOTIFICATIONS } from './notifyChannels.ts';",
                ]
                : []),
        ],
        beforeReady: [],
        afterReady: [
            ...(usesPush(model) ? ['pushRoutes(app);'] : []),
            ...(usesChat(model) ? ['chatRoutes(app, CHAT_ADMINS, CHAT_NOTIFICATIONS);'] : []),
        ],
    }),
    bootLines: (model) => ({
        imports: [
            "import { prepareChannels } from './eventstore/notifyDelivery.ts';",
            ...(usesPush(model) ? ["import { checkVapid } from './eventstore/notifyDelivery.ts';"] : []),
            ...(sealsUrls(model)
                ? ["import { checkSecretsKey as checkChannelKey } from './eventstore/secrets.ts';"]
                : []),
        ],
        lines: [
            '// R17-41, R17-42: the push and chat tables beside the notification tables.',
            "await atBoot('notification channels', prepareChannels);",
            ...(sealsUrls(model)
                ? [
                    '// R17-46: push endpoints and chat URLs are sealed with SECRETS_KEY.',
                    "await atBoot('notification secrets', () => checkChannelKey(true));",
                ]
                : []),
            ...(usesPush(model)
                ? ['// R17-40: a push model needs its VAPID settings.', "await atBoot('push', checkVapid);"]
                : []),
        ],
    }),
    healthLines: () => ({
        imports: ["import { notifyHealth } from './eventstore/notifyDelivery.ts';"],
        status: ["notifications: await within(notifyHealth).catch(() => 'ERROR'),"],
    }),
    workerLoops: () => ({
        imports: [
            "import './notifyChannels.ts';",
            "import { startNotifyDelivery } from './eventstore/notifyDelivery.ts';",
        ],
        starts: ['startNotifyDelivery()'],
    }),
    opsVerbs: () => [{
        name: 'notifications',
        usage: 'notifications retry <delivery key>|--failed | notifications rewind <notification>',
        imports: [
            "import './notifyChannels.ts';",
            "import { notificationsVerb } from './eventstore/notifyDelivery.ts';",
        ],
        run: 'notificationsVerb',
    }],
    devRoutes: () => ({
        imports: ["import { notificationsDevView } from '../eventstore/notifyDelivery.ts';"],
        lines: [
            "httpDevRouter.get('/_dev/notifications', async (c: Context) => c.json(await notificationsDevView()));",
        ],
    }),
    systemDoors: (model) => [
        ...(usesPush(model) ? ['notifications/push-key', 'notifications/push-subscriptions'] : []),
        ...(usesChat(model) ? ['notifications/chat-targets'] : []),
    ],
    openapi: addChannelsOpenapi,
    moduleFiles: () => MODULE_FILES,
    envNames: (model): EnvEntry[] => [
        ...(usesPush(model)
            ? [
                {
                    name: 'PUSH_VAPID_PRIVATE_KEY',
                    value: '',
                    comment: 'Web Push: the raw P-256 private key, base64url (32 bytes)',
                },
                { name: 'PUSH_VAPID_SUBJECT', value: '', comment: 'Web Push: a mailto: or https: URL of the sender' },
            ]
            : []),
        ...(sealsUrls(model) && !usesWebhooks(model)
            ? [{ name: 'WEBHOOK_PRIVATE_HOSTS', value: '', comment: 'Push and chat hosts inside the deployment' }]
            : []),
        ...(sealsUrls(model) && ownKey(model)
            ? [{
                name: 'SECRETS_KEY',
                value: '',
                comment: 'Seals push endpoints and chat URLs: 32 bytes, base64 or hex',
            }]
            : []),
    ],
    composeEnv: (model) => [
        ...(usesPush(model) ? ['PUSH_VAPID_PRIVATE_KEY', 'PUSH_VAPID_SUBJECT'] : []),
        ...(sealsUrls(model) && !usesWebhooks(model) ? ['WEBHOOK_PRIVATE_HOSTS'] : []),
        ...(sealsUrls(model) && ownKey(model) ? ['SECRETS_KEY'] : []),
    ],
    composeLocal: (model) => [
        ...(usesPush(model)
            ? [['PUSH_VAPID_PRIVATE_KEY', LOCAL_VAPID_KEY], ['PUSH_VAPID_SUBJECT', LOCAL_VAPID_SUBJECT]] as [
                string,
                string,
            ][]
            : []),
        ...(sealsUrls(model) && ownKey(model) ? [['SECRETS_KEY', LOCAL_SECRETS_KEY] as [string, string]] : []),
    ],
    readme: () => README,
};
