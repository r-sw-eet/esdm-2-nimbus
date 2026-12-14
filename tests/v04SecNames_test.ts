// R15-68: every kind, state and field name passes a strict pattern when the model is loaded, with or without the
// external lint. A refused name stops the load and names its file and path. Paths stay below the output folder and
// the quote helper escapes every character that would end a string literal.

import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { GeneratedProject } from '../src/adapter/adapter.ts';
import { q } from '../src/adapter/nimbus/quote.ts';
import { runGenerate } from '../src/cli/generate.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';

const ROOT = new URL('../', import.meta.url).pathname;
const TODO = `${ROOT}examples/todo/model`;

/** A copy of the todo model with one text edit in a file; the caller removes it. */
const todoWith = async (file: string, from: string, to: string): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-names-' });
    for await (const entry of Deno.readDir(TODO)) await Deno.copyFile(`${TODO}/${entry.name}`, `${dir}/${entry.name}`);
    const text = await Deno.readTextFile(`${dir}/${file}`);
    if (text.split(from).length !== 2) throw new Error(`the edit of ${file} fits not once: ${from}`);
    await Deno.writeTextFile(`${dir}/${file}`, text.replace(from, to));
    return dir;
};

const refused = async (file: string, from: string, to: string, ...parts: string[]): Promise<void> => {
    const dir = await todoWith(file, from, to);
    try {
        const error = await assertRejects(() => loadDirectory(dir), Error);
        for (const part of parts) assertStringIncludes(error.message, part);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

// The field of the proven injection: it passed esdm lint and ran code when the generated app booted.
const INJECTION = `"...(console.log('INJECTED', Deno.pid), {}), note": { type: string }`;
const SET_COMPLETION = `    completed: { type: boolean }
  required: [id, completed]
publishes:
  - task-completion-changed`;

// blueprint-test: R15-68.crafted-field-name-refused-at-load
Deno.test('R15-68: the crafted field name of the proven injection is refused at load, with file and path', async () => {
    await refused(
        'todo.esdm.yaml',
        SET_COMPLETION,
        SET_COMPLETION.replace(
            '    completed: { type: boolean }',
            `    completed: { type: boolean }\n    ${INJECTION}`,
        ),
        'todo.esdm.yaml: command "set-completion": data.properties["...(console.log(',
        'a field name is camelCase or lower-case kebab-case',
    );
});

// blueprint-test: R15-68.crafted-names-refused
Deno.test('R15-68: crafted kind, state, field and named type names are refused in every position', async () => {
    const field = (name: string) =>
        refused(
            'todo.esdm.yaml',
            '    title: { type: string }\n  required: [title]',
            `    title: { type: string }\n    ${JSON.stringify(name)}: { type: string }\n  required: [title]`,
            `command "add-task": data.properties[${JSON.stringify(name)}]`,
        );
    for (
        const name of ['__proto__', 'constructor', 'toString', 'a.b', '$where', "x'y", 'a\nb', 'Title', 'x'.repeat(65)]
    ) {
        await field(name);
    }
    // Two keys that are one member of the generated code.
    await refused(
        'todo.esdm.yaml',
        '    title: { type: string }\n  required: [title]',
        '    title: { type: string }\n    order-id: { type: string }\n    orderId: { type: string }\n  required: [title]',
        '"orderId" and "order-id" give one name in the code',
    );
    await refused('todo.esdm.yaml', 'name: task-deleted', 'name: ../../../../evil', 'name: "../../../../evil"');
    await refused('todo.esdm.yaml', 'name: delete-task', 'name: constructor', 'is a member of every JavaScript object');
    await refused('todo.esdm.yaml', 'name: add-task', `name: ${'a'.repeat(65)}`, 'has more than 64 characters');
    await refused('todo.esdm.yaml', '  - task-deleted', '  - "task\'deleted"', 'publishes[0]');
    await refused(
        'todo.esdm.yaml',
        '  boundedContext: tasks\nidentifiedBy',
        '  boundedContext: "tasks x"\nidentifiedBy',
        'scope.boundedContext',
    );
    await refused(
        'todo.esdm.yaml',
        '  required: [id, title, completed]\ninvariants',
        '  required: [id, "ti tle", completed]\ninvariants',
        'state.required[1]',
    );
    await refused(
        'task.statemachine.yaml',
        '{ name: deleted, final: true }',
        '{ name: "dele\\nted", final: true }',
        'states[1].name',
    );
    await refused('task.statemachine.yaml', 'initial: open', 'initial: "Open"', 'initial', 'a state name');
    await refused(
        'task.statemachine.yaml',
        'from: [open] }\n  - { command: delete-task',
        'from: ["x y"] }\n  - { command: delete-task',
        'admits[1].from',
    );
    await refused(
        'task.feature.esdm.yaml',
        '      data: { title: "Buy milk" }',
        '      data: { "ti-tle!": "Buy milk" }',
        'when.data["ti-tle!"]',
    );
    await refused('task.feature.esdm.yaml', '      command: add-task', '      command: "add task"', 'when.command');
});

// blueprint-test: R15-68.gate-runs-with-skip-lint
Deno.test('R15-68: with --skip-lint the generator still refuses the crafted name and writes nothing', async () => {
    const app = await Deno.makeTempDir({ prefix: 'esdm-names-app-' });
    const model = await todoWith(
        'todo.esdm.yaml',
        SET_COMPLETION,
        SET_COMPLETION.replace(
            '    completed: { type: boolean }',
            `    completed: { type: boolean }\n    ${INJECTION}`,
        ),
    );
    try {
        await Deno.writeTextFile(`${app}/esdmgen.yaml`, 'target: nimbus-eventsourcingdb\noptions:\n  appName: todo\n');
        const code = await runGenerate([app, '--skip-lint', '--model', model, '--out', `${app}/generated`]);
        assertEquals(code, 1);
        assertEquals(await Deno.stat(`${app}/generated`).then(() => true, () => false), false);
    } finally {
        await Deno.remove(app, { recursive: true });
        await Deno.remove(model, { recursive: true });
    }
});

// blueprint-test: R15-68.write-stays-in-the-output-folder
Deno.test('R15-68: writeTo refuses a path out of the output folder and writes nothing', async () => {
    const root = await Deno.makeTempDir({ prefix: 'esdm-names-out-' });
    try {
        for (
            const path of ['../escaped.ts', 'src/../../escaped.ts', 'src\\..\\escaped.ts', '/abs/escaped.ts', 'a\0b']
        ) {
            const project = new GeneratedProject();
            project.add('src/fine.ts', 'export {};\n');
            project.files().set(path, 'export {};\n');
            const error = await assertRejects(() => project.writeTo(`${root}/out`), Error);
            assertStringIncludes(error.message, 'leads out of the output folder');
        }
        assertEquals(await Deno.stat(`${root}/escaped.ts`).then(() => true, () => false), false);
        assertEquals(await Deno.stat(`${root}/out`).then(() => true, () => false), false);
    } finally {
        await Deno.remove(root, { recursive: true });
    }
});

const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const UNSAFE_IN_LITERAL = [0x0a, 0x0d, 0x2028, 0x2029, 0x00];

// blueprint-test: R15-68.quote-escapes-line-ends
Deno.test('R15-68: q escapes line ends, control characters and the line separators', () => {
    for (
        const text of [
            'a\nb',
            'a\rb',
            'a' + LINE_SEPARATOR + 'b',
            'a' + PARAGRAPH_SEPARATOR + 'b',
            'a\0b',
            "it's \\ fine",
            'tab\there',
            '\x7f',
        ]
    ) {
        const literal = q(text);
        assertEquals([...literal].some((char) => UNSAFE_IN_LITERAL.includes(char.charCodeAt(0))), false, literal);
        assertEquals(new Function(`return ${literal};`)(), text);
    }
    assertEquals(q('plain text'), "'plain text'");
});

// blueprint-test: R15-68.examples-pass-the-gate
Deno.test('R15-68: every example model passes the name gate', async () => {
    const dirs: string[] = [];
    for (const root of [`${ROOT}examples`, `${ROOT}tests/family/examples`]) {
        for await (const entry of Deno.readDir(root)) {
            for (const folder of ['model', 'emitted']) {
                const dir = `${root}/${entry.name}/${folder}`;
                if (await Deno.stat(dir).then((info) => info.isDirectory, () => false)) dirs.push(dir);
            }
        }
    }
    let documents = 0;
    for (const dir of dirs) documents += (await loadDirectory(dir)).length;
    assert(dirs.length >= 27, `only ${dirs.length} example models`);
    assert(documents > 500, `only ${documents} documents`);
});
