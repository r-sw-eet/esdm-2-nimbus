// Live app events (0016, R17-67 to R17-77): the stream door `GET /events/stream` of `stream-actors`, one store feed
// per API process (runtime/streamHub.ts) fanned out to the connections of every HTTP isolate (runtime/streamDoor.ts),
// the envelope of 0015, the `stream-access` rule, the catalog entry and the client contract.

import { ANONYMOUS_ACTOR } from '../../../model/marks.ts';
import type { Event, Model } from '../../../model/types.ts';
import { readStreamAccess, streamAccess, streamActors, usesStream } from '../../../lint/v06/stream.ts';
import { compileFeel } from '../feelTs.ts';
import type { OpenapiParts, Part05 } from '../parts.ts';
import { q } from '../quote.ts';
import { deliverableTypes, envelopeData, envelopeName, usesWebhooks } from './webhooks.ts';

export const STREAM_MODEL_PATH = 'src/streamModel.ts';
export const STREAM_DOOR = 'events-stream';
export const STREAM_PATH = '/events/stream';

/** The door's actors as the gate reads them: null when `anonymous` opens it to everyone (R17-67). */
export const doorActors = (model: Model): string[] | null => {
    const actors = streamActors(model) ?? [];
    return actors.includes(ANONYMOUS_ACTOR) ? null : actors;
};

/** The data fields the envelope leaves out: personal, secret and custom fields (R17-59). */
const hiddenFields = (event: Event): string[] =>
    event.data.fields.filter((field) =>
        field.customFields !== null || field.dataClass === 'personal' || field.dataClass === 'secret'
    ).map((field) => field.name);

/** R17-73: the `stream-access` rule compiled to its raw FEEL answer over `event` and `caller`; null without one. */
export const accessRule = (model: Model): string | null => {
    const rule = streamAccess(model);
    if (rule === null) return null;
    const { node, errors } = readStreamAccess(rule);
    if (node === null || errors.length > 0) return null;
    return compileFeel(node, (name) => (name === 'event' || name === 'caller' ? name : undefined));
};

/** The generated `src/streamModel.ts`: the door's actors, the deliverable types and how the hub reads them. */
export const streamModelTs = (model: Model): string => {
    const actors = doorActors(model);
    const rule = accessRule(model);
    return [
        '// The live event stream of the model (R17-67 to R17-73): who may listen, what is sent, how it is read; generated.',
        '',
        "import { head, load, observe, type StoreEvent, storeEventToNimbusEvent } from './eventstore/store.ts';",
        ...(rule === null ? [] : ["import type { Caller } from './shared/caller.ts';"]),
        ...(rule !== null && rule.includes('feel.') ? ["import * as feel from './shared/feel.ts';"] : []),
        "import { configureStream, deliverableItem, type StreamItem } from './shared/streamHub.ts';",
        "import { currentVersion, storedTypes } from './shared/upcast.ts';",
        '',
        '/** The actors of the stream door (`stream-actors`, R17-67); null: the door is public. */',
        `export const STREAM_ACTORS: readonly string[] | null = ${
            actors === null ? 'null' : `[${actors.map(q).join(', ')}]`
        };`,
        '',
        '/** Each deliverable stored type with the data fields its envelope leaves out (R17-59). */',
        'const DELIVERABLE: Readonly<Record<string, readonly string[]>> = {',
        ...deliverableTypes(model).map((event) => `    ${q(event.type)}: [${hiddenFields(event).map(q).join(', ')}],`),
        '};',
        '',
        'const STORED_TYPES = storedTypes(Object.keys(DELIVERABLE));',
        '',
        "/** The record tenant: the caller tenant of the record's first event (R15-67, R17-73); it never changes. */",
        'const tenants = new Map<string, string | null>();',
        'const recordTenant = async (subject: string): Promise<string | null> => {',
        '    if (tenants.has(subject)) return tenants.get(subject)!;',
        '    let tenant: string | null = null;',
        '    for await (const stored of load(subject)) {',
        '        const first = storeEventToNimbusEvent(stored) as { caller?: { tenant?: string | null } };',
        '        tenant = first.caller?.tenant ?? null;',
        '        break;',
        '    }',
        '    if (tenants.size >= 10_000) tenants.clear();',
        '    tenants.set(subject, tenant);',
        '    return tenant;',
        '};',
        '',
        'const item = async (stored: unknown): Promise<StreamItem | null> => {',
        '    const event = storeEventToNimbusEvent(stored as StoreEvent);',
        '    const hidden = DELIVERABLE[event.type];',
        '    if (hidden === undefined) return null;',
        "    const subject = event.subject.split('/').slice(2).join('/');",
        '    const data = (event.data ?? {}) as Record<string, unknown>;',
        '    return deliverableItem(',
        '        { id: String(event.id), source: event.source, type: event.type, subject, time: event.time, data },',
        '        currentVersion(event.type),',
        '        hidden,',
        '        await recordTenant(event.subject),',
        '    );',
        '};',
        '',
        'configureStream({',
        '    types: Object.keys(DELIVERABLE),',
        '    head,',
        "    feed: (after, signal) => observe(after, { subject: '/', types: STORED_TYPES }, signal),",
        '    item,',
        rule === null
            ? '    access: null,'
            : `    access: (event: Record<string, unknown>, caller: Caller): unknown => ${rule},`,
        '});',
        '',
    ].join('\n');
};

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

const ERROR = { $ref: '#/components/schemas/Error' };
const errorAnswer = (description: string): Json => ({
    description,
    content: { 'application/json': { schema: ERROR } },
});
const retrying = (description: string): Json => ({
    description,
    headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'seconds' } },
    content: { 'application/json': { schema: ERROR } },
});

/** The three parameters and the resume header of R17-69, R17-72. */
const PARAMETERS = (types: string[]): Json[] => [
    {
        name: 'types',
        in: 'query',
        required: false,
        description: 'a comma list of the types to send; default every deliverable type',
        schema: { type: 'string' },
        ...(types.length === 0 ? {} : { example: types.join(',') }),
    },
    {
        name: 'subject',
        in: 'query',
        required: false,
        description: 'a record id: only events whose envelope subject equals it',
        schema: { type: 'string', minLength: 1 },
    },
    {
        name: 'after',
        in: 'query',
        required: false,
        description: 'a store event id to resume after, the same as Last-Event-ID',
        schema: { type: 'string' },
    },
    {
        name: 'Last-Event-ID',
        in: 'header',
        required: false,
        description: 'the id of the last event the client saw; the stream first sends what it missed',
        schema: { type: 'string' },
    },
];

/** R17-77: the stream operation of the client contract. */
const addOpenapi = (model: Model, doc: OpenapiParts): void => {
    const types = deliverableTypes(model).map((event) => event.type);
    doc.paths[STREAM_PATH] = {
        get: {
            operationId: STREAM_DOOR,
            tags: ['events'],
            description: 'Server-Sent Events: one message per stored deliverable event, its data the envelope of a ' +
                'webhook delivery; `event: resume-lost` and `event: end` (reason token, shutdown or slow) are control ' +
                'messages.',
            ...(doorActors(model) === null ? {} : { security: [{ bearerAuth: [] }] }),
            parameters: PARAMETERS(types),
            responses: {
                '200': {
                    description: 'the stream; it starts with `retry:` and sends `: keep-alive` when quiet',
                    headers: {
                        'Cache-Control': { schema: { type: 'string', const: 'no-store' } },
                        'X-Accel-Buffering': { schema: { type: 'string', const: 'no' } },
                    },
                    content: { 'text/event-stream': { schema: { type: 'string' } } },
                },
                '400': errorAnswer('a parameter is unknown or its value is not valid (INVALID_PARAMETER)'),
                '401': errorAnswer('no token, or a token that fails a check (0004)'),
                '403': errorAnswer('the caller may not listen'),
                '429': retrying('too many requests, or the caller holds the most open streams (TOO_MANY_STREAMS)'),
                '503': retrying('the process holds the most open streams (BUSY), or a store is not available'),
            },
        },
    };
    for (const event of deliverableTypes(model)) {
        doc.schemas[envelopeName(event.type)] ??= {
            type: 'object',
            required: ['specversion', 'id', 'source', 'type', 'subject', 'time', 'datacontenttype', 'data'],
            properties: {
                specversion: { type: 'string', const: '1.0' },
                id: { type: 'string' },
                source: { type: 'string' },
                type: { type: 'string', const: event.type },
                subject: { type: 'string' },
                time: { type: 'string', format: 'date-time' },
                datacontenttype: { type: 'string', const: 'application/json' },
                dataversion: { type: 'integer', minimum: 2 },
                data: envelopeData(event),
            },
        };
    }
};

const README = `## Live app events

- \`GET /events/stream\` answers Server-Sent Events: one message per deliverable event after it is stored, in store
  order, its \`id:\` the store event id and its \`data:\` the CloudEvents envelope of a webhook delivery. Parameters:
  \`types\` (a comma list, default every deliverable type), \`subject\` (one record) and \`after\` (an event id).
- The door takes \`Authorization: Bearer\` (read it with \`fetch\`; \`EventSource\` fits a public stream only). A
  caller sees the events of its tenant's records, and only those the domain's \`stream-access\` rule allows.
- A client that reconnects with \`Last-Event-ID\` first gets what it missed (up to 1000 store events back); for an id
  further back it gets \`event: resume-lost\` and reads the state through the queries. \`event: end\` says why the app
  ended a stream: \`token\` (expired or ended), \`shutdown\` or \`slow\` (a client that does not read).
- At most 5 open streams per caller and 1000 per API process; the process reads the store once for all of them. A
  proxy in front must not buffer the answer (\`X-Accel-Buffering: no\` is set) and must allow idle connections longer
  than the 15 s keep-alive.`;

const MODULE_FILES = [STREAM_MODEL_PATH, 'src/shared/streamHub.ts', 'src/shared/streamDoor.ts'];

export const streamPart: Part05 = {
    release: '0.6',
    moduleNames: ['stream'],
    used: usesStream,
    runtime: () => [
        ['streamHub.ts', 'src/shared/streamHub.ts'],
        ['streamDoor.ts', 'src/shared/streamDoor.ts'],
    ],
    files: (model: Model) => [[STREAM_MODEL_PATH, streamModelTs(model)]],
    routes: () => ({
        imports: [
            "import { STREAM_ACTORS } from './streamModel.ts';",
            "import { streamRoutes } from './shared/streamDoor.ts';",
        ],
        beforeReady: ['streamRoutes(app, STREAM_ACTORS);'],
        afterReady: [],
    }),
    onShutdown: () => ({
        imports: ["import { endStreams } from './shared/streamHub.ts';"],
        lines: [
            '// R17-75: every stream says `end` with reason shutdown before the server stops.',
            'await endStreams();',
        ],
    }),
    systemDoors: () => [STREAM_DOOR],
    catalog: (model) => ({
        stream: {
            path: STREAM_PATH,
            door: STREAM_DOOR,
            actors: streamActors(model),
            parameters: ['types', 'subject', 'after'],
            types: deliverableTypes(model).map((event) => event.type),
        },
        // 0016 section 5: the deliverable types are 0015's listing; an app without webhook doors lists them here.
        ...(usesWebhooks(model) ? {} : {
            deliverable: deliverableTypes(model).map((event) => ({ type: event.type, data: envelopeData(event) })),
        }),
    }),
    openapi: addOpenapi,
    moduleFiles: () => ({ stream: MODULE_FILES }),
    readme: () => README,
};
