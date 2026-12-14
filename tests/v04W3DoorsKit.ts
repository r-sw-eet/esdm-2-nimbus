// The apps, bodies and helpers of the wave 3 door tests: uploads (0012), flags (0002), the client contract (1004).

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel, type ModelOptions } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { type Edit, exampleDir, type TargetName } from './family.ts';
import { type Answer, call } from './v04DoorsKit.ts';

/** Like `v04App`, with the generator options of the example's esdmgen.yaml (the flag source of 0002). */
export const optionsApp = async (
    example: string,
    target: TargetName,
    options: ModelOptions,
    edits: Edit[] = [],
): Promise<Map<string, string>> => {
    const dir = await exampleDir(example, edits);
    try {
        const model = createModel(await loadDirectory(`${dir}/model`), options);
        model.wiring = await loadWiring(`${dir}/model`, null);
        model.auth = await loadAuth(`${dir}/model`, null);
        const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
        return adapter.generate(model, { appName: example }).files();
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** The uploads example with a create command, so a first upload is stored and a second one is refused. */
export const CREATING: Edit[] = [{
    file: 'model/portal.esdm.yaml',
    from: 'esdm-extensions.io/lifecycle: mutate',
    to: 'esdm-extensions.io/lifecycle: create',
}];

const ACCESS_DOCS = `
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: company-admin
scope:
  domain: portal
  boundedContext: listing
type: human
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: companies
scope:
  domain: portal
  boundedContext: listing
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    logo:
      type: string
      metadata: { annotations: { esdm-extensions.io/file: "true" } }
  required: [id, logo]
projections:
  - boundedContext: listing
    aggregate: company
    event: logo-set
    rule: Insert a row with every field of the event.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: my-company
scope:
  domain: portal
  boundedContext: listing
readModel: companies
metadata:
  annotations:
    esdm-extensions.io/actors: company-admin
    esdm-extensions.io/rows: row.id = caller.tenant
result:
  type: array
  items:
    type: object
`;

/** The uploads example behind a token: each company admin sees the logo of the own company only. */
export const GATED: Edit[] = [
    ...CREATING,
    {
        file: 'model/portal.esdm.yaml',
        from: '    esdm-extensions.io/upload-store: local',
        to: '    esdm-extensions.io/upload-store: local\n    esdm-extensions.io/actors: company-admin',
    },
    { file: 'model/portal.esdm.yaml', from: 'publishes: [logo-set]', to: 'publishes: [logo-set]' + ACCESS_DOCS },
    {
        file: 'auth.yaml',
        from: null,
        to: 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  audience: directory-test\n  claims:\n    subject: sub\n    tenant: tenant\n' +
            '    actors: roles\n',
    },
];

/** A file of `size` bytes that starts with the signature of a PNG. */
export const png = (size = 64): Uint8Array<ArrayBuffer> => {
    const bytes = new Uint8Array(size);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return bytes;
};

/** A Windows program: MZ, then bytes no text has. */
export const exe = (): Uint8Array<ArrayBuffer> => {
    const bytes = new Uint8Array(256);
    bytes.set([0x4d, 0x5a, 0x90, 0x00, 0x03]);
    return bytes;
};

/** A multipart POST: strings are the JSON text of a field, bytes a file part with a file name. */
export const postParts = (
    url: string,
    parts: Record<string, unknown>,
    headers: Record<string, string> = {},
): Promise<Answer> => {
    const form = new FormData();
    for (const [name, value] of Object.entries(parts)) {
        if (value instanceof Uint8Array) form.append(name, new Blob([value as Uint8Array<ArrayBuffer>]), `${name}.png`);
        else form.append(name, JSON.stringify(value));
    }
    return call(url, { method: 'POST', body: form, headers });
};

/** Every stored file of the app's local store (the bytes, not the records beside them). */
export const storedFiles = async (appDir: string): Promise<string[]> => {
    const out: string[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
        const entries: Deno.DirEntry[] = [];
        try {
            for await (const entry of Deno.readDir(dir)) entries.push(entry);
        } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        for (const entry of entries) {
            if (entry.name === '.meta') continue;
            if (entry.isDirectory) await walk(`${dir}/${entry.name}`, `${rel}${entry.name}/`);
            else out.push(rel + entry.name);
        }
    };
    await walk(`${appDir}/files`, '');
    return out.sort();
};

/** Waits until `check` holds, at most `ms`. */
export const eventually = async (check: () => Promise<boolean>, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    for (;;) {
        if (await check()) return true;
        if (Date.now() > deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};
