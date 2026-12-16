// The preparation of 0.5: the hooks in the shared files and the empty parts change no app that uses no part, the
// checks after the token run in the order of R16-1, the app clock reaches every isolate, and the model reads the
// annotations and settings files of 0.5.

import { assert, assertEquals, assertStringIncludes, assertThrows } from '@std/assert';
import { askApp, exampleDir, writeFiles } from './family.ts';
import { beforeFlagShare as beforeShare } from './flagShareLines.ts';
import { beforePatch061 } from './patch061Lines.ts';
import { beforeLibrary3 } from './libraryLines.ts';
import { removeApp } from './removeApp.ts';
import { claims, signer } from './v04DoorsKit.ts';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { MODULES_06 } from '../src/adapter/nimbus/modulesJson.ts';
import { activeParts, hooked, needsPostgres, type Part05, setPartsOverride } from '../src/adapter/nimbus/parts.ts';
import { runGenerate } from '../src/cli/generate.ts';
import { loadAuth, loadRateLimits } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { parseRateBurst, parseRateKey, parseRateLimit } from '../src/model/marks.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Model } from '../src/model/types.ts';
import { loadWiring } from '../src/model/wiring.ts';

/** The text with the fixes of released features undone, which change bytes of older apps on purpose. */
const beforeFixes = (path: string, text: string): string => beforePatch061(path, beforeShare(path, text));

const ROOT = new URL('../', import.meta.url).pathname;
const REFERENCE = 'v0.4.0';
const TARGETS = [null, 'nimbus-postgres'] as const;

type Generate = (args: string[]) => Promise<number>;

const examples = async (): Promise<string[]> => {
    const found: string[] = [];
    for await (const entry of Deno.readDir(ROOT + 'examples')) {
        const config = await Deno.stat(`${ROOT}examples/${entry.name}/esdmgen.yaml`).then(() => true, () => false);
        if (entry.isDirectory && config) found.push(entry.name);
    }
    return found.sort();
};

/** The generator of the reference release, unpacked from git into a temporary folder. */
const referenceGenerator = async (): Promise<{ dir: string; generate: Generate }> => {
    const archive = await new Deno.Command('git', {
        args: ['archive', '--format=tar', REFERENCE, 'src', 'deno.json'],
        cwd: ROOT,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    assert(archive.success, `git archive ${REFERENCE}: ${new TextDecoder().decode(archive.stderr)}`);
    const dir = await Deno.makeTempDir({ prefix: 'esdm-reference-' });
    const tar = new Deno.Command('tar', { args: ['-x', '-C', dir], stdin: 'piped' }).spawn();
    const writer = tar.stdin.getWriter();
    await writer.write(archive.stdout);
    await writer.close();
    assert((await tar.status).success, 'tar could not unpack the reference');
    const module = await import(`file://${dir}/src/cli/generate.ts`) as { runGenerate: Generate };
    return { dir, generate: module.runGenerate };
};

const readTree = async (dir: string, prefix = ''): Promise<Map<string, string>> => {
    const files = new Map<string, string>();
    for await (const entry of Deno.readDir(dir + '/' + prefix)) {
        const path = prefix + entry.name;
        if (entry.isDirectory) { for (const [p, t] of await readTree(dir, path + '/')) files.set(p, t); }
        else files.set(path, await Deno.readTextFile(`${dir}/${path}`));
    }
    return files;
};

/** One generation through the CLI (without the external lint), read back from disk. */
const generated = async (generate: Generate, app: string, target: string | null): Promise<Map<string, string>> => {
    const out = await Deno.makeTempDir({ prefix: 'esdm-v05prep-' });
    const log = console.log;
    console.log = () => {};
    try {
        const args = [
            `${ROOT}examples/${app}`,
            '-o',
            out,
            '--skip-lint',
            ...(target === null ? [] : ['--target', target]),
        ];
        assertEquals(await generate(args), 0, `${app} ${target ?? 'default'} does not generate`);
    } finally {
        console.log = log;
    }
    const [slug] = [...Deno.readDirSync(out)].map((entry) => entry.name);
    const files = await readTree(`${out}/${slug}`);
    await Deno.remove(out, { recursive: true });
    return files;
};

/** The modules modules.json lists since 0.5 (R16-63), in every app. */
const MODULES_05 = [
    'rateLimit',
    'framing',
    'challenge',
    'keyRing',
    'audit',
    'factor',
    'passkeys',
    'tokenEnd',
    'fileScan',
    'sbom',
    'prodSetup',
];

/** The version 0.5.0 names in the contract and the module map are the only bytes a release may change in a 0.4 app. */
const asReference = (path: string, raw: string | undefined, version: string): string | undefined => {
    if (raw === undefined) return undefined;
    const text = beforeFixes(path, beforeLibrary3(path, raw));
    if (path === 'openapi.json' || path === 'src/openapi.ts') {
        return text.replace(/("version\\?": ?\\?")\d+\.\d+\.\d+\+/, `$1${version}+`);
    }
    if (path !== 'modules.json') return text;
    const json = JSON.parse(text);
    for (const id of MODULES_05) delete json.modules[id];
    // The modules of 0.6 a 0.5 or 0.4 app lists as unused (R17-2).
    for (const id of MODULES_06) if (json.modules[id]?.files.length === 0) delete json.modules[id];
    return JSON.stringify({ ...json, generatorVersion: version, blueprint: version }, null, 2) + '\n';
};

/** The paths whose bytes differ, and the paths only one side has. */
const differences = (want: Map<string, string>, got: Map<string, string>): string[] => {
    const version = JSON.parse(want.get('modules.json') ?? '{}').generatorVersion ?? '';
    return [...new Set([...want.keys(), ...got.keys()])].filter((path) =>
        asReference(path, want.get(path), version) !== asReference(path, got.get(path), version)
    ).sort();
};

/** New files of the files-only parts, and the project files they may patch; never a file under src/. */
const FILES_ONLY_PATHS = /^(compose\.prod\.yaml|Caddyfile|security-waivers\.yaml|ops\/.+)$/;
const FILES_ONLY_PATCHED = ['.generated-files', 'Dockerfile', 'deno.json', 'README.md', 'modules.json'];

Deno.test(`every example generates the bytes of ${REFERENCE} while no part is used, on both targets`, async () => {
    const reference = await referenceGenerator();
    const usedParts: string[] = [];
    let checked = 0;
    try {
        for (const app of await examples()) {
            for (const target of TARGETS) {
                const want = await generated(reference.generate, app, target);
                assert(want.has('src/main.ts') && want.size > 30, `${app}: the reference wrote ${want.size} files`);
                // With every part switched off the hooks must be silent, whatever a part does later.
                setPartsOverride([]);
                try {
                    const got = await generated(runGenerate, app, target);
                    assertEquals(differences(want, got), [], `${app} ${target ?? 'default'} with no part`);
                } finally {
                    setPartsOverride(null);
                }
                // With the parts as they ship: an app that uses none is the app of the reference.
                const shipped = await generated(runGenerate, app, target);
                if (activeParts().some((part) => part.filesOnly !== true)) {
                    usedParts.push(`${app} ${target ?? 'default'}`);
                    continue;
                }
                // Files-only parts (production setup, SBOM) add their own files and patch only the project files.
                const changed = differences(want, shipped).filter((path) =>
                    !(FILES_ONLY_PATHS.test(path) && !want.has(path))
                );
                assertEquals(
                    changed.filter((path) => !FILES_ONLY_PATCHED.includes(path)),
                    [],
                    `${app} ${target ?? 'default'} with the shipped parts`,
                );
                checked++;
            }
        }
    } finally {
        await Deno.remove(reference.dir, { recursive: true });
    }
    // Information for a later reader: apps that use a part are compared only with the parts switched off.
    if (usedParts.length > 0) console.log(`apps that use a part: ${usedParts.join(', ')}`);
    assert(checked > 0, 'no 0.4 app was compared with the shipped parts');
});

// ---- the marks of the runtime modules -----------------------------------

Deno.test('hooked keeps the 0.5 lines with the hooks on and the 0.4 lines with them off', () => {
    const text = [
        'import { a } from "./a.ts";',
        'import { b } from "./b.ts"; // @v05',
        'const x = 1;',
        '    // @v05 {',
        '    callNew();',
        '',
        '    // @v05 }',
        '    // @v04 {',
        '    // callOld();',
        '    //     nested();',
        '    //',
        '    // @v04 }',
        'end();',
    ].join('\n');
    assertEquals(
        hooked(text, true),
        'import { a } from "./a.ts";\nimport { b } from "./b.ts";\nconst x = 1;\n    callNew();\n\nend();',
    );
    assertEquals(
        hooked(text, false),
        'import { a } from "./a.ts";\nconst x = 1;\n    callOld();\n        nested();\n\nend();',
    );
    assertThrows(() => hooked('// @v05 {\nx', false), Error, 'not closed');
    assertThrows(() => hooked('// @v05 }', false), Error, 'not open');
    assertThrows(() => hooked('// @v04 {\ncode();\n// @v04 }', false), Error, 'no comment');
});

Deno.test('every runtime module reads as its 0.4 bytes with the hooks off', async () => {
    const reference = await referenceGenerator();
    try {
        for await (const entry of Deno.readDir(ROOT + 'src/adapter/nimbus/runtime')) {
            const old = await Deno.readTextFile(`${reference.dir}/src/adapter/nimbus/runtime/${entry.name}`)
                .catch(() => null);
            if (old === null) continue;
            const now = await Deno.readTextFile(`${ROOT}src/adapter/nimbus/runtime/${entry.name}`);
            assertEquals(
                beforeFixes(entry.name, beforeLibrary3(entry.name, hooked(now, false))),
                beforeFixes(entry.name, old),
                entry.name,
            );
        }
    } finally {
        await Deno.remove(reference.dir, { recursive: true });
    }
});

// ---- an app with every hook in use ---------------------------------------

/** A part that uses every hook with the least it can, so the places compile in a real app. */
const PROBE: Part05 = {
    moduleNames: ['probe'],
    used: () => true,
    files: () => [
        [
            'src/probe/feed.ts',
            [
                "import type { StoreEvent } from '../eventstore/store.ts';",
                'export const probeKey = (event: StoreEvent): string => event.subject;',
                'export const probeHandle = (_event: StoreEvent): Promise<void> => Promise.resolve();',
                '',
            ].join('\n'),
        ],
        [
            'src/probe/verbs.ts',
            [
                "import type { OpsAnswer } from '../opsVerbs.ts';",
                'export const opsProbe = (rest: string[]): Promise<OpsAnswer | null> =>',
                '    Promise.resolve(rest.length === 0 ? { code: 0, body: { probe: true } } : null);',
                '',
            ].join('\n'),
        ],
        [
            'src/probe/routes.ts',
            [
                "import { Hono } from 'hono';",
                'export const probeRouter = new Hono();',
                "probeRouter.get('/probe', (c) => c.json({ ok: true }));",
                '',
            ].join('\n'),
        ],
        ['probe.yaml', 'probe: true\n'],
    ],
    install: () => ({
        imports: ["import { setDoorMarks, setRateCheck } from './shared/doorChecks.ts';"],
        lines: ["setDoorMarks({ 'auth/sign-in': { challenge: false } });", 'setRateCheck(() => Promise.resolve());'],
    }),
    routes: () => ({
        imports: ["import { probeRouter } from './probe/routes.ts';"],
        beforeReady: ["app.route('/', probeRouter);"],
        afterReady: [],
    }),
    bootLines: () => ({ imports: [], lines: ["await atBoot('probe', () => Promise.resolve());"] }),
    healthLines: () => ({ imports: [], status: ["probe: 'ok',"] }),
    envNames: () => [{ name: 'PROBE_SETTING', value: 'on', comment: 'a probe' }],
    composeEnv: () => ['PROBE_SETTING'],
    composeLocal: () => [['PROBE_SETTING', 'on']],
    dockerCopies: () => ['probe.yaml'],
    denoTasks: () => ({ probe: 'deno run -A src/ops.ts probe' }),
    opsVerbs: () => [{
        name: 'probe',
        usage: 'probe',
        imports: ["import { opsProbe } from './probe/verbs.ts';"],
        run: 'opsProbe',
    }],
    subscriptions: () => [{
        id: 'probe_1',
        kind: 'part',
        item: 'probe',
        start: 'end',
        subject: '/',
        types: [],
        module: './probe/feed.ts',
        key: 'probeKey',
        handle: 'probeHandle',
    }],
    forgetLines: () => ({ imports: [], lines: ['    void subject;'] }),
    readme: () => '## Probe\n\nA probe part.',
    doorChecked: () => true,
    doorMarks: (_model, door) => door.actors === null ? ['challenge: true'] : ['factor: true'],
};

/** The model of an example copy with the edits; `use` runs while the copy (and its auth.yaml) still exists. */
const modelOf = async <T = Model>(
    example: string,
    edits: { file: string; from: string; to: string }[] = [],
    use: (model: Model) => T = (model) => model as T,
): Promise<T> => {
    const dir = await exampleDir(example, edits);
    try {
        const model = createModel(await loadDirectory(`${dir}/model`));
        model.wiring = await loadWiring(`${dir}/model`, null);
        model.auth = await loadAuth(`${dir}/model`, null);
        model.rateLimits = await loadRateLimits(`${dir}/model`, null);
        return use(model);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const withProbe = async (example: string, postgres: boolean): Promise<Map<string, string>> => {
    setPartsOverride([PROBE]);
    try {
        const adapter = postgres ? new NimbusPostgresAdapter() : new NimbusEventSourcingDbAdapter();
        return await modelOf(example, [], (model) => adapter.generate(model, { appName: example }).files());
    } finally {
        setPartsOverride(null);
    }
};

const ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

for (
    const [example, postgres] of [['v04-sign-in', true], ['v04-uploads', false], ['external-systems', false]] as const
) {
    Deno.test(`${example}: an app with every hook of 0.5 in use type-checks`, async () => {
        const files = await withProbe(example, postgres);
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
    });
}

Deno.test('the hooks land where the contract says', async () => {
    const files = await withProbe('v04-sign-in', true);
    const file = (path: string) => files.get(path) ?? '';
    assert(file('src/http.ts').startsWith("import './hooks.ts';\n"));
    assertStringIncludes(file('src/http.ts'), 'applyFraming(app, devConsole);');
    assertStringIncludes(file('src/http.ts'), "            probe: 'ok',");
    assert(file('src/http.ts').indexOf("app.route('/', probeRouter);") < file('src/http.ts').indexOf('rowsUpgraded()'));
    assertStringIncludes(file('src/main.ts'), "await atBoot('probe', () => Promise.resolve());");
    assertStringIncludes(file('src/workers.ts'), 'serveWorker(worker);');
    assertStringIncludes(file('src/worker.ts'), 'joinMain();\ninitMongoDB();');
    assertStringIncludes(file('src/hooks.ts'), 'setRateCheck(() => Promise.resolve());');
    assertStringIncludes(file('src/opsVerbs.ts'), "'probe': { usage: 'probe', run: opsProbe },");
    assertStringIncludes(file('src/ops.ts'), '...partVerbs(),');
    assertStringIncludes(file('src/eventstore/classes.ts'), '    void subject;\n}');
    assertStringIncludes(file('src/wiring.ts'), "id: 'probe_1',");
    assertStringIncludes(file('src/names.ts'), 'probe_1');
    assertStringIncludes(file('.env.example'), '# a probe\nPROBE_SETTING=on\n');
    assertStringIncludes(file('compose.yaml'), 'PROBE_SETTING: "${PROBE_SETTING:-}"');
    assertStringIncludes(file('compose.override.yaml'), 'PROBE_SETTING: "on"');
    assertStringIncludes(file('Dockerfile'), 'COPY probe.yaml probe.yaml\n');
    assertStringIncludes(file('deno.json'), '"probe": "deno run -A src/ops.ts probe"');
    assert(file('README.md').endsWith('## Probe\n\nA probe part.\n'));
    assertStringIncludes(file('src/shared/gate.ts'), 'await afterToken(c, door, found);');
    assertStringIncludes(file('src/shared/signIn.ts'), "await namedDoor(c, 'auth/sign-in');");
    assertStringIncludes(
        file('src/shared/signIn.ts'),
        "export const newSession = async (account: store.Account, amr: readonly string[] = ['pwd']) => {",
    );
    assert(![...files.values()].some((text) => /\/\/ @v0[45]/.test(text)), 'a mark of the hooks is left in the app');
    const register = [...files].find(([path]) => path.endsWith('/shell/http.ts') && path.includes('/write/'))!;
    assertStringIncludes(register[1], ', challenge: true }');
    const system = await withProbe('v04-actors', false);
    assertStringIncludes(system.get('src/system/systemCore.ts') ?? '', '...doorMarks(`${context}/${door.name}`),');
    // An app without auth.yaml checks its doors without a gate.
    const open = await withProbe('external-systems', false);
    const shell = [...open].find(([path]) => path.endsWith('/shell/http.ts'))![1];
    assertStringIncludes(shell, 'const OPEN_DOORS: Record<string, DoorMarks> = {');
    assertStringIncludes(shell, '], ANONYMOUS);');
    assertStringIncludes(open.get('src/external/routes.ts') ?? '', "await namedDoor(c, 'inbound/");
});

// ---- the order of R16-1 between the token and the actor list -------------

Deno.test('the gate runs the not-before check with the token, then rate, factor, challenge, then the actor list', async () => {
    const files = await withProbe('v04-actors', false);
    const ed = await signer('EdDSA');
    const answer = await askApp(
        files,
        `
import { ANONYMOUS } from './src/shared/caller.ts';
import { setChallengeCheck, setFactorCheck, setRateCheck } from './src/shared/doorChecks.ts';
import { gate, prepareAuth, setNotBeforeCheck } from './src/shared/gate.ts';
await prepareAuth({ actors: ['company-admin', 'support-agent'], actingAs: [] });
const seen = [];
let refuseAt = null;
const step = (name) => async (_c, door, caller) => {
    seen.push(name + ':' + door.name + ':' + (caller.subject ?? 'anonymous'));
    if (refuseAt === name) throw Object.assign(new Error(name), { name: 'REFUSED_' + name });
};
setRateCheck(step('rate'));
setFactorCheck(step('factor'));
setChallengeCheck(step('challenge'));
setNotBeforeCheck(async (subject, act, iat) => (input.ended.includes(subject) ? 'ended ' + typeof iat : null));
const ctx = (token) => ({ req: { header: (name) => (name === 'authorization' && token ? 'Bearer ' + token : undefined) } });
const door = (actors) => ({ name: 'probe', path: 'companies/probe', actors, refusesActingAs: false, needsConfirmed: false });
const run = async (token, actors, refuse = null) => {
    seen.length = 0;
    refuseAt = refuse;
    const outcome = await gate(ctx(token), door(actors)).then((c) => 'passed ' + (c.subject ?? 'anonymous'), (e) => e.name);
    return [outcome, [...seen]];
};
return {
    missing: await run(null, ['company-admin']),
    open: await run(null, null),
    admin: await run(input.admin, ['company-admin']),
    wrongActor: await run(input.admin, ['support-agent']),
    rateRefuses: await run(input.admin, ['company-admin'], 'rate'),
    ended: await run(input.ended0, ['company-admin']),
    factor: (await (await import('./src/shared/gate.ts')).callerOfToken(input.admin)).factor,
};`,
        {
            admin: await ed.sign(claims({ sub: 'u-1', roles: ['company-admin'], amr: ['pwd', 'mfa'], acr: 'loa2' })),
            ended0: await ed.sign(claims({ sub: 'u-gone', roles: ['company-admin'] })),
            ended: ['u-gone'],
        },
        { AUTH_PUBLIC_KEY: ed.publicPem },
    );
    const all = (who: string) => ['rate', 'factor', 'challenge'].map((s) => `${s}:probe:${who}`);
    assertEquals(answer.missing, ['UNAUTHORIZED', []]);
    assertEquals(answer.open, ['passed anonymous', all('anonymous')]);
    assertEquals(answer.admin, ['passed u-1', all('u-1')]);
    // The checks after the token run before the actor list refuses.
    assertEquals(answer.wrongActor, ['FORBIDDEN', all('u-1')]);
    assertEquals(answer.rateRefuses, ['REFUSED_rate', ['rate:probe:u-1']]);
    // The not-before check belongs to the token: a token it ends reaches no later check.
    assertEquals(answer.ended, ['UNAUTHORIZED', []]);
    assertEquals(answer.factor, { amr: ['pwd', 'mfa'], acr: 'loa2' });
});

// ---- the app clock -------------------------------------------------------

Deno.test('advance-clock in one HTTP worker moves the app clock of the main isolate and of every worker', async () => {
    const files = await withProbe('v04-actors', false);
    const answer = await askApp(
        files,
        `
import { advanceClock, clockAhead } from './src/shared/clock.ts';
import { serveWorker } from './src/shared/mainIsolate.ts';
Deno.writeTextFileSync(new URL('./clockWorker.ts', import.meta.url), [
    "import { advanceClock, clockAhead } from './src/shared/clock.ts';",
    "import { joinMain } from './src/shared/mainIsolate.ts';",
    'joinMain();',
    'const scope = globalThis as unknown as { postMessage(m: unknown): void; addEventListener(t: string, l: (e: MessageEvent) => void): void };',
    "scope.addEventListener('message', async (event: MessageEvent) => {",
    '    if (event.data?.advance !== undefined) { await advanceClock(event.data.advance); scope.postMessage({ advanced: true }); }',
    '    if (event.data?.probe === true) scope.postMessage({ ahead: clockAhead() });',
    '});',
    'scope.postMessage({ ready: true });',
].join('\\n'));
const start = () => new Promise((resolve) => {
    const worker = new Worker(new URL('./clockWorker.ts', import.meta.url).href, { type: 'module' });
    serveWorker(worker);
    worker.addEventListener('message', (e) => { if (e.data?.ready) resolve(worker); });
});
const reply = (worker, message, key) => new Promise((resolve) => {
    const listen = (e) => { if (e.data?.[key] !== undefined) { worker.removeEventListener('message', listen); resolve(e.data[key]); } };
    worker.addEventListener('message', listen);
    worker.postMessage(message);
});
const workers = [await start(), await start()];
const aheads = async () => [clockAhead(), ...(await Promise.all(workers.map((w) => reply(w, { probe: true }, 'ahead'))))];
await reply(workers[0], { advance: 5000 }, 'advanced');
const afterWorker = await aheads();
await advanceClock(1000);
const afterMain = await aheads();
for (const worker of workers) worker.terminate();
return { afterWorker, afterMain };`,
        null,
        { DEV_CONSOLE: 'true' },
    );
    assertEquals(answer.afterWorker, [5000, 5000, 5000]);
    assertEquals(answer.afterMain, [6000, 6000, 6000]);
});

Deno.test('advance-clock takes seconds from 1 to 86400, and the minutes and days of 0.4', async () => {
    const files = await withProbe('v04-actors', false);
    const answer = await askApp(
        files,
        `
import httpDevRouter from './src/dev/http.ts';
import { clockAhead } from './src/shared/clock.ts';
const post = async (body) => {
    const res = await httpDevRouter.request('/_dev/advance-clock', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    return [res.status, clockAhead()];
};
return [
    await post({ seconds: 30 }),
    await post({ seconds: 0 }),
    await post({ seconds: 86401 }),
    await post({ seconds: 1.5 }),
    await post({ seconds: 86400 }),
    await post({ minutes: 1 }),
    await post({ seconds: 1, minutes: 1 }),
    await post({ days: -1 }),
];`,
        null,
        { DEV_CONSOLE: 'true' },
    );
    assertEquals(answer, [
        [200, 30_000],
        [400, 30_000],
        [400, 30_000],
        [400, 30_000],
        [200, 86_430_000],
        [200, 86_490_000],
        [400, 86_490_000],
        [400, 86_490_000],
    ]);
});

Deno.test('token times follow the app clock only while DEV_CONSOLE=true', async () => {
    const files = await withProbe('v04-actors', false);
    const ed = await signer('EdDSA');
    const body = `
import { advanceClock } from './src/shared/clock.ts';
import { importFixedKey, verifyJwt } from './src/shared/token.ts';
const key = await importFixedKey(input.pem);
const check = () => verifyJwt(input.token, async () => [key], { audience: 'directory-test', issuer: null, allowHmac: false })
    .then(() => 'passes', (e) => e.reason);
const before = await check();
const moved = await advanceClock(3_600_000).then(() => 'moved', (e) => e.message);
return [before, moved, await check()];`;
    const input = { pem: ed.publicPem, token: await ed.sign(claims({ exp: Math.floor(Date.now() / 1000) + 600 })) };
    assertEquals(await askApp(files, body, input, { DEV_CONSOLE: 'true' }), ['passes', 'moved', 'the token expired']);
    assertEquals(await askApp(files, body, input, {}), [
        'passes',
        'the app clock moves only with DEV_CONSOLE=true',
        'passes',
    ]);
});

// ---- the model side of 0.5: parse only -----------------------------------

Deno.test('the model reads the annotations of 0.5 and actors: [anonymous] without a finding', async () => {
    const model = await modelOf('v04-actors', [
        {
            file: 'model/directory.esdm.yaml',
            from: '    esdm-extensions.io/acting-as: support-agent\n',
            to: '    esdm-extensions.io/acting-as: support-agent\n' +
                '    esdm-extensions.io/rate-limit: 100/1m\n' +
                '    esdm-extensions.io/rate-key: caller, address\n' +
                '    esdm-extensions.io/audit-callers: company-admin\n',
        },
        {
            file: 'model/directory.esdm.yaml',
            from: '    esdm-extensions.io/actors: support-agent\n    esdm-extensions.io/grantable: "false"\n',
            to: '    esdm-extensions.io/actors: support-agent\n    esdm-extensions.io/grantable: "false"\n' +
                '    esdm-extensions.io/needs-factor: "true"\n    esdm-extensions.io/rate-limit: 3/1h\n' +
                '    esdm-extensions.io/rate-burst: "5"\n',
        },
        {
            file: 'model/directory.esdm.yaml',
            from: '    esdm-extensions.io/lifecycle: create\ndata:\n',
            to: '    esdm-extensions.io/lifecycle: create\n    esdm-extensions.io/actors: anonymous\n' +
                '    esdm-extensions.io/challenge: "true"\ndata:\n',
        },
        {
            file: 'model/directory.esdm.yaml',
            from: 'kind: aggregate\nname: company\n',
            to: 'kind: aggregate\nname: company\nmetadata:\n  annotations:\n' +
                '    esdm-extensions.io/audit: company-admin, support-agent\n' +
                '    esdm-extensions.io/audit-access: record.id = caller.tenant\n',
        },
    ]);
    assertEquals(model.findings.warnings.filter((w) => w.includes('means nothing here')), []);
    assertEquals(model.rate, { limit: '100/1m', burst: null, key: 'caller, address' });
    assertEquals(model.auditCallers, { actors: ['company-admin'], access: null });
    const company = model.aggregates().find((a) => a.name === 'company')!;
    assertEquals(company.audit, {
        actors: ['company-admin', 'support-agent'],
        access: 'record.id = caller.tenant',
        personal: null,
    });
    const list = company.commands.find((c) => c.name === 'list-company')!.door;
    assertEquals([list.needsFactor, list.challenge, list.rate], [true, false, {
        limit: '3/1h',
        burst: '5',
        key: null,
    }]);
    const inquiry = model.aggregates().find((a) => a.name === 'inquiry')!;
    const send = inquiry.commands.find((c) => c.name === 'send-inquiry')!.door;
    assertEquals([send.actors, send.openOnPurpose, send.challenge], [null, true, true]);
    assertEquals(parseRateLimit(model.rate.limit), { count: 100, windowS: 60 });
    assertEquals(parseRateKey(model.rate.key), ['caller', 'address']);
    assertEquals([parseRateLimit('0/1m'), parseRateLimit('5/2m'), parseRateBurst('0'), parseRateKey('caller, ip')], [
        null,
        null,
        null,
        null,
    ]);
});

Deno.test('auth.yaml takes claims.factor, issue.passkeys and logout; rate-limits.yaml is found beside the model', async () => {
    const dir = await exampleDir('v04-sign-in', [{ file: 'wiring/auth.yaml', drop: true }, {
        file: 'wiring/auth.yaml',
        from: null,
        to: 'auth:\n  issue:\n    privateKey: ${AUTH_PRIVATE_KEY}\n' +
            '    passkeys: { rpId: example.org, origins: [https://example.org] }\n' +
            '  audience: directory-test\n  claims:\n    factor: { amr: [mfa, otp] }\n' +
            '  logout: { backChannel: true, clientId: app }\n',
    }]);
    try {
        await Deno.writeTextFile(`${dir}/rate-limits.yaml`, 'rate-limits:\n  default: 60/1m\n');
        const auth = await loadAuth(`${dir}/model`, null);
        assertEquals(auth.config?.factor, { amr: ['mfa', 'otp'] });
        assertEquals(auth.config?.passkeys, { rpId: 'example.org', origins: ['https://example.org'] });
        assertEquals(auth.config?.logout, { backChannel: true, clientId: 'app' });
        assertEquals(auth.config?.claims, { subject: 'sub', tenant: 'tenant', actors: 'roles' });
        const rates = await loadRateLimits(`${dir}/model`, null);
        assert(rates.path?.endsWith('/rate-limits.yaml'));
        assertEquals(rates.raw, { 'rate-limits': { default: '60/1m' } });
        await Deno.writeTextFile(`${dir}/wiring/rate-limits.yaml`, 'rate-limits: {}\n');
        await loadRateLimits(`${dir}/model`, null).then(
            () => assert(false, 'two files must be refused'),
            (error) => assertStringIncludes(error.message, 'two rate limits files'),
        );
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

Deno.test('needsPostgres is the rule of 0.4 or a part that asks for PostgreSQL', async () => {
    const model = await modelOf('v04-actors');
    assertEquals(needsPostgres(model), false);
    setPartsOverride([{ moduleNames: [], used: () => true, needsPostgres: () => true }]);
    try {
        assertEquals(needsPostgres(model), true);
    } finally {
        setPartsOverride(null);
    }
});
