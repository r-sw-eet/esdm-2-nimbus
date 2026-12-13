import { assert, assertEquals } from '@std/assert';
import { rowRuleExpression } from '../src/adapter/nimbus/queryEmitter.ts';
import { readFeel } from '../src/feel/feel.ts';
import { CALLER, objectOf, unfitForStore } from '../src/lint/accessRules.ts';
import { Field, ReadModel, Schema } from '../src/model/types.ts';
import { GUARDED, INVARIANT, v04Findings } from './v04W3ModelKit.ts';

// `caller` in guards and invariants (R15-13) as the lint gate sees it, and the row rule forms the lint accepts being
// exactly those the query layer compiles (0004 E7).

// blueprint-test: R15-13.caller-in-feel
Deno.test('a guard and an invariant that read caller pass the lint of an app that knows callers', async () => {
    assertEquals((await v04Findings('v04-actors', [...GUARDED, INVARIANT])).errors, []);
});

// blueprint-test: R15-13.caller-in-feel
Deno.test('an app that knows no callers has no caller to read', async () => {
    const errors = (await v04Findings('courses', [
        { file: 'model/courses.esdm.yaml', from: 'rule: seats >= 1', to: 'rule: caller.tenant != "blocked"' },
    ])).errors;
    assert(errors.some((e) => e.includes('caller')), JSON.stringify(errors));
});

const item = new Field('item', 'string', true, null, false);
const readModel = new ReadModel(
    'rows',
    'shop',
    'catalog',
    'tabular',
    new Schema([
        new Field('owner', 'string', true, null, false, false, [], null, { type: 'string' }),
        new Field('tags', 'array', true, null, false, false, [], item, { type: 'array', items: { type: 'string' } }),
        new Field('rank', 'integer', true, null, false, false, [], null, { type: 'integer' }),
    ]),
    [],
);

const RULES = [
    'row.owner = caller.tenant',
    'caller.tenant = row.owner',
    'row.rank > 3 and not(row.owner = caller.subject)',
    'row.owner in ["a", "b"] or list contains(row.tags, caller.subject)',
    '"x" in row.tags',
    'row.owner in caller.actors',
    'list contains(caller.actors, "auditor")',
    'row.rank = row.rank + 1',
    'row.rank + 1 > 3',
    'row.owner = caller.tenant or count(row.tags) > 2',
    'list contains(row.tags, row.owner)',
    'row.owner between "a" and "z"',
];

// blueprint-test: R15-54.lint-codes
Deno.test('the lint refuses a row rule exactly when the query layer cannot compile it', () => {
    const verdicts = RULES.map((rule) => {
        const { node, errors } = readFeel(rule, { row: objectOf(readModel.columns), caller: CALLER }, 'predicate');
        assertEquals(errors, [], rule);
        let compiles = true;
        try {
            rowRuleExpression(rule, readModel);
        } catch {
            compiles = false;
        }
        return [rule, unfitForStore(node!) === null, compiles];
    });
    assertEquals(verdicts.filter(([, lint, compiler]) => lint !== compiler), []);
    assertEquals(verdicts.filter(([, lint]) => !lint).length, 4);
});
