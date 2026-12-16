import { holdsFile } from '../../model/marks.ts';
import type { BoundedContext, Event, Field, Query, ReadModel } from '../../model/types.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { GeneratedProject } from '../adapter.ts';
import { GEO_POINT, indexedFields, type QueryPlan, searchConfig, type SearchPlan } from '../../model/queryPlan.ts';
import {
    CUSTOM_FIELDS_PATH,
    hiddenModule,
    orderedKeys,
    plannedQueryModule,
    type ReadExtras,
    relImport,
    rowRuleExpression,
} from './queryEmitter.ts';
import { q } from './quote.ts';
import { bsonType, defaultLiteral, zodWithDefault } from './types.ts';
import type { NimbusEventSourcingDbAdapter } from './nimbusAdapter.ts';

// ---- read: collection / repository / projection -----------------------

export function collectionNameOf(readModel: ReadModel): string {
    return 'rm_' + snake(readModel.name);
}

export function emitCollection(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
    readModel: ReadModel,
): void {
    const type = studly(readModel.name);
    const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
    const collectionName = collectionNameOf(readModel);
    const pk = readModel.key;
    const openGeo = openGeoFields(adapter, context, readModel);

    const lines = [
        "import { MongoCollectionDefinition } from '@nimbus-cqrs/mongodb';",
        "import { z } from 'zod';",
        '',
        'export const ' + type + ' = z.object({',
        '    _id: z.string().length(24),',
        '    revision: z.string(),',
    ];
    for (const column of readModel.columns) {
        let z = zodWithDefault(column);
        if (openGeo.includes(column.name) || !column.hasDefault && !column.required && column.name !== pk) {
            z += '.nullable()';
        }
        lines.push('    ' + camel(column.name) + ': ' + z + ',');
    }
    lines.push('});');
    lines.push('export type ' + type + ' = z.infer<typeof ' + type + '>;');
    lines.push('');
    lines.push('export const ' + collConst + ': MongoCollectionDefinition = {');
    lines.push('    name: ' + q(collectionName) + ',');
    lines.push('    options: {');
    lines.push('        validator: {');
    lines.push('            $jsonSchema: {');
    lines.push("                bsonType: 'object',");
    lines.push('                required: [' + q('revision') + ', ' + q(camel(pk)) + '],');
    lines.push('                properties: {');
    lines.push('                    revision: { bsonType: ' + q('string') + ' },');
    for (const column of readModel.columns) {
        const bson = bsonType(column);
        const open = !column.required || openGeo.includes(column.name);
        const allowed = open && column.name !== pk ? '[' + q(bson) + ', ' + q('null') + ']' : q(bson);
        lines.push('                    ' + camel(column.name) + ': { bsonType: ' + allowed + ' },');
    }
    lines.push('                },');
    lines.push('            },');
    lines.push('        },');
    lines.push('    },');
    lines.push('    indexes: [');
    lines.push('        { key: { ' + camel(pk) + ': 1 }, unique: true },');
    for (const field of readModelIndexedFields(adapter, context, readModel)) {
        if (field !== pk) lines.push('        { key: { ' + camel(field) + ': 1 } },');
    }
    for (const index of sortIndexes(adapter, context, readModel)) lines.push('        { key: ' + index + ' },');
    const search = hiddenSpec(adapter, context, readModel)?.search ?? null;
    for (const field of search?.fields ?? []) {
        lines.push("        { key: { '_words." + field.name + "': 1 } },");
        if (search!.second) lines.push("        { key: { '_second." + field.name + "': 1 } },");
    }
    lines.push('    ],');
    lines.push('};');

    project.add(
        adapter.readBase(context, readModel) + '/projections/' + camel(readModel.name) + '.collection.ts',
        adapter.file(lines),
    );
}

/** An event removes rows of the read model. */
export function readModelRemoves(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
): boolean {
    const events = adapter.projectedEvents(context, readModel);
    return events.some((e) => e.lifecycle === 'delete' && !adapter.insertsRow(e, events));
}

export function emitRepository(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
    readModel: ReadModel,
): void {
    const type = studly(readModel.name);
    const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
    const repoVar = camel(readModel.name) + 'Repository';
    const repoClass = type + 'Repository';
    const file = camel(readModel.name);
    const removes = readModelRemoves(adapter, context, readModel);

    const lines = [
        'import {',
        '    getMongoConnectionManager,',
        '    MongoDBRepository,',
        "} from '@nimbus-cqrs/mongodb';",
        "import { getEnv } from '@nimbus-cqrs/core';",
        "import { Document, Filter, ObjectId } from 'mongodb';",
        'import { ' + (removes ? 'delete as remove, type Deleted, ' : '') + "update, upsert } from '" +
        relImport(
            adapter.readBase(context, readModel) + '/projections/' + file + '.repository.ts',
            'src/shared/rows.ts',
        ) +
        "';",
        'import { ' + type + ', ' + collConst + " } from './" + file + ".collection.ts';",
        '',
        'class ' + repoClass + ' extends MongoDBRepository<' + type + '> {',
        '    constructor() {',
        "        const env = getEnv({ variables: ['MONGO_DB'] });",
        '',
        '        super(',
        '            () => {',
        '                return getMongoConnectionManager().getCollection(',
        '                    env.MONGO_DB,',
        '                    ' + collConst + '.name,',
        '                );',
        '            },',
        '            ' + type + ',',
        '            ' + q(type) + ',',
        '        );',
        '    }',
        '',
        '    override _mapDocumentToEntity(doc: Document): ' + type + ' {',
        '        return ' + type + '.parse({',
        '            _id: doc._id.toString(),',
        '            revision: doc.revision,',
    ];
    for (const column of readModel.columns) {
        const columnCamel = camel(column.name);
        lines.push('            ' + columnCamel + ': doc.' + columnCamel + ',');
    }
    lines.push('        });');
    lines.push('    }');
    lines.push('');
    lines.push('    override _mapEntityToDocument(item: ' + type + '): Document {');
    lines.push('        return {');
    lines.push('            _id: new ObjectId(item._id),');
    lines.push('            revision: item.revision,');
    for (const column of readModel.columns) {
        const columnCamel = camel(column.name);
        lines.push('            ' + columnCamel + ': item.' + columnCamel + ',');
    }
    lines.push('        };');
    lines.push('    }');
    lines.push('');
    lines.push(
        '    /** Writes the row of the key in one step, hidden fields included: it is never out of sight. */',
    );
    lines.push(
        '    async replaceRow(filter: Filter<Document>, item: ' + type +
            ', position: number, hidden: Document = {}): Promise<void> {',
    );
    lines.push('        // A stored row keeps its _id, a first row gets one from the store.');
    lines.push('        const { _id: _minted, ...row } = this._mapEntityToDocument(item);');
    lines.push(
        '        await upsert(await this._getCollection(), filter, { ...row, ...hidden }, position' +
            (removes ? ', await this.deleted()' : '') + ');',
    );
    lines.push('    }');
    lines.push('');
    lines.push(
        '    async updateRow(filter: Filter<Document>, fields: Document, position: number): Promise<void> {',
    );
    lines.push('        await update(await this._getCollection(), filter, fields, position);');
    lines.push('    }');
    if (removes) {
        lines.push('');
        lines.push('    async deleteRow(filter: Filter<Document>, position: number): Promise<void> {');
        lines.push(
            '        await remove(await this._getCollection(), filter, position, await this.deleted());',
        );
        lines.push('    }');
        lines.push('');
        lines.push('    private async deleted(): Promise<Deleted> {');
        lines.push("        const env = getEnv({ variables: ['MONGO_DB'] });");
        lines.push('        return await getMongoConnectionManager().getCollection(');
        lines.push('            env.MONGO_DB,');
        lines.push('            ' + collConst + ".name + '_deleted',");
        lines.push('        ) as unknown as Deleted;');
        lines.push('    }');
    }
    lines.push('}');
    lines.push('');
    lines.push('export const ' + repoVar + ' = new ' + repoClass + '();');

    project.add(adapter.readBase(context, readModel) + '/projections/' + file + '.repository.ts', adapter.file(lines));
}

export function emitProjection(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
    readModel: ReadModel,
): void {
    const type = studly(readModel.name);
    const repoVar = camel(readModel.name) + 'Repository';
    const file = camel(readModel.name);
    const fn = 'project' + type;
    const pk = readModel.key;
    const events = adapter.projectedEvents(context, readModel);
    const inserts = (event: Event) => adapter.insertsRow(event, events);

    const lines = [
        "import { getLogger } from '@nimbus-cqrs/core';",
        ...adapter.projectionStoreImports(),
        "import { ObjectId } from 'mongodb';",
    ];
    const classes = adapter.eventClasses(events);
    for (const event of events) {
        lines.push(
            ...adapter.eventImport(event, classes.get(event)!, adapter.eventImportFromRead(context, readModel, event)),
        );
    }
    lines.push('import { ' + type + " } from './" + file + ".collection.ts';");
    const hidden = hiddenSpec(adapter, context, readModel) !== null;
    if (hidden) {
        const mutates = events.some((e) => !inserts(e) && e.lifecycle !== 'delete');
        const deletes = events.some((e) => !inserts(e) && e.lifecycle === 'delete');
        const searched = hiddenSpec(adapter, context, readModel)?.search != null;
        const names = [
            ...(events.length > 0 ? [file + 'HiddenOf'] : []),
            ...(mutates ? ['refresh' + type + 'Hidden'] : []),
            ...(searched && (events.length > 0 || deletes) ? ['write' + type + 'Words'] : []),
        ];
        if (names.length > 0) {
            lines.push('import { ' + names.join(', ') + " } from './" + file + ".hidden.ts';");
        }
    }
    lines.push('import { ' + repoVar + " } from './" + file + ".repository.ts';");
    // Custom field values reach the index from their chains only, after the event that carries them (R15-40).
    const feeds = customFieldsColumn(readModel) === null
        ? []
        : events.filter((event) => event.data.fields.some((field) => field.customFields !== null));
    if (feeds.length > 0) {
        const projectionFile = adapter.readBase(context, readModel) + '/projections/' + file + '.projection.ts';
        lines.push("import { feedIndex } from '" + relImport(projectionFile, CUSTOM_FIELDS_PATH) + "';");
        lines.push("import { CUSTOM_INDEX } from './" + file + ".customIndex.ts';");
    }
    lines.push('');
    lines.push('export const ' + fn + ' = async (');
    lines.push('    ' + adapter.storeEventVar() + ': ' + adapter.storeEventType() + ',');
    lines.push(') => {');
    const eventUnion = events.map((e) => classes.get(e)! + 'Event').join(' | ');
    lines.push(
        '    const event = ' + adapter.toNimbusEventFn() + '<' + (eventUnion !== '' ? eventUnion : 'never') +
            '>(',
    );
    lines.push('        ' + adapter.storeEventVar() + ',');
    lines.push('    );');
    lines.push('');

    for (const event of events) {
        lines.push('    if (is' + classes.get(event)! + 'Event(event)) {');
        lines.push(...projectionBranch(adapter, context, readModel, event, pk, inserts(event), type, hidden));
        if (hidden && !inserts(event) && event.lifecycle !== 'delete') {
            lines.push(
                '        await refresh' + type + 'Hidden(event.data.' +
                    rowKeyCamel(adapter, readModel, event) + ');',
            );
        }
        if (feeds.includes(event)) {
            lines.push(
                '        await feedIndex(CUSTOM_INDEX, [String(event.data.' + rowKeyCamel(adapter, readModel, event) +
                    ')]);',
            );
        }
        lines.push('        return;');
        lines.push('    }');
        lines.push('');
    }

    lines.push('    getLogger().warn({');
    lines.push('        category: ' + q(fn) + ',');
    lines.push('        message: `Unhandled event type ${(event as { type: string }).type}`,');
    lines.push('    });');
    lines.push('};');
    {
        lines.push('');
        lines.push(
            '/** The row an event writes: events of one row apply in log order, other rows side by side. */',
        );
        lines.push(
            'export const key' + studly(readModel.name) + ' = (' + adapter.storeEventVar() + ': ' +
                adapter.storeEventType() +
                '): string => {',
        );
        lines.push(
            '    const event = ' + adapter.toNimbusEventFn() + '<' + (eventUnion !== '' ? eventUnion : 'never') + '>(',
        );
        lines.push('        ' + adapter.storeEventVar() + ',');
        lines.push('    );');
        for (const event of events) {
            lines.push('    if (is' + classes.get(event)! + 'Event(event)) {');
            lines.push('        return String(event.data.' + rowKeyCamel(adapter, readModel, event) + ');');
            lines.push('    }');
        }
        lines.push('');
        lines.push('    return ' + adapter.rowKeyFallback() + ';');
        lines.push('};');
    }

    project.add(adapter.readBase(context, readModel) + '/projections/' + file + '.projection.ts', adapter.file(lines));
    emitCustomIndex(adapter, project, context, readModel);
}

/** The event field that addresses the row, as `projectionBranch` picks it. */
export function rowKeyCamel(adapter: NimbusEventSourcingDbAdapter, readModel: ReadModel, event: Event): string {
    const pk = readModel.key;
    const idField = adapter.model!.aggregate(event.boundedContext, event.aggregate)?.identityField ?? pk;

    return event.data.has(pk) ? camel(pk) : camel(idField);
}

/** One index per sort order a list offers, in the order the query sorts by, so a page is read, not sorted. */
export function sortIndexes(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const selects = selectColumns(adapter, context, readModel);
    for (const query of context.queries.filter((query) => query.readModel === readModel.name)) {
        const plan = adapter.plans.get(query);
        if (plan === undefined || !plan.list) continue;
        for (const sort of plan.sorts) {
            const keys = orderedKeys(
                sort.keys.filter((k) => k.kind !== 'relevance' && k.kind !== 'distance')
                    .map((k) => ({ ...k, field: camel(k.field) })),
                selects,
            );
            if (keys.length === 0) continue;
            // The same order as the runtime's mongoSort: sort copy, then the field, then the key.
            const order: [string, number][] = [];
            for (const k of keys) {
                if (k.kind === 'text') order.push(['_sort.' + k.field, k.desc ? -1 : 1]);
                order.push([k.field, k.desc ? -1 : 1]);
            }
            if (!keys.some((k) => k.field === camel(plan.key) && !k.desc)) order.push([camel(plan.key), 1]);
            const text = (o: [string, number][]) => '{ ' + o.map(([f, d]) => q(f) + ': ' + d).join(', ') + ' }';
            const index = text(order);
            if (seen.has(index)) continue;
            seen.add(index);
            seen.add(text(order.map(([f, d]) => [f, -d])));
            out.push(index);
        }
    }

    return out;
}

/** The fields the read model's query constraints and lookups filter on, each to lead an index. */
export function readModelIndexedFields(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
): string[] {
    const plans = context.queries
        .filter((query) => query.readModel === readModel.name)
        .map((query) => adapter.plans.get(query))
        .filter((plan): plan is QueryPlan => plan !== undefined);

    // A file read looks for the row that holds the id; a personal one looks for the rows of its data subject.
    const subjects = new Map(personalColumns(adapter, context, readModel));
    const files = readModel.columns.fields.filter((column) => holdsFile(column.schema)).map((column) => {
        const subject = subjects.get(camel(column.name));
        return subject === undefined
            ? column.name
            : readModel.columns.fields.find((other) => camel(other.name) === subject)?.name ?? readModel.key;
    });
    return [...new Set([...indexedFields(plans, readModel.paradigm === 'search-index'), ...files])];
}

/** Sort copies and search words a read model keeps out of sight (0008 §6, 0009 §8), or null. */
export function hiddenSpec(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
): { sortFields: string[]; search: SearchPlan | null; selects: Record<string, string[]> } | null {
    const sortFields = new Set<string>();
    const selects = selectColumns(adapter, context, readModel);
    for (const query of context.queries) {
        const plan = adapter.plans.get(query);
        if (plan === undefined || query.readModel !== readModel.name) {
            continue;
        }
        for (const sort of plan.sorts) {
            for (const key of sort.keys) {
                // A select keeps its option places instead of a sort copy (R15-44).
                if (key.kind === 'text' && selects[camel(key.field)] === undefined) {
                    sortFields.add(key.field);
                }
            }
        }
    }
    const search = searchConfig(readModel);
    const searched = search !== null && search.fields.length > 0 &&
        context.queries.some((query) => query.readModel === readModel.name && adapter.plans.has(query));
    if (sortFields.size === 0 && !searched && Object.keys(selects).length === 0) {
        return null;
    }

    return { sortFields: [...sortFields], search: searched ? search : null, selects };
}

// ---- read: 0.4 (row rules, personal values, custom fields, select order) --------------------

/** The column of the record's custom fields (0003 section 8), or null. */
export function customFieldsColumn(readModel: ReadModel): string | null {
    return readModel.columns.fields.find((column) => column.customFields !== null)?.name ?? null;
}

/** The erasable index of a read model's custom fields (R15-40). */
export function customIndexTable(readModel: ReadModel): string {
    return 'cf_' + snake(readModel.name);
}

/** The record document the custom fields extend: the aggregate whose events carry them. */
export function customRecord(adapter: NimbusEventSourcingDbAdapter, context: BoundedContext, readModel: ReadModel) {
    const events = adapter.projectedEvents(context, readModel);
    const carrying = events.find((event) => event.data.fields.some((field) => field.customFields !== null));
    return (carrying ?? events[0])?.aggregate ?? readModel.name;
}

/**
 * 0003: the columns whose values are personal in the events that feed them, each with the column that names its data
 * subject: `x-data-subject`, else the identity of the event's aggregate, else the row key (camel case).
 */
export function personalColumns(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
): [string, string][] {
    const out: [string, string][] = [];
    const events = adapter.projectedEvents(context, readModel);
    for (const column of readModel.columns) {
        if (column.customFields !== null) continue;
        for (const event of events) {
            const field = event.data.field(column.name);
            if (field?.dataClass !== 'personal') continue;
            const named = field.dataSubject ??
                adapter.model!.aggregate(event.boundedContext, event.aggregate)?.identityField ?? readModel.key;
            out.push([camel(column.name), camel(readModel.columns.has(named) ? named : readModel.key)]);
            break;
        }
    }
    return out;
}

/** The select columns (camel case) a sort of the read model names, with their option values in order (R15-44). */
export function selectColumns(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
): Record<string, string[]> {
    const sorted = new Set<string>();
    for (const query of context.queries.filter((query) => query.readModel === readModel.name)) {
        for (const sort of adapter.plans.get(query)?.sorts ?? []) sort.keys.forEach((k) => sorted.add(k.field));
    }
    const events = adapter.projectedEvents(context, readModel);
    const out: Record<string, string[]> = {};
    for (const name of sorted) {
        const type = readModel.columns.field(name)?.fieldType ??
            events.map((event) => event.data.field(name)?.fieldType ?? null).find((t) => t !== null) ?? null;
        if (type?.base === 'select') out[camel(name)] = (type.options.options ?? []).map((o) => o.value);
    }
    return out;
}

/** What a query module of the read model adds for 0.4. */
export function readExtras(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    query: Query,
    readModel: ReadModel,
): ReadExtras {
    const columns = personalColumns(adapter, context, readModel);
    const customFields = customFieldsColumn(readModel);
    return {
        rows: query.door.rows === null ? null : rowRuleExpression(query.door.rows, readModel),
        personal: columns.length === 0 && customFields === null
            ? null
            : { columns, customFields: customFields === null ? null : camel(customFields) },
        custom: customFields === null
            ? null
            : { table: customIndexTable(readModel), record: customRecord(adapter, context, readModel) },
        selects: selectColumns(adapter, context, readModel),
    };
}

/** The rebuild of a read model's custom field index (R15-42), for the ops surface. */
export function emitCustomIndex(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
    readModel: ReadModel,
): void {
    if (customFieldsColumn(readModel) === null) return;
    const base = adapter.readBase(context, readModel) + '/projections/' + camel(readModel.name);
    const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
    const key = camel(readModel.key);
    const lines = [
        "import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';",
        "import { getEnv } from '@nimbus-cqrs/core';",
        "import { rebuildIndex } from '" + relImport(base + '.customIndex.ts', CUSTOM_FIELDS_PATH) + "';",
        'import { ' + collConst + " } from './" + camel(readModel.name) + ".collection.ts';",
        '',
        'export const CUSTOM_INDEX = ' + q(customIndexTable(readModel)) + ';',
        '',
        '/** R15-42: empties the custom field index and feeds it again from personal_events, never from the events. */',
        'export const rebuild' + studly(readModel.name) + 'Index = async (): Promise<number> => {',
        "    const env = getEnv({ variables: ['MONGO_DB'] });",
        '    const collection = await getMongoConnectionManager().getCollection(env.MONGO_DB, ' + collConst +
        '.name);',
        '    const records = async function* () {',
        '        for await (const doc of collection.find({}, { projection: { _id: 0, ' + key + ': 1 } })) {',
        '            yield String(doc.' + key + ');',
        '        }',
        '    };',
        '    return await rebuildIndex(CUSTOM_INDEX, records());',
        '};',
    ];
    project.add(base + '.customIndex.ts', adapter.file(lines));
}

export function emitHidden(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
    readModel: ReadModel,
): void {
    const spec = hiddenSpec(adapter, context, readModel);
    if (spec === null) {
        return;
    }
    const base = adapter.readBase(context, readModel) + '/projections/' + camel(readModel.name);
    project.add(
        base + '.hidden.ts',
        adapter.file(
            hiddenModule(
                readModel,
                readModel.key,
                spec.sortFields,
                spec.search,
                base + '.hidden.ts',
                base + '.collection.ts',
                spec.selects,
            ),
        ),
    );
}

/**
 * The fields of a geo point an insert may leave without a value: a row without a point has no distance (0009
 * section 6), so its columns hold null, never 0.
 */
export function openGeoFields(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
): string[] {
    const events = adapter.projectedEvents(context, readModel);
    const inserts = events.filter((event) => adapter.insertsRow(event, events));
    return (readModel.annotations[GEO_POINT] ?? '').split(',').map((name) => name.trim()).filter((name) => {
        const column = readModel.columns.field(name);
        return column !== null && !column.hasDefault && inserts.some((event) => {
            const field = event.data.field(name);
            return field === null || !field.required && !field.hasDefault;
        });
    });
}

/** The body of one `if (isXEvent(event)) { ... }` projection branch. */
export function projectionBranch(
    adapter: NimbusEventSourcingDbAdapter,
    context: BoundedContext,
    readModel: ReadModel,
    event: Event,
    pk: string,
    isAnchor: boolean,
    type: string,
    hidden: boolean,
): string[] {
    const repoVar = camel(readModel.name) + 'Repository';
    const aggregate = adapter.model!.aggregate(event.boundedContext, event.aggregate);
    const idField = aggregate?.identityField ?? pk;
    const idCamel = camel(idField);
    const pkCamel = camel(pk);
    // Row key: a read model keyed by a non-identity column (invoiceNumber, memberKey,
    // domain, …) is addressed by the event's own pk field when it carries one; only
    // identity-keyed models fall back to the aggregate id. Keying such rows by the
    // aggregate id collides every row of one aggregate onto a single key.
    const keyCamel = event.data.has(pk) ? pkCamel : idCamel;

    const searched = hiddenSpec(adapter, context, readModel)?.search != null;
    const rowFilter = '{ ' + pkCamel + ': event.data.' + keyCamel + ' }';
    if (!isAnchor && event.lifecycle === 'delete') {
        const drop = repoVar + '.deleteRow(' + rowFilter + ', Number(event.id))';
        // The vocabulary of a searched row follows the row: it loses the words no other row holds.
        return searched
            ? ['        await write' + type + 'Words(event.data.' + keyCamel + ', () => ' + drop + ');']
            : ['        await ' + drop + ';'];
    }

    if (isAnchor) {
        const openGeo = openGeoFields(adapter, context, readModel);
        const out = [
            '        const item: ' + type + ' = {',
            '            _id: new ObjectId().toString(),',
            '            revision: event.id,',
        ];
        for (const column of readModel.columns) {
            const columnCamel = camel(column.name);
            if (column.name === pk) {
                out.push('            ' + columnCamel + ': event.data.' + keyCamel + ',');
            } else if (column.name === idField) {
                out.push('            ' + columnCamel + ': event.data.' + idCamel + ',');
            } else if (event.data.has(column.name)) {
                out.push(
                    '            ' + columnCamel + ': ' + insertValue(event, column, openGeo.includes(column.name)) +
                        ',',
                );
            } else {
                const open = openGeo.includes(column.name) || !column.required && !column.hasDefault;
                const defaulted = open ? 'null' : defaultLiteral(column);
                out.push('            ' + columnCamel + ': ' + defaulted + ',');
            }
        }
        out.push('        };');
        // Replace semantics: re-emitting an anchor for an existing key (re-invite, re-verify) must not duplicate the row.
        if (searched) {
            out.push('        const hidden = ' + camel(readModel.name) + 'HiddenOf(item);');
            out.push('        await write' + type + 'Words(');
            out.push('            event.data.' + keyCamel + ',');
            out.push(
                '            () => ' + repoVar + '.replaceRow(' + rowFilter + ', item, Number(event.id), hidden),',
            );
            out.push('        );');

            return out;
        }
        out.push(
            '        await ' + repoVar + '.replaceRow(' + rowFilter + ', item, Number(event.id)' +
                (hidden ? ', ' + camel(readModel.name) + 'HiddenOf(item)' : '') + ');',
        );

        return out;
    }

    // mutate: update the columns the event carries (besides identity and the key)
    const sets: string[] = [];
    for (const field of event.data) {
        if (field.name === idField || field.name === pk || !readModel.columns.has(field.name)) {
            continue;
        }
        sets.push('                    ' + updateEntry(field));
    }

    const out = [
        '        await ' + repoVar + '.updateRow(',
        '            { ' + pkCamel + ': event.data.' + keyCamel + ' },',
        '            {',
        '                revision: event.id,',
    ];
    for (const set of sets) {
        out.push(set.slice(4));
    }
    out.push('            },');
    out.push('            Number(event.id),');
    out.push('        );');

    return out;
}

// ---- read: queries -----------------------------------------------------

export function emitQuery(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
    query: Query,
): void {
    const readModel = context.readModel(query.readModel);
    if (readModel === null) {
        return;
    }
    const plan = adapter.plans.get(query);
    if (plan !== undefined) {
        const file = adapter.readBaseFor(context, readModel) + '/queries/' + camel(query.name) + '.query.ts';
        project.add(
            file,
            adapter.file(plannedQueryModule({
                query,
                readModel,
                plan,
                queryType: adapter.queryType(context, query),
                file,
                collectionFile: adapter.readBase(context, readModel) + '/projections/' + camel(readModel.name) +
                    '.collection.ts',
                extras: readExtras(adapter, context, query, readModel),
            })),
        );

        return;
    }
    if (query.door.rows !== null) throw new Error(`query "${query.name}": a row rule needs a planned query`);
    const repoVar = camel(readModel.name) + 'Repository';
    const fn = camel(query.name);
    const queryClass = studly(query.name);
    const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
    const byId = query.parameters.fields.length > 0;
    const pkCamel = camel(readModel.key);

    const lines = [
        "import { querySchema } from '@nimbus-cqrs/core';",
        "import { z } from 'zod';",
        'import { ' + repoVar + " } from '../projections/" + camel(readModel.name) + ".repository.ts';",
        '',
        'export const ' + queryConst + ' = ' + q(adapter.queryType(context, query)) + ';',
        '',
        'export const ' + fn + 'QuerySchema = querySchema.extend({',
        '    type: z.literal(' + queryConst + '),',
    ];
    if (byId) {
        lines.push('    data: z.object({ id: z.string() }),');
    } else {
        lines.push('    data: z.object({}),');
    }
    lines.push('});');
    lines.push('export type ' + queryClass + 'Query = z.infer<typeof ' + fn + 'QuerySchema>;');
    lines.push('');

    if (byId) {
        lines.push('export const ' + fn + 'QueryHandler = async (query: ' + queryClass + 'Query) => {');
        lines.push('    const item = await ' + repoVar + '.findOne({');
        lines.push('        filter: { ' + pkCamel + ': query.data.id },');
        lines.push('    });');
        lines.push('');
        // _id is Mongo bookkeeping, revision is the ES event id — neither belongs on the read-model API.
        lines.push('    const { _id, revision: _revision, ...rest } = item;');
        lines.push('');
        lines.push('    return rest;');
        lines.push('};');
    } else {
        lines.push('export const ' + fn + 'QueryHandler = async (_query: ' + queryClass + 'Query) => {');
        lines.push('    const items = await ' + repoVar + '.find({ filter: {}, limit: 0, skip: 0 });');
        lines.push('');
        lines.push('    return items.map((item) => {');
        lines.push('        const { _id, revision: _revision, ...rest } = item;');
        lines.push('        return rest;');
        lines.push('    });');
        lines.push('};');
    }

    project.add(adapter.readBaseFor(context, readModel) + '/queries/' + fn + '.query.ts', adapter.file(lines));
}

export function emitQueryRegistry(
    adapter: NimbusEventSourcingDbAdapter,
    project: GeneratedProject,
    context: BoundedContext,
): void {
    const ctx = studly(context.name);
    const register = 'register' + ctx + 'Queries';
    const queries = adapter.resolvableQueries(context);

    const lines = queries.length > 0 ? ["import { getRouter } from '@nimbus-cqrs/core';"] : [];
    for (const [query, readModel] of queries) {
        const fn = camel(query.name);
        const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
        const rel = adapter.queryImportFromRegistry(context, readModel, query);
        lines.push('import {');
        lines.push('    ' + queryConst + ',');
        lines.push('    ' + fn + 'QueryHandler,');
        lines.push('    ' + fn + 'QuerySchema,');
        lines.push("} from '" + rel + "';");
    }
    lines.push('');
    lines.push('export const ' + register + ' = () => {');
    if (queries.length > 0) {
        lines.push("    const router = getRouter('queryRouter');");
        lines.push('');
    }
    for (const [query] of queries) {
        const fn = camel(query.name);
        const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
        lines.push('    router.register(');
        lines.push('        ' + queryConst + ',');
        lines.push('        ' + fn + 'QueryHandler,');
        lines.push('        ' + fn + 'QuerySchema,');
        lines.push('    );');
        lines.push('');
    }
    lines.push('};');

    project.add('src/read/' + context.name + '/' + register + '.ts', adapter.file(lines));
}

/**
 * Emits a runnable, dockerized Deno/TypeScript application that implements the
 * ESDM model with CQRS + event sourcing on top of Nimbus (@nimbus-cqrs) and
 * EventSourcingDB. Write side: HTTP command -> pure core decider -> events
 * appended to EventSourcingDB (subject `/<aggregate>/<id>`). Read side: Nimbus
 * event observers project the same events into MongoDB read collections that the
 * query API reads. A single process serves HTTP and runs the projections.
 *
 * Doubles as the base for other Nimbus targets: everything store-specific goes
 * through the protected "store seam" methods, which a subclass overrides to
 * swap the event store while reusing the whole model emission.
 */
/**
 * What an insert writes for a field of the event: an absent optional one gives its default, then the default of the
 * target, then nothing. A present null is a value.
 */
export const insertValue = (event: Event, target: Field, open = false): string => {
    const field = event.data.field(target.name)!;
    const value = 'event.data.' + camel(target.name);
    if (field.required) return value;
    const source = field.hasDefault ? field : target;
    const absent = source.hasDefault || target.required && !open ? defaultLiteral(source) : 'null';

    return value + ' === undefined ? ' + absent + ' : ' + value;
};

/** What an update writes for a field of the event: an absent optional one is not stated, so the value stays. */
export const updateEntry = (field: Field): string => {
    const name = camel(field.name);
    const value = 'event.data.' + name;
    return field.required
        ? name + ': ' + value + ','
        : '...(' + value + ' === undefined ? {} : { ' + name + ': ' + value + ' }),';
};
