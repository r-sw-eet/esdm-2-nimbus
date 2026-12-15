// What the tests of 0.6 share: the 0.6 examples of the family and a generation through the CLI into a temporary
// folder.

import { runGenerate } from '../src/cli/generate.ts';

/** The examples of blueprint 0.6, by name. */
export const EXAMPLES_06 = [
    '0008-export-import',
    '0011-host-platforms',
    '0013-recurring-jobs',
    '0014-mail-content',
    '0015-outbound-webhooks',
    '0016-live-app-events',
    '0018-model-versioning',
    '0019-personal-data-export',
    '0020-notifications',
    '1005-custom-code',
    '1006-runtime-telemetry',
    '1007-agent-mcp-server',
];

/** The conformance scenarios of blueprint 0.6, by name. */
export const SCENARIOS_06 = [
    'bulk-import',
    'custom-code',
    'export',
    'host-platforms',
    'live-events',
    'mail-content',
    'mcp-server',
    'model-versioning',
    'notifications',
    'outbound-webhooks',
    'personal-data-export',
    'recurring-jobs',
    'telemetry',
];

/** The folder of an example of 0.6 in the copies of the family examples. */
export const exampleSource = (name: string): string => new URL(`./family/examples/${name}`, import.meta.url).pathname;

/** The generator options an example needs: 1006 and 1007 are generator options (R17-78, R17-172). */
export const OPTIONS_OF: Record<string, string> = {
    '1006-runtime-telemetry': 'options: { telemetry: signals }\n',
    '1007-agent-mcp-server': 'options: { mcp: true }\n',
};

const copyTree = async (from: string, to: string): Promise<void> => {
    await Deno.mkdir(to, { recursive: true });
    for await (const entry of Deno.readDir(from)) {
        if (entry.isDirectory) await copyTree(`${from}/${entry.name}`, `${to}/${entry.name}`);
        else await Deno.copyFile(`${from}/${entry.name}`, `${to}/${entry.name}`);
    }
};

/** The result of one generation: the exit code, what it printed, and the files it wrote (empty when it failed). */
export interface Generated {
    code: number;
    log: string[];
    files: Map<string, string>;
}

const readTree = async (dir: string, prefix = ''): Promise<Map<string, string>> => {
    const files = new Map<string, string>();
    for await (const entry of Deno.readDir(dir + '/' + prefix)) {
        const path = prefix + entry.name;
        if (entry.isDirectory) { for (const [p, t] of await readTree(dir, path + '/')) files.set(p, t); }
        else files.set(path, await Deno.readTextFile(`${dir}/${path}`));
    }
    return files;
};

/**
 * Generates an app folder (with `model/` and an optional `esdmgen.yaml`) through the CLI into a temporary folder.
 * `generate` is the CLI of this tree or of a reference release; `model` picks another model folder of the app.
 */
export const generateApp = async (
    appDir: string,
    target: string,
    { generate = runGenerate, skipLint = true, model = null, extra = [] }: {
        generate?: (args: string[]) => Promise<number>;
        skipLint?: boolean;
        model?: string | null;
        extra?: string[];
    } = {},
): Promise<Generated> => {
    const out = await Deno.makeTempDir({ prefix: 'esdm-v06-' });
    const log: string[] = [];
    const [stdout, stderr] = [console.log, console.error];
    console.log = (...args: unknown[]) => void log.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => void log.push(args.map(String).join(' '));
    let code: number;
    try {
        code = await generate([
            appDir,
            '-o',
            out,
            '--target',
            target,
            ...(skipLint ? ['--skip-lint'] : []),
            ...(model === null ? [] : ['--model', model]),
            ...extra,
        ]);
    } finally {
        [console.log, console.error] = [stdout, stderr];
    }
    const [slug] = [...Deno.readDirSync(out)].map((entry) => entry.name);
    const files = slug === undefined ? new Map<string, string>() : await readTree(`${out}/${slug}`);
    await Deno.remove(out, { recursive: true });
    return { code, log, files };
};

/** A copy of an example as an app folder with its `esdmgen.yaml`; the caller removes it. */
export const exampleApp = async (name: string): Promise<string> => {
    const source = exampleSource(name);
    const dir = await Deno.makeTempDir({ prefix: `esdm-v06-${name}-` });
    for await (const entry of Deno.readDir(source)) {
        if (entry.isDirectory) await copyTree(`${source}/${entry.name}`, `${dir}/${entry.name}`);
        else await Deno.copyFile(`${source}/${entry.name}`, `${dir}/${entry.name}`);
    }
    await Deno.writeTextFile(`${dir}/esdmgen.yaml`, OPTIONS_OF[name] ?? '');
    return dir;
};

/** The lines a generation printed that are findings of the generator's own gate, sorted. */
export const findingsOf = (log: string[]): string[] =>
    log.flatMap((entry) => entry.split('\n')).filter((line) => /^\s+(error|warning) /.test(line)).map((l) => l.trim())
        .sort();
