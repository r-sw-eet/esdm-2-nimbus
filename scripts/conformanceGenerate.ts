// The runner drives the generator (`generator-options:`, `generate:`, `stub-file:`, `custom:`; runner keys of 0.6).

import { stringify as yamlOf } from '@std/yaml';
import { createHash } from 'node:crypto';
import type { Answer, Json } from './conformanceRules.ts';

/** How the run's first generation ran: the generator is called again exactly so. */
export interface GenSpec {
    repo: string;
    appDir: string;
    /** The app inside the output folder (`<out>/<slug>`), where the ledger and the runner's files are. */
    stack: string;
    target: string;
    model: string;
    out: string;
    wiring: string | null;
}

/** The options file of the app folder: `generator-options:` (and `flags: url` of 0.4) under `options:`. */
export const optionsFile = (scenario: Json): string | null => {
    const options: Json = { ...(scenario?.flags === 'url' ? { flags: 'url' } : {}) };
    Object.assign(options, scenario?.['generator-options'] ?? {});
    return Object.keys(options).length === 0 ? null : yamlOf({ options });
};

/** The generator's arguments for one generation. */
export const genArgs = (g: GenSpec, model = g.model, wiring = g.wiring): string[] => [
    'run',
    '--allow-read',
    '--allow-write',
    '--allow-env',
    '--allow-run',
    `${g.repo}/src/main.ts`,
    'generate',
    g.appDir,
    '--target',
    g.target,
    '--model',
    model,
    '--out',
    g.out,
    ...(wiring === null ? [] : ['--wiring', wiring]),
];

/** The arguments of `custom status | adopt` (R17-165) on the app folder, with the model of the last generation. */
export const customArgs = (g: GenSpec, value: Json, model: string): string[] => {
    const [verb, name] = Array.isArray(value) ? value.map(String) : [String(value)];
    if (verb !== 'status' && verb !== 'adopt') throw new Error(`custom: ${verb} is no verb (status, adopt)`);
    if (verb === 'adopt' && name === undefined) throw new Error('custom: adopt needs a stub name');
    return [
        'run',
        '--allow-read',
        '--allow-write',
        '--allow-env',
        '--allow-run',
        `${g.repo}/src/main.ts`,
        'custom',
        verb,
        g.appDir,
        ...(name === undefined ? [] : [name]),
        '--target',
        g.target,
        '--model',
        model,
        '--out',
        g.out,
    ];
};

/** Runner files in the output folder (`c4*.ts`, `compose.c4*.json`): a `fresh` generation keeps them. */
export const isRunnerFile = (name: string): boolean => /^c4[A-Za-z0-9]*\.(ts|conf|yaml)$|^compose\.c4/.test(name);

/** Empties the output folder for `fresh: true`, keeping the runner's own files at its root. */
export async function emptyOutput(dir: string): Promise<void> {
    for await (const entry of Deno.readDir(dir)) {
        if (entry.isFile && isRunnerFile(entry.name)) continue;
        await Deno.remove(`${dir}/${entry.name}`, { recursive: true });
    }
}

async function copyDir(from: string, to: string): Promise<void> {
    await Deno.mkdir(to, { recursive: true });
    for await (const entry of Deno.readDir(from)) {
        if (entry.isDirectory) await copyDir(`${from}/${entry.name}`, `${to}/${entry.name}`);
        else if (entry.isFile) await Deno.copyFile(`${from}/${entry.name}`, `${to}/${entry.name}`);
    }
}

/**
 * A fresh copy of a model folder, so a file the generator writes into it never lands in the checkout. The folder
 * around it comes along (a wiring or auth.yaml beside the model is found as before); answers the copied model.
 */
export async function copyModel(model: string, to: string): Promise<string> {
    const parts = model.replace(/\/+$/, '').split('/');
    const name = parts.pop()!;
    await Deno.remove(to, { recursive: true }).catch(() => {});
    await copyDir(parts.join('/'), to);
    return `${to}/${name}`;
}

/** The answer of a `generate:` step: `{exit, build}`; `output` names paths of the machine, so no record holds it. */
export const generateAnswer = (exit: number, output: string, build: 'ok' | 'failed' | 'skipped'): Answer => ({
    status: exit === 0 && build !== 'failed' ? 200 : 500,
    body: { exit, build },
    exit,
    output,
});

/** The stub's ledger entry (`.custom-stubs.json` at the output root). */
export async function ledgerEntry(stack: string, stub: string): Promise<Json> {
    const ledger = JSON.parse(await Deno.readTextFile(`${stack}/.custom-stubs.json`));
    const entry = ledger?.stubs?.[stub];
    if (entry === undefined) throw new Error(`stub-file: the ledger names no stub ${stub}`);
    return entry;
}

const MARKER = /esdm-stub: (\S+) ([0-9a-f]{16})/;

/** The id of a body's marker line for the stub (the first line that holds it), or null. */
export const markerId = (text: string, stub: string): string | null => {
    for (const line of text.split('\n')) {
        const m = MARKER.exec(line);
        if (m !== null && m[1] === stub) return m[2];
    }
    return null;
};

/** `$marker` in a body text: the marker line of the stub's current signature. */
export const withMarker = (text: string, stub: string, signature: string): string =>
    text.replaceAll('$marker', `esdm-stub: ${stub} ${signature}`);

/**
 * `stub-file: { stub, write | delete }`: acts on the body file through the ledger, then answers
 * `{exists, sha256, marker, ledger, fresh}`.
 */
export async function stubFile(
    stack: string,
    spec: Json,
    language: string,
    resolve: (text: string) => string,
): Promise<Answer> {
    const stub = String(spec?.stub);
    const entry = await ledgerEntry(stack, stub);
    const file = `${stack}/${entry.body}`;
    if (spec.write !== undefined) {
        const text = spec.write?.[language];
        if (typeof text !== 'string') throw new Error(`stub-file: write has no ${language} text`);
        await Deno.writeTextFile(file, withMarker(resolve(text), stub, String(entry.signature)));
    } else if (spec.delete === true) await Deno.remove(file).catch(() => {});
    let bytes: Uint8Array | null = null;
    try {
        bytes = await Deno.readFile(file);
    } catch { /* missing */ }
    const sha256 = bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
    const body = {
        exists: bytes !== null,
        sha256,
        marker: bytes === null ? null : markerId(new TextDecoder().decode(bytes), stub),
        ledger: entry.sha256 ?? null,
        fresh: sha256 !== null && sha256 === entry.sha256,
    };
    return { status: 200, body, raw: JSON.stringify(body) };
}
