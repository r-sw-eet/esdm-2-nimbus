import { assertEquals, assertThrows } from '@std/assert';
import * as feel from '../src/adapter/nimbus/runtime/feel.ts';
import * as rowRules from '../src/adapter/nimbus/runtime/rowRules.ts';
import { rowRuleExpression } from '../src/adapter/nimbus/queryEmitter.ts';
import { Field, ReadModel, Schema } from '../src/model/types.ts';

// The row rule as a store filter: each FEEL form a row rule takes, and a refusal for one the store cannot run.

const item = new Field('item', 'string', true, null, false);
const columns = [
    new Field('owner', 'string', true, null, false, false, [], null, { type: 'string' }),
    new Field('tags', 'array', true, null, false, false, [], item, { type: 'array', items: { type: 'string' } }),
    new Field('rank', 'integer', true, null, false, false, [], null, { type: 'integer' }),
];
const readModel = new ReadModel('rows', 'shop', 'catalog', 'tabular', new Schema(columns), []);

// blueprint-test: R15-15.row-rule-counts
Deno.test('a row rule compiles to one store filter over the caller', () => {
    const tenant = "feel.path(caller, 'tenant')";
    const actors = "feel.path(caller, 'actors')";
    assertEquals(
        rowRuleExpression('row.owner = caller.tenant', readModel),
        `rowKnown(caller, rowCompare('owner', '=', ${tenant}, true))`,
    );
    assertEquals(
        rowRuleExpression('caller.tenant = row.owner', readModel),
        `rowKnown(caller, rowCompare('owner', '=', ${tenant}, true))`,
    );
    assertEquals(rowRuleExpression('row.rank > 3', readModel), "rowCompare('rank', '>', 3, true)");
    assertEquals(rowRuleExpression('3 < row.rank', readModel), "rowCompare('rank', '>', 3, true)");
    assertEquals(
        rowRuleExpression('not(row.owner = caller.tenant) and list contains(caller.actors, "auditor")', readModel),
        `{ $and: [rowKnown(caller, rowCompare('owner', '=', ${tenant}, false)), rowKnown(caller, rowsWhen(feel.listContains(${actors}, 'auditor'), true))] }`,
    );
    assertEquals(
        rowRuleExpression('row.owner = caller.tenant or list contains(row.tags, caller.subject)', readModel),
        `{ $or: [rowKnown(caller, rowCompare('owner', '=', ${tenant}, true)), rowKnown(caller, rowHolds('tags', feel.path(caller, 'subject'), true))] }`,
    );
    assertEquals(
        rowRuleExpression('row.owner in ["a", "b"]', readModel),
        "rowAmong('owner', ['a', 'b'], true)",
    );
    assertThrows(() => rowRuleExpression('row.rank = row.rank + 1', readModel), Error, 'cannot run as a store filter');
});

/** The store filter a compiled rule gives for one caller. */
const filterFor = (rule: string, caller: rowRules.RowCaller): unknown =>
    new Function(
        'feel',
        'rules',
        'caller',
        `const { ${Object.keys(rowRules).join(', ')} } = rules; return ${rowRuleExpression(rule, readModel)};`,
    )(feel, rowRules, caller);

const anonymous: rowRules.RowCaller = { subject: null, tenant: null, actors: [], roles: [] };
const signedIn: rowRules.RowCaller = { subject: 'u-1', tenant: null, actors: ['auditor'], roles: [] };

// blueprint-test: R15-15.anonymous-caller-fails-closed
Deno.test('a part of a row rule over the caller passes no row for an anonymous caller, negated or not', () => {
    const none = rowRules.NO_ROWS;
    assertEquals(filterFor('row.owner = caller.tenant', anonymous), none);
    assertEquals(filterFor('not(row.owner = caller.tenant)', anonymous), none);
    assertEquals(filterFor('list contains(caller.actors, "auditor")', anonymous), none);
    assertEquals(filterFor('not(list contains(caller.actors, "auditor"))', anonymous), none);
    // A part that does not read the caller still lets its rows through.
    assertEquals(filterFor('row.rank > 3 or row.owner = caller.tenant', anonymous), {
        $or: [{ rank: { $gt: 3 } }, none],
    });
    // A caller with a subject meets the rule as written, a null tenant included.
    assertEquals(filterFor('row.owner = caller.tenant', signedIn), { owner: { $eq: null } });
    assertEquals(filterFor('not(list contains(caller.actors, "auditor"))', signedIn), none);
    assertEquals(filterFor('list contains(caller.actors, "auditor")', signedIn), {});
});
