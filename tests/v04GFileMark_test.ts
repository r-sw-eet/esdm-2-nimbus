// R15-65: a read model column that holds file ids is marked `esdm-extensions.io/file: "true"`; the file read check
// of R15-50 asks exactly the marked columns, and a column fed from an upload field without the mark is refused.

import { assertEquals } from '@std/assert';
import { uploadFindings } from '../src/lint/uploadRules.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { type Edit, exampleDir } from './family.ts';
import { v04App } from './v04DoorsKit.ts';
import { GATED } from './v04W3DoorsKit.ts';

const MARKED = '    logo:\n      type: string\n      metadata: { annotations: { esdm-extensions.io/file: "true" } }\n';
const readers = (files: Map<string, string>) =>
    [...(files.get('src/files.ts') ?? '').matchAll(/fields: (\[.*\])/g)].map((m) => JSON.parse(m[1]));

// blueprint-test: R15-65.file-column-mark
Deno.test('R15-65.file-column-mark: the file check reads the marked columns, by mark and not by name', async () => {
    assertEquals(readers(await v04App('v04-uploads', 'nimbus-postgres', GATED)), [['logo']]);
    const renamed = await v04App('v04-uploads', 'nimbus-postgres', [...GATED, {
        file: 'model/portal.esdm.yaml',
        from: MARKED + '  required: [id, logo]',
        to: MARKED.replace('logo', 'picture') + '  required: [id, picture]',
    }]);
    assertEquals(readers(renamed), [['picture']]);
});

// blueprint-test: R15-65.file-column-mark
Deno.test('R15-65.file-column-mark: a column fed from an upload field without the mark is refused (0012-E7)', async () => {
    const errors = async (edits: Edit[]) => {
        const dir = await exampleDir('v04-uploads', edits);
        try {
            return uploadFindings(createModel(await loadDirectory(`${dir}/model`))).errors;
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    };
    assertEquals(await errors(GATED), []);
    const unmarked = await errors([...GATED, {
        file: 'model/portal.esdm.yaml',
        from: MARKED,
        to: '    logo: { type: string }\n',
    }]);
    assertEquals(unmarked.map((e) => e.split(':')[0]), ['0012-E7'], unmarked.join('\n'));
});
