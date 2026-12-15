// Model versioning (0018): the `versions` documents of a model read into one plan, which the lint (R17-105), the lock
// file (R17-104) and the generated tables of the app (R17-90 to R17-103) share.

import { parseFeel } from '../../feel/feel.ts';
import type { FeelNode } from '../../feel/parser.ts';
import type { Aggregate, Field, Model, Query, Schema } from '../../model/types.ts';

export const VERSIONS_API = 'schema.esdm.io/versions/v1';

/** One step of R17-91, as written; `value` and `back` are 0002 expressions. */
export type Step =
    | { op: 'rename'; from: string; to: string }
    | { op: 'add'; field: string; value: string }
    | { op: 'remove'; field: string; back: string | null }
    | { op: 'convert'; field: string; type: string; value: string; back: string | null }
    | { op: 'was'; type: string };

/** The versions of one event (an event document of R17-90). */
export interface EventVersions {
    /** The event's name in the model, such as `customer-registered`. */
    event: string;
    aggregate: Aggregate | null;
    /** The stored type, `<domain>.<aggregate>.<event>`. */
    type: string;
    current: number;
    /** Steps per version, 2 to `current` (without the `was` steps). */
    steps: Map<number, Step[]>;
    /** The earlier names of the event (`was`), as written. */
    was: string[];
    /** The document's name, for the findings. */
    document: string;
}

/** An older API version: its dates as `YYYY-MM-DD` (UTC), null when not set. */
export interface ApiVersion {
    deprecated: string | null;
    sunset: string | null;
}

/** The API document of a domain (R17-90). */
export interface ApiVersions {
    current: number;
    versions: Map<number, ApiVersion>;
    /** Per door name (a command or query), per version, its steps. */
    doors: Map<string, Map<number, Step[]>>;
    document: string;
}

export interface VersionsPlan {
    events: EventVersions[];
    api: ApiVersions | null;
    /** What the documents break in their own shape (0018-E1, E2, E6, E8), each with its code. */
    errors: string[];
}

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** A whole number written as a number or a text, else null. */
export const wholeNumber = (value: unknown): number | null => {
    const n = typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
    return Number.isInteger(n) ? n : null;
};

/** A date of a versions document: YAML reads `2026-01-01` as a Date, a quoted one stays text. */
export const dateText = (value: unknown): string | null => {
    if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString().slice(0, 10);
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !isNaN(Date.parse(value))) return value;
    return null;
};

const text = (value: unknown): string | null =>
    typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : null;

/** One step as written, or a finding text (without the code). */
const readStep = (raw: unknown): Step | string => {
    const entry = record(raw);
    const keys = Object.keys(entry);
    if (keys.length !== 1) return `a step has ${keys.length} kinds instead of one`;
    const op = keys[0];
    const body = record(entry[op]);
    if (op === 'rename') {
        const [from, to] = [text(body['from']), text(body['to'])];
        return from === null || to === null ? 'rename needs from and to' : { op, from, to };
    }
    if (op === 'add') {
        const [field, value] = [text(body['field']), text(body['value'])];
        return field === null || value === null ? 'add needs field and value' : { op, field, value };
    }
    if (op === 'remove') {
        const field = text(body['field']);
        return field === null ? 'remove needs field' : { op, field, back: text(body['back']) };
    }
    if (op === 'convert') {
        const [field, type, value] = [text(body['field']), text(body['type']), text(body['value'])];
        return field === null || type === null || value === null
            ? 'convert needs field, type and value'
            : { op, field, type, value, back: text(body['back']) };
    }
    if (op === 'was') {
        const type = text(body['type']);
        return type === null ? 'was needs type' : { op, type };
    }
    return `"${op}" is no step`;
};

/** Steps per version of a map `{ <n>: [steps] }`; the findings name `where`. */
export const readSteps = (raw: unknown, where: string, errors: string[]): Map<number, Step[]> => {
    const out = new Map<number, Step[]>();
    for (const [key, list] of Object.entries(record(raw))) {
        const version = wholeNumber(key);
        if (version === null) {
            errors.push(`0018-E2: ${where}: the version "${key}" is not a whole number`);
            continue;
        }
        const steps: Step[] = [];
        for (const item of Array.isArray(list) ? list : []) {
            const step = readStep(item);
            if (typeof step === 'string') errors.push(`0018-E6: ${where} version ${version}: ${step}`);
            else steps.push(step);
        }
        out.set(version, steps);
    }
    return out;
};

/** The stored type of an event of an aggregate. */
export const storedType = (domain: string, aggregate: string, event: string): string =>
    `${domain}.${aggregate}.${event}`;

/** The documents of kind `versions` read into one plan; nothing is resolved beyond names. */
export const versionsPlan = (model: Model): VersionsPlan => {
    const errors: string[] = [];
    const events: EventVersions[] = [];
    let api: ApiVersions | null = null;
    for (const document of model.v06.versions) {
        const name = String(document['name'] ?? '');
        if (document['event'] !== undefined) {
            const event = String(document['event']);
            const scope = record(document['scope']);
            const aggregate =
                model.aggregate(String(scope['boundedContext'] ?? ''), String(scope['aggregate'] ?? '')) ??
                    model.aggregates().find((a) => a.event(event) !== null) ?? null;
            const current = wholeNumber(document['current']);
            if (current === null || current < 2) {
                errors.push(`0018-E2: ${name}: current is not a whole number of at least 2`);
            }
            const all = readSteps(document['steps'], name, errors);
            const was: string[] = [];
            const steps = new Map<number, Step[]>();
            for (const [version, list] of all) {
                for (const step of list) if (step.op === 'was') was.push(step.type);
                steps.set(version, list.filter((step) => step.op !== 'was'));
            }
            events.push({
                event,
                aggregate,
                type: storedType(model.domain, aggregate?.name ?? String(scope['aggregate'] ?? ''), event),
                current: current ?? 1,
                steps,
                was,
                document: name,
            });
        } else if (document['api'] !== undefined) {
            const body = record(document['api']);
            const current = wholeNumber(body['current']);
            if (current === null || current < 1) errors.push(`0018-E2: ${name}: api.current is not a whole number`);
            const versions = new Map<number, ApiVersion>();
            for (const [key, dates] of Object.entries(record(body['versions']))) {
                const version = wholeNumber(key);
                if (version === null) {
                    errors.push(`0018-E2: ${name}: the API version "${key}" is not a whole number`);
                    continue;
                }
                const d = record(dates);
                versions.set(version, { deprecated: dateText(d['deprecated']), sunset: dateText(d['sunset']) });
            }
            const doors = new Map<string, Map<number, Step[]>>();
            for (const [door, steps] of Object.entries(record(body['doors']))) {
                doors.set(door, readSteps(steps, `${name} door ${door}`, errors));
            }
            if (api !== null) errors.push(`0018-E1: ${name}: the domain has a second api document`);
            else api = { current: current ?? 1, versions, doors, document: name };
        }
    }
    return { events, api, errors };
};

/** Whether the model has any `versions` document: else nothing of 0018 is used (R17-90). */
export const usesVersions = (model: Model): boolean => model.v06.versions.length > 0;

// ---- the 0002 expressions of the steps -----------------------------------------------------------------------

/** The conversion functions a step may call outermost (FEEL `string()` and `number()`), beside 0002. */
export type Conversion = 'string' | 'number';

/** A step expression: an optional outer conversion around one 0002 expression. */
export interface StepExpression {
    convert: Conversion | null;
    node: FeelNode;
}

const OUTER = /^\s*(string|number)\s*\(([\s\S]*)\)\s*$/;

/** Parses a step expression; throws with the parser's message when it is not one. */
export const parseStepExpression = (source: string): StepExpression => {
    const outer = OUTER.exec(source);
    if (outer !== null) return { convert: outer[1] as Conversion, node: parseFeel(outer[2]) };
    return { convert: null, node: parseFeel(source) };
};

// ---- shapes of the lock file (R17-104) ------------------------------------------------------------------------

/** A JSON Schema of an object, as the lock file keeps it. */
export interface Shape {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
}

const LIMITS = ['enum', 'minimum', 'maximum', 'maxLength', 'minLength', 'format'];

const propertyShape = (field: Field, classed: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = { type: field.jsonType };
    for (const key of LIMITS) if (field.schema[key] !== undefined) out[key] = field.schema[key];
    if (classed) out['x-data-class'] = field.dataClass ?? 'none';
    return out;
};

/** The shape of a schema: per field its type, limits and (for events and bodies) its data class. */
export const shapeOf = (schema: Schema, classed: boolean, keepRequired = true): Shape => {
    const required = schema.fields.filter((f) => f.required).map((f) => f.name);
    return {
        type: 'object',
        properties: Object.fromEntries(schema.fields.map((f) => [f.name, propertyShape(f, classed)])),
        ...(keepRequired && required.length > 0 ? { required } : {}),
    };
};

/** The read model a query answers rows of, or null. */
export const readModelOf = (model: Model, query: Query) =>
    model.boundedContexts.find((c) => c.name === query.boundedContext)?.readModel(query.readModel) ?? null;
