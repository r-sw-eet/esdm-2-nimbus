import { assertEquals, assertStringIncludes, assertThrows } from '@std/assert';
import { compileFeelToTs } from '../src/adapter/nimbus/feelTs.ts';
import { FeelError, parseFeel, validateFeel } from '../src/feel/feel.ts';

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

Deno.test('compiles to TypeScript over state', () => {
    assertEquals(
        compileFeelToTs(parseFeel('validUntil >= today()')),
        '(state.validUntil! >= new Date().toISOString().slice(0, 10))',
    );
    assertEquals(
        compileFeelToTs(parseFeel('status in ["sent"] or total != 0')),
        "(['sent'].includes((state.status ?? '')) || (state.total! !== 0))",
    );
    assertEquals(compileFeelToTs(parseFeel('paid = true')), '(state.paid! === true)');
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
    assertEquals(compileFeelToTs(parseFeel('amount * qty >= 5000')), '((state.amount! * state.qty!) >= 5000)');
});

Deno.test('a zero divisor yields NaN, so the guard is false rather than Infinity', () => {
    assertEquals(
        compileFeelToTs(parseFeel('total / count > 1')),
        '((state.count! === 0 ? NaN : state.total! / state.count!) > 1)',
    );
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
    assertEquals(
        compileFeelToTs(parseFeel(e)),
        '((state.quantity! > 1) ? ((state.amount! * state.quantity!) >= 5000) : (state.amount! >= 99999))',
    );
    assertThrows(() => parseFeel('if a then b'), FeelError);
});

Deno.test('equality compares by type, never loosely', () => {
    assertEquals(compileFeelToTs(parseFeel('paid = true')), '(state.paid! === true)');
    assertEquals(compileFeelToTs(parseFeel('paid != false')), '(state.paid! !== false)');
    assertEquals(compileFeelToTs(parseFeel('cancelledAt = null')), '(state.cancelledAt! === null)');
    assertEquals(compileFeelToTs(parseFeel('cancelledAt != null')), '(state.cancelledAt! !== null)');
    assertEquals(compileFeelToTs(parseFeel('label = "sent"')), "(state.label! === 'sent')");
});

Deno.test('unary minus compiles', () => {
    assertEquals(compileFeelToTs(parseFeel('-amount > 1')), '(-(state.amount!) > 1)');
});

Deno.test('calls carry arguments and their arity is checked', () => {
    assertEquals(validateFeel(parseFeel('contains(product, "c")'), ['product']), []);
    assertEquals(validateFeel(parseFeel('starts with(product)'), ['product']), [
        'starts with takes 2 arguments, got 1',
    ]);
});

Deno.test('date arithmetic is a shift, not a sum', () => {
    // a duration is a literal, so its day count is computed at generation time: two weeks is 14
    assertStringIncludes(compileFeelToTs(parseFeel('validUntil + duration("P2W") >= today()')), '(14) * 86400000');
    assertThrows(() => compileFeelToTs(parseFeel('validUntil + duration("P1M") >= today()')));
});

Deno.test('collections and paths compile, and the quantifier variable is scoped', () => {
    assertEquals(compileFeelToTs(parseFeel('count(tags) >= 1')), '((state.tags! ?? []).length >= 1)');
    assertStringIncludes(compileFeelToTs(parseFeel('every t in tags satisfies t != ""')), '.every((t) =>');
    assertEquals(compileFeelToTs(parseFeel('customer.name = "ada"')), '((state.customer! ?? {})["name"] === \'ada\')');

    assertEquals(validateFeel(parseFeel('every t in tags satisfies t != ""'), ['tags']), []);
    assertEquals(validateFeel(parseFeel('some t in tags satisfies u = 1'), ['tags']), ['unknown field "u"']);
});
