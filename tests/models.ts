// Models a test writes itself, as documents of one domain `lab` with one context `work`.

import type { Json } from './family.ts';

const CORE = 'schema.esdm.io/core/v1';
export const STRING = { type: 'string' };

const object = (properties: Json, required: string[]): Json => ({ type: 'object', properties, required });
const inAggregate = (aggregate: string): Json => ({ domain: 'lab', boundedContext: 'work', aggregate });
const annotated = (annotations: Json): Json =>
    Object.keys(annotations).length === 0 ? {} : {
        metadata: {
            annotations: Object.fromEntries(
                Object.entries(annotations).map(([name, value]) => ['esdm-extensions.io/' + name, value]),
            ),
        },
    };

export const aggregate = (name: string, fields: Json = {}): Json => ({
    apiVersion: CORE,
    kind: 'aggregate',
    name,
    scope: { domain: 'lab', boundedContext: 'work' },
    identifiedBy: { source: 'state', field: 'id' },
    state: object({ id: STRING, ...fields }, ['id']),
});

const ofAggregate = (kind: string) => (of: string, name: string, fields: Json = {}, annotations: Json = {}): Json => ({
    apiVersion: CORE,
    kind,
    name,
    ...annotated(annotations),
    scope: inAggregate(of),
    data: object({ id: STRING, ...fields }, ['id']),
});
export const event = ofAggregate('event');
export const command = (
    of: string,
    name: string,
    publishes: string,
    fields: Json = {},
    annotations: Json = {},
): Json => ({
    ...ofAggregate('command')(of, name, fields, annotations),
    publishes: [publishes],
});

export const at = (aggregate: string, rest: Json): Json => ({ boundedContext: 'work', aggregate, ...rest });

export const readModel = (name: string, columns: Json, projections: [string, string, string?][]): Json => ({
    apiVersion: CORE,
    kind: 'read-model',
    name,
    scope: { domain: 'lab', boundedContext: 'work' },
    paradigm: 'tabular',
    schema: object(columns, Object.keys(columns)),
    projections: projections.map(([of, event, rule]) => at(of, { event, ...(rule === undefined ? {} : { rule }) })),
});

export const policy = (name: string, on: Json, send: Json, annotations: Json = {}): Json => ({
    apiVersion: CORE,
    kind: 'policy',
    name,
    ...annotated(annotations),
    scope: { domain: 'lab' },
    deliveryGuarantee: 'at-least-once',
    idempotency: { owner: 'self', strategy: 'The causation id of the command.' },
    handles: [on],
    emits: [send],
});

/** The model as one file; JSON is YAML. */
export const modelOf = (...documents: Json[]): string =>
    [
        { apiVersion: CORE, kind: 'domain', name: 'lab' },
        { apiVersion: CORE, kind: 'bounded-context', name: 'work', scope: { domain: 'lab' } },
        ...documents,
    ].map((document) => JSON.stringify(document, null, 2)).join('\n---\n') + '\n';
