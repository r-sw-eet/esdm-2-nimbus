// The model of the 0.6.1 tests: a club whose members sign in with the app, show a personal photo and get a mail, with
// places on a map and a reminder after thirty days.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { gateFindings } from '../src/model/gates.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Findings, Model } from '../src/model/types.ts';
import { loadWiring } from '../src/model/wiring.ts';
import type { TargetName } from './family.ts';

// deno-lint-ignore no-explicit-any -- the tests change single values of the documents
export type Docs = Record<string, any>;

const doc = (kind: string, name: string, scope: Record<string, string>, more: Docs = {}): Docs => ({
    apiVersion: 'schema.esdm.io/core/v1',
    kind,
    name,
    ...(Object.keys(scope).length === 0 ? {} : { scope: { domain: 'club', ...scope } }),
    ...more,
});
const annotated = (annotations: Record<string, string>) => ({
    metadata: {
        annotations: Object.fromEntries(Object.entries(annotations).map(([k, v]) => ['esdm-extensions.io/' + k, v])),
    },
});
const data = (properties: Docs, required: string[]) => ({ type: 'object', properties, required });
const none = { type: 'string', 'x-data-class': 'none' };
const open = { type: 'boolean', default: true, 'x-data-class': 'none' };
const email = { type: 'string', 'x-data-class': 'personal', 'x-sign-in': 'name' };
const password = { type: 'string', 'x-data-class': 'secret', 'x-secret': 'hash', 'x-sign-in': 'password' };
const photo = { type: 'string', 'x-data-class': 'personal' };
const context = { boundedContext: 'desk' };
const on = (aggregate: string) => ({ ...context, aggregate });
const event = (aggregate: string, name: string) => ({ ...context, aggregate, event: name });

/** The documents by kind and name; a test changes one before it generates. */
export const clubDocs = (): Docs =>
    Object.fromEntries(
        [
            doc('domain', 'club', {}, annotated({ lang: 'feel', 'acting-as': 'helper' })),
            doc('bounded-context', 'desk', { domain: 'club' }),
            doc('actor', 'member', context, { type: 'human' }),
            doc('actor', 'helper', context, { type: 'human' }),
            doc('aggregate', 'person', context, {
                identifiedBy: { source: 'state', field: 'id' },
                state: data({ id: { type: 'string' }, email: { type: 'string' } }, ['id', 'email']),
            }),
            doc('event', 'joined', on('person'), {
                data: data({ id: none, email, password, open, remindAt: { ...none, format: 'date-time' } }, [
                    'id',
                    'email',
                    'password',
                    'open',
                    'remindAt',
                ]),
            }),
            doc('command', 'join', on('person'), {
                ...annotated({ lifecycle: 'create', 'sign-in': 'register', 'sign-in-actors': 'member' }),
                data: data({ id: none, email, password, remindAt: { ...none, format: 'date-time' } }, [
                    'id',
                    'email',
                    'password',
                    'remindAt',
                ]),
                publishes: ['joined'],
            }),
            doc('event', 'photo-set', on('person'), { data: data({ id: none, photo }, ['id', 'photo']) }),
            doc('command', 'set-photo', on('person'), {
                ...annotated({ lifecycle: 'mutate', actors: 'member', access: 'data.id = caller.subject' }),
                data: data({
                    id: none,
                    photo: { ...photo, ...annotated({ upload: 'image', 'upload-max': '1MB' }) },
                }, ['id', 'photo']),
                publishes: ['photo-set'],
            }),
            doc('read-model', 'people', context, {
                paradigm: 'tabular',
                schema: data({
                    id: { type: 'string' },
                    open: { type: 'boolean' },
                    photo: { type: 'string', ...annotated({ file: 'true' }) },
                }, ['id', 'open']),
                projections: [
                    { ...event('person', 'joined'), rule: 'Insert a row.' },
                    { ...event('person', 'photo-set'), rule: 'Set the photo.' },
                ],
            }),
            doc('query', 'me', context, {
                ...annotated({ actors: 'member', rows: 'row.id = caller.subject and row.open = true' }),
                readModel: 'people',
                result: { type: 'array', items: { type: 'object' } },
            }),
            doc('aggregate', 'locker', context, {
                identifiedBy: { source: 'state', field: 'id' },
                state: data({ id: { type: 'string' }, big: { type: 'boolean' } }, ['id', 'big']),
            }),
            doc('event', 'locker-given', on('locker'), {
                data: data({ id: none, big: { ...none, type: 'boolean' } }, [
                    'id',
                    'big',
                ]),
            }),
            doc('event', 'locker-checked', on('locker'), { data: data({ id: none }, ['id']) }),
            doc('command', 'give-locker', on('locker'), {
                ...annotated({ lifecycle: 'create' }),
                data: data({ id: { type: 'string' }, big: { type: 'boolean', default: false } }, ['id']),
                publishes: ['locker-given'],
            }),
            doc('command', 'check-locker', on('locker'), {
                ...annotated({ lifecycle: 'mutate' }),
                data: data({ id: { type: 'string' } }, ['id']),
                publishes: ['locker-checked'],
            }),
            doc('policy', 'locker-for-person', {}, {
                ...annotated({ lang: 'feel', mapping: '{ id: id, big: if id = "big" then true else null }' }),
                scope: { domain: 'club' },
                deliveryGuarantee: 'at-least-once',
                idempotency: { owner: 'self', strategy: 'One locker per person.' },
                handles: [event('person', 'joined')],
                emits: [{ ...on('locker'), command: 'give-locker' }],
            }),
            doc('process-manager', 'locker-check', {}, {
                ...annotated({ lang: 'feel' }),
                scope: { domain: 'club' },
                deliveryGuarantee: 'at-least-once',
                idempotency: { owner: 'self', strategy: 'The instance skips an event it applied.' },
                correlatedBy: { source: 'event-field', field: 'id' },
                state: data(
                    {
                        id: { type: 'string' },
                        due: { type: 'string', format: 'date-time' },
                        done: { type: 'boolean', default: false },
                    },
                    [],
                ),
                startsWhen: [event('person', 'joined')],
                endsWhen: [{ name: 'done', condition: 'state.done = true' }],
                timers: [{ name: 'check', at: 'due' }],
                reactions: [
                    {
                        when: event('person', 'joined'),
                        rule: '{ set: { due: event.remindAt } }',
                        setTimers: ['check'],
                    },
                    {
                        when: { timer: 'check' },
                        rule: '{ emit: { "check-locker": { id: state.id } } }',
                        emits: [{ ...on('locker'), command: 'check-locker' }],
                    },
                    { when: event('locker', 'locker-checked'), rule: '{ set: { done: true } }' },
                ],
            }),
            doc('external-system', 'post', {}, {
                scope: { domain: 'club' },
                direction: 'outbound',
                category: 'mail',
                capabilities: ['send'],
            }),
            doc('event-handler', 'welcome', {}, {
                scope: { domain: 'club' },
                deliveryGuarantee: 'at-least-once',
                idempotency: { owner: 'downstream', strategy: 'key' },
                handles: [event('person', 'joined')],
                sideEffects: [{ type: 'external-call', externalSystem: 'post', rule: 'call post: send' }],
            }),
            doc('aggregate', 'place', context, {
                identifiedBy: { source: 'state', field: 'id' },
                state: data({ id: { type: 'string' }, name: { type: 'string' } }, ['id', 'name']),
            }),
            ...['event', 'command'].map((kind) =>
                doc(kind, kind === 'event' ? 'place-added' : 'add-place', on('place'), {
                    ...(kind === 'event' ? {} : { ...annotated({ lifecycle: 'create' }), publishes: ['place-added'] }),
                    data: data({
                        id: none,
                        name: none,
                        lat: { ...none, type: 'number' },
                        lng: { ...none, type: 'number' },
                    }, ['id', 'name']),
                })
            ),
            doc('read-model', 'places', context, {
                ...annotated({ 'search-fields': 'name', 'geo-point': 'lat, lng' }),
                paradigm: 'search-index',
                schema: data({
                    id: { type: 'string' },
                    name: { type: 'string' },
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                }, ['id', 'name', 'lat', 'lng']),
                projections: [{ ...event('place', 'place-added'), rule: 'Insert a row.' }],
            }),
            doc('query', 'find-places', context, {
                readModel: 'places',
                paradigm: 'search-index',
                parameters: data({
                    q: { type: 'string', maxLength: 50 },
                    near: { type: 'string' },
                    sort: { type: 'string', enum: ['name', 'distance'], default: 'name' },
                }, []),
                result: { type: 'array', items: { type: 'object' } },
            }),
        ].map((d) => [`${d.kind} ${d.name}`, d]),
    );

const AUTH = `auth:
  issue:
    privateKey: \${AUTH_PRIVATE_KEY}
    accessMinutes: 60
    refreshDays: 30
  audience: club
`;
const POST = `system: post
base-url: \${POST_URL}
calls:
  send:
    method: POST
    path: /mail
    body:
      to: { type: string, from: event.email }
`;

/** The club of the documents, handed to `use` while its files are there: the emission reads auth.yaml again. */
const withClub = async <T>(docs: Docs, use: (model: Model) => T): Promise<T> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v061-' });
    try {
        await Deno.mkdir(`${dir}/model/external-systems/outbound`, { recursive: true });
        const text = Object.values(docs).map((d) => JSON.stringify(d)).join('\n---\n');
        await Deno.writeTextFile(`${dir}/model/club.esdm.yaml`, text);
        await Deno.writeTextFile(`${dir}/auth.yaml`, AUTH);
        await Deno.writeTextFile(`${dir}/model/external-systems/outbound/post.yaml`, POST);
        const model = createModel(await loadDirectory(`${dir}/model`));
        model.wiring = await loadWiring(`${dir}/model`, null);
        model.auth = await loadAuth(`${dir}/model`, null);
        return use(model);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** The findings of the club after a change. */
export const clubFindings = async (change: (docs: Docs) => void = () => {}): Promise<Findings> => {
    const docs = clubDocs();
    change(docs);
    return await withClub(docs, gateFindings);
};

/** The generated files of the club. */
export const clubApp = async (target: TargetName): Promise<Map<string, string>> => {
    const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
    return await withClub(clubDocs(), (model) => adapter.generate(model, { appName: 'club' }).files());
};
