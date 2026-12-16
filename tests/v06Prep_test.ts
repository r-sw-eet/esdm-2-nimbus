// The preparation of 0.6: the hooks of the 0.6 parts change no app of 0.5, the marks @v06 and @v05only fold the
// runtime modules back to their 0.5 bytes, and the examples of the 0.6 drafts pass the gate and generate.

import { assert, assertEquals, assertNotEquals, assertStringIncludes, assertThrows } from '@std/assert';
import { writeFiles } from './family.ts';
import { beforeFlagShare as beforeShare } from './flagShareLines.ts';
import { beforePatch061, SINCE_061 } from './patch061Lines.ts';
import { beforeLibrary3 } from './libraryLines.ts';
import { removeApp } from './removeApp.ts';
import { exampleApp, EXAMPLES_06, findingsOf, generateApp } from './v06Kit.ts';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { MODULES_06 } from '../src/adapter/nimbus/modulesJson.ts';
import { activeParts, hooked, type Part05, PARTS, setPartsOverride } from '../src/adapter/nimbus/parts.ts';
import { PARTS_06 } from '../src/adapter/nimbus/v06/index.ts';
import { loadAuth, loadRateLimits } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';

/** The text with the fixes of released features undone, which change bytes of older apps on purpose. */
const beforeFixes = (path: string, text: string): string => beforePatch061(path, beforeShare(path, text));

const ROOT = new URL('../', import.meta.url).pathname;
const REFERENCE = 'v0.5.0';
const TARGETS = ['nimbus-eventsourcingdb', 'nimbus-postgres'] as const;
const RUNTIME = `${ROOT}src/adapter/nimbus/runtime/`;

/** How `modules.json` lists a module the app does not use (R17-2). */
const UNUSED = { files: [], functions: {} };

type Generate = (args: string[]) => Promise<number>;

/** Every 0.5 app of the repo: the examples with their settings and the apps of the family tests. */
const apps = async (): Promise<string[]> => {
    const found: string[] = [];
    for (const root of [`${ROOT}examples/`, `${ROOT}tests/family/examples/`]) {
        for await (const entry of Deno.readDir(root)) {
            const model = await Deno.stat(`${root}${entry.name}/model`).then((s) => s.isDirectory, () => false);
            if (entry.isDirectory && model && !EXAMPLES_06.includes(entry.name)) found.push(root + entry.name);
        }
    }
    return found.sort();
};

const git = async (args: string[]): Promise<Uint8Array> => {
    const out = await new Deno.Command('git', { args, cwd: ROOT, stdout: 'piped', stderr: 'piped' }).output();
    assert(out.success, `git ${args.join(' ')}: ${new TextDecoder().decode(out.stderr)}`);
    return out.stdout;
};

/** The generator of the reference release, unpacked from git into a temporary folder. */
const referenceGenerator = async (): Promise<{ dir: string; generate: Generate }> => {
    const archive = await git(['archive', '--format=tar', REFERENCE, 'src', 'deno.json']);
    const dir = await Deno.makeTempDir({ prefix: 'esdm-reference-' });
    const tar = new Deno.Command('tar', { args: ['-x', '-C', dir], stdin: 'piped' }).spawn();
    const writer = tar.stdin.getWriter();
    await writer.write(archive);
    await writer.close();
    assert((await tar.status).success, 'tar could not unpack the reference');
    const module = await import(`file://${dir}/src/cli/generate.ts`) as { runGenerate: Generate };
    return { dir, generate: module.runGenerate };
};

/** The bytes a later release may change in a 0.5 app: the version it names and the 0.6 modules it lists as unused. */
const asReference = (path: string, raw: string | undefined, version: string): string | undefined => {
    if (raw === undefined) return undefined;
    const text = beforeFixes(path, beforeLibrary3(path, raw));
    if (path === 'openapi.json' || path === 'src/openapi.ts') {
        return text.replace(/("version\\?": ?\\?")\d+\.\d+\.\d+\+/, `$1${version}+`);
    }
    if (path !== 'modules.json') return text;
    const json = JSON.parse(text);
    for (const id of MODULES_06) {
        if (json.modules[id]?.files.length === 0) delete json.modules[id];
    }
    return JSON.stringify({ ...json, generatorVersion: version, blueprint: version }, null, 2) + '\n';
};

/** The paths whose bytes differ, and the paths only one side has. */
const differences = (want: Map<string, string>, got: Map<string, string>): string[] => {
    const version = JSON.parse(want.get('modules.json') ?? '{}').generatorVersion ?? '';
    return [...new Set([...want.keys(), ...got.keys()])].filter((path) =>
        asReference(path, want.get(path), version) !== asReference(path, got.get(path), version)
    ).sort();
};

const name = (app: string): string => app.slice(ROOT.length);

// blueprint-test: R17-3.byte-identical
// blueprint-test: R17-139.byte-identity
// blueprint-test: R17-170.byte-identity
Deno.test(`every 0.5 app generates the bytes of ${REFERENCE} and the same findings, on both targets`, async () => {
    const reference = await referenceGenerator();
    let checked = 0;
    try {
        for (const app of await apps()) {
            for (const target of TARGETS) {
                const want = await generateApp(app, target, { generate: reference.generate });
                assertEquals(want.code, 0, `${name(app)} ${target}: the reference does not generate`);
                assert(want.files.has('src/main.ts'), `${name(app)}: the reference wrote ${want.files.size} files`);
                const got = await generateApp(app, target);
                assertEquals(got.code, 0, `${name(app)} ${target} does not generate`);
                const leaked = activeParts().filter((part) => part.release === '0.6').map((p) => p.moduleNames);
                assertEquals(leaked, [], `${name(app)} ${target}: a 0.6 part is on`);
                assertEquals(differences(want.files, got.files), [], `${name(app)} ${target}`);
                const kept = findingsOf(got.log).filter((line) => !SINCE_061.test(line));
                assertEquals(kept, findingsOf(want.log), `${name(app)} ${target}: the findings`);
                checked++;
            }
        }
    } finally {
        await Deno.remove(reference.dir, { recursive: true });
    }
    assert(checked >= 60, `only ${checked} apps were compared`);
});

/** A 0.6 part that every model uses, with every hook of 0.6 given something to emit. */
const PROBE_06: Part05 = {
    release: '0.6',
    moduleNames: ['schedule'],
    used: () => true,
    moduleFiles: () => ({ schedule: ['src/main.ts'] }),
    openapi: (_model, doc) => {
        doc.paths['/probe06'] = { get: { responses: { '200': { description: 'probe' } } } };
    },
    catalog: () => ({ probe06: [] }),
    devRoutes: () => ({ imports: [], lines: ["httpDevRouter.get('/probe06', (c) => c.json({}));"] }),
    devEventFields: () => ({ imports: [], map: '(row) => row' }),
    degraded: () => ({ imports: [], entries: ['Promise.resolve([] as string[])'] }),
    readyChecks: () => ({ imports: [], lines: ['() => Promise.resolve(true)'] }),
    onShutdown: () => ({ imports: [], lines: ['await Promise.resolve();'] }),
    workerLoops: () => ({ imports: [], starts: ['{ stop: () => Promise.resolve() }'] }),
    pgGrants: () => ['probe06_rows'],
    systemDoors: () => ['probe06/start'],
    opsTargets: () => [{
        prefix: 'probe06',
        imports: [],
        handler: '{ status: () => Promise.resolve([]), retry: () => Promise.resolve({ code: 0, body: {} }), ' +
            'skip: () => Promise.resolve({ code: 0, body: {} }) }',
    }],
};

const modelOf = async (app: string) => {
    const model = createModel(await loadDirectory(`${app}/model`));
    model.wiring = await loadWiring(`${app}/model`, null);
    model.auth = await loadAuth(`${app}/model`, null);
    model.rateLimits = await loadRateLimits(`${app}/model`, null);
    return model;
};

const withProbe = async (app: string, postgres: boolean, parts: readonly Part05[]): Promise<Map<string, string>> => {
    setPartsOverride(parts);
    try {
        const adapter = postgres ? new NimbusPostgresAdapter() : new NimbusEventSourcingDbAdapter();
        return adapter.generate(await modelOf(app), { appName: 'probe' }).files();
    } finally {
        setPartsOverride(null);
    }
};

Deno.test('a used 0.6 part shows in the bytes the identity test compares', async () => {
    const app = `${ROOT}examples/v04-sign-in`;
    const plain = await withProbe(app, true, PARTS);
    const probed = await withProbe(app, true, [...PARTS, PROBE_06]);
    const changed = differences(plain, probed);
    for (const path of ['src/http.ts', 'src/main.ts', 'src/shared/gate.ts', 'modules.json', 'src/names.ts']) {
        assert(changed.includes(path), `${path} does not show the 0.6 part: ${changed.join(', ')}`);
    }
    // A 0.6 part that only lists itself as used still turns on the runtime hooks.
    const bare = await withProbe(app, true, [...PARTS, { release: '0.6', moduleNames: [], used: () => true }]);
    assertNotEquals(differences(plain, bare), []);
});

const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

const typeChecks = async (files: Map<string, string>): Promise<void> => {
    const dir = await writeFiles(files);
    try {
        const out = await new Deno.Command(Deno.execPath(), {
            args: ['check', 'src/main.ts', 'src/worker.ts', 'src/ops.ts'],
            cwd: dir,
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        assert(out.success, new TextDecoder().decode(out.stderr).replace(ANSI, ''));
    } finally {
        await removeApp(dir);
    }
};

for (const [app, postgres] of [['v04-sign-in', true], ['external-systems', false]] as const) {
    Deno.test(`${app}: an app with every hook of 0.6 in use type-checks`, async () => {
        const files = await withProbe(`${ROOT}examples/${app}`, postgres, [...PARTS, PROBE_06]);
        assert(![...files.values()].some((text) => /\/\/ @v0(4|5|6|5only)\b/.test(text)), 'a mark is left in the app');
        await typeChecks(files);
    });
}

Deno.test('the hooks of 0.6 land where the contract says', async () => {
    const files = await withProbe(`${ROOT}examples/v04-sign-in`, true, [...PARTS, PROBE_06]);
    const file = (path: string) => files.get(path) ?? '';
    assertStringIncludes(file('src/http.ts'), 'apiVersionStep(c);');
    assertStringIncludes(file('src/http.ts'), '(() => Promise.resolve(true))()');
    assertStringIncludes(file('src/http.ts'), '...(await Promise.all([Promise.resolve([] as string[])])).flat()');
    assertStringIncludes(
        file('src/main.ts'),
        "const loops: { stop(): Promise<unknown> }[] = appRole === 'api' ? [] : [startClockFollow(), { stop: () => Promise.resolve() }];",
    );
    assertStringIncludes(file('src/main.ts'), '    await Promise.resolve();\n');
    assertStringIncludes(file('src/main.ts'), 'logFormatter(jsonLogFormatter)');
    assertStringIncludes(file('src/dev/http.ts'), "httpDevRouter.get('/probe06'");
    assertStringIncludes(file('src/dev/http.ts'), '(await recent(50)).map((row) => row)');
    assertStringIncludes(file('src/dev/catalog.ts'), '"probe06": []');
    assertStringIncludes(file('src/opsVerbs.ts'), "'probe06': { status:");
    assertStringIncludes(file('src/names.ts'), "    'probe06_rows',");
    assertStringIncludes(file('openapi.json'), '"/probe06"');
    assertStringIncludes(
        file('src/shared/gate.ts'),
        'callerOfToken(token, door.audience ?? mcpCall()?.audience ?? null)',
    );
    assert(files.has('src/shared/telemetry.ts') && files.has('src/shared/apiVersion.ts'));
    const modules = JSON.parse(file('modules.json')).modules;
    assertEquals(modules.schedule, { files: ['src/main.ts'], functions: {} });
    for (const id of MODULES_06.filter((id) => id !== 'schedule')) assertEquals(modules[id], UNUSED, id);
});

// blueprint-test: R17-2.modules-json
Deno.test('modules.json lists the seventeen modules of 0.6 in every app, empty where unused', async () => {
    assertEquals(MODULES_06.length, 17);
    const plain = JSON.parse((await withProbe(`${ROOT}examples/todo`, false, PARTS)).get('modules.json')!);
    for (const id of MODULES_06) assertEquals(plain.modules[id], UNUSED, id);
    const used: Part05 = { release: '0.6', moduleNames: ['webhooks'], used: () => true };
    const on = JSON.parse((await withProbe(`${ROOT}examples/todo`, false, [...PARTS, used])).get('modules.json')!);
    assertEquals(Object.keys(on.modules).filter((id) => MODULES_06.includes(id)), [
        ...MODULES_06,
    ]);
    assertEquals(on.modules.webhooks, { files: [], functions: {} });
    for (const id of MODULES_06.filter((id) => id !== 'webhooks')) assertEquals(on.modules[id], UNUSED, id);
});

// ---- the marks of the runtime modules -----------------------------------

Deno.test('hooked keeps the @v06 lines with 0.6 on and the @v05only lines with it off', () => {
    const text = [
        'import { a } from "./a.ts";',
        'import { t } from "./t.ts"; // @v06',
        '// @v05only {',
        '// const f = (x: string) => {',
        '// @v05only }',
        'const f = (x: string, y = null) => { // @v06',
        '    // @v05 {',
        '    newer();',
        '    counted(); // @v06',
        '    // @v05 }',
        '    // @v06 {',
        '    traced();',
        '    // @v06 }',
        '};',
    ].join('\n');
    assertEquals(
        hooked(text, true, true),
        'import { a } from "./a.ts";\nimport { t } from "./t.ts";\nconst f = (x: string, y = null) => {\n' +
            '    newer();\n    counted();\n    traced();\n};',
    );
    assertEquals(
        hooked(text, true, false),
        'import { a } from "./a.ts";\nconst f = (x: string) => {\n    newer();\n};',
    );
    assertEquals(hooked(text, false), 'import { a } from "./a.ts";\nconst f = (x: string) => {\n};');
    assertThrows(() => hooked('// @v06 {\n// @v05only {\n// @v05only }\n// @v06 }', true, true), Error, 'opens inside');
    assertThrows(() => hooked('// @v05only {\ncode();\n// @v05only }', true), Error, 'no comment');
    assertThrows(() => hooked('// @v06 {\nx', true), Error, 'not closed');
});

Deno.test(`every runtime module reads as its ${REFERENCE} bytes with 0.6 off`, async () => {
    const listed = new TextDecoder().decode(
        await git(['ls-tree', '-r', '--name-only', REFERENCE, 'src/adapter/nimbus/runtime/']),
    ).trim().split('\n');
    let compared = 0;
    for (const path of listed) {
        const old = new TextDecoder().decode(await git(['show', `${REFERENCE}:${path}`]));
        const now = await Deno.readTextFile(RUNTIME + path.slice('src/adapter/nimbus/runtime/'.length));
        for (const on05 of [true, false]) {
            assertEquals(
                beforeFixes(path, beforeLibrary3(path, hooked(now, on05, false))),
                beforeFixes(path, hooked(old, on05)),
                `${path} with 0.5 ${on05 ? 'on' : 'off'}`,
            );
        }
        compared++;
    }
    assert(compared > 50, `only ${compared} runtime modules were compared`);
});

// ---- the examples of the 0.6 drafts -----------------------------

/** Each model folder of an example: `model` and the earlier or later versions beside it. */
const modelDirs = (app: string): string[] =>
    [...Deno.readDirSync(app)].filter((e) => e.isDirectory && /^model(-v\d+)?$/.test(e.name)).map((e) => e.name).sort();

Deno.test('every example of 0.6 passes esdm lint and the gate and generates on both targets', async () => {
    const names = EXAMPLES_06;
    assert(names.length >= 12, `only ${names.length} examples found`);
    const failed: string[] = [];
    let generated = 0;
    for (const example of names) {
        const app = await exampleApp(example);
        try {
            for (const model of modelDirs(app)) {
                for (const target of TARGETS) {
                    const out = await generateApp(app, target, { model: `${app}/${model}`, skipLint: false });
                    const errors = findingsOf(out.log).filter((line) => line.startsWith('error'));
                    if (out.code !== 0 || errors.length > 0) {
                        failed.push(
                            `${example}/${model} ${target}: ${errors.join('; ') || out.log.slice(-3).join(' ')}`,
                        );
                    }
                    generated++;
                }
            }
        } finally {
            await Deno.remove(app, { recursive: true });
        }
    }
    assertEquals(failed, []);
    assert(generated >= 26, `only ${generated} generations of the 0.6 examples ran`);
});

Deno.test('the 0.6 parts are stubs no model uses yet', async () => {
    const model = await modelOf(`${ROOT}examples/v04-sign-in`);
    assertEquals(PARTS_06.length, 15);
    for (const part of PARTS_06) {
        assertEquals(part.release, '0.6');
        assertEquals(part.used(model), false, part.moduleNames.join(','));
    }
});
