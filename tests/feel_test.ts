import { assertEquals, assertThrows } from '@std/assert';
import { compileFeelToTs } from '../src/adapter/nimbus/feelTs.ts';
import { FeelError, parseFeel, validateFeel } from '../src/feel/feel.ts';

Deno.test('parses comparisons with clock functions', () => {
    assertEquals(parseFeel('validUntil >= today()'), {
        t: 'bin',
        op: '>=',
        l: { t: 'id', name: 'validUntil' },
        r: { t: 'call', fn: 'today' },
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

Deno.test('membership stays membership, and binary minus waits for arithmetic', () => {
    assertEquals(parseFeel('status in ["a", "b"]').t, 'in');
    assertThrows(() => parseFeel('a - b'), FeelError);
});
