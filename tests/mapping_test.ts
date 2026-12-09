import { assertEquals, assertThrows } from '@std/assert';
import { FeelError } from '../src/feel/lexer.ts';
import { checkMapping, parseMapping } from '../src/feel/mapping.ts';
import { scope } from './feelScope.ts';

// The reaction payload mapping of extension proposal 0005.

Deno.test('parseMapping keeps the author order', () => {
    const mapping = parseMapping('{ requestId: id, product: product }');

    assertEquals([...mapping.keys()], ['requestId', 'product']);
    assertEquals(mapping.get('requestId'), { t: 'id', name: 'id' });
});

Deno.test('parseMapping keeps commas inside a nested expression', () => {
    const mapping = parseMapping('{ tier: status in ["gold", "silver"], id: id }');

    assertEquals([...mapping.keys()], ['tier', 'id']);
    assertEquals(mapping.get('tier')?.t, 'in');
});

Deno.test('checkMapping binds values against the handled event fields', () => {
    const mapping = parseMapping('{ requestId: id, name: customerName }');

    assertEquals(checkMapping(mapping, scope({ id: 'any', customerName: 'any' }), {}), []);
    assertEquals(checkMapping(mapping, scope({ id: 'any' }), {}), ['name: unknown field "customerName"']);
});

Deno.test('parseMapping rejects anything that is not a context literal', () => {
    assertThrows(() => parseMapping('requestId: id'), FeelError, 'context literal');
    assertThrows(() => parseMapping('{ }'), FeelError, 'at least one field');
    assertThrows(() => parseMapping('{ id }'), FeelError, 'key: expression');
    assertThrows(() => parseMapping('{ id: id, id: product }'), FeelError, 'twice');
});
