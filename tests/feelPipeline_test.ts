// 0002 full support: the FEEL pipeline runs in boundary invariants, process-manager endsWhen
// and timer `at` fields, with the same binding and type-checking the admits guards get.

import { assertEquals } from '@std/assert';
import { createModel } from '../src/model/modelFactory.ts';
import { planBoundary } from '../src/model/boundaryPlan.ts';
import { planProcessManager } from '../src/model/pmPlan.ts';
import { parseFeel } from '../src/feel/feel.ts';
import { validateFeel } from './feelScope.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import type { Boundary, ProcessManager } from '../src/model/types.ts';

const libraryDir = new URL('../examples/library/model', import.meta.url).pathname;
const model = createModel(await loadDirectory(libraryDir));

/** The pipeline pieces a PM endsWhen / boundary invariant expression goes through. */
const pipelineErrors = (
    expression: string,
    allowed: string[],
    types: Record<string, string>,
): string[] => {
    const ast = parseFeel(expression);
    return validateFeel(ast, allowed, types);
};

Deno.test('boundary invariants type-check against declared field types', () => {
    // The library's boundary invariant reads `events` and the keys, both bound by 0007's binder.
    const boundary: Boundary | undefined = model.boundaries.find((b) => b.invariants.length > 0);
    if (boundary === undefined) throw new Error('library example has no boundary invariant');
    const plan = planBoundary(boundary, model);
    assertEquals(plan.errors, []);

    // The same invariant with arithmetic on a string key must not pass (0002 amendment rule 1).
    const keys = boundary.keys.map((k) => k.name);
    const keyTypes = Object.fromEntries(boundary.keys.map((k) => [k.name, 'string']));
    const errors = pipelineErrors(`count(events[type = "loan-renewed"]) + ${keys[0]} <= 2`, ['events', ...keys], {
        ...keyTypes,
    });
    assertEquals(errors.some((e) => e.includes(`arithmetic on the string field "${keys[0]}"`)), true);
});

Deno.test('process manager endsWhen type-checks against declared state field types', () => {
    const pm: ProcessManager | undefined = model.processManagers.find((p) => p.endsWhen.length > 0);
    if (pm === undefined) throw new Error('library example has no process manager with endsWhen');
    const plan = planProcessManager(pm, model);
    assertEquals(plan.errors, []);

    const stateFields = pm.state.fields.map((f) => f.name);
    const types = Object.fromEntries(pm.state.fields.map((f) => [f.name, f.jsonType]));
    const stringField = pm.state.fields.find((f) => f.jsonType === 'string');
    if (stringField === undefined) throw new Error('no string state field to probe');

    // endsWhen with arithmetic on a declared string field must be caught by the same gate.
    const errors = pipelineErrors(
        `count(events[type = "loan-opened"]) + ${stringField.name} > 1`,
        stateFields,
        types,
    );
    assertEquals(errors.some((e) => e.includes(`arithmetic on the string field "${stringField.name}"`)), true);
});

Deno.test('a timer at-field is a date-time string of the state', () => {
    const pm = model.processManagers.find((p) => p.timers.some((t) => t.at !== null));
    if (pm === undefined) throw new Error('library example has no at-timer');
    for (const timer of pm.timers) {
        if (timer.at === null) continue;
        const field = pm.state.field(timer.at);
        assertEquals(field !== null && field.jsonType === 'string', true);
    }
});

/** Runs the generate CLI on a copy of the library model with one text replaced; answers exit code and output. */
const generateEdited = async (
    file: string,
    from: string,
    to: string,
    flags: string[] = [],
): Promise<{ code: number; text: string }> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-feel-gate-' });
    try {
        for await (const entry of Deno.readDir(libraryDir)) {
            if (entry.name.endsWith('.yaml')) {
                await Deno.copyFile(`${libraryDir}/${entry.name}`, `${dir}/${entry.name}`);
            }
        }
        const source = await Deno.readTextFile(`${dir}/${file}`);
        const broken = source.replace(from, to);
        if (broken === source) throw new Error('fixture did not change');
        await Deno.writeTextFile(`${dir}/${file}`, broken);
        const out = await new Deno.Command('deno', {
            args: [
                'run',
                '--allow-read',
                '--allow-write',
                '--allow-env',
                '--allow-run',
                'src/main.ts',
                'generate',
                dir,
                '--model',
                dir,
                '--target',
                'nimbus-eventsourcingdb',
                '--out',
                dir,
                ...flags,
            ],
            cwd: new URL('..', import.meta.url).pathname,
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        return { code: out.code, text: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

Deno.test('generate aborts when endsWhen arithmetic hits a boolean state field', async () => {
    // `returned` is declared boolean; the 0002 arithmetic amendment forbids arithmetic on it.
    const { code, text } = await generateEdited(
        'circulation.esdm.yaml',
        'condition: state.returned = true',
        'condition: state.returned + 1 > 0',
    );
    assertEquals(code, 1, `generation must abort on arithmetic over a boolean endsWhen field, got:\n${text}`);
    assertEquals(text.includes('boolean'), true, `the abort must name the boolean field, got:\n${text}`);
});

// The key's type comes from the commands the boundary guards (those publishing a consulted event), not from a
// command whose aggregate shares the boundary's name: a boundary is named for itself.
Deno.test('generate aborts when a boundary invariant does arithmetic on a string key', async () => {
    const { code, text } = await generateEdited(
        'circulation.esdm.yaml',
        'rule: count(events[type = "loan-renewed"]) <= 2',
        'rule: count(events[type = "loan-renewed"]) + loan <= 2',
    );
    assertEquals(code, 1, `generation must abort on arithmetic over the string key, got:\n${text}`);
    assertEquals(text.includes('arithmetic on the string field "loan"'), true, text);
});

Deno.test('generate aborts when a process manager reaction does arithmetic on a string event field', async () => {
    const { code, text } = await generateEdited(
        'circulation.esdm.yaml',
        'rule: "{ set: { reminder: event.remindAt, deadline: event.dueAt } }"',
        'rule: "{ set: { reminder: event.remindAt + 1, deadline: event.dueAt } }"',
    );
    assertEquals(code, 1, `generation must abort on arithmetic over a string event field, got:\n${text}`);
    assertEquals(text.includes('arithmetic on the string field "event.remindAt"'), true, text);
});

Deno.test('generate aborts when a policy mapping does arithmetic on a string event field', async () => {
    const { code, text } = await generateEdited(
        'members.esdm.yaml',
        `'{ id: readerId, reason: "unpaid fee" }'`,
        `'{ id: readerId, reason: readerId + 1 }'`,
    );
    assertEquals(code, 1, `generation must abort on arithmetic over a string event field, got:\n${text}`);
    assertEquals(text.includes('arithmetic on the string field "readerId"'), true, text);
});

// --skip-lint skips only the external esdm lint; the generator's own gates always run, so a model they refuse
// never generates.
Deno.test('generate with --skip-lint still runs the own gates', async () => {
    for (
        const [file, from, to] of [
            ['circulation.esdm.yaml', 'condition: state.returned = true', 'condition: state.returned + 1 > 0'],
            [
                'circulation.esdm.yaml',
                'rule: count(events[type = "loan-renewed"]) <= 2',
                'rule: count(events[type = "loan-renewed"]) + loan <= 2',
            ],
            [
                'members.esdm.yaml',
                `'{ id: readerId, reason: "unpaid fee" }'`,
                `'{ id: readerId, reason: readerId + 1 }'`,
            ],
        ]
    ) {
        const { code, text } = await generateEdited(file, from, to, ['--skip-lint']);
        assertEquals(code, 1, `--skip-lint let "${to}" through:\n${text}`);
        assertEquals(text.includes('Linting model'), false, 'the external lint must be skipped');
    }
});
