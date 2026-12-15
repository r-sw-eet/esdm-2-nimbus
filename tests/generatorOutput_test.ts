import { assert, assertEquals } from '@std/assert';
import { parse as parseYaml } from '@std/yaml';
import { type Edit, exampleDir, familyApp, type Json, type TargetName, writeFiles } from './family.ts';
import { BOTH } from './live.ts';
import { mergedCompose } from '../scripts/conformanceParts.ts';

// What the generator writes and says: the compose file, modules.json, its command line, and the same bytes every time.

const EXAMPLES = ['directory', 'external-systems', 'library', 'orders', 'search', 'todo', 'trials', 'users'];
const ROOT = new URL('..', import.meta.url).pathname;

const main = async (...args: string[]) => {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', 'src/main.ts', ...args],
        cwd: ROOT,
        env: { NO_COLOR: '1' },
    }).output();
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    return { code: out.code, stdout: text(out.stdout), stderr: text(out.stderr) };
};

const compose = async (example: string, target: TargetName): Promise<Json> =>
    parseYaml((await familyApp(example, target, [])).get('compose.yaml')!);

/** Both compose files, as `docker compose up` reads them. */
const merged = async (example: string, target: TargetName): Promise<Json> => {
    const dir = await writeFiles(await familyApp(example, target, []));
    return await mergedCompose(dir, 'merged').finally(() => Deno.remove(dir, { recursive: true }));
};

/** The names the command line takes; the first target is `nimbus-eventsourcingdb` there. */
const cliName = (target: TargetName): string => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : target;

const storesOf = (file: Json): string[] =>
    Object.keys(file.services).filter((name) => file.services[name].build === undefined);

const ROOMS = `apiVersion: schema.esdm.io/core/v1
kind: read-model
name: rooms
scope: { domain: courses, boundedContext: enrolment }
paradigm: tabular
schema: { type: object, properties: { id: { type: string }, title: { type: string } }, required: [id] }
projections:
  - { boundedContext: enrolment, aggregate: course, event: course-opened, rule: Insert a row. }
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-rooms
scope: { domain: courses, boundedContext: enrolment }
readModel: rooms
parameters: { type: object, properties: {} }
result: { type: array, items: { type: object } }
`;

for (const target of BOTH) {
    // blueprint-test: R7-12.app-starts-after-healthy-stores
    Deno.test(`${target}: api and worker start after healthy stores`, async () => {
        const file = await compose('library', target);
        const stores = storesOf(file);
        assertEquals(stores.length, 2);
        for (const store of stores) assert(file.services[store].healthcheck?.test?.length > 1, store);
        // On PostgreSQL the owner role sets up the schema first; the app role cannot (R15-35).
        const migrate = target === 'nimbus-postgres'
            ? [['migrate', { condition: 'service_completed_successfully' }]]
            : [];
        for (const role of ['api', 'worker']) {
            assertEquals(
                file.services[role].depends_on,
                Object.fromEntries([...stores.map((s) => [s, { condition: 'service_healthy' }]), ...migrate]),
            );
        }
    });

    // blueprint-test: R7-12.store-data-is-on-named-volumes
    Deno.test(`${target}: the data of every store is on a named volume`, async () => {
        const file = await compose('library', target);
        const data: Record<string, RegExp> = {
            eventstore: target === 'nimbus-esdb'
                ? /^([\w-]+):(\/var\/lib\/esdb)$/
                : /^([\w-]+):(\/var\/lib\/postgresql\/data)$/,
            readstore: /^([\w-]+):(\/data\/db)$/,
        };
        assertEquals(storesOf(file).sort(), Object.keys(data));
        for (const [store, path] of Object.entries(data)) {
            const mounts = (file.services[store].volumes as string[]).map((v) => path.exec(v)).filter((m) =>
                m !== null
            );
            assertEquals(mounts.length, 1, store);
            assert(mounts[0][1] in file.volumes, `${store}: ${mounts[0][1]} is not named at the top level`);
        }
        if (target !== 'nimbus-esdb') return;
        const command: string[] = file.services.eventstore.command;
        assert(command.includes('--data-directory=/var/lib/esdb'), command.join(' '));
        assert(!command.some((c) => c.includes('temporary')), command.join(' '));
    });

    // blueprint-test: R10-18.compose-is-safe-to-deploy
    Deno.test(`${target}: compose.yaml has no console, compose.override.yaml adds it`, async () => {
        const files = await familyApp('courses', target, []);
        assertEquals(files.get('compose.yaml')!.includes('DEV_CONSOLE'), false);
        const { services } = await merged('courses', target);
        const switched = Object.entries<Json>(services).map(([name, s]) => [name, s.environment?.DEV_CONSOLE ?? null]);
        assertEquals(Object.fromEntries(switched), {
            eventstore: null,
            readstore: null,
            ...(target === 'nimbus-postgres' ? { migrate: null } : {}),
            api: 'true',
            worker: null,
        });
    });

    // blueprint-test: R10-19.files-of-the-last-generation-go
    Deno.test(`${target}: a file that is no longer generated is removed, every other one stays`, async () => {
        const base = await Deno.makeTempDir({ prefix: 'esdm-out-' });
        const out = base + '/app';
        const written = async (edits: Edit[]): Promise<string[]> => {
            const model = await exampleDir('courses', edits);
            const run = await main(
                'generate',
                '--model',
                model + '/model',
                '--out',
                out,
                '--target',
                cliName(target),
                '--skip-lint',
            );
            assertEquals(run.code, 0, run.stderr);
            await Deno.remove(model, { recursive: true });
            return (await Deno.readTextFile(`${out}/${target}/.generated-files`)).trim().split('\n');
        };
        const exists = (path: string) => Deno.stat(path).then(() => true, () => false);
        try {
            const first = await written([{ file: 'model/extra.yaml', from: null, to: ROOMS }]);
            const gone = first.filter((path) => path.toLowerCase().includes('room'));
            assert(gone.length > 0);
            await Deno.writeTextFile(`${base}/keep`, 'mine');
            await Deno.writeTextFile(`${out}/${target}/src/mine.ts`, '// mine\n');
            await Deno.writeTextFile(`${out}/${target}/.generated-files`, [...first, '../../keep'].join('\n') + '\n');
            const second = await written([]);
            assertEquals(second, first.filter((path) => !gone.includes(path)));
            for (const path of gone) assertEquals(await exists(`${out}/${target}/${path}`), false, path);
            assertEquals([await exists(`${base}/keep`), await exists(`${out}/${target}/src/mine.ts`)], [true, true]);
        } finally {
            await Deno.remove(base, { recursive: true });
        }
    });

    // blueprint-test: R6-5.modules-json-names-versions
    Deno.test(`${target}: modules.json names the versions of the generator and the blueprint`, async () => {
        const { version } = JSON.parse(await Deno.readTextFile(ROOT + 'deno.json'));
        const json = JSON.parse((await familyApp('todo', target, [])).get('modules.json')!);
        // The 0.5 blueprint is not in the published catalog yet: this generator is ahead of it.
        assertEquals([json.generatorVersion, json.blueprint], [version, '0.5.0']);
        const line = (v: string) => /^(\d+\.\d+)\.\d+$/.exec(v)![1];
        assertEquals(line(json.generatorVersion), line(json.blueprint));
    });

    // blueprint-test: P1001-5.modules-json-passes-the-check
    Deno.test(`${target}: modules.json of every example passes the check of the module map`, async () => {
        for (const example of EXAMPLES) {
            const dir = await writeFiles(await familyApp(example, target, []));
            const out = await new Deno.Command('python3', {
                args: [ROOT + '../esdm-extensions/conformance/modules.py', 'check', dir, '--mode', 'enforce'],
            }).output();
            await Deno.remove(dir, { recursive: true });
            const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
            assertEquals(out.code, 0, `${example}: ${text}`);
        }
    });

    // blueprint-test: P1001-5.generation-is-deterministic
    Deno.test(`${target}: two runs write the same bytes`, async () => {
        const written = async (example: string): Promise<Map<string, string>> => {
            const model = await exampleDir(example, []);
            const out = await Deno.makeTempDir({ prefix: 'esdm-out-' });
            const run = await main(
                'generate',
                '--model',
                model,
                '--out',
                out,
                '--target',
                cliName(target),
                '--skip-lint',
            );
            assertEquals(run.code, 0, run.stderr + run.stdout);
            const files = new Map<string, string>();
            const walk = async (at: string): Promise<void> => {
                for await (const entry of Deno.readDir(out + at)) {
                    const path = `${at}/${entry.name}`;
                    if (entry.isDirectory) await walk(path);
                    else files.set(path, await Deno.readTextFile(out + path));
                }
            };
            await walk('');
            for (const dir of [model, out]) await Deno.remove(dir, { recursive: true });
            return files;
        };
        for (const example of EXAMPLES) {
            const [a, b] = [await written(example), await written(example)];
            assert([...a.keys()].some((path) => path.endsWith('/modules.json')), [...a.keys()].join(' '));
            assertEquals([...a.keys()].sort(), [...b.keys()].sort());
            for (const [path, text] of a) assert(b.get(path) === text, `${example}: ${path} differs`);
        }
    });
}

// blueprint-test: R7-12.postgresql-is-healthy-on-tcp
Deno.test('nimbus-postgres: the healthcheck of PostgreSQL asks over TCP', async () => {
    const { test } = (await compose('library', 'nimbus-postgres')).services.eventstore.healthcheck;
    const command = (test as string[]).join(' ');
    assert(/pg_isready\b.*-h 127\.0\.0\.1\b/.test(command), command);
});

// blueprint-test: R7-12.one-token-for-store-app-and-healthcheck
Deno.test('nimbus: the store, its healthcheck, the api and the worker have one token', async () => {
    const { services } = await merged('library', 'nimbus-esdb');
    const check: string[] = services.eventstore.healthcheck.test;
    const tokens = [
        (services.eventstore.command as string[]).find((c) => c.startsWith('--api-token='))!.slice(
            '--api-token='.length,
        ),
        check[check.indexOf('--api-token') + 1],
        services.api.environment.ESDB_API_TOKEN,
        services.worker.environment.ESDB_API_TOKEN,
    ];
    assertEquals(new Set(tokens).size, 1, tokens.join(' '));
    assert(tokens[0].length >= 32, tokens[0]);
});

// blueprint-test: R7-13.targets-json-has-three-keys
Deno.test('targets --json lists every target with name, description and slug', async () => {
    const { code, stdout } = await main('targets', '--json');
    assertEquals(code, 0);
    const targets: Record<string, string>[] = JSON.parse(stdout);
    assertEquals(targets.length, BOTH.length);
    const model = await exampleDir('todo', []);
    for (const target of targets) {
        assertEquals(Object.keys(target).sort(), ['description', 'name', 'slug']);
        for (const value of Object.values(target)) assert(typeof value === 'string' && value !== '');
        const out = await Deno.makeTempDir({ prefix: 'esdm-out-' });
        const run = await main('generate', '--model', model, '--out', out, '--target', target.name, '--skip-lint');
        assertEquals(run.code, 0, run.stderr);
        await Deno.remove(out, { recursive: true });
    }
    await Deno.remove(model, { recursive: true });
});

// blueprint-test: R7-19.slug-names-the-store
Deno.test('every slug is the generator and the short name of its event store', async () => {
    const { code, stdout } = await main('targets', '--json');
    assertEquals(code, 0);
    const targets: Record<string, string>[] = JSON.parse(stdout);
    const slugs = targets.map((t) => t.slug);
    assertEquals(new Set(slugs).size, slugs.length, slugs.join(' '));
    const short: Record<string, string> = { eventsourcingdb: 'esdb', postgresql: 'postgres' };
    const model = await exampleDir('todo', []);
    for (const { slug } of targets) {
        const out = await Deno.makeTempDir({ prefix: 'esdm-out-' });
        const run = await main(
            'generate',
            '--model',
            model,
            '--out',
            `${out}/generated`,
            '--target',
            slug,
            '--skip-lint',
        );
        assertEquals(run.code, 0, run.stderr);
        const modules = JSON.parse(await Deno.readTextFile(`${out}/generated/${slug}/modules.json`));
        assertEquals(slug, `nimbus-${short[modules.eventStore]}`);
        assertEquals([...Deno.readDirSync(`${out}/generated`)].map((e) => e.name), [slug]);
        await Deno.remove(out, { recursive: true });
    }
    await Deno.remove(model, { recursive: true });
});

const refused = async (edits: Edit[], ...flags: string[]) => {
    const model = await exampleDir('todo', edits);
    const out = await Deno.makeTempDir({ prefix: 'esdm-out-' });
    const run = await main('generate', '--model', model, '--out', out, '--target', cliName('nimbus-esdb'), ...flags);
    const written = [...Deno.readDirSync(out)].map((e) => e.name);
    for (const dir of [model, out]) await Deno.remove(dir, { recursive: true });
    return { ...run, written };
};

// blueprint-test: R7-1.unknown-lifecycle-is-refused
Deno.test('a lifecycle nobody knows is refused and nothing is written', async () => {
    const text = await Deno.readTextFile(ROOT + 'examples/todo/model/todo.esdm.yaml');
    const command = text.split('\n---\n').find((d) => /^kind: command$/m.test(d) && /^name: add-task$/m.test(d))!;
    const edit = command.includes('esdm-extensions.io/lifecycle:')
        ? command.replace(/(esdm-extensions\.io\/lifecycle:) \w+/, '$1 explode')
        : command + '\nmetadata:\n  annotations:\n    esdm-extensions.io/lifecycle: explode';
    const run = await refused([{ file: 'model/todo.esdm.yaml', from: command, to: edit }], '--skip-lint');
    assertEquals([run.code, run.written], [1, []]);
    const said = run.stderr + run.stdout;
    assert(said.includes('explode') && (said.includes('add-task') || said.includes('todo.esdm.yaml')), said);
});

// blueprint-test: S3-generator.external-lint-refusal-writes-nothing
Deno.test('a model the external lint refuses writes nothing', async () => {
    const run = await refused([{
        file: 'model/todo.esdm.yaml',
        from: 'kind: bounded-context',
        to: 'kind: bounded-contexts',
    }]);
    assertEquals([run.code, run.written], [1, []]);
    const said = run.stderr + run.stdout;
    assert(said.includes('value must be one of') && said.includes('todo.esdm.yaml'), said);
});
