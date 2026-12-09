import type { ConstraintPlan, Operand, QueryPlan, SearchPlan, Selector } from '../../model/queryPlan.ts';
import type { Query, ReadModel } from '../../model/types.ts';
import { camel, snake, studly } from '../../support/str.ts';
import { FEEL_OPERATORS, FEEL_PATH, feelImport } from './feelTs.ts';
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

export interface QueryEmitContext {
    query: Query;
    readModel: ReadModel;
    plan: QueryPlan;
    queryType: string;
    file: string;
    collectionFile: string;
}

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
        ...feelImport(constraints.join('\n'), relImport(ctx.file, FEEL_PATH)),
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
    if (plan.list) {
        const sorts = Object.fromEntries(
            plan.sorts.map((s) => [s.value, s.keys.map((k) => ({ ...k, field: camel(k.field) }))]),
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
    lines.push('export const ' + fn + 'QueryHandler = async (query: ' + queryClass + 'Query) => {');
    lines.push('    let p: Params;');
    lines.push('    try {');
    lines.push('        p = parseParams(QUERY, PARAMS, query.data.params);');
    lines.push('    } catch (error) {');
    lines.push('        throw invalid(error);');
    lines.push('    }');
    lines.push("    const env = getEnv({ variables: ['MONGO_DB'] });");
    lines.push('    const collection = await getMongoConnectionManager().getCollection(');
    lines.push('        env.MONGO_DB,');
    lines.push('        ' + collConst + '.name,');
    lines.push('    );');
    if (plan.keyLookup !== null) {
        const param = camel(plan.keyLookup);
        lines.push('    const filter = p.' + param + ' === undefined ? {} : { ' + key + ': p.' + param + ' };');
    } else if (!search) {
        lines.push('    const filter = mongoFilter(CONSTRAINTS, p);');
    }
    if (!plan.list) {
        // The row and the count of every match from one read: an ambiguous key shows as a total above 1.
        lines.push(
            '    const { items, total } = await pageOf(collection, filter, [[' + q(key) + ', 1]], 1, 0, COLUMNS);',
        );
        lines.push('');
        lines.push('    return { items: items.map(toRow), total };');
    } else if (!search) {
        lines.push('    const page = Number(p.page);');
        lines.push('    const size = Number(p.pageSize);');
        lines.push("    const order = mongoSort(SORTS[String(p.sort ?? '')] ?? [], " + q(key) + ');');
        lines.push(
            '    const { items, total } = await pageOf(collection, filter, order, size, (page - 1) * size, COLUMNS);',
        );
        lines.push('');
        lines.push('    return { items: items.map(toRow), total };');
    } else {
        lines.push('    try {');
        lines.push("        const sortKeys = SORTS[String(p.sort ?? '')] ?? [];");
        lines.push('        const answer = await runSearch(');
        lines.push('            collection,');
        lines.push('            SEARCH,');
        lines.push('            QUERY,');
        lines.push('            p,');
        lines.push('            CONSTRAINTS,');
        lines.push('            sortKeys,');
        lines.push('            ' + q(key) + ',');
        lines.push('            await ' + camel(readModel.name) + 'Vocabulary(),');
        lines.push('        );');
        lines.push('');
        lines.push('        return { ...answer, items: answer.items.map(toRow) };');
        lines.push('    } catch (error) {');
        lines.push('        throw invalid(error);');
        lines.push('    }');
    }
    lines.push('};');

    return lines;
};

// Raised when the sort copy, the word rule or the stemmer gives other values for the same text.
const DERIVED_VERSION = 1;

/** Names everything the stored sort copies and words depend on; weights, synonyms and facets apply at query time. */
export const derivedDefinition = (sortFields: string[], search: SearchPlan | null): string => {
    const parts = ['v' + DERIVED_VERSION];
    if (sortFields.length > 0) parts.push('sort ' + sortFields.map(camel).join(','));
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
): string[] => {
    const collConst = snake(readModel.name).toUpperCase() + '_COLLECTION';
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
        'import { ' + collConst + " } from '" + relImport(file, collectionFile) + "';",
        '',
        'const SORT_FIELDS: string[] = ' + JSON.stringify(sortFields.map(camel)) + ';',
    ];
    if (search !== null) {
        lines.push('const SEARCH: SearchConfig = ' + searchConfigLiteral(search) + ';');
    }
    lines.push('');
    lines.push('/** The fields a query sorts or searches by, computed from a row before it is written. */');
    lines.push(
        'export const ' + camel(readModel.name) + 'HiddenOf = (doc: Doc): Doc => reindex(doc, SORT_FIELDS, ' +
            (search !== null ? 'SEARCH' : 'null') + ');',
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
