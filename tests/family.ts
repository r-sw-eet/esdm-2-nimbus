// What the family of generators shares with its tests: the vectors and the example models, as byte-equal copies.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { removeApp } from './removeApp.ts';

// deno-lint-ignore no-explicit-any
export type Json = any;
export type Case = { id: string; input: Json; expect: Json };
export type Suite = { suite: string; function: string; description: string; data?: Json; cases: Case[] };
export type Edit = { file: string; from: string | null; to: string | null } | { file: string; drop: true };
export type TargetName = 'nimbus-esdb' | 'nimbus-postgres';

export const VECTORS = new URL('./family/vectors/', import.meta.url).pathname;
export const EXAMPLES = new URL('./family/examples/', import.meta.url).pathname;

/** The examples of this repository, for the apps the shared ones do not have. */
const OWN_EXAMPLES = new URL('../examples/', import.meta.url).pathname;

/** Equality of JSON values: the order of the fields of an object does not count, 1 and 1.0 are one number. */
export const canonical = (value: Json): string => {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value !== null && typeof value === 'object') {
        return '{' +
            Object.keys(value).filter((k) => value[k] !== undefined).sort()
                .map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') +
            '}';
    }
    return typeof value === 'number' ? (value === 0 ? '0' : String(value)) : JSON.stringify(value ?? null);
};

const copyTree = async (from: string, to: string): Promise<void> => {
    await Deno.mkdir(to, { recursive: true });
    for await (const entry of Deno.readDir(from)) {
        if (entry.isDirectory) await copyTree(`${from}/${entry.name}`, `${to}/${entry.name}`);
        else await Deno.copyFile(`${from}/${entry.name}`, `${to}/${entry.name}`);
    }
};

/** A copy of a shared example, or of one of this repository, with the text edits applied; the caller removes it. */
export const exampleDir = async (example: string, edits: Edit[]): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-example-' });
    for (const root of [EXAMPLES, OWN_EXAMPLES]) {
        const found = await Deno.stat(root + example).then(() => true, () => false);
        if (!found) continue;
        for await (const entry of Deno.readDir(root + example)) {
            if (!entry.isDirectory) await Deno.copyFile(`${root}${example}/${entry.name}`, `${dir}/${entry.name}`);
            else if (entry.name !== 'generated') {
                await copyTree(`${root}${example}/${entry.name}`, `${dir}/${entry.name}`);
            }
        }
        break;
    }
    for (const edit of edits) {
        if ('drop' in edit || edit.to === null) {
            await Deno.remove(`${dir}/${edit.file}`);
            continue;
        }
        if (edit.from === null) {
            await Deno.writeTextFile(`${dir}/${edit.file}`, edit.to, { createNew: true });
            continue;
        }
        const text = await Deno.readTextFile(`${dir}/${edit.file}`);
        if (text.split(edit.from).length !== 2) throw new Error(`${example}: the edit of ${edit.file} fits not once`);
        await Deno.writeTextFile(`${dir}/${edit.file}`, text.split(edit.from).join(edit.to));
    }
    return dir;
};

const adapters = {
    'nimbus-esdb': () => new NimbusEventSourcingDbAdapter(),
    'nimbus-postgres': () => new NimbusPostgresAdapter(),
};

const generate = async (folder: string, target: TargetName, appName: string): Promise<Map<string, string>> => {
    const model = createModel(await loadDirectory(folder));
    model.wiring = await loadWiring(folder, null);
    return adapters[target]().generate(model, { appName }).files();
};

/** The files of the app generated from a model a test writes itself. */
export const modelApp = async (yaml: string, target: TargetName): Promise<Map<string, string>> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-model-' });
    try {
        await Deno.writeTextFile(`${dir}/model.esdm.yaml`, yaml);
        return await generate(dir, target, 'own-model');
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const apps = new Map<string, Promise<Map<string, string>>>();

/** The files of the app generated from a shared example, with the edits of a test in its model. */
export const familyApp = (
    example: string,
    target: TargetName,
    edits: Edit[] = [],
    folder = 'model',
): Promise<Map<string, string>> => {
    const key = JSON.stringify([example, target, edits, folder]);
    let app = apps.get(key);
    if (app === undefined) {
        app = (async () => {
            const dir = await exampleDir(example, edits);
            try {
                return await generate(`${dir}/${folder}`, target, example.replace(/^\d+-/, ''));
            } finally {
                await Deno.remove(dir, { recursive: true });
            }
        })();
        apps.set(key, app);
    }
    return app;
};

/** Writes the app into a directory of its own, with extra files beside `src/`. */
export const writeFiles = async (files: Map<string, string>, extra: Record<string, string> = {}): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-family-' });
    for (const [path, text] of [...files, ...Object.entries(extra)]) {
        await Deno.mkdir(dir + '/' + path.split('/').slice(0, -1).join('/'), { recursive: true });
        await Deno.writeTextFile(dir + '/' + path, text);
    }
    return dir;
};

/**
 * Runs a module in the generated app with its real packages. The body sees `input` and gives its answer with
 * `return`; imports stand at its top and are relative to the root of the app.
 */
export const askApp = async (
    files: Map<string, string>,
    body: string,
    input: Json = null,
    env: Record<string, string> = {},
): Promise<Json> => {
    const dir = await writeFiles(files);
    try {
        return await askIn(dir, body, input, env);
    } finally {
        await removeApp(dir);
    }
};

/** A body that hangs ends its test instead of the whole run. */
const ASK_MS = 300_000;
let asked = 0;

/** Like `askApp`, in an app that is written already. */
export const askIn = async (dir: string, body: string, input: Json, env: Record<string, string>): Promise<Json> => {
    const imports = body.match(/^import .*\n/gm)?.join('') ?? '';
    const rest = body.replace(/^import .*\n/gm, '');
    // Two asks of one app may run at once.
    const name = 'ask' + ++asked;
    const files = {
        [`${name}.input.json`]: JSON.stringify(input),
        [`${name}.ts`]: `${imports}
// deno-lint-ignore-file
const input: any = JSON.parse(Deno.readTextFileSync(new URL('./${name}.input.json', import.meta.url)));
const answer = await (async (): Promise<any> => {
${rest}
})();
Deno.writeTextFileSync(new URL('./${name}.answer.json', import.meta.url), JSON.stringify(answer ?? null));
Deno.exit(0);
`,
    };
    for (const [path, text] of Object.entries(files)) await Deno.writeTextFile(`${dir}/${path}`, text);
    const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', `${name}.ts`],
        cwd: dir,
        env: { LOG_LEVEL: 'critical', OTEL_SDK_DISABLED: 'true', ...env },
        stdout: 'piped',
        stderr: 'piped',
        signal: AbortSignal.timeout(ASK_MS),
    }).output();
    const read = await Deno.readTextFile(`${dir}/${name}.answer.json`).catch(() => null);
    if (read === null) {
        const text = new TextDecoder();
        throw new Error(
            `the app gave no answer (exit ${out.code}):\n${text.decode(out.stdout).slice(-3000)}\n${
                text.decode(out.stderr).slice(-5000)
            }`,
        );
    }
    return JSON.parse(read);
};

/** The maintenance command of a generated app: its exit code and the one JSON document it prints, if any. */
export const ops = async (
    files: Map<string, string>,
    args: string[],
    env: Record<string, string>,
): Promise<{ code: number; answer: Json }> => {
    const dir = await writeFiles(files);
    try {
        const out = await new Deno.Command(Deno.execPath(), {
            args: ['run', '-A', '--no-check', 'src/ops.ts', ...args],
            cwd: dir,
            env: { LOG_LEVEL: 'critical', OTEL_SDK_DISABLED: 'true', ...env },
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        const printed = new TextDecoder().decode(out.stdout).trim();
        return { code: out.code, answer: printed === '' ? null : JSON.parse(printed) };
    } finally {
        await removeApp(dir);
    }
};
