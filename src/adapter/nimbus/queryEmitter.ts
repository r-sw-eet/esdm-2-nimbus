import { type FeelNode, readFeel } from '../../feel/feel.ts';
import { CALLER, objectOf } from '../../lint/accessRules.ts';
import type { ConstraintPlan, Operand, QueryPlan, SearchPlan, Selector } from '../../model/queryPlan.ts';
import { ANNOTATION } from '../../model/marks.ts';
import type { Query, ReadModel } from '../../model/types.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { compileFeel, FEEL_OPERATORS, FEEL_PATH, feelImport, type Scope } from './feelTs.ts';
import { q } from './quote.ts';

// Emission of 0008 (query parameters) and 0009 (search index): the query handler, the
// hidden-field refresh the projector calls, and the shared runtime.

export const RUNTIME_PATH = 'src/shared/query.ts';
export const ROWS_PATH = 'src/shared/rows.ts';

export const runtimeSource = (): string => Deno.readTextFileSync(new URL('./runtime/query.ts', import.meta.url));

/** The relative import from one emitted file to another. */
export const relImport = (fromFile: string, toFile: string): string => {
    const from = fromFile.split('/').slice(0, -1);
    const to = toFile.split('/');
    let i = 0;
    while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
    const up = from.length - i;

    return (up === 0 ? './' : '../'.repeat(up)) + to.slice(i).join('/');
};

const operand = (value: Operand): string =>
    'param' in value ? `p.${camel(value.param)}` : JSON.stringify(value.literal);

const MONGO_OPS: Record<string, string> = {
    '=': '$eq',
    '!=': '$ne',
    '<': '$lt',
    '<=': '$lte',
    '>': '$gt',
    '>=': '$gte',
};

const NEGATED: Record<string, string> = { '=': '!=', '!=': '=', '<': '>=', '<=': '>', '>': '<=', '>=': '<' };

/**
 * A selector as a MongoDB filter expression over the parameters `p` (0008 §6): the rows where it is true, or with
 * `truth` false the rows where it is false. A row where it is null (an order or a list with null) is in neither.
 */
export const selectorToMongo = (s: Selector, truth = true): string => {
    const param = (name: string) => `p.${camel(name)}`;
    const field = (name: string, condition: string) => `{ ${camel(name)}: ${condition} }`;
    switch (s.k) {
        case 'cmp': {
            const op = truth ? s.op : NEGATED[s.op];
            const ordered = op !== '=' && op !== '!=';
            // FEEL orders numbers and texts alone, MongoDB orders null and booleans too.
            if (ordered && 'literal' in s.value && (s.value.literal === null || typeof s.value.literal === 'boolean')) {
                return 'given(false)';
            }
            return field(s.field, `{ ${MONGO_OPS[op]}: ${operand(s.value)} }`);
        }
        case 'given':
            return `given(feel.${FEEL_OPERATORS[s.op]}(${param(s.param)}, ${JSON.stringify(s.value)}) === ${truth})`;
        case 'oneOf':
            return field(s.field, `{ ${truth ? '$in' : '$nin'}: ${param(s.param)} as unknown[] }`);
        case 'holdsOneOf':
            return field(
                s.field,
                truth
                    ? `{ $in: ${param(s.param)} as unknown[] }`
                    : `{ $type: 'array', $nin: ${param(s.param)} as unknown[] }`,
            );
        case 'holds':
            return field(s.field, truth ? param(s.param) : `{ $type: 'array', $ne: ${param(s.param)} }`);
        case 'and':
        case 'or':
            return `{ ${(s.k === 'and') === truth ? '$and' : '$or'}: [${selectorToMongo(s.l, truth)}, ${
                selectorToMongo(s.r, truth)
            }] }`;
        case 'not':
            return selectorToMongo(s.e, !truth);
    }
};

const constraintLines = (constraints: ConstraintPlan[]): string[] => {
    const lines = ['const CONSTRAINTS: Constraint[] = ['];
    for (const c of constraints) {
        lines.push('    {');
        lines.push(`        name: ${q(c.name)},`);
        lines.push(`        params: ${JSON.stringify(c.params.map(camel))},`);
        lines.push(`        fields: ${JSON.stringify(c.fields.map(camel))},`);
        lines.push(`        filter: (p) => (${selectorToMongo(c.selector)}),`);
        lines.push('    },');
    }
    lines.push('];');

    return lines;
};

export const searchConfigLiteral = (s: SearchPlan): string =>
    JSON.stringify(
        {
            fields: s.fields,
            prefix: s.prefix,
            typos: s.typos,
            second: s.second,
            synonyms: s.synonyms,
            stemming: s.stemming,
            branchFields: s.branchFields,
            geo: s.geo,
            facets: s.facets,
        },
        null,
        4,
    );

// ---- row rules (0004 section 5) ------------------------------------------------------------------

export const ROW_RULES_PATH = 'src/shared/rowRules.ts';

/** The helpers of ROW_RULES_PATH a compiled row rule may call. */
export const ROW_HELPERS = ['rowAmong', 'rowCompare', 'rowHolds', 'rowKnown', 'rowsWhen'];
export const PERSONAL_PATH = 'src/shared/personal.ts';
export const CUSTOM_FIELDS_PATH = 'src/shared/customFields.ts';
export const SELECT_ORDER_PATH = 'src/shared/selectOrder.ts';
export const EXPORT_DOOR_PATH = 'src/shared/exportDoor.ts';
const CUSTOM_DEFINITIONS_PATH = 'src/system/customFieldDefs.ts';

const CALLER_SCOPE: Scope = (name) => name === 'caller' ? 'caller' : undefined;
const FLIPPED: Record<string, string> = { '=': '=', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

const rowField = (node: FeelNode): string | null =>
    node.t === 'path' && node.target.t === 'id' && node.target.name === 'row' ? node.property : null;

const reads = (node: FeelNode, root: string): boolean =>
    (node.t === 'id' && node.name === root) ||
    Object.values(node).some((part) =>
        [part].flat().some((n) => n !== null && typeof n === 'object' && 't' in n && reads(n as FeelNode, root))
    );
const readsRow = (node: FeelNode): boolean => reads(node, 'row');

/** The store filter of a part of a row rule: the rows where it is `truth`, as a TypeScript expression over `caller`. */
const rowFilter = (node: FeelNode, truth: boolean, rule: string): string => {
    const joined = node.t === 'and' || node.t === 'or' || node.t === 'not';
    if ((joined && readsRow(node)) || !reads(node, 'caller')) {
        return partFilter(node, truth, rule);
    }
    // Fail closed: a part over the caller lets no row through for an anonymous caller, negated or not.
    return `rowKnown(caller, ${partFilter(node, truth, rule)})`;
};

const partFilter = (node: FeelNode, truth: boolean, rule: string): string => {
    const value = (n: FeelNode) => compileFeel(n, CALLER_SCOPE);
    if (!readsRow(node)) return `rowsWhen(${value(node)}, ${truth})`;
    const refuse = () => new Error(`row rule "${rule}": this part cannot run as a store filter`);
    switch (node.t) {
        case 'and':
        case 'or':
            return `{ ${(node.t === 'and') === truth ? '$and' : '$or'}: [${rowFilter(node.l, truth, rule)}, ${
                rowFilter(node.r, truth, rule)
            }] }`;
        case 'not':
            return rowFilter(node.e, !truth, rule);
        case 'bin': {
            if (FLIPPED[node.op] === undefined) throw refuse();
            const [left, right] = [rowField(node.l), rowField(node.r)];
            if (left !== null && !readsRow(node.r)) {
                return `rowCompare(${q(camel(left))}, ${q(node.op)}, ${value(node.r)}, ${truth})`;
            }
            if (right !== null && !readsRow(node.l)) {
                return `rowCompare(${q(camel(right))}, ${q(FLIPPED[node.op])}, ${value(node.l)}, ${truth})`;
            }
            throw refuse();
        }
        case 'in': {
            const field = rowField(node.e);
            if (field !== null && !node.list.some(readsRow)) {
                return `rowAmong(${q(camel(field))}, [${node.list.map(value).join(', ')}], ${truth})`;
            }
            const held = node.list.length === 1 ? rowField(node.list[0]) : null;
            if (held !== null && !readsRow(node.e)) return `rowHolds(${q(camel(held))}, ${value(node.e)}, ${truth})`;
            throw refuse();
        }
        case 'call': {
            if (node.fn !== 'list contains' || node.args.length !== 2) throw refuse();
            const [list, item] = [rowField(node.args[0]), rowField(node.args[1])];
            if (list !== null && !readsRow(node.args[1])) {
                return `rowHolds(${q(camel(list))}, ${value(node.args[1])}, ${truth})`;
            }
            if (item !== null && !readsRow(node.args[0])) {
                return `rowAmong(${q(camel(item))}, [${value(node.args[0])}], ${truth})`;
            }
            throw refuse();
        }
        default:
            throw refuse();
    }
};

/** R15-15: a row rule as one store filter over `caller`; a rule the store cannot run is refused here, never dropped. */
export const rowRuleExpression = (rule: string, readModel: ReadModel): string => {
    const { node, errors } = readFeel(rule, { row: objectOf(readModel.columns), caller: CALLER }, 'predicate');
    if (node === null || errors.length > 0) throw new Error(`row rule "${rule}": ${errors.join('; ')}`);
    return rowFilter(node, true, rule);
};

/** What 0.4 adds to a query module; a query without any of it is emitted as before. */
export interface ReadExtras {
    /** The compiled row rule over `caller`, or null. */
    rows: string | null;
    /** Personal columns with the column naming their data subject, and the custom fields column. */
    personal: { columns: [string, string][]; customFields: string | null } | null;
    /** The custom field index of the read model and the record document its fields extend. */
    custom: { table: string; record: string } | null;
    /** Select columns (camel case) a sort names, with their option values in order (R15-44). */
    selects: Record<string, string[]>;
}

export const hasExtras = (extras: ReadExtras | undefined): extras is ReadExtras =>
    extras !== undefined &&
    (extras.rows !== null || extras.personal !== null || extras.custom !== null ||
        Object.keys(extras.selects).length > 0);

/** Sort keys (fields in camel case) with each select field ordered by its stored option places (R15-44). */
export const orderedKeys = <K extends { field: string; desc: boolean; kind: string }>(
    keys: K[],
    selects: Record<string, string[]>,
): K[] =>
    keys.map((k) =>
        selects[k.field] === undefined
            ? k
            : { ...k, field: (k.desc ? '_rankDown_' : '_rankUp_') + k.field, kind: 'number' }
    );

export interface QueryEmitContext {
    query: Query;
    readModel: ReadModel;
    plan: QueryPlan;
    queryType: string;
    file: string;
    collectionFile: string;
    extras?: ReadExtras;
}

/** The imports of the 0.4 parts of a query module, each only where the module uses it. */
const extraImports = (
    file: string,
    rows: string | null,
    personal: boolean,
    custom: boolean,
    search: boolean,
    filtered: boolean,
): string[] => {
    const named = (names: string[], path: string): string[] =>
        names.length === 0 ? [] : [
            'import { ' +
            names.sort((a, b) => a.replace('type ', '').localeCompare(b.replace('type ', ''))).join(', ') +
            " } from '" + relImport(file, path) + "';",
        ];
    const ruleNames = ['type RowCaller'];
    if (rows !== null) {
        ruleNames.push('NO_ROWS');
        if (filtered) ruleNames.push('rowConstraint');
        for (const helper of ROW_HELPERS) {
            if (rows.includes(helper + '(')) ruleNames.push(helper);
        }
    }
    const customNames = custom
        ? [
            'customRequest',
            'type CustomRequest',
            'type CustomSpec',
            ...(search ? ['customSearch', 'customSearchNeeded'] : ['customFacets', 'customSortedPage']),
        ]
        : [];
    return [
        ...named(customNames, CUSTOM_FIELDS_PATH),
        ...named(personal ? ['joinPersonal', 'type PersonalSpec'] : [], PERSONAL_PATH),
        ...named(ruleNames, ROW_RULES_PATH),
    ];
};

/** The query module of a 0008/0009 query: parameter parsing, the store read, the answer envelope. */
export const plannedQueryModule = (ctx: QueryEmitContext): string[] => {
    const { query, readModel, plan } = ctx;
    const fn = camel(query.name);
    const queryClass = studly(query.name);
    const queryConst = snake(query.name).toUpperCase() + '_QUERY_TYPE';
    const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
    const key = camel(plan.key);
    const search = plan.search !== null && plan.list;
    const runtime = relImport(ctx.file, RUNTIME_PATH);

    const extras = hasExtras(ctx.extras) ? ctx.extras : null;
    const rows = extras?.rows ?? null;
    const personal = extras?.personal ?? null;
    // Custom field parameters belong to lists; a one-row answer only joins the values.
    const custom = plan.list ? extras?.custom ?? null : null;
    const joined = (items: string) => personal === null ? items : 'await joinPersonal(' + items + ', PERSONAL)';
    // The constraints of one request: the model's, the row rule's and the custom fields'.
    const own = rows !== null || custom !== null;
    const constraintsOf = own ? 'constraints' : 'CONSTRAINTS';

    // A key lookup filters on its key alone; only a search ranks over its own columns.
    const filtered = search || plan.keyLookup === null;
    const imports = ['type ParamSpec', 'type Params', 'parseParams', 'QueryRefusal'];
    const constraints = filtered ? constraintLines(plan.constraints) : [];
    if (filtered) imports.push('type Constraint');
    if (constraints.some((line) => line.includes('given('))) imports.push('given');
    if (!search && plan.keyLookup === null) imports.push('mongoFilter');
    if (plan.list) imports.push('type SortKey');
    if (plan.list && !search) imports.push('mongoSort');
    if (search) imports.push('run as runSearch', 'type SearchConfig');
    imports.sort((a, b) => a.replace('type ', '').localeCompare(b.replace('type ', '')));

    const lines = [
        "import { InvalidInputException, querySchema } from '@nimbus-cqrs/core';",
        "import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';",
        "import { getEnv } from '@nimbus-cqrs/utils';",
        "import { z } from 'zod';",
        ...(!search ? ["import { page as pageOf } from '" + relImport(ctx.file, ROWS_PATH) + "';"] : []),
        'import { ' + collConst + " } from '" + relImport(ctx.file, ctx.collectionFile) + "';",
        ...(search
            ? [
                'import { ' + camel(readModel.name) + "Vocabulary } from '" +
                relImport(ctx.file, ctx.collectionFile.replace(/\.collection\.ts$/, '.hidden.ts')) + "';",
            ]
            : []),
        'import {',
        ...imports.map((i) => '    ' + i + ','),
        "} from '" + runtime + "';",
        ...(extras === null ? [] : extraImports(ctx.file, rows, personal !== null, custom !== null, search, filtered)),
        ...feelImport(constraints.join('\n') + (rows ?? ''), relImport(ctx.file, FEEL_PATH)),
        '',
        'export const ' + queryConst + ' = ' + q(ctx.queryType) + ';',
        '',
        'export const ' + fn + 'QuerySchema = querySchema.extend({',
        '    type: z.literal(' + queryConst + '),',
        '    data: z.object({ params: z.array(z.tuple([z.string(), z.string()])) }),',
        '});',
        'export type ' + queryClass + 'Query = z.infer<typeof ' + fn + 'QuerySchema>;',
        '',
        'const QUERY = ' + q(query.name) + ';',
        '',
        'const PARAMS: ParamSpec[] = ' +
        JSON.stringify(plan.params.map((p) => ({ ...p, name: camel(p.name) })), null, 4) +
        ';',
        '',
        ...(filtered ? [...constraints, ''] : []),
    ];
    if (rows !== null) {
        lines.push(
            '/** The row rule (0004 section 5): only the rows the caller may see, whatever the request says. */',
        );
        lines.push('const ROWS = (caller: RowCaller): Record<string, unknown> => (' + rows + ');');
        lines.push('');
    }
    if (personal !== null) {
        lines.push(
            '/** The columns joined from the newest rows of `personal_newest` at read time (R15-32, R15-74). */',
        );
        lines.push(
            'const PERSONAL: PersonalSpec = ' +
                JSON.stringify({ columns: personal.columns, customFields: personal.customFields, key }) + ';',
        );
        lines.push('');
    }
    if (custom !== null) {
        lines.push('const CUSTOM: CustomSpec = ' + JSON.stringify({ ...custom, key }) + ';');
        lines.push('');
    }
    if (plan.list) {
        const sorts = Object.fromEntries(
            plan.sorts.map((s) => [
                s.value,
                orderedKeys(s.keys.map((k) => ({ ...k, field: camel(k.field) })), extras?.selects ?? {}),
            ]),
        );
        lines.push('const SORTS: Record<string, SortKey[]> = ' + JSON.stringify(sorts, null, 4) + ';');
        lines.push('');
    }
    if (search) {
        lines.push('const SEARCH: SearchConfig = ' + searchConfigLiteral(plan.search!) + ';');
        lines.push('');
    }
    if (!search) {
        lines.push('/** The columns an answer shows; sort copies and search words stay in the store. */');
        lines.push(
            'const COLUMNS = { _id: 0, ' + [...readModel.columns].map((column) =>
                camel(column.name) + ': 1'
            ).join(', ') +
                ' };',
        );
        lines.push('');
    }
    lines.push('// deno-lint-ignore no-explicit-any');
    lines.push('const toRow = (doc: Record<string, any>) => ({');
    for (const column of readModel.columns) {
        lines.push('    ' + camel(column.name) + ': doc.' + camel(column.name) + ' ?? null,');
    }
    lines.push('});');
    lines.push('');
    lines.push('const invalid = (error: unknown) =>');
    lines.push('    error instanceof QueryRefusal ? new InvalidInputException(error.message, error.details) : error;');
    lines.push('');
    // The caller a door put on the message, as `callerOf` reads it; a message without one sees no rows.
    const callerParam = extras === null
        ? ''
        : ', caller: RowCaller | null = (query as { caller?: RowCaller | null }).caller ?? null';
    lines.push('export const ' + fn + 'QueryHandler = async (query: ' + queryClass + 'Query' + callerParam + ') => {');
    lines.push('    let p: Params;');
    if (custom !== null) lines.push('    let custom: CustomRequest;');
    lines.push('    try {');
    if (custom !== null) {
        lines.push('        custom = await customRequest(QUERY, CUSTOM, query.data.params, caller?.tenant ?? null);');
        lines.push('        p = parseParams(QUERY, PARAMS, custom.rest);');
    } else {
        lines.push('        p = parseParams(QUERY, PARAMS, query.data.params);');
    }
    lines.push('    } catch (error) {');
    lines.push('        throw invalid(error);');
    lines.push('    }');
    if (rows !== null) lines.push('    const rows = caller === null ? NO_ROWS : ROWS(caller);');
    if (own && filtered) {
        const parts = ['...CONSTRAINTS'];
        if (rows !== null) parts.push('rowConstraint(rows)');
        if (custom !== null) parts.push('...custom.constraints');
        lines.push('    const constraints: Constraint[] = [' + parts.join(', ') + '];');
    }
    lines.push("    const env = getEnv({ variables: ['MONGO_DB'] });");
    lines.push('    const collection = await getMongoConnectionManager().getCollection(');
    lines.push('        env.MONGO_DB,');
    lines.push('        ' + collConst + '.name,');
    lines.push('    );');
    if (plan.keyLookup !== null) {
        const param = camel(plan.keyLookup);
        const byKey = 'p.' + param + ' === undefined ? {} : { ' + key + ': p.' + param + ' }';
        lines.push('    const filter = ' + (rows === null ? byKey : '{ $and: [' + byKey + ', rows] }') + ';');
    } else if (!search) {
        lines.push('    const filter = mongoFilter(' + constraintsOf + ', p);');
    }
    if (!plan.list) {
        // The row and the count of every match from one read: an ambiguous key shows as a total above 1.
        lines.push(
            '    const { items, total } = await pageOf(collection, filter, [[' + q(key) + ', 1]], 1, 0, COLUMNS);',
        );
        lines.push('');
        lines.push('    return { items: ' + joined('items.map(toRow)') + ', total };');
    } else if (!search) {
        lines.push('    const page = Number(p.page);');
        lines.push('    const size = Number(p.pageSize);');
        const counted = custom !== null ? ', ...facets' : '';
        if (custom !== null) {
            lines.push('    const facets = custom.asked === null');
            lines.push('        ? {}');
            lines.push('        : { facets: await customFacets(collection, constraints, p, CUSTOM, custom.asked) };');
            lines.push('    if (custom.sort !== null) {');
            lines.push(
                '        const sorted = await customSortedPage(collection, filter, CUSTOM, custom.sort, page, size, COLUMNS);',
            );
            lines.push(
                '        return { items: ' + joined('sorted.items.map(toRow)') + ', total: sorted.total, ...facets };',
            );
            lines.push('    }');
        }
        lines.push("    const order = mongoSort(SORTS[String(p.sort ?? '')] ?? [], " + q(key) + ');');
        lines.push(
            '    const { items, total } = await pageOf(collection, filter, order, size, (page - 1) * size, COLUMNS);',
        );
        lines.push('');
        lines.push('    return { items: ' + joined('items.map(toRow)') + ', total' + counted + ' };');
    } else {
        lines.push('    try {');
        lines.push("        const sortKeys = SORTS[String(p.sort ?? '')] ?? [];");
        const indent = custom !== null ? '            ' : '        ';
        if (custom !== null) {
            lines.push('        const answer = customSearchNeeded(custom, p)');
            lines.push(
                '            ? await customSearch(collection, SEARCH, QUERY, p, constraints, sortKeys, CUSTOM, custom)',
            );
            lines.push('            : await runSearch(');
        } else {
            lines.push('        const answer = await runSearch(');
        }
        lines.push(indent + '    collection,');
        lines.push(indent + '    SEARCH,');
        lines.push(indent + '    QUERY,');
        lines.push(indent + '    p,');
        lines.push(indent + '    ' + constraintsOf + ',');
        lines.push(indent + '    sortKeys,');
        lines.push(indent + '    ' + q(key) + ',');
        lines.push(indent + '    await ' + camel(readModel.name) + 'Vocabulary(),');
        lines.push(indent + ');');
        lines.push('');
        lines.push('        return { ...answer, items: ' + joined('answer.items.map(toRow)') + ' };');
        lines.push('    } catch (error) {');
        lines.push('        throw invalid(error);');
        lines.push('    }');
    }
    lines.push('};');
    if (exported(query) && plan.list && !search) {
        const exportLines = exportSourceLines(ctx, {
            fn,
            key,
            rows,
            personal: personal !== null,
            custom,
            own,
            constraintsOf,
        });
        lines.splice(lines.indexOf(''), 0, ...exportLines.imports);
        lines.push('', ...exportLines.body);
    }

    return lines;
};

/** Whether a query has `esdm-extensions.io/export` (0008 export amendment). */
export const exported = (query: Query): boolean => (query.annotations[ANNOTATION.export] ?? '').trim() !== '';

/**
 * R17-114, R17-117: what the export door of a list query reads, the filter and the order of the paged answer with
 * the same parameters, row rule and joins. Emitted only for a query with `export`, so other modules keep their bytes.
 */
const exportSourceLines = (
    ctx: QueryEmitContext,
    q: {
        fn: string;
        key: string;
        rows: string | null;
        personal: boolean;
        custom: { table: string; record: string } | null;
        own: boolean;
        constraintsOf: string;
    },
): { imports: string[]; body: string[] } => {
    const { plan } = ctx;
    const collConst = snake(ctx.readModel.name).toUpperCase() + '_COLLECTION';
    const imports = [
        "import type { ExportRead } from '" + relImport(ctx.file, EXPORT_DOOR_PATH) + "';",
        ...(hasExtras(ctx.extras)
            ? []
            : ["import type { RowCaller } from '" + relImport(ctx.file, ROW_RULES_PATH) + "';"]),
        ...(q.custom === null
            ? []
            : ["import { readDefinitions } from '" + relImport(ctx.file, CUSTOM_DEFINITIONS_PATH) + "';"]),
    ];
    const lines = [
        '/** R17-114, R17-117: the export reads the filter and the order of a page, every row, by keyset. */',
        'export const ' + q.fn +
        'Export = async (raw: [string, string][], caller: RowCaller): Promise<ExportRead> => {',
        '    let p: Params;',
    ];
    if (q.custom !== null) lines.push('    let custom: CustomRequest;');
    lines.push('    try {');
    if (q.custom !== null) {
        lines.push('        custom = await customRequest(QUERY, CUSTOM, raw, caller.tenant);');
        lines.push('        if (custom.sort !== null) {');
        lines.push(
            "            throw new QueryRefusal('an export does not sort by a custom field', { errorCode: 'INVALID_PARAMETER', query: QUERY, parameter: 'sort' });",
        );
        lines.push('        }');
        lines.push('        if (custom.asked !== null) {');
        lines.push(
            "            throw new QueryRefusal('an export counts no facets', { errorCode: 'INVALID_PARAMETER', query: QUERY, parameter: 'facets' });",
        );
        lines.push('        }');
        lines.push('        p = parseParams(QUERY, PARAMS, custom.rest);');
    } else {
        lines.push('        p = parseParams(QUERY, PARAMS, raw);');
    }
    lines.push('    } catch (error) {');
    lines.push('        throw invalid(error);');
    lines.push('    }');
    if (q.rows !== null) lines.push('    const rows = ROWS(caller);');
    if (q.own) {
        const parts = ['...CONSTRAINTS'];
        if (q.rows !== null) parts.push('rowConstraint(rows)');
        if (q.custom !== null) parts.push('...custom.constraints');
        lines.push('    const constraints: Constraint[] = [' + parts.join(', ') + '];');
    }
    lines.push("    const env = getEnv({ variables: ['MONGO_DB'] });");
    lines.push(
        '    const collection = await getMongoConnectionManager().getCollection(env.MONGO_DB, ' + collConst + '.name);',
    );
    if (plan.keyLookup !== null) {
        const param = camel(plan.keyLookup);
        const byKey = 'p.' + param + ' === undefined ? {} : { ' + q.key + ': p.' + param + ' }';
        lines.push('    const filter = ' + (q.rows === null ? byKey : '{ $and: [' + byKey + ', rows] }') + ';');
    } else {
        lines.push('    const filter = mongoFilter(' + q.constraintsOf + ', p);');
    }
    lines.push('    return {');
    lines.push("        collection: collection as unknown as ExportRead['collection'],");
    lines.push('        filter,');
    lines.push("        order: mongoSort(SORTS[String(p.sort ?? '')] ?? [], " + "'" + q.key + "'),");
    lines.push('        columns: COLUMNS,');
    lines.push('        toRow,');
    lines.push(
        '        join: ' +
            (q.personal ? '(items) => joinPersonal(items, PERSONAL),' : '(items) => Promise.resolve(items),'),
    );
    if (q.custom !== null && q.personal) {
        lines.push('        custom: PERSONAL.customFields === null ? null : {');
        lines.push('            column: PERSONAL.customFields,');
        lines.push('            names: (await readDefinitions(caller.tenant, CUSTOM.record)).map((d) => d.name),');
        lines.push('        },');
    } else {
        lines.push('        custom: null,');
    }
    lines.push('    };');
    lines.push('};');
    return { imports, body: lines };
};

// Raised when the sort copy, the word rule or the stemmer gives other values for the same text.
const DERIVED_VERSION = 1;

/** Names everything the stored sort copies and words depend on; weights, synonyms and facets apply at query time. */
export const derivedDefinition = (
    sortFields: string[],
    search: SearchPlan | null,
    selects: Record<string, string[]> = {},
): string => {
    const parts = ['v' + DERIVED_VERSION];
    if (sortFields.length > 0) parts.push('sort ' + sortFields.map(camel).join(','));
    for (const [field, options] of Object.entries(selects)) parts.push('rank ' + field + '=' + options.join('|'));
    if (search !== null) {
        parts.push('words ' + search.fields.map((field) => field.name).join(','));
        if (search.second) parts.push('second');
        if (search.stemming) parts.push('stem');
    }
    return parts.join(' ');
};

/** The hidden-field refresh of a read model: sort copies (0008 §6) and stored words (0009 §8). */
export const hiddenModule = (
    readModel: ReadModel,
    key: string,
    sortFields: string[],
    search: SearchPlan | null,
    file: string,
    collectionFile: string,
    selects: Record<string, string[]> = {},
): string[] => {
    const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
    const ranked = Object.keys(selects).length > 0;
    const imports = search !== null
        ? [
            'type Doc',
            'reindex',
            'reconcileWords',
            'type SearchCollection',
            'type SearchConfig',
            'type VocabularyCollection',
            'writeWords',
        ]
        : ['type Doc', 'reindex'];
    const lines = [
        "import { getLogger } from '@nimbus-cqrs/core';",
        "import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';",
        "import { getEnv } from '@nimbus-cqrs/utils';",
        'import { ' + imports.join(', ') + " } from '" + relImport(file, RUNTIME_PATH) + "';",
        "import { type DerivedMarks, type UpgradeRows, upgradeRows } from '" + relImport(file, 'src/shared/rows.ts') +
        "';",
        "import { DERIVED_FIELDS } from '" + relImport(file, 'src/names.ts') + "';",
        ...(ranked ? ["import { selectRanks } from '" + relImport(file, SELECT_ORDER_PATH) + "';"] : []),
        'import { ' + collConst + " } from '" + relImport(file, collectionFile) + "';",
        '',
        'const SORT_FIELDS: string[] = ' + JSON.stringify(sortFields.map(camel)) + ';',
        ...(ranked ? ['const SELECTS: Record<string, string[]> = ' + JSON.stringify(selects) + ';'] : []),
    ];
    if (search !== null) {
        lines.push('const SEARCH: SearchConfig = ' + searchConfigLiteral(search) + ';');
    }
    lines.push('');
    lines.push('/** The fields a query sorts or searches by, computed from a row before it is written. */');
    const reindexed = 'reindex(doc, SORT_FIELDS, ' + (search !== null ? 'SEARCH' : 'null') + ')';
    lines.push(
        'export const ' + camel(readModel.name) + 'HiddenOf = (doc: Doc): Doc => ' +
            (ranked ? '({ ...' + reindexed + ', ...selectRanks(doc, SELECTS) })' : reindexed) + ';',
    );
    lines.push('');
    const type = studly(readModel.name);
    const collection = [
        "    const env = getEnv({ variables: ['MONGO_DB'] });",
        '    const collection = await getMongoConnectionManager().getCollection(',
        '        env.MONGO_DB,',
        '        ' + collConst + '.name,',
        '    );',
    ];
    if (search !== null) {
        const vocabulary = camel(readModel.name) + 'Vocabulary';
        lines.push(
            '/** The words the rows of the index hold: the search reads it instead of the words of every row. */',
        );
        lines.push('export const ' + vocabulary + ' = async (): Promise<VocabularyCollection> => {');
        lines.push("    const env = getEnv({ variables: ['MONGO_DB'] });");
        lines.push('    return (await getMongoConnectionManager().getCollection(');
        lines.push('        env.MONGO_DB,');
        lines.push('        ' + collConst + ".name + '_vocabulary',");
        lines.push('    )) as unknown as VocabularyCollection;');
        lines.push('};');
        lines.push('');
        lines.push('/** Writes a row and settles the vocabulary with the words the row then holds. */');
        lines.push('export const write' + type + 'Words = async (key: unknown, write: () => Promise<unknown>) => {');
        lines.push(...collection);
        lines.push(
            '    const stored = () => collection.findOne({ ' + camel(key) +
                ': key }, { projection: { _words: 1, _second: 1 } });',
        );
        lines.push('    await writeWords(');
        lines.push('        collection as unknown as SearchCollection,');
        lines.push('        await ' + vocabulary + '(),');
        lines.push('        SEARCH,');
        lines.push('        String(key),');
        lines.push('        await stored(),');
        lines.push('        write,');
        lines.push('        stored,');
        lines.push('    );');
        lines.push('};');
        lines.push('');
        lines.push('/** Makes the vocabulary equal to the words the rows hold; run before the projections write. */');
        lines.push('const reconcile' + type + 'Words = async () => {');
        lines.push(...collection);
        lines.push(
            '    await reconcileWords(collection as unknown as SearchCollection, await ' + vocabulary + '(), SEARCH);',
        );
        lines.push('};');
    }
    lines.push('');
    lines.push(
        '/** Gives the rows of an older release the derived fields of this one; run before the projections write. */',
    );
    lines.push('export const upgrade' + type + 'Rows = async () => {');
    lines.push(...collection);
    lines.push("    const marks = await getMongoConnectionManager().getCollection(env.MONGO_DB, 'derived_fields');");
    lines.push('    await upgradeRows(');
    lines.push('        collection as unknown as UpgradeRows,');
    lines.push('        marks as unknown as DerivedMarks,');
    lines.push('        DERIVED_FIELDS[' + collConst + '.name],');
    lines.push('        ' + camel(readModel.name) + 'HiddenOf,');
    lines.push('        ' + (search !== null ? 'reconcile' + type + 'Words' : '() => Promise.resolve()') + ',');
    lines.push("        (message) => getLogger().info({ category: 'ReadModels', message }),");
    lines.push('    );');
    lines.push('};');
    lines.push('');
    lines.push('/** Rewrites the fields a query sorts or searches by, which never appear in an answer. */');
    lines.push('export const refresh' + type + 'Hidden = async (key: unknown) => {');
    lines.push(...collection);
    lines.push('    const doc = await collection.findOne({ ' + camel(key) + ': key });');
    lines.push('    if (doc === null) {');
    lines.push('        return;');
    lines.push('    }');
    lines.push('    const hidden = ' + camel(readModel.name) + 'HiddenOf(doc);');
    if (search !== null) {
        lines.push('    await writeWords(');
        lines.push('        collection as unknown as SearchCollection,');
        lines.push('        await ' + camel(readModel.name) + 'Vocabulary(),');
        lines.push('        SEARCH,');
        lines.push('        String(key),');
        lines.push('        doc,');
        lines.push(
            '        () => collection.updateOne({ _id: doc._id, _position: doc._position ?? null }, { $set: hidden }),',
        );
        lines.push(
            '        () => collection.findOne({ _id: doc._id }, { projection: { _words: 1, _second: 1 } }),',
        );
        lines.push('    );');
    } else {
        lines.push(
            '    await collection.updateOne({ _id: doc._id, _position: doc._position ?? null }, { $set: hidden });',
        );
    }
    lines.push('};');

    return lines;
};
