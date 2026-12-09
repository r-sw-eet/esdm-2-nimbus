import { assertEquals, assertThrows } from '@std/assert';
import { compileFeel, GUARD_SCOPE } from '../src/adapter/nimbus/feelTs.ts';
import * as feel from '../src/adapter/nimbus/runtime/feel.ts';
import { FeelError, parseFeel } from '../src/feel/feel.ts';
import { validateFeel } from './feelScope.ts';

/** What the emitted code answers over a state. */
const valueOf = (text: string, state: Record<string, unknown>): unknown =>
    new Function('feel', 'state', 'return ' + compileFeel(parseFeel(text), GUARD_SCOPE))(feel, state);

Deno.test('parses comparisons with clock functions', () => {
    assertEquals(parseFeel('validUntil >= today()'), {
        t: 'bin',
        op: '>=',
        l: { t: 'id', name: 'validUntil' },
        r: { t: 'call', fn: 'today', args: [] },
    });
});

Deno.test('precedence: or is looser than and', () => {
    const ast = parseFeel('a = 1 and b = 2 or c = 3');
    assertEquals(ast.t, 'or');
});

Deno.test('parses membership over literal lists', () => {
    assertEquals(parseFeel('status in ["sent", "drafted"]'), {
        t: 'in',
        e: { t: 'id', name: 'status' },
        list: [{ t: 'str', v: 'sent' }, { t: 'str', v: 'drafted' }],
    });
});

Deno.test('parses not(...) and parentheses', () => {
    assertEquals(parseFeel('not (paid = true)'), {
        t: 'not',
        e: { t: 'bin', op: '=', l: { t: 'id', name: 'paid' }, r: { t: 'bool', v: true } },
    });
});

Deno.test('rejects malformed expressions', () => {
    assertThrows(() => parseFeel('('), FeelError);
    assertThrows(() => parseFeel('a >'), FeelError);
    assertThrows(() => parseFeel('a ~ b'), FeelError);
    assertThrows(() => parseFeel('a in [1, 2'), FeelError);
});

Deno.test('validate binds identifiers against allowed fields', () => {
    const ast = parseFeel('validUntil >= today() and status = "sent"');
    assertEquals(validateFeel(ast, ['validUntil', 'status']), []);
    assertEquals(validateFeel(ast, ['status']), ['unknown field "validUntil"']);
});

Deno.test('emitted code reads the state', () => {
    assertEquals(valueOf('validUntil >= today()', { validUntil: '2999-01-01' }), true);
    assertEquals(valueOf('validUntil >= today()', { validUntil: '2000-01-01' }), false);
    assertEquals(valueOf('status in ["sent"] or total != 0', { status: 'sent', total: 0 }), true);
    assertEquals(valueOf('status in ["sent"] or total != 0', { status: 'new', total: 0 }), false);
});

Deno.test('null is a literal, not a field name', () => {
    const ast = parseFeel('cancelledAt = null');

    assertEquals(ast, { t: 'bin', op: '=', l: { t: 'id', name: 'cancelledAt' }, r: { t: 'null' } });
    // `null` used to lex as a name, so this reported: unknown field "null".
    assertEquals(validateFeel(ast, ['cancelledAt']), []);
});

Deno.test('a negative literal folds so the emitted code reads naturally', () => {
    assertEquals(parseFeel('amount > -1'), {
        t: 'bin',
        op: '>',
        l: { t: 'id', name: 'amount' },
        r: { t: 'num', v: -1 },
    });
});

Deno.test('between and ranges desugar into two comparisons', () => {
    const expected = parseFeel('qty >= 1 and qty <= 10');

    assertEquals(parseFeel('qty between 1 and 10'), expected);
    assertEquals(parseFeel('qty in [1..10]'), expected);
});

Deno.test('membership stays membership', () => {
    assertEquals(parseFeel('status in ["a", "b"]').t, 'in');
});

Deno.test('arithmetic binds tighter than comparison, and * tighter than +', () => {
    assertEquals(parseFeel('x = 1 + 2 * 3'), parseFeel('x = 1 + (2 * 3)'));
    assertEquals(parseFeel('a - b > 1').t, 'bin');
    assertEquals(valueOf('amount * qty >= 5000', { amount: 2500, qty: 2 }), true);
    assertEquals(valueOf('amount * qty >= 5000', { amount: 2499, qty: 2 }), false);
});

Deno.test('a zero divisor never makes a guard hold', () => {
    assertEquals(valueOf('total / count > 1', { total: 3, count: 1 }), true);
    for (const text of ['total / count > 1', 'total / count < 1']) {
        assertEquals(valueOf(text, { total: 3, count: 0 }), null, text);
    }
});

Deno.test('the arithmetic gate rejects what the amendment says it should', () => {
    const types = { amount: 'number', quantity: 'integer', status: 'string' };
    const allowed = ['amount', 'quantity', 'status'];

    assertEquals(validateFeel(parseFeel('amount * quantity >= 5000'), allowed, types), []);
    assertEquals(validateFeel(parseFeel('status * 2 > 1'), allowed, types), [
        'arithmetic on the string field "status"',
    ]);
    assertEquals(validateFeel(parseFeel('amount / 0 > 1'), allowed, types), ['division by a literal zero']);
});

Deno.test('conditionals parse, bind and compile', () => {
    const e = 'if quantity > 1 then amount * quantity >= 5000 else amount >= 99999';

    assertEquals(validateFeel(parseFeel(e), ['amount', 'quantity'], { amount: 'number', quantity: 'integer' }), []);
    assertEquals(valueOf(e, { quantity: 2, amount: 2500 }), true);
    assertEquals(valueOf(e, { quantity: 1, amount: 2500 }), false);
    assertThrows(() => parseFeel('if a then b'), FeelError);
});

Deno.test('equality compares by type, never loosely', () => {
    assertEquals(valueOf('paid = true', { paid: true }), true);
    assertEquals(valueOf('paid = true', { paid: 1 }), null);
    assertEquals(valueOf('paid != false', { paid: true }), true);
    assertEquals(valueOf('cancelledAt = null', { cancelledAt: null }), true);
    assertEquals(valueOf('cancelledAt != null', { cancelledAt: '' }), true);
    assertEquals(valueOf('label = "sent"', { label: 'sent' }), true);
});

Deno.test('unary minus negates a field', () => {
    assertEquals(valueOf('-amount > 1', { amount: -2 }), true);
    assertEquals(valueOf('-amount > 1', { amount: 2 }), false);
});

Deno.test('calls carry arguments and their arity is checked', () => {
    assertEquals(validateFeel(parseFeel('contains(product, "c")'), ['product']), []);
    assertEquals(validateFeel(parseFeel('starts with(product)'), ['product']), [
        'starts with takes 2 arguments, got 1',
    ]);
});

Deno.test('date arithmetic is a shift, not a sum', () => {
    const text = 'validUntil + duration("P2W") = date("2026-01-15")';
    assertEquals(valueOf(text, { validUntil: '2026-01-01' }), true);
    assertEquals(valueOf(text, { validUntil: '2026-01-02' }), false);
});

Deno.test('collections and paths compile, and the quantifier variable is scoped', () => {
    assertEquals(valueOf('count(tags) >= 1', { tags: ['a'] }), true);
    assertEquals(valueOf('count(tags) >= 1', { tags: [] }), false);
    assertEquals(valueOf('every t in tags satisfies t != ""', { tags: ['a', 'b'] }), true);
    assertEquals(valueOf('every t in tags satisfies t != ""', { tags: ['a', ''] }), false);
    assertEquals(valueOf('customer.name = "ada"', { customer: { name: 'ada' } }), true);

    assertEquals(validateFeel(parseFeel('every t in tags satisfies t != ""'), ['tags']), []);
    assertEquals(validateFeel(parseFeel('some t in tags satisfies u = 1'), ['tags']), ['unknown field "u"']);
});
