// `esdm-2-nimbus custom`: the verbs of the custom code stubs (1005, R17-165). They read the app's options file like
// `generate`, `--model` and `--out` included, and act on the bodies through the ledger; the app itself has no verb.

import { parseArgs } from '@std/cli';
import { AdapterRegistry } from '../adapter/registry.ts';
import { freshBody, signatureId, stubsOf } from '../adapter/nimbus/v06/customStubs.ts';
import { loadDirectory } from '../model/documentLoader.ts';
import { createModel } from '../model/modelFactory.ts';
import { readConfig } from './config.ts';
import { bodyState, LEDGER_PATH, ledgerText, readBody, readLedger, sha256 } from './stubLedger.ts';

export const CUSTOM_USAGE = `Usage:
  deno run -A src/main.ts custom status <app-dir> [<name>] [--target <name>] [--model <dir>] [--out <dir>]
  deno run -A src/main.ts custom adopt <app-dir> <name> [--target <name>] [--model <dir>] [--out <dir>]

status prints one JSON line with the state of every stub (fresh, owned, drifted, missing), or of the one named;
adopt overwrites the body of the named stub with the fresh one for the current model.
`;

const resolve = (appDir: string, path: string): string => (path.startsWith('/') ? path : `${appDir}/${path}`);

/** Runs `custom <verb> ...`; answers the exit code. */
export const runCustom = async (args: string[]): Promise<number> => {
    const flags = parseArgs(args, { string: ['target', 'model', 'out'], alias: { t: 'target', m: 'model', o: 'out' } });
    const [verb, dir, name] = flags._.map(String);
    if ((verb !== 'status' && verb !== 'adopt') || dir === undefined || (verb === 'adopt' && name === undefined)) {
        console.error(CUSTOM_USAGE);
        return 64;
    }
    const appDir = dir.replace(/\/+$/, '');
    const { config } = await readConfig(`${appDir}/esdmgen.yaml`);
    const target = String(flags.target ?? config['target'] ?? '');
    let root: string;
    let model;
    try {
        const slug = AdapterRegistry.withDefaults().get(target).slug();
        root = resolve(appDir, String(flags.out ?? config['out'] ?? 'generated')).replace(/\/+$/, '') + '/' + slug;
        const modelDir = resolve(appDir, String(flags.model ?? config['model'] ?? 'model'));
        model = createModel(await loadDirectory(modelDir), (config['options'] ?? {}) as Record<string, unknown>);
    } catch (e) {
        console.error(`[ERROR] ${(e as Error).message}`);
        return 1;
    }
    const stubs = stubsOf(model).filter((stub) => name === undefined || stub.name === name);
    if (stubs.length === 0 && name !== undefined) {
        console.error(`[ERROR] the model has no custom stub ${name}`);
        return 1;
    }
    const ledger = await readLedger(root);
    if (verb === 'adopt') {
        const [stub] = stubs;
        const fresh = freshBody(stub);
        await Deno.mkdir(`${root}/${stub.body.slice(0, stub.body.lastIndexOf('/'))}`, { recursive: true });
        await Deno.writeTextFile(`${root}/${stub.body}`, fresh);
        const entries = { ...(ledger?.stubs ?? {}) };
        entries[stub.name] = { seat: stub.seat, body: stub.body, sha256: sha256(fresh), signature: signatureId(stub) };
        await Deno.writeTextFile(`${root}/${LEDGER_PATH}`, ledgerText({ version: 1, stubs: entries }));
        console.log(JSON.stringify({ adopted: stub.name }));
        return 0;
    }
    const entries = [];
    for (const stub of stubs) {
        const signature = signatureId(stub);
        const { state, written } = bodyState(ledger, { name: stub.name, signature }, await readBody(root, stub.body));
        entries.push({ name: stub.name, seat: stub.seat, state, signature, written, body: stub.body });
    }
    console.log(JSON.stringify(name === undefined ? { stubs: entries } : entries[0]));
    return 0;
};
