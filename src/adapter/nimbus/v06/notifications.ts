// Notifications (0020, R17-23 to R17-29, R17-32 to R17-37, R17-45 to R17-48): the compiled documents, one subscription
// each, the directory, the inbox and preference doors, forget and the client contract; delivery is a later part.

import { type FeelNode, readFeel } from '../../../feel/feel.ts';
import { readHole, splitHoles, usesTemplates } from '../../../lint/v06/mailTemplate.ts';
import {
    CALLER_TYPE,
    holeScope,
    noticeLocales,
    notificationsOf,
    type NotifyDoc,
    readLink,
    usesNotifications,
    valueScope,
} from '../../../lint/v06/notifications.ts';
import type { Model } from '../../../model/types.ts';
import { camel } from '../../../support/str.ts';
import { compileFeel, feelImport, type Scope } from '../feelTs.ts';
import { hooked, type OpenapiParts, type Part05, v05On, v06On } from '../parts.ts';
import { relImport } from '../queryEmitter.ts';
import { q } from '../quote.ts';
import { APP_ROLE_PATH, APP_ROLE_SCRIPT, needsPersonalStore } from '../storeEmitter.ts';
import { FLAGS_PATH, flagsLiteral, whenPredicate, WRITE_PATH } from '../systemEmitter.ts';

export const NOTIFY_MODEL_PATH = 'src/notifyModel.ts';
const MAIL_RENDER_PATH = 'src/shared/mailRender.ts';
const INBOX_PATH = 'src/shared/inbox.ts';
const FEED_PATH = 'src/eventstore/notifyFeed.ts';

/** The subscription id of a notification (R17-28). */
export const subscriptionId = (name: string): string => `notification:${name}`;

const VALUE_ROOTS: Scope = (name) => ['event', 'caller'].includes(name) ? name : undefined;
const HOLE_ROOTS: Scope = (name) => ['event', 'caller', 'recipient'].includes(name) ? 'v.' + name : undefined;

/** The feed handler of a notification, such as `notifyInquiryReceived`. */
export const handlerName = (name: string): string => 'notify' + camel('x-' + name).slice(1);

/** The pieces of a template text: literals and hole functions. */
const pieces = (text: string, doc: NotifyDoc): string => {
    const out: string[] = [];
    for (const piece of splitHoles(text).pieces) {
        if ('text' in piece) out.push(q(piece.text));
        else out.push(`(v) => ${compileFeel(readHole(piece.source, holeScope(doc)).node!, HOLE_ROOTS)}`);
    }
    return `[${out.join(', ')}]`;
};

const linkPieces = (link: string, doc: NotifyDoc): string =>
    `[${
        readLink(link, holeScope(doc)).parts!.map((node: FeelNode) =>
            node.t === 'str' ? q(node.v) : `(v) => ${compileFeel(node, HOLE_ROOTS)}`
        ).join(', ')
    }]`;

const valueFn = (source: string, doc: NotifyDoc): string =>
    `(event, caller) => ${compileFeel(readFeel(source, valueScope(doc)).node!, VALUE_ROOTS)}`;

/** `when`: a predicate over event and caller, through the flag gate of a reaction when it reads flags. */
const whenFn = (model: Model, doc: NotifyDoc): string => {
    if (doc.when === null) return 'null';
    const holds = whenPredicate(model, doc.when, {
        event: { type: valueScope(doc).event, ts: 'event' },
        caller: { type: CALLER_TYPE, ts: 'caller' },
    });
    return /\bflags\b/.test(holds.replace(/'[^']*'/g, ''))
        ? `(event, caller, id) => reactionGate(${
            q(subscriptionId(doc.name))
        }, id, ${flagsLiteral}, (flags) => ${holds})`
        : `(event, caller) => ${holds}`;
};

const specLines = (model: Model, doc: NotifyDoc): string[] => {
    const notice = doc.notice!;
    const erased = Object.fromEntries(
        Object.entries((notice['erased'] ?? {}) as Record<string, unknown>).filter(([, v]) => typeof v === 'string'),
    );
    return [
        '    {',
        `        name: ${q(doc.name)},`,
        `        type: ${q(doc.event!.type)},`,
        `        when: ${whenFn(model, doc)},`,
        `        tenant: ${doc.tenant === null ? 'null' : valueFn(doc.tenant, doc)},`,
        '        rules: [',
        ...doc.rules.map((rule) =>
            rule.kind === 'subject'
                ? `            { kind: 'subject', of: ${valueFn(rule.source, doc)} },`
                : rule.kind === 'actors'
                ? `            { kind: 'actors', actors: [${rule.actors.map(q).join(', ')}] },`
                : "            { kind: 'record-callers' },"
        ),
        '        ],',
        `        notifyCaller: ${doc.notifyCaller},`,
        '        channels: [',
        ...doc.channels.map((channel) =>
            `            { name: ${q(channel.name)}, on: ${channel.on}, locked: ${channel.locked} },`
        ),
        '        ],',
        '        notice: {',
        `            defaultLocale: ${q(String(notice['default-locale']))},`,
        '            locales: {',
        ...noticeLocales(notice).flatMap(([code, block]) => [
            `                ${q(code)}: {`,
            `                    title: ${pieces(String(block['title']), doc)},`,
            `                    text: ${pieces(String(block['text']), doc)},`,
            `                    html: ${typeof block['html'] === 'string' ? pieces(block['html'], doc) : 'null'},`,
            '                },',
        ]),
        '            },',
        `            erased: ${JSON.stringify(erased)},`,
        `            link: ${typeof notice['link'] === 'string' ? linkPieces(notice['link'], doc) : 'null'},`,
        '        },',
        '    },',
    ];
};

/** The generated `src/notifyModel.ts`: the compiled documents, the event reads and one feed handler each. */
export const notifyModelTs = (model: Model): string => {
    const docs = notificationsOf(model);
    const personalFields = Object.fromEntries(
        docs.filter((doc) => doc.event !== null).map((doc) => [
            doc.event!.type,
            doc.event!.data.fields.filter((f) => f.dataClass === 'personal').map((f) => f.name).sort(),
        ]),
    );
    const specs = docs.flatMap((doc) => specLines(model, doc));
    const body = specs.join('\n');
    const flags = body.includes('reactionGate(');
    return [
        '// The notifications of the model (0020, R17-23 to R17-32), compiled; generated.',
        '',
        ...feelImport(body, relImport(NOTIFY_MODEL_PATH, 'src/shared/feel.ts')),
        "import { configureNotifications, ERASED, type Fed, notify, type NotifySpec, type Rec } from './eventstore/notifyFeed.ts';",
        "import { load, type StoreEvent, storeEventToNimbusEvent } from './eventstore/store.ts';",
        ...(flags
            ? [
                `import { flagsReady, flagValues } from '${relImport(NOTIFY_MODEL_PATH, FLAGS_PATH)}';`,
                `import { reactionGate } from '${relImport(NOTIFY_MODEL_PATH, WRITE_PATH)}';`,
            ]
            : []),
        '',
        '/** Each notification document, by name. */',
        'export const NOTIFICATIONS: readonly NotifySpec[] = [',
        ...specs,
        '];',
        '',
        '/** R17-32: the personal fields of each `on` type; the store gives an erased one as null. */',
        `const PERSONAL: Record<string, readonly string[]> = ${JSON.stringify(personalFields)};`,
        '',
        'const joined = (type: string, data: Rec): Rec => {',
        '    const out: Rec = { ...data };',
        '    for (const field of PERSONAL[type] ?? []) if (out[field] === null) out[field] = ERASED;',
        '    return out;',
        '};',
        '',
        'type Stored = { id: unknown; type: string; subject: string; data?: unknown; caller?: unknown };',
        '',
        '/** A stored event as the notifications read it. */',
        'const fedOf = (stored: StoreEvent): Fed => {',
        '    const event = storeEventToNimbusEvent(stored) as unknown as Stored;',
        '    const id = String(event.id);',
        '    return {',
        '        id,',
        '        type: event.type,',
        '        subject: event.subject,',
        '        data: joined(event.type, (event.data ?? {}) as Rec),',
        '        caller: { ...((event.caller ?? {}) as Rec) },',
        '    };',
        '};',
        '',
        'const callerOf = (stored: StoreEvent): Rec => ((storeEventToNimbusEvent(stored) as unknown as Stored).caller ?? {}) as Rec;',
        '',
        'configureNotifications({',
        '    specs: NOTIFICATIONS,',
        '    loadEvent: async (subject, id) => {',
        '        for await (const stored of load(subject)) {',
        '            if (String(storeEventToNimbusEvent(stored).id) === id) return fedOf(stored);',
        '        }',
        '        return null;',
        '    },',
        '    recordCallers: async (subject, id) => {',
        '        const callers = new Set<string>();',
        '        for await (const stored of load(subject)) {',
        '            const who = callerOf(stored).subject;',
        "            if (typeof who === 'string') callers.add(who);",
        '            if (String(storeEventToNimbusEvent(stored).id) === id) break;',
        '        }',
        '        return [...callers];',
        '    },',
        '    recordTenant: async (subject) => {',
        '        for await (const stored of load(subject)) {',
        '            const tenant = callerOf(stored).tenant;',
        "            return typeof tenant === 'string' ? tenant : null;",
        '        }',
        '        return null;',
        '    },',
        '});',
        '',
        '/** One lane: the rows of a notification are written in store order. */',
        "export const notifyKey = (_stored: StoreEvent): string | null => 'notify';",
        ...docs.flatMap((doc, i) => [
            '',
            `export const ${handlerName(doc.name)} = async (stored: StoreEvent): Promise<void> => {`,
            `    await notify(NOTIFICATIONS[${i}], fedOf(stored));`,
            '};',
        ]),
        '',
    ].join('\n');
};

/** Whether the notifications can be compiled: the lint refuses the generation otherwise. */
const compiles = (model: Model): boolean =>
    notificationsOf(model).every((doc) => doc.event !== null && doc.notice !== null);

// ---- the client contract (R17-47) ----

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

const ERROR = { $ref: '#/components/schemas/Error' };
const errorAnswer = (description: string): Json => ({
    description,
    content: { 'application/json': { schema: ERROR } },
});
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const okAnswer = (schema: Json): Json => ({
    description: 'done',
    headers: { 'Cache-Control': { schema: { type: 'string', const: 'private, no-store' } } },
    content: { 'application/json': { schema } },
});
const ANSWERS: Json = {
    '400': errorAnswer('invalid input: an issue with its path and rule, or a bad parameter (INVALID_PARAMETER)'),
    '401': errorAnswer('no token, or a token that fails a check (0004)'),
    '403': errorAnswer('an acting token on a door that refuses it (ACTING_AS_REFUSED)'),
    '409': errorAnswer('a locked channel cannot be turned off (PREFERENCE_LOCKED)'),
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
const TEXT = { type: 'string' };
const PERSONAL = { type: 'string', enum: ['inbox', 'mail', 'push', 'host-feed'] };
const SECURITY = [{ bearerAuth: [] }];

/** R17-47: the inbox and preference doors with NotificationItem, NotificationPage and NotificationPreferences. */
export const addNotifyOpenapi = (model: Model, doc: OpenapiParts): void => {
    const names = { type: 'string', enum: notificationsOf(model).map((n) => n.name) };
    doc.schemas.NotificationItem = {
        type: 'object',
        required: ['id', 'notification', 'title', 'text', 'link', 'createdAt', 'readAt'],
        properties: {
            id: { type: 'string', format: 'uuid' },
            notification: names,
            title: TEXT,
            text: TEXT,
            link: { type: ['string', 'null'] },
            createdAt: { type: 'string', format: 'date-time' },
            readAt: { type: ['string', 'null'], format: 'date-time' },
        },
    };
    doc.schemas.NotificationPage = {
        type: 'object',
        required: ['items', 'total', 'unread'],
        properties: {
            items: { type: 'array', items: ref('NotificationItem') },
            total: { type: 'integer', minimum: 0 },
            unread: { type: 'integer', minimum: 0 },
        },
    };
    doc.schemas.NotificationPreferences = {
        type: 'object',
        required: ['locale', 'notifications'],
        properties: {
            locale: TEXT,
            notifications: {
                type: 'array',
                items: {
                    type: 'object',
                    required: ['notification', 'channels'],
                    properties: {
                        notification: names,
                        channels: {
                            type: 'array',
                            items: {
                                type: 'object',
                                required: ['channel', 'on', 'locked'],
                                properties: { channel: PERSONAL, on: { type: 'boolean' }, locked: { type: 'boolean' } },
                            },
                        },
                    },
                },
            },
        },
    };
    const tag = { tags: ['notifications'], security: SECURITY };
    const json = (schema: Json): Json => ({ required: true, content: { 'application/json': { schema } } });
    doc.paths['/notifications'] = {
        get: {
            operationId: 'list-notifications',
            ...tag,
            parameters: [
                { name: 'unread', in: 'query', required: false, schema: { type: 'boolean' } },
                { name: 'page', in: 'query', required: false, schema: { type: 'integer', minimum: 1, default: 1 } },
                {
                    name: 'pageSize',
                    in: 'query',
                    required: false,
                    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
                },
            ],
            responses: answers(ref('NotificationPage'), ['400', '401', '429', '503']),
        },
    };
    doc.paths['/notifications/read'] = {
        post: {
            operationId: 'read-notifications',
            ...tag,
            requestBody: json({
                oneOf: [
                    {
                        type: 'object',
                        required: ['ids'],
                        additionalProperties: false,
                        properties: { ids: { type: 'array', minItems: 1, maxItems: 100, items: TEXT } },
                    },
                    {
                        type: 'object',
                        required: ['all'],
                        additionalProperties: false,
                        properties: { all: { type: 'boolean', const: true } },
                    },
                ],
            }),
            responses: answers(
                { type: 'object', required: ['marked'], properties: { marked: { type: 'integer', minimum: 0 } } },
                ['400', '401', '403', '429', '503'],
            ),
        },
    };
    doc.paths['/notifications/preferences'] = {
        get: {
            operationId: 'get-notification-preferences',
            ...tag,
            responses: answers(ref('NotificationPreferences'), ['401', '403', '429', '503']),
        },
        put: {
            operationId: 'set-notification-preferences',
            ...tag,
            requestBody: json({
                type: 'object',
                additionalProperties: false,
                properties: {
                    locale: { type: 'string', maxLength: 35 },
                    channels: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['notification', 'channel', 'on'],
                            properties: { notification: names, channel: PERSONAL, on: { type: 'boolean' } },
                        },
                    },
                },
            }),
            responses: answers(ref('NotificationPreferences'), ['400', '401', '403', '409', '429', '503']),
        },
    };
};

// ---- the part ----

const README = `## Notifications

- Each \`*.notify.yaml\` document has its own subscription (\`notification:<name>\`), which starts at the newest event.
  For each event of its \`on\` type it checks \`when\`, resolves the recipients and their channels, and writes one inbox
  row per recipient and one delivery row per outside delivery, in one transaction; a second run writes nothing new.
- Recipients by \`actors\` come from \`notification_directory\`: every authenticated request notes its caller there
  (at most once an hour), as do a role grant and an own sign-in account. A person who never called the app is not
  known.
- \`GET /notifications\` (\`unread\`, \`page\`, \`pageSize\`) answers the caller's inbox, rendered on each read in the
  caller's locale; \`POST /notifications/read\` takes \`{ids}\` or \`{all: true}\`; \`GET\` and \`PUT
  /notifications/preferences\` read and set the channels and the locale. An acting token reads the inbox only.
- The inbox keeps references, never text: after a forget, a value of the forgotten person renders as the template's
  \`erased\` text, and the forgotten person's inbox, choices and directory rows are deleted. \`ops rebuild\` leaves the
  notification tables alone. The tables live in PostgreSQL on both targets (\`PG_URL\` on EventSourcingDB).`;

export const notificationsPart: Part05 = {
    release: '0.6',
    moduleNames: ['notifications'],
    used: usesNotifications,
    needsPostgres: usesNotifications,
    runtime: (model) => [
        ['notifyFeed.ts', FEED_PATH],
        ['inbox.ts', INBOX_PATH],
        ...(needsPersonalStore(model) ? [] : [['pgDb.ts', 'src/eventstore/db.ts'] as [string, string]]),
    ],
    files: (model) => [
        ...(compiles(model) ? [[NOTIFY_MODEL_PATH, notifyModelTs(model)] as [string, string]] : []),
        // The inbox renders with the holes of 0014; an app without a mail template gets the module here.
        ...(usesTemplates(model) ? [] : [[
            MAIL_RENDER_PATH,
            hooked(Deno.readTextFileSync(new URL('../runtime/mailRender.ts', import.meta.url)), v05On(), v06On()),
        ] as [string, string]]),
    ],
    install: () => ({
        imports: ["import { installDirectory } from './eventstore/notifyFeed.ts';"],
        lines: [
            '// R17-26: every authenticated request notes its caller in the notification directory.',
            'installDirectory();',
        ],
    }),
    routes: () => ({
        imports: ["import './notifyModel.ts';", "import { inboxRoutes } from './shared/inbox.ts';"],
        beforeReady: [],
        afterReady: ['inboxRoutes(app);'],
    }),
    bootLines: (model) => ({
        imports: [
            "import { prepareNotifications } from './eventstore/notifyFeed.ts';",
            ...(needsPersonalStore(model) ? ["import { forgetForgotten } from './eventstore/notifyFeed.ts';"] : []),
        ],
        lines: [
            '// R17-46: the notification tables in PostgreSQL (exit 78 without it).',
            "await atBoot('notifications', prepareNotifications);",
            ...(needsPersonalStore(model)
                ? [
                    '// R17-45: every forgotten subject loses its notification rows again.',
                    "if (appRole !== 'api') await atBoot('notifications forget', forgetForgotten);",
                ]
                : []),
        ],
    }),
    subscriptions: (model) =>
        notificationsOf(model).filter((doc) => doc.event !== null).map((doc) => ({
            id: subscriptionId(doc.name),
            kind: 'part' as const,
            item: doc.name,
            start: 'end' as const,
            subject: '/',
            types: [doc.event!.type],
            module: './notifyModel.ts',
            key: 'notifyKey',
            handle: handlerName(doc.name),
        })),
    forgetLines: () => ({
        imports: ["import { forgetNotifications } from './notifyFeed.ts';"],
        lines: [
            '    // R17-45: the forgotten recipient loses the inbox, choices, locale and directory rows.',
            '    await forgetNotifications(subject);',
        ],
    }),
    systemDoors: () => ['notifications', 'notifications/read', 'notifications/preferences'],
    openapi: addNotifyOpenapi,
    catalog: (model) => ({
        notifications: notificationsOf(model).map((doc) => ({
            name: doc.name,
            on: doc.raw['on'] ?? null,
            when: doc.when,
            tenant: doc.tenant,
            recipients: doc.raw['recipients'] ?? [],
            channels: Object.fromEntries(doc.channels.map((channel) => [channel.name, channel.raw])),
        })),
    }),
    moduleFiles: () => ({ notifications: [NOTIFY_MODEL_PATH, FEED_PATH, INBOX_PATH, 'src/shared/notifyHooks.ts'] }),
    readme: () => README,
    finish: (_model, files) => (files.has(APP_ROLE_PATH) ? [] : [[APP_ROLE_PATH, APP_ROLE_SCRIPT]]),
};
