// The lint of 0003 (data classes, custom fields) over a resolved model.

import { DATA_CLASSES, type DataClass, SECRET_KINDS } from '../model/marks.ts';
import { planQuery } from '../model/queryPlan.ts';
import type { Aggregate, BoundedContext, Event, Field, Findings, Model, ReadModel } from '../model/types.ts';
import { readsOf } from './accessRules.ts';
import { readFeel } from '../feel/feel.ts';
import { CALLER, knowsCallers } from '../model/callers.ts';

const RANK: Record<DataClass, number> = { none: 0, personal: 1, secret: 2 };
/** Types of 0017 whose value is itself about a person, so it cannot be the opaque id of one. */
const PERSONAL_TYPES = ['email', 'phone'];

/**
 * Whether the model takes part in 0003: one `x-data-class` mark on an event or a command opts in. A model without any
 * mark keeps compiling as before 0.4; E2 then applies to every event of it.
 */
export const usesDataClasses = (model: Model): boolean =>
    model.aggregates().some((a) =>
        [...a.events.map((e) => e.data), ...a.commands.map((c) => c.data)].some((data) =>
            data.fields.some((f) => Object.hasOwn(f.schema, 'x-data-class'))
        )
    );

/** The fields of an event that are stored like personal data: marked personal, without custom fields. */
export const personalFields = (event: Event): Field[] =>
    event.data.fields.filter((f) => f.dataClass === 'personal' && f.customFields === null);

export const dataClassFindings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const fail = (code: string, at: string, message: string) => errors.push(`0003-${code}: ${at}: ${message}`);
    const optedIn = usesDataClasses(model);

    const marks = (at: string, field: Field) => {
        const raw = field.schema['x-data-class'];
        if (raw != null && !(DATA_CLASSES as unknown[]).includes(raw)) {
            fail('E1', at, `x-data-class "${raw}" is not none, personal or secret`);
        }
        const secret = field.schema['x-secret'];
        if (field.dataClass === 'secret' && !(SECRET_KINDS as unknown[]).includes(secret)) {
            fail(
                'E5',
                at,
                secret == null
                    ? 'a secret field needs x-secret: hash or encrypt'
                    : `x-secret "${secret}" is not hash or encrypt`,
            );
        }
        if (field.dataClass !== 'secret' && secret != null) fail('E5', at, 'x-secret on a field that is not secret');
    };

    const custom = (at: string, field: Field, ends: Event[]) => {
        if (field.customFields === null) return;
        if (field.jsonType !== 'object') fail('E7', at, 'x-custom-fields sits on a property that is not an object');
        if (field.schema['properties'] !== undefined) fail('E7', at, 'x-custom-fields takes no properties');
        if (Object.hasOwn(field.schema, 'x-data-class')) {
            fail('E7', at, 'x-custom-fields takes no x-data-class, its values are stored like personal data');
        }
        for (const end of field.customFields.endEvents.filter((e) => !ends.some((event) => event.name === e))) {
            fail('E7', at, `endEvents names "${end}", which is no event of the record`);
        }
    };

    const forgets = model.aggregates().some((a) => a.commands.some((c) => c.forget));
    let anyPersonal = false;

    for (const aggregate of model.aggregates()) {
        for (const event of aggregate.events) {
            const atEvent = `event "${event.name}"`;
            for (const field of event.data.fields) {
                const at = `${atEvent}: "${field.name}"`;
                marks(at, field);
                custom(at, field, aggregate.events);
                if (optedIn && field.customFields === null && !Object.hasOwn(field.schema, 'x-data-class')) {
                    fail('E2', at, 'the field has no x-data-class (none, personal or secret)');
                }
                if (field.dataSubject !== null && field.dataClass !== 'personal') {
                    fail('E6', at, 'x-data-subject sits on a field that is not personal');
                }
            }
            subjectFindings(aggregate, event, fail);
            const personal = personalFields(event);
            if (personal.length > 0) anyPersonal = true;
            for (const field of personal) {
                const read = model.boundedContexts.some((c) =>
                    c.readModels.some((r) => r.projectsEvent(event.name) && r.columns.has(field.name))
                );
                if (!read) {
                    warnings.push(`0003-W1: ${atEvent}: "${field.name}" is personal and no read model reads it`);
                }
            }
            for (const field of event.data.fields.filter((f) => f.dataClass === 'secret')) {
                const rotated = aggregate.commands.some((c) =>
                    c.lifecycle !== 'create' && c.publishes.some((p) => aggregate.event(p)?.data.has(field.name))
                );
                if (!rotated) {
                    warnings.push(`0003-W2: ${atEvent}: the secret "${field.name}" is never changed by a command`);
                }
            }
        }
        for (const command of aggregate.commands) {
            for (const field of command.data.fields) {
                const at = `command "${command.name}": "${field.name}"`;
                marks(at, field);
                custom(at, field, aggregate.events);
                const own = field.dataClass;
                if (own === null) continue;
                for (const name of command.publishes) {
                    const fed = aggregate.event(name)?.data.field(field.name)?.dataClass ?? null;
                    if (fed !== null && fed !== 'none' && RANK[own] < RANK[fed]) {
                        fail('E3', at, `it is ${own}, weaker than "${field.name}" of "${name}", which is ${fed}`);
                    }
                }
            }
        }
    }

    for (const context of model.boundedContexts) {
        for (const readModel of context.readModels) {
            const projected = readModel.projections.flatMap((p) => model.event(p) ?? []);
            const records = projected.flatMap((e) => model.aggregate(e.boundedContext, e.aggregate)?.events ?? []);
            for (const column of readModel.columns.fields) {
                const at = `read model "${readModel.name}": "${column.name}"`;
                custom(at, column, records);
                if (Object.hasOwn(column.schema, 'x-data-class')) {
                    fail('E4', at, 'a read model takes no x-data-class; it joins personal values at read time');
                }
                const secret = projected.find((e) => e.data.field(column.name)?.dataClass === 'secret');
                if (secret !== undefined) fail('E4', at, `it reads the secret "${column.name}" of "${secret.name}"`);
            }
        }
    }

    for (const context of model.boundedContexts) {
        for (const query of context.queries) {
            const readModel = context.readModel(query.readModel);
            if (readModel === null) continue;
            const personal = personalColumns(model, readModel);
            if (personal.length === 0) continue;
            for (const [use, name] of storeReads(query, readModel).filter(([, name]) => personal.includes(name))) {
                fail(
                    'E8',
                    `query "${query.name}"`,
                    `${use} "${name}", a personal value the read store does not hold (it is joined at read time)`,
                );
            }
        }
    }

    // The custom field definitions of a tenant live in the app's own context custom-fields (subjects /custom-fields/...).
    const definesFields = model.aggregates().some((a) =>
        [...a.commands, ...a.events].some((d) => d.data.fields.some((f) => f.customFields !== null))
    );
    if (definesFields && knowsCallers(model)) {
        for (const aggregate of model.aggregates().filter((a) => a.name === 'custom-fields')) {
            fail(
                'E9',
                `aggregate "${aggregate.name}"`,
                "the name is taken by the app's own context custom-fields; rename it",
            );
        }
    }

    if (anyPersonal && !forgets) {
        warnings.push('0003-W3: the model has personal fields and no command marked esdm-extensions.io/forget');
    }

    return { errors, warnings };
};

/** E6: the data subject of every personal field is a none-marked field of the event that is no personal value. */
const subjectFindings = (
    aggregate: Aggregate,
    event: Event,
    fail: (code: string, at: string, message: string) => void,
): void => {
    for (const field of personalFields(event)) {
        const at = `event "${event.name}": "${field.name}"`;
        const name = field.dataSubject ?? (aggregate.free ? null : aggregate.identityField);
        if (name === null) {
            fail('E6', at, 'a free-standing event names its data subject with x-data-subject');
            continue;
        }
        const subject = event.data.field(name);
        if (subject === null) {
            fail('E6', at, `the data subject "${name}" is no field of the event`);
        } else if (subject.dataClass !== 'none') {
            fail('E6', at, `the data subject "${name}" is not marked x-data-class: none`);
        } else if (
            PERSONAL_TYPES.includes(subject.fieldType?.base ?? String(subject.fieldTypeName)) ||
            subject.signIn === 'name'
        ) {
            fail('E6', at, `the data subject "${name}" is itself personal data`);
        }
    }
};

/** The columns of a read model whose values are personal in an event that feeds it; custom fields have their index. */
const personalColumns = (model: Model, readModel: ReadModel): string[] => {
    const projected = readModel.projections.flatMap((p) => model.event(p) ?? []);
    return readModel.columns.fields.filter((column) =>
        column.customFields === null &&
        projected.some((event) => event.data.field(column.name)?.dataClass === 'personal')
    ).map((column) => column.name);
};

/** E8: every column a query hands to the read store, with what it does there: sort, constraint, search, row rule. */
const storeReads = (query: BoundedContext['queries'][number], readModel: ReadModel): [string, string][] => {
    const plan = planQuery(query, readModel, readModel.key).plan;
    const out: [string, string][] = [];
    for (const sort of plan?.sorts ?? []) {
        sort.keys.forEach((k) => out.push(['sort "' + sort.value + '" orders by', k.field]));
    }
    for (const c of plan?.constraints ?? []) {
        c.fields.forEach((f) => out.push(['constraint "' + c.name + '" filters', f]));
    }
    const search = plan?.search ?? null;
    if (search !== null) {
        search.fields.forEach((f) => out.push(['the search reads', f.name]));
        search.facets.forEach((f) => out.push(['the facets count', f]));
        (search.geo ?? []).forEach((f) => out.push(['the distance reads', f]));
    }
    if (query.door.rows !== null) {
        const { node } = readFeel(query.door.rows, { row: { is: 'object', of: null }, caller: CALLER }, 'predicate');
        if (node !== null) readsOf(node, 'row').forEach((f) => out.push(['the row rule reads', f]));
    }
    const seen = new Set<string>();
    return out.filter(([use, name]) => !seen.has(use + name) && seen.add(use + name));
};
