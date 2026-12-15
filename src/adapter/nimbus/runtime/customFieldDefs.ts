// The `custom-fields` context of 0003 section 8 and the tenant types of 0017 section 3: one subject per tenant holds
// its field definitions and its named types. The values of a command are checked against them here, and the reads
// and the erasures of the store learn the definitions through their hooks.

import { createEvent, type Event, getLogger, InvalidInputException } from '@nimbus-cqrs/core';
import { append, eraseCustomField, load, setCustomFieldHooks, storeEventToNimbusEvent } from '../eventstore/store.ts';
import { type Caller, callerMeta } from '../shared/caller.ts';
import { type CustomFieldDefinition, useCustomFieldDefinitions } from '../shared/customFields.ts';
import { forbidden, limitReached, nameTaken, notFound, typeInUse } from '../shared/errors.ts';
import { checkTyped, isMinted } from '../shared/fields.ts';
import { linkIssue } from '../shared/links.ts';
import {
    BodyCheck,
    decideAndWrite,
    findRows,
    readRow,
    segment,
    type SystemContext,
    type SystemDoor,
} from './systemCore.ts';
import { SYSTEM } from './systemModel.ts';
import {
    FACET_BASES,
    loosened,
    type NamedType,
    optionProblems,
    sizeOf,
    TYPE_OPTIONS,
    typedSpec,
    UPLOAD_MAX_DEFAULT,
} from './typeRules.ts';

/** CUSTOM_FIELDS_MAX and CUSTOM_FIELDS_BYTES of the blueprint constants. */
export const CUSTOM_FIELDS_MAX = 50;
export const CUSTOM_FIELDS_BYTES = 16_384;
/** NAMED_TYPES_MAX: tenant types per tenant (0017 section 3). */
export const NAMED_TYPES_MAX = 50;

export type Retention = 'keep' | { days: number } | { until: string };

/** One definition as stored: the type's options in the custom field spelling under `settings`. */
export interface FieldDefinition {
    record: string;
    name: string;
    type: string;
    required: boolean;
    personal: boolean;
    retention: Retention;
    filter: boolean;
    sort: boolean;
    search: number | boolean;
    facet: boolean;
    label: string | null;
    settings: Record<string, unknown>;
}

export type FieldsState = { fields: FieldDefinition[]; types: NamedType[] };

export const FIELDS: SystemContext<FieldsState> = {
    name: 'custom-fields',
    collection: 'custom_field_definitions',
    events: ['field-defined', 'field-changed', 'field-removed', 'type-defined', 'type-changed', 'type-removed'],
    initial: () => ({ fields: [], types: [] }),
    evolve: (state, name, data) => {
        const same = (f: FieldDefinition) => f.record === data['record'] && f.name === data['name'];
        switch (name) {
            case 'field-defined':
                return { ...state, fields: [...state.fields, data['definition'] as FieldDefinition] };
            case 'field-changed':
                return {
                    ...state,
                    fields: state.fields.map((f) => (same(f) ? data['definition'] as FieldDefinition : f)),
                };
            case 'field-removed':
                return { ...state, fields: state.fields.filter((f) => !same(f)) };
            case 'type-defined':
                return { ...state, types: [...state.types, data['type'] as NamedType] };
            case 'type-changed':
                return {
                    ...state,
                    types: state.types.map((t) => (t.name === data['name'] ? data['type'] as NamedType : t)),
                };
            case 'type-removed':
                return { ...state, types: state.types.filter((t) => t.name !== data['name']) };
            default:
                return state;
        }
    },
};

const MODEL_TYPES = new Map<string, NamedType>(Object.entries(SYSTEM.modelTypes));
const FIELD_NAME = /^[a-z][A-Za-z0-9_]{0,62}$/;
const TYPE_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const DEFINITION_KEYS = [
    'record',
    'name',
    'type',
    'required',
    'personal',
    'retention',
    'filter',
    'sort',
    'search',
    'facet',
    'label',
];
const TYPE_KEYS = ['name', 'base', 'label', 'message'];

/** The named type a field's `type` names for a tenant: a model type wins, then the tenant's own (0017 section 3). */
const namedOf = (state: FieldsState | null, type: string): NamedType | null =>
    MODEL_TYPES.get(type) ?? state?.types.find((t) => t.name === type) ?? null;

const baseOf = (state: FieldsState | null, type: string): string => namedOf(state, type)?.base ?? type;

// ---- the values of a command ----------------------------------------------------------------

type Issue = { path: (string | number)[]; rule: string; limit?: unknown; type?: string; message?: string };

/** The definitions of a record for a tenant; a caller without a tenant has none. */
export const definitionsOf = async (tenant: string | null, record: string): Promise<{
    fields: FieldDefinition[];
    state: FieldsState | null;
}> => {
    const state = tenant === null ? null : await readRow(FIELDS, tenant);
    return { fields: state?.fields.filter((f) => f.record === record) ?? [], state };
};

/**
 * 0003 section 8, R15-39: every custom field of a command from outside, in the order of its definitions, through the
 * checks of 0017; an unknown field and an object over CUSTOM_FIELDS_BYTES are refused. Returns the normalised data.
 */
export const checkCustomValues = async <D>(
    record: string,
    create: boolean,
    property: string,
    data: D,
    caller: Caller,
): Promise<D> => {
    const body = data as Record<string, unknown>;
    const given = body[property];
    const at = ['data', property];
    const issues: Issue[] = [];
    const { fields, state } = await definitionsOf(caller.tenant, record);
    if (given === undefined) {
        if (create) {
            for (const f of fields.filter((f) => f.required)) {
                issues.push({ path: [...at, f.name], rule: 'required' });
            }
        }
        if (issues.length > 0) throw refused(issues);
        return data;
    }
    if (given === null || typeof given !== 'object' || Array.isArray(given)) {
        throw refused([{ path: at, rule: 'type', limit: 'object' }]);
    }
    const bytes = new TextEncoder().encode(JSON.stringify(given)).length;
    if (bytes > CUSTOM_FIELDS_BYTES) throw refused([{ path: at, rule: 'maxBytes', limit: CUSTOM_FIELDS_BYTES }]);
    const values = given as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const definition of fields) {
        const path = [...at, definition.name];
        const value = values[definition.name];
        if (value === undefined) {
            if (create && definition.required) issues.push({ path, rule: 'required' });
            continue;
        }
        const named = namedOf(state, definition.type);
        const spec = typedSpec(definition.type, definition.settings, named);
        if ((spec.base === 'file' || spec.base === 'image') && !isMinted(value)) {
            issues.push({ path, rule: 'upload', message: 'an upload field takes a file' });
            continue;
        }
        const { failure, value: normalised } = checkTyped(spec, value);
        const link = failure === null ? await linkIssue(spec, normalised, path) : null;
        if (link !== null) {
            issues.push(link);
            continue;
        }
        if (failure === null) {
            out[definition.name] = normalised;
            continue;
        }
        issues.push({
            path,
            ...failure,
            ...(spec.named === null ? {} : { type: spec.named }),
            ...(spec.message === null ? {} : { message: spec.message }),
        });
    }
    const known = new Set(fields.map((f) => f.name));
    for (const name of Object.keys(values)) if (!known.has(name)) issues.push({ path: [...at, name], rule: 'unknown' });
    if (issues.length > 0) throw refused(issues);
    return { ...body, [property]: out } as D;
};

/**
 * R15-90: the custom `file` and `image` fields of a record for the caller's tenant, as upload fields of a multipart
 * door, each named `<property>.<field>` like its part.
 */
export const customUploads = async (
    record: string,
    property: string,
    caller: Caller,
    open: boolean,
): Promise<{
    limits: Record<string, number>;
    fields: Record<string, { kind: 'image' | 'document' | 'any'; max: number; public: boolean; personal: boolean }>;
}> => {
    const { fields, state } = await definitionsOf(caller.tenant, record);
    const out: Awaited<ReturnType<typeof customUploads>> = { limits: {}, fields: {} };
    for (const definition of fields) {
        const spec = typedSpec(definition.type, definition.settings, namedOf(state, definition.type));
        if (spec.base !== 'file' && spec.base !== 'image') continue;
        const options = spec.options as Record<string, unknown>;
        const max = sizeOf(options['upload-max']) ?? UPLOAD_MAX_DEFAULT;
        const kind = spec.base === 'image' ? 'image' : options['kind'] === 'document' ? 'document' : 'any';
        const part = property + '.' + definition.name;
        out.limits[part] = max;
        out.fields[part] = { kind, max, public: open, personal: definition.personal };
    }
    return out;
};

const refused = (issues: Issue[]) =>
    new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues });

const issuesOf = (error: unknown): Issue[] | null =>
    error instanceof InvalidInputException && Array.isArray(error.details?.issues) ? error.details.issues : null;

/**
 * R15-39 at the door: when the model fields of a body fail, its custom field issues join the same 400, after them.
 * A body whose model fields pass goes on, and the write path checks its custom fields.
 */
export const withCustomIssues = async <D>(
    check: () => D | Promise<D>,
    custom: { record: string; create: boolean; property: string },
    body: unknown,
    caller: Caller,
): Promise<D> => {
    try {
        return await check();
    } catch (error) {
        const first = issuesOf(error);
        if (first === null) throw error;
        const more = await checkCustomValues(custom.record, custom.create, custom.property, body, caller)
            .then(() => [], (other) => issuesOf(other) ?? []);
        if (more.length === 0) throw error;
        throw refused([...first, ...more]);
    }
};

// ---- the definitions --------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const flag = (check: BodyCheck, name: string, fallback: boolean): boolean => {
    const value = check.body[name];
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') check.issues.push({ path: ['data', name], rule: 'type', limit: 'boolean' });
    return value === true;
};

const retentionOf = (check: BodyCheck, record: string | undefined): Retention => {
    const raw = check.body['retention'];
    if (raw === undefined || raw === 'keep') return 'keep';
    if (isRecord(raw) && Number.isInteger(raw['days']) && Number(raw['days']) >= 1 && Object.keys(raw).length === 1) {
        return { days: Number(raw['days']) };
    }
    const ends = record === undefined ? [] : SYSTEM.records[record] ?? [];
    if (
        isRecord(raw) && typeof raw['until'] === 'string' && ends.includes(raw['until']) &&
        Object.keys(raw).length === 1
    ) {
        return { until: raw['until'] };
    }
    check.issues.push({ path: ['data', 'retention'], rule: 'retention' });
    return 'keep';
};

/** The options of a body beside the known keys, each checked for the base type (0017 E3, E4, E6). */
const settingsOf = (check: BodyCheck, base: string, known: readonly string[]): Record<string, unknown> => {
    const settings = Object.fromEntries(Object.entries(check.body).filter(([key]) => !known.includes(key)));
    if (TYPE_OPTIONS[base] !== undefined) {
        for (const { option, rule } of optionProblems(base, settings, SYSTEM)) {
            check.issues.push({ path: ['data', option], rule });
        }
    }
    return settings;
};

/** A definition from a body; every problem is an issue of the 400 (0003 section 8: the lint of 0017 runs). */
const definitionOf = (check: BodyCheck, state: FieldsState | null): FieldDefinition => {
    const record = check.text('record');
    if (record !== undefined && SYSTEM.records[record] === undefined) {
        check.issues.push({ path: ['data', 'record'], rule: 'record' });
    }
    const name = check.text('name', true, 63);
    if (name !== undefined && !FIELD_NAME.test(name)) check.issues.push({ path: ['data', 'name'], rule: 'pattern' });
    const type = check.text('type') ?? '';
    const named = namedOf(state, type);
    const base = named?.base ?? type;
    if (type !== '' && TYPE_OPTIONS[base] === undefined) {
        check.issues.push({ path: ['data', 'type'], rule: 'type' });
    }
    const label = check.text('label', false, 200) ?? null;
    const required = flag(check, 'required', false);
    const personal = flag(check, 'personal', false);
    const filter = flag(check, 'filter', true);
    const sort = flag(check, 'sort', true);
    const facet = flag(check, 'facet', false);
    const rawSearch = check.body['search'];
    const search = rawSearch === undefined ? false : rawSearch;
    if (typeof search !== 'boolean' && !(typeof search === 'number' && search > 0)) {
        check.issues.push({ path: ['data', 'search'], rule: 'search' });
    }
    if (facet && !FACET_BASES.includes(base)) check.issues.push({ path: ['data', 'facet'], rule: 'facet' });
    const retention = retentionOf(check, record);
    const settings = settingsOf(check, base, DEFINITION_KEYS);
    if (named !== null) {
        for (const option of loosened(named.options, settings)) {
            check.issues.push({ path: ['data', option], rule: 'loosens' });
        }
    }
    return {
        record: record ?? '',
        name: name ?? '',
        type,
        required,
        personal,
        retention,
        filter,
        sort,
        search: search as number | boolean,
        facet,
        label,
        settings,
    };
};

const typeOf = (check: BodyCheck): NamedType => {
    const name = check.text('name', true, 63);
    if (name !== undefined && !TYPE_NAME.test(name)) check.issues.push({ path: ['data', 'name'], rule: 'pattern' });
    if (name !== undefined && TYPE_OPTIONS[name] !== undefined) {
        check.issues.push({ path: ['data', 'name'], rule: 'name' });
    }
    const base = check.text('base') ?? '';
    if (base !== '' && TYPE_OPTIONS[base] === undefined) {
        check.issues.push({ path: ['data', 'base'], rule: 'type' });
    }
    const label = check.text('label', false, 200) ?? null;
    const message = check.text('message', false, 1000) ?? null;
    return { name: name ?? '', base, options: settingsOf(check, base, TYPE_KEYS), label, message };
};

const fieldDoors: readonly string[] | null = SYSTEM.roleAdmins.length > 0 ? SYSTEM.roleAdmins : null;

const tenantOf = (door: string, caller: Caller): string => {
    // The definitions belong to the caller's tenant (0003 section 8); without one there is nothing to define.
    if (caller.tenant === null) throw forbidden(door, [...(fieldDoors ?? [])]);
    return caller.tenant;
};

const sameField = (record: string, name: string) => (f: FieldDefinition) => f.record === record && f.name === name;

/** The tenant whose caller wrote the first event of a record; another tenant's record is not found. */
const tenantOfRecord = async (record: string, id: string): Promise<string | null> => {
    for await (const stored of load(`/${record}/${id}`)) {
        return (storeEventToNimbusEvent(stored) as { caller?: { tenant?: string | null } }).caller?.tenant ?? null;
    }
    return null;
};

const door = (name: string, run: SystemDoor['run']): SystemDoor => ({ name, actors: fieldDoors, run });

export const FIELD_DOORS: readonly SystemDoor[] = [
    door('define-field', async (body, caller, correlation) => {
        const tenant = tenantOf('define-field', caller);
        const check = new BodyCheck(body);
        const definition = definitionOf(check, await readRow(FIELDS, tenant));
        check.done();
        return decideAndWrite(FIELDS, tenant, 'define-field', caller, correlation, (state) => {
            const ofRecord = state.fields.filter((f) => f.record === definition.record);
            if (ofRecord.some((f) => f.name === definition.name)) throw nameTaken(definition.name);
            if (ofRecord.length >= CUSTOM_FIELDS_MAX) throw limitReached(CUSTOM_FIELDS_MAX);
            return {
                events: [{
                    name: 'field-defined',
                    data: { tenant, record: definition.record, name: definition.name, definition },
                }],
                result: { record: definition.record, name: definition.name },
            };
        });
    }),
    door('change-field', async (body, caller, correlation) => {
        const tenant = tenantOf('change-field', caller);
        const check = new BodyCheck(body);
        const definition = definitionOf(check, await readRow(FIELDS, tenant));
        check.done();
        return decideAndWrite(FIELDS, tenant, 'change-field', caller, correlation, (state) => {
            if (!state.fields.some(sameField(definition.record, definition.name))) throw notFound();
            return {
                events: [{
                    name: 'field-changed',
                    data: { tenant, record: definition.record, name: definition.name, definition },
                }],
                result: { record: definition.record, name: definition.name },
            };
        });
    }),
    door('remove-field', (body, caller, correlation) => {
        const tenant = tenantOf('remove-field', caller);
        const check = new BodyCheck(body);
        const record = check.text('record');
        const name = check.text('name', true, 63);
        check.done();
        return decideAndWrite(FIELDS, tenant, 'remove-field', caller, correlation, (state) => {
            if (!state.fields.some(sameField(record!, name!))) throw notFound();
            return {
                events: [{ name: 'field-removed', data: { tenant, record: record!, name: name! } }],
                result: { record, name },
            };
        });
    }),
    // 0003 section 8, erasure by hand: the chain of one record's value goes, with its index rows.
    door('erase-custom-field', async (body, caller) => {
        const tenant = tenantOf('erase-custom-field', caller);
        const check = new BodyCheck(body);
        const record = check.text('record');
        const id = check.text('id');
        const name = check.text('name', true, 63);
        check.done();
        const state = await readRow(FIELDS, tenant);
        if (!state?.fields.some(sameField(record!, name!))) throw notFound();
        if (await tenantOfRecord(record!, id!) !== tenant) throw notFound();
        await eraseCustomField(record!, id!, name!, 'hand');
        return { record, id, name };
    }),
    door('define-type', (body, caller, correlation) => {
        const tenant = tenantOf('define-type', caller);
        const check = new BodyCheck(body);
        const type = typeOf(check);
        check.done();
        return decideAndWrite(FIELDS, tenant, 'define-type', caller, correlation, (state) => {
            // A tenant's name may not repeat a model name; the model always wins (0017 section 3).
            if (MODEL_TYPES.has(type.name) || state.types.some((t) => t.name === type.name)) throw nameTaken(type.name);
            if (state.types.length >= NAMED_TYPES_MAX) throw limitReached(NAMED_TYPES_MAX);
            return {
                events: [{ name: 'type-defined', data: { tenant, name: type.name, type } }],
                result: { name: type.name },
            };
        });
    }),
    door('change-type', (body, caller, correlation) => {
        const tenant = tenantOf('change-type', caller);
        const check = new BodyCheck(body);
        const type = typeOf(check);
        check.done();
        return decideAndWrite(FIELDS, tenant, 'change-type', caller, correlation, (state) => {
            if (!state.types.some((t) => t.name === type.name)) throw notFound();
            return {
                events: [{ name: 'type-changed', data: { tenant, name: type.name, type } }],
                result: { name: type.name },
            };
        });
    }),
    door('remove-type', (body, caller, correlation) => {
        const tenant = tenantOf('remove-type', caller);
        const check = new BodyCheck(body);
        const name = check.text('name', true, 63);
        check.done();
        return decideAndWrite(FIELDS, tenant, 'remove-type', caller, correlation, (state) => {
            if (!state.types.some((t) => t.name === name)) throw notFound();
            if (state.fields.some((f) => f.type === name)) throw typeInUse(name!);
            return { events: [{ name: 'type-removed', data: { tenant, name: name! } }], result: { name } };
        });
    }),
];

// ---- what the reads and the store learn ----------------------------------------------------------

/** The definitions as the query layer reads them: the base type, and the options of a select. */
export const readDefinitions = async (tenant: string | null, record: string): Promise<CustomFieldDefinition[]> => {
    const { fields, state } = await definitionsOf(tenant, record);
    return fields.map((f) => {
        const base = baseOf(state, f.type);
        const spec = typedSpec(f.type, f.settings, namedOf(state, f.type));
        return {
            name: f.name,
            type: base,
            filter: f.filter,
            sort: f.sort,
            search: f.search,
            facet: f.facet,
            ...(spec.options.options === undefined ? {} : { options: spec.options.options }),
            ...(spec.options.many === undefined ? {} : { many: spec.options.many }),
        };
    });
};

/** The fields of a record whose definition in the record's own tenant lets them go with this event (R15-67). */
const endedBy = async (aggregate: string, eventType: string, record: string): Promise<string[]> => {
    const event = eventType.split('.').at(-1) ?? '';
    const defining = await findRows(FIELDS, {
        'state.fields': { $elemMatch: { record: aggregate, 'retention.until': event } },
    });
    if (defining.length === 0) return [];
    const tenant = await tenantOfRecord(aggregate, record);
    const rows = defining.filter((row) => row._id === tenant);
    return [
        ...new Set(
            rows.flatMap((row) =>
                row.state.fields.filter((f) =>
                    f.record === aggregate && typeof f.retention === 'object' && 'until' in f.retention &&
                    f.retention.until === event
                ).map((f) => f.name)
            ),
        ),
    ];
};

/** Every `days` definition with its tenant: each tenant's records keep their own retention (R15-67). */
const retention = async (): Promise<{ aggregate: string; field: string; days: number; tenant: string }[]> => {
    const rows = await findRows(FIELDS, { 'state.fields.retention.days': { $exists: true } });
    return rows.flatMap((row) =>
        row.state.fields.flatMap((f) =>
            typeof f.retention === 'object' && 'days' in f.retention
                ? [{ aggregate: f.record, field: f.name, days: f.retention.days, tenant: row._id }]
                : []
        )
    );
};

/** R15-43: each erasure appends `custom-field-erased` (record, field, reason), never the value. */
const erased = async (aggregate: string, record: string, field: string, reason: string): Promise<void> => {
    await append([{
        ...createEvent<Event>({
            type: `${SYSTEM.domain}.custom-field-erasures.custom-field-erased`,
            source: SYSTEM.source,
            correlationid: crypto.randomUUID(),
            subject: `/custom-field-erasures/${segment(`${aggregate}/${record}`)}`,
            data: { aggregate, record, field, reason },
        }),
        caller: callerMeta({
            subject: null,
            tenant: null,
            actors: [],
            roles: [],
            confirmed: false,
            realSubject: null,
            system: 'custom-fields',
        }),
    } as never]);
};

/** Boot: the reads and the store get the definitions of the running app. */
export const useDefinitions = (): void => {
    useCustomFieldDefinitions(readDefinitions);
    setCustomFieldHooks({
        endedBy,
        retention,
        tenantOf: tenantOfRecord,
        erased: (aggregate, record, field, reason) =>
            erased(aggregate, record, field, reason).catch((error) => {
                getLogger().error({ category: 'CustomFields', message: 'an erasure is not recorded', error });
                throw error;
            }),
    });
};
