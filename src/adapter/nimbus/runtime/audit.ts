// The audit doors of the 0003 audit log amendment (R16-28 to R16-31, R16-34): the history of one record read from its
// own stream, and what one person did, found through the audit index. Values are shown, masked or erased by the
// reader's rights; a secret never shows.

import { getLogger } from '@nimbus-cqrs/core';
import type { Context, Hono } from 'hono';
import { AccessRuleFailed } from './access.ts';
import type { Caller } from './caller.ts';
import { accessDenied, actingAsRefused, invalidInput } from './errors.ts';
import { type DoorSpec, gate } from './gate.ts';
import { callerPage, type IndexedEvent, type PersonalRow, personalRowsOf } from '../eventstore/auditIndex.ts';
import { typesOf } from './upcast.ts'; // @v06

/** AUDIT_PAGE_DEFAULT and AUDIT_PAGE_MAX of the blueprint constants. */
export const AUDIT_PAGE_DEFAULT = 50;
export const AUDIT_PAGE_MAX = 200;

/** The class of one data field (0003); a custom field property is listed field by field. */
export type FieldClass = 'none' | 'personal' | 'secret' | 'custom';

/** One stored event type of the model: its model name, its record and its data fields in schema order. */
export interface AuditEventType {
    name: string;
    context: string;
    aggregate: string;
    fields: readonly (readonly [string, FieldClass])[];
}

/** A stored event as the audit reads it: the Nimbus shape with the stored caller and its personal-row key. */
export interface AuditEvent {
    id: string;
    time: string;
    type: string;
    subject: string;
    data: Record<string, unknown>;
    caller: Record<string, unknown> | null;
    /** The `event_id` its rows of `personal_events` carry: the event id, the outbox id on EventSourcingDB. */
    key: string | null;
    version: number; // @v06
}

/** The record door of one aggregate with `audit` (R16-28). */
export interface AuditRecordDoor {
    context: string;
    aggregate: string;
    actors: readonly string[];
    /** The state as a command loads it (personal values joined); null for a record without events. */
    state: (id: string) => Promise<unknown | null>;
    /** `audit-access` over `record` and `caller`. */
    access: (record: unknown, caller: Caller) => unknown;
    /** `audit-personal` over `subject` and `caller`. */
    personal: (subject: string, caller: Caller) => unknown;
}

export interface AuditModel {
    /** By `<context>/<aggregate>`. */
    records: Record<string, AuditRecordDoor>;
    /** By stored type. */
    events: Record<string, AuditEventType>;
    callers: { actors: readonly string[]; access: (subject: string, caller: Caller) => unknown } | null;
    /** The stored events of one subject, oldest first, as stored (references in place of values). */
    stored: (subject: string) => Promise<AuditEvent[]>;
    /** Whether the app keeps personal values in `personal_events`. */
    personal: boolean;
}

// ---- parameters (R16-29) ----

type Params = {
    page: number;
    pageSize: number;
    oldestFirst: boolean;
    types: string[] | null;
    from: string | null;
    to: string | null;
};

const PARAMETERS = ['from', 'page', 'pageSize', 'sort', 'to', 'types'];

const refuse = (parameter: string, message: string) =>
    invalidInput(message, { errorCode: 'INVALID_PARAMETER', query: 'audit', parameter });

const TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/;

/** A time in UTC with `Z`, read to the millisecond; null when it is none. */
export const utcTime = (text: string): string | null => {
    const match = TIME.exec(text);
    if (match === null) return null;
    const fraction = (match[3] ?? '.').slice(1).padEnd(3, '0').slice(0, 3);
    const date = new Date(`${match[1]}T${match[2]}.${fraction}Z`);
    if (Number.isNaN(date.getTime())) return null;
    const iso = date.toISOString();
    return iso.slice(0, 19) === `${match[1]}T${match[2]}` ? iso : null;
};

const integer = (name: string, raw: string, min: number, max: number | null): number => {
    if (!/^-?(0|[1-9]\d*)$/.test(raw) || (max !== null && !Number.isSafeInteger(Number(raw)))) {
        throw refuse(name, `${name} must be an integer`);
    }
    const value = Number(raw) + 0;
    if (value < min) throw refuse(name, `${name} must be at least ${min}`);
    if (max !== null && value > max) throw refuse(name, `${name} must be at most ${max}`);
    return value;
};

/** The parameters of both doors; `types` names the model names the door lists. */
export const auditParams = (query: URLSearchParams, typeNames: readonly string[]): Params => {
    const pairs = [...query.entries()];
    for (const name of pairs.map(([key]) => key).sort()) {
        if (!PARAMETERS.includes(name)) throw refuse(name, `${name} is not a parameter of audit`);
    }
    const one = (name: string): string | null => {
        const values = pairs.filter(([key]) => key === name).map(([, value]) => value);
        if (values.length > 1) throw refuse(name, `${name} takes one value`);
        return values[0] ?? null;
    };
    const time = (name: string): string | null => {
        const raw = one(name);
        if (raw === null) return null;
        const value = utcTime(raw);
        if (value === null) throw refuse(name, `${name} must be a date-time in UTC`);
        return value;
    };
    const page = one('page');
    const pageSize = one('pageSize');
    const sort = one('sort') ?? '-time';
    if (sort !== '-time' && sort !== 'time') throw refuse('sort', 'sort must be one of: -time | time');
    const typesRaw = one('types');
    const types = typesRaw === null ? null : typesRaw.split(',');
    for (const type of types ?? []) {
        if (!typeNames.includes(type)) throw refuse('types', `types must be one of: ${typeNames.join(' | ')}`);
    }
    return {
        page: page === null ? 1 : integer('page', page, 1, null),
        pageSize: pageSize === null ? AUDIT_PAGE_DEFAULT : integer('pageSize', pageSize, 1, AUDIT_PAGE_MAX),
        oldestFirst: sort === 'time',
        types,
        from: time('from'),
        to: time('to'),
    };
};

// ---- entries (R16-30) ----

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const PERSONAL_REF = '$personal';

/** The data subjects of an event's personal fields, from the references it holds (R16-32). */
export const dataSubjects = (data: Record<string, unknown>): string[] =>
    [
        ...new Set(
            Object.values(data).flatMap((value) =>
                isObject(value) && typeof value[PERSONAL_REF] === 'string' ? [value[PERSONAL_REF] as string] : []
            ),
        ),
    ].sort();

/** The id a store subject names: its last part. */
export const recordId = (subject: string): string => subject.slice(subject.lastIndexOf('/') + 1);

/**
 * The rows each event wrote, matched in stream order: an event takes, per data subject, the first row of its key,
 * type and subject no earlier event of the same write took. A gone row is an erased value.
 */
export const rowsByEvent = (
    events: readonly AuditEvent[],
    rows: readonly PersonalRow[],
): Map<string, PersonalRow[]> => {
    const taken = new Set<PersonalRow>();
    const out = new Map<string, PersonalRow[]>();
    for (const event of events) {
        const mine: PersonalRow[] = [];
        const id = recordId(event.subject);
        for (const subject of dataSubjects(event.data)) {
            const row = rows.find((r) =>
                !taken.has(r) && r.key === event.key && r.type === event.type && r.subject === subject
            );
            if (row !== undefined) {
                taken.add(row);
                mine.push(row);
            }
        }
        for (const row of rows) {
            if (
                !taken.has(row) && row.key === event.key && row.type === event.type && row.subject.startsWith(id + '/')
            ) {
                taken.add(row);
                mine.push(row);
            }
        }
        out.set(event.id, mine);
    }
    return out;
};

type Change = { field: string; value: unknown };

const MASKED = { masked: true };
const ERASED = { erased: true };
const SECRET = { secret: true };

/** A rule that gives no boolean is an error of the rule: a 500, logged, never a pass (R15-14). */
const ruleHolds = (door: string, rule: () => unknown): boolean => {
    let answer: unknown;
    try {
        answer = rule();
    } catch (error) {
        throw failed(door, error instanceof Error ? error.message : String(error));
    }
    if (typeof answer === 'boolean') return answer;
    throw failed(door, `it gives ${answer === undefined ? 'null' : JSON.stringify(answer)}`);
};

const failed = (door: string, reason: string): AccessRuleFailed => {
    const error = new AccessRuleFailed(door, reason);
    getLogger().error({ category: 'Access', message: error.message });
    return error;
};

/** Whether the reader may see a personal value of this data subject (`audit-personal`). */
const mayRead = (rule: (subject: string, caller: Caller) => unknown, subject: string, caller: Caller): boolean =>
    ruleHolds('audit', () => rule(subject, caller));

/** The changes of one event: `none` as stored, secrets never, personal values by `audit-personal` or masked. */
export const changesOf = (
    event: AuditEvent,
    type: AuditEventType,
    rows: readonly PersonalRow[],
    caller: Caller,
    personal: ((subject: string, caller: Caller) => unknown) | null,
): Change[] => {
    const changes: Change[] = [];
    const id = recordId(event.subject);
    for (const [field, cls] of type.fields) {
        if (!(field in event.data)) continue;
        const stored = event.data[field];
        if (cls === 'none') {
            changes.push({ field, value: stored });
        } else if (cls === 'secret') {
            changes.push({ field, value: SECRET });
        } else if (cls === 'personal') {
            const subject = isObject(stored) && typeof stored[PERSONAL_REF] === 'string'
                ? stored[PERSONAL_REF] as string
                : null;
            const row = subject === null ? undefined : rows.find((r) => r.subject === subject && field in r.data);
            if (subject === null || row === undefined) changes.push({ field, value: ERASED });
            else if (personal !== null && mayRead(personal, subject, caller)) {
                changes.push({ field, value: row.data[field] });
            } else changes.push({ field, value: MASKED });
        } else {
            const prefix = id + '/';
            const custom = rows.filter((r) => r.subject.startsWith(prefix));
            const visible = custom.length > 0 && personal !== null && mayRead(personal, id, caller);
            for (const row of custom) {
                changes.push({
                    field: `customFields.${row.subject.slice(prefix.length)}`,
                    value: visible ? row.data.value : MASKED,
                });
            }
        }
    }
    return changes;
};

// @v05only {
// /** One entry: the store event id, its time, its model type name, version 1 (0018 is 0.6), the caller as stored. */
// @v05only }
// @v06 {
/** One entry: the store event id and time, its current model name, its stored version, the stored caller. */
// @v06 }
const entryOf = (event: AuditEvent, type: AuditEventType, changes: Change[]) => ({
    event: event.id,
    time: event.time,
    type: type.name,
    // @v05only {
    // version: 1,
    // @v05only }
    version: event.version, // @v06
    caller: event.caller ?? {},
    changes,
});

// ---- the doors ----

/** Every refusal of the actor list or the rule answers one body, so a foreign and an unknown record look alike. */
const gated = async (c: Context, door: DoorSpec, refused: string): Promise<Caller> => {
    try {
        return await gate(c, door);
    } catch (error) {
        const code = (error as { details?: { errorCode?: unknown } }).details?.errorCode;
        if (code === 'FORBIDDEN') throw accessDenied(refused);
        // The caller door refuses an acting token whether or not its session is still open (R16-31).
        if (code === 'ACTING_SESSION_CLOSED' && door.refusesActingAs) throw actingAsRefused(refused);
        throw error;
    }
};

const page = <T>(items: readonly T[], params: Params): T[] =>
    items.slice((params.page - 1) * params.pageSize, params.page * params.pageSize);

const within = (event: AuditEvent, params: Params): boolean =>
    (params.from === null || event.time >= params.from) && (params.to === null || event.time < params.to);

const answer = (c: Context, body: unknown) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(body, 200);
};

/** `GET /audit/<context>/<aggregate>/<id>` (R16-29, R16-30). */
export const recordDoor = (model: AuditModel, door: AuditRecordDoor) => async (c: Context) => {
    const spec: DoorSpec = {
        name: 'audit',
        path: `audit:${door.aggregate}`,
        actors: door.actors,
        refusesActingAs: false,
        needsConfirmed: false,
    };
    const caller = await gated(c, spec, 'audit');
    const types = Object.entries(model.events).filter(([, t]) =>
        t.context === door.context && t.aggregate === door.aggregate
    );
    const params = auditParams(new URL(c.req.url).searchParams, types.map(([, t]) => t.name));
    const id = c.req.param('id') ?? '';
    const state = await door.state(id);
    if (state === null || !ruleHolds('audit', () => door.access(state, caller))) throw accessDenied('audit');
    const stored = await model.stored(`/${door.aggregate}/${id}`);
    const rows = model.personal ? rowsByEvent(stored, await personalRowsOf(keysOf(stored))) : new Map();
    const wanted = new Set(
        types.filter(([, t]) => params.types === null || params.types.includes(t.name)).map(([s]) => s),
    );
    const listed = stored.filter((event) => wanted.has(event.type) && within(event, params));
    if (!params.oldestFirst) listed.reverse();
    const items = page(listed, params).map((event) => {
        const type = model.events[event.type];
        return entryOf(event, type, changesOf(event, type, rows.get(event.id) ?? [], caller, door.personal));
    });
    return answer(c, { items, total: listed.length });
};

const keysOf = (events: readonly AuditEvent[]): string[] =>
    events.map((event) => event.key).filter((key): key is string => key !== null);

/** `GET /audit/callers/<subject>` (R16-31): from the index, values by the rules of each event's aggregate. */
export const callerDoor = (model: AuditModel) => async (c: Context) => {
    const callers = model.callers!;
    const spec: DoorSpec = {
        name: 'audit-callers',
        path: 'audit-callers',
        actors: callers.actors,
        refusesActingAs: true,
        needsConfirmed: false,
    };
    const caller = await gated(c, spec, 'audit-callers');
    const names = [...new Set(Object.values(model.events).map((t) => t.name))].sort();
    const params = auditParams(new URL(c.req.url).searchParams, names);
    const subject = c.req.param('subject') ?? '';
    if (!ruleHolds('audit-callers', () => callers.access(subject, caller))) throw accessDenied('audit-callers');
    const own = subject === caller.subject;
    if (!own && caller.tenant === null) return answer(c, { items: [], total: 0 });
    const storedTypes = params.types === null
        ? null
        : Object.entries(model.events).filter(([, t]) => params.types!.includes(t.name)).map(([s]) => s);
    const { total, rows: found } = await callerPage({
        subject,
        tenant: own ? null : caller.tenant,
        // @v05only {
        // types: storedTypes,
        // @v05only }
        types: storedTypes === null ? null : storedTypes.flatMap(typesOf), // @v06
        from: params.from,
        to: params.to,
        oldestFirst: params.oldestFirst,
        offset: (params.page - 1) * params.pageSize,
        limit: params.pageSize,
    });
    const events = await eventsOf(model, found);
    const rows = model.personal
        ? rowsOfAll(events, await personalRowsOf(keysOf([...events.values()].flat())))
        : new Map();
    const items = found.flatMap((hit) => {
        const event = (events.get(hit.storeSubject) ?? []).find((e) => e.id === hit.eventId);
        // @v05only {
        // const type = model.events[hit.type];
        // @v05only }
        const type = event === undefined ? undefined : model.events[event.type]; // @v06
        if (event === undefined || type === undefined) return [];
        const door = model.records[`${type.context}/${type.aggregate}`];
        const mine = rows.get(event.id) ?? [];
        const changes = door === undefined
            ? maskedChanges(event, type)
            : changesOf(event, type, mine, caller, door.personal);
        return [{
            ...entryOf(event, type, changes),
            record: { context: type.context, aggregate: type.aggregate, id: recordId(event.subject) },
        }];
    });
    return answer(c, { items, total });
};

/** An aggregate without `audit`: every field that is not `none` is masked for every reader (R16-31). */
const maskedChanges = (event: AuditEvent, type: AuditEventType): Change[] =>
    type.fields.filter(([field]) => field in event.data).map(([field, cls]) => ({
        field,
        value: cls === 'none' ? event.data[field] : MASKED,
    }));

const eventsOf = async (model: AuditModel, hits: readonly IndexedEvent[]): Promise<Map<string, AuditEvent[]>> => {
    const out = new Map<string, AuditEvent[]>();
    for (const subject of new Set(hits.map((hit) => hit.storeSubject))) out.set(subject, await model.stored(subject));
    return out;
};

const rowsOfAll = (events: Map<string, AuditEvent[]>, rows: readonly PersonalRow[]): Map<string, PersonalRow[]> =>
    new Map([...events.values()].flatMap((stream) => [...rowsByEvent(stream, rows)]));

/** Mounts the doors of the model; an aggregate without `audit` has no path (R16-28). */
export const auditRoutes = (app: Hono, model: AuditModel): void => {
    if (model.callers !== null) app.get('/audit/callers/:subject', callerDoor(model));
    for (const door of Object.values(model.records)) {
        app.get(`/audit/${door.context}/${door.aggregate}/:id`, recordDoor(model, door));
    }
};
