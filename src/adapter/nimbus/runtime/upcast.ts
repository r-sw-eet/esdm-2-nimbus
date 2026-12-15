// The read and write hooks of model versioning (0018): every reader of the event store asks `upcast`, every type
// filter `typesOf`, every write `currentVersion`. The tables are the model's (`src/versions.ts`); an app without
// `versions` documents has empty ones, so every event is version 1 under its own name.

import { VERSIONS } from '../versions.ts';

/** A step's expression over the shape it runs on (`data`), or over an answered row for `back`. */
export type StepValue = (data: Record<string, unknown>) => unknown;

/** One step of R17-91 as the app runs it; the `was` names are in {@linkcode EventVersions.was}. */
export type VersionStep =
    | { op: 'rename'; from: string; to: string }
    | { op: 'add'; field: string; value: StepValue }
    | { op: 'remove'; field: string; back?: StepValue }
    | { op: 'convert'; field: string; type: string; value: StepValue; back?: StepValue };

/** The versions of one stored event type. */
export interface EventVersions {
    /** The event's name in the model, such as `customer-registered`. */
    name: string;
    current: number;
    /** The earlier stored types of the event. */
    was: readonly string[];
    /** Steps per version, 2 to `current`. */
    steps: Readonly<Record<number, readonly VersionStep[]>>;
}

/** An older API version and its dates (`YYYY-MM-DD`, UTC). */
export interface ApiDates {
    deprecated: string | null;
    sunset: string | null;
}

/** The API document of the model (R17-99 to R17-103). */
export interface ApiVersions {
    current: number;
    versions: Readonly<Record<number, ApiDates>>;
    /** Per door name, per version, the steps. */
    doors: Readonly<Record<string, Readonly<Record<number, readonly VersionStep[]>>>>;
    /** The client contract of each served older version, as served at `/openapi.json?version=<n>`. */
    openapi: Readonly<Record<number, string>>;
}

export interface Versions {
    events: Readonly<Record<string, EventVersions>>;
    api: ApiVersions | null;
}

/** One event in its current shape: the current type, the version it was stored at, the payload after every step. */
export interface Upcast {
    type: string;
    version: number;
    data: Record<string, unknown>;
}

/** A step that cannot turn a value (R17-91): names the version, the step and the field, never a value. */
export class StepFailure extends Error {
    constructor(readonly version: number, readonly op: string, readonly field: string, why: string) {
        super(`step ${version} ${op} ${field}: ${why}`);
        this.name = 'StepFailure';
    }
}

/** R17-94: a stored event no reader can decode; never transient, so a subscription counts it and halts. */
export class UpcastFailure extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UpcastFailure';
    }
}

// ---- the values of the steps -----------------------------------------------------------------------------

type Doc = Record<string, unknown>;

const isDoc = (value: unknown): value is Doc => value !== null && typeof value === 'object' && !Array.isArray(value);

const parentOf = (data: Doc, path: string, make: boolean): [Doc, string] | null => {
    const parts = path.split('.');
    let at: Doc = data;
    for (const part of parts.slice(0, -1)) {
        if (!isDoc(at[part])) {
            if (!make) return null;
            at[part] = {};
        }
        at = at[part] as Doc;
    }
    return [at, parts[parts.length - 1]];
};

const has = (data: Doc, path: string): boolean => {
    const at = parentOf(data, path, false);
    return at !== null && Object.hasOwn(at[0], at[1]);
};

const read = (data: Doc, path: string): unknown => {
    const at = parentOf(data, path, false);
    return at === null ? undefined : at[0][at[1]];
};

const write = (data: Doc, path: string, value: unknown): void => {
    const [parent, key] = parentOf(data, path, true)!;
    parent[key] = value;
};

const drop = (data: Doc, path: string): void => {
    const at = parentOf(data, path, false);
    if (at !== null) delete at[0][at[1]];
};

/** FEEL `string()`: the text of a number, a text or a boolean; null for anything else. */
export const asText = (value: unknown): string | null =>
    typeof value === 'string'
        ? value
        : (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean'
        ? String(value)
        : null;

/** FEEL `number()`: the number a text spells (decimal, optional exponent), a number as it is; null for anything else. */
export const asNumber = (value: unknown): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || !/^\s*-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(value)) return null;
    return Number(value);
};

/** Whether a value is of a JSON Schema type. */
export const ofType = (type: string, value: unknown): boolean => {
    switch (type) {
        case 'string':
            return typeof value === 'string';
        case 'number':
            return typeof value === 'number' && Number.isFinite(value);
        case 'integer':
            return Number.isInteger(value);
        case 'boolean':
            return typeof value === 'boolean';
        case 'array':
            return Array.isArray(value);
        case 'object':
            return isDoc(value);
        case 'null':
            return value === null;
        default:
            return false;
    }
};

const answer = (step: Extract<VersionStep, { op: 'add' | 'convert' }>, version: number, data: Doc): unknown => {
    try {
        return step.value(data) ?? null;
    } catch (_error) {
        throw new StepFailure(version, step.op, step.field, 'the expression fails');
    }
};

/**
 * R17-91: the steps of one version over a shape, in list order, each on the result of the one before. An `add` or
 * `convert` that answers null passes only when the field's input was null or absent; a `convert` of a null or absent
 * input must answer null (R17-107). The shape given is not changed.
 */
export const applySteps = (shape: Doc, steps: readonly VersionStep[], version: number): Doc => {
    if (steps.length === 0) return shape;
    const data = structuredClone(shape);
    for (const step of steps) {
        if (step.op === 'rename') {
            if (!has(data, step.from)) continue;
            const value = read(data, step.from);
            drop(data, step.from);
            write(data, step.to, value);
        } else if (step.op === 'remove') {
            drop(data, step.field);
        } else {
            const input = read(data, step.field);
            const value = answer(step, version, data);
            if (value === null) {
                if (input != null) throw new StepFailure(version, step.op, step.field, 'it answers null');
                if (step.op === 'add' || input === null) write(data, step.field, null);
            } else if (step.op === 'convert') {
                if (input == null) throw new StepFailure(version, step.op, step.field, 'it answers a value for null');
                if (!ofType(step.type, value)) {
                    throw new StepFailure(version, step.op, step.field, `it is no ${step.type}`);
                }
                write(data, step.field, value);
            } else {
                write(data, step.field, value);
            }
        }
    }
    return data;
};

/** R17-102: a row of the current shape back to the shape before one version, newest step first. */
export const undoSteps = (row: Doc, steps: readonly VersionStep[]): Doc => {
    if (steps.length === 0) return row;
    const data = structuredClone(row);
    for (const step of [...steps].reverse()) {
        if (step.op === 'rename') {
            if (!has(data, step.to)) continue;
            const value = read(data, step.to);
            drop(data, step.to);
            write(data, step.from, value);
        } else if (step.op === 'add') {
            drop(data, step.field);
        } else if (step.back !== undefined) {
            let value: unknown;
            try {
                value = step.back(data) ?? null;
            } catch (_error) {
                value = null;
            }
            write(data, step.field, value);
        }
    }
    return data;
};

// ---- the stored types ------------------------------------------------------------------------------------

let currentOf: Map<string, string> | null = null;

/** The current type of a stored one: a `was` name maps to its event, any other is itself. */
const currentTypeOf = (type: string): string => {
    currentOf ??= new Map(
        Object.entries(VERSIONS.events).flatMap(([current, entry]) => entry.was.map((was) => [was, current])),
    );
    return currentOf.get(type) ?? type;
};

/**
 * R17-93: the current shape of a stored event (a `was` name mapped, the steps after `version` run). R17-94: a version
 * above the current one, or a step that fails, throws an UpcastFailure that names the event, never a value.
 */
export const upcast = (type: string, version: number, data: Record<string, unknown>, id = ''): Upcast => {
    const current = currentTypeOf(type);
    const entry = VERSIONS.events[current];
    if (entry === undefined || version === entry.current) return { type: current, version, data };
    const named = `event ${id === '' ? '' : id + ' '}(${type} version ${version})`;
    if (version > entry.current) {
        throw new UpcastFailure(`${named} is newer than this release, which reads up to version ${entry.current}`);
    }
    let shape = data;
    for (let next = version + 1; next <= entry.current; next++) {
        try {
            shape = applySteps(shape, entry.steps[next] ?? [], next);
        } catch (error) {
            if (!(error instanceof StepFailure)) throw error;
            throw new UpcastFailure(`${named} cannot be read: ${error.message}`);
        }
    }
    return { type: current, version, data: shape };
};

/** R17-96: the stored types that read as `type`: itself and every `was` name of it. */
export const typesOf = (type: string): string[] => [type, ...(VERSIONS.events[type]?.was ?? [])];

/** R17-97: the version a command writes an event of `type` at; 1 without a `versions` document. */
export const currentVersion = (type: string): number => VERSIONS.events[type]?.current ?? 1;

/** Every stored type a list of types reads (R17-96), each once. */
export const storedTypes = (types: readonly string[]): string[] => [...new Set(types.flatMap(typesOf))];

/** The name of an event's type in the model: the part after the last dot. */
export const eventName = (type: string): string => type.slice(type.lastIndexOf('.') + 1);

let older: Map<string, string[]> | null = null;

/**
 * R17-95: the names a field was stored under, its own first: a personal value joins by the name it was written
 * with, so a read model column of a renamed field also finds the values of the older name.
 */
export const fieldNamesOf = (field: string): string[] => {
    if (older === null) {
        older = new Map();
        for (const entry of Object.values(VERSIONS.events)) {
            for (let version = entry.current; version >= 2; version--) {
                for (const step of [...(entry.steps[version] ?? [])].reverse()) {
                    if (step.op === 'rename') older.set(step.to, [...(older.get(step.to) ?? []), step.from]);
                }
            }
        }
    }
    const names = [field];
    for (let i = 0; i < names.length; i++) {
        for (const name of older.get(names[i]) ?? []) if (!names.includes(name)) names.push(name);
    }
    return names;
};
