import { assert, assertEquals } from '@std/assert';
import { AdapterRegistry } from '../src/adapter/registry.ts';

// `targets --json` is the contract esdm-studio reads to populate its target picker;
// the sibling generators emit the same three keys.
Deno.test('targets --json describes every registered target', async () => {
    const { code, stdout } = await new Deno.Command(Deno.execPath(), {
        args: ['run', 'src/main.ts', 'targets', '--json'],
        cwd: new URL('..', import.meta.url).pathname,
    }).output();

    assertEquals(code, 0);
    const parsed = JSON.parse(new TextDecoder().decode(stdout)) as Array<Record<string, string>>;
    const adapters = AdapterRegistry.withDefaults().all();

    assertEquals(parsed.length, adapters.length);
    parsed.forEach((entry, index) => {
        assertEquals(Object.keys(entry).sort(), ['description', 'name', 'slug']);
        assertEquals(entry.name, adapters[index].name());
        assertEquals(entry.description, adapters[index].description());
        assertEquals(entry.slug, adapters[index].slug());
    });
    assert(parsed.length > 0);
});
