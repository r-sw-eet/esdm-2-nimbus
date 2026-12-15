import { assert, assertEquals } from '@std/assert';
import { AdapterRegistry } from '../src/adapter/registry.ts';
import { exampleDir } from './family.ts';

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

// blueprint-test: R9-14.every-finding-is-printed
Deno.test('generate prints the findings of every proposal and writes nothing', async () => {
    const model = 'model/courses.esdm.yaml';
    const dir = await exampleDir('courses', [
        { file: model, from: 'readModel: notices', to: 'readModel: notes' },
        { file: model, from: 'rule: seats >= 1', to: 'rule: places >= 1' },
        { file: model, from: 'rule: price > 0', to: 'rule: price' },
        { file: 'model/course.statemachine.yaml', from: 'minimum-changed, ', to: '' },
        // A 0.4 finding is written with its proposal prefix, `0017-E1`.
        {
            file: model,
            from:
                '    seats: { type: integer }\n    minimum: { type: integer }\n    status: { type: string, default: open }',
            to: '    seats: { type: integer, x-field-type: stars }\n    minimum: { type: integer }\n' +
                '    status: { type: string, default: open }',
        },
    ]);
    try {
        const { code, stdout } = await new Deno.Command(Deno.execPath(), {
            args: ['run', '-A', 'src/main.ts', 'generate', dir, '--target', 'nimbus-postgres', '--skip-lint'],
            cwd: new URL('..', import.meta.url).pathname,
        }).output();
        const lines = new TextDecoder().decode(stdout).split('\n').map((l) => l.trim());
        const heads = lines.flatMap((l) =>
            /^(?:error|warning) (?:core|\d{4}[ -](?:flags-)?[EW]\d+)(?=: )/.exec(l)?.[0] ?? []
        );
        assertEquals([code, heads.toSorted()], [1, [
            'error 0002 E2',
            'error 0002 E4',
            'error 0017-E1',
            'error core',
            'warning 0001 W1',
            // 0.5 warns on a public command that ends a record (0004-W4).
            'warning 0004-W4',
        ]]);
        assertEquals(await Deno.stat(dir + '/generated').then(() => true, () => false), false);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});
