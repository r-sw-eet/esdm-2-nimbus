// What an app carries beside its doors: the packages its import map names and the 0.4 runtime files it has, both
// only when the app uses them, so an app without 0.4 is the app it was.

import { assert, assertEquals } from '@std/assert';
import { familyApp } from './family.ts';
import { v04App } from './v04DoorsKit.ts';

const OPTIONAL = ['@std/yaml', 'hash-wasm', 'libphonenumber-js', 'postgres'];
const imports = (files: Map<string, string>): string[] =>
    Object.keys(JSON.parse(files.get('deno.json')!).imports).filter((name) => OPTIONAL.includes(name)).sort();

Deno.test('the import map names a package of 0.4 only in an app that imports it', async () => {
    // Since 0.5 every app has ops/audit.ts, which reads its waivers with @std/yaml.
    assertEquals(imports(await familyApp('library', 'nimbus-esdb')), ['@std/yaml']);
    assertEquals(imports(await familyApp('library', 'nimbus-postgres')), ['@std/yaml', 'postgres']);
    // Own sign-in on EventSourcingDB: the token config, Argon2id, the field checks and the sign-in store.
    assertEquals(imports(await v04App('v04-sign-in', 'nimbus-esdb')), [
        '@std/yaml',
        'hash-wasm',
        'libphonenumber-js',
        'postgres',
    ]);
    // Typed fields with custom fields: the token config, the phone check and the personal store with its secrets.
    assertEquals(imports(await v04App('v04-field-types', 'nimbus-esdb')), [
        '@std/yaml',
        'hash-wasm',
        'libphonenumber-js',
        'postgres',
    ]);
    assertEquals(imports(await v04App('v04-actors', 'nimbus-esdb')), ['@std/yaml']);
});

Deno.test('no runtime file names a package by its registry address', async () => {
    for (const files of [await v04App('v04-sign-in', 'nimbus-esdb'), await v04App('v04-field-types', 'nimbus-esdb')]) {
        for (const [path, text] of files) {
            if (!path.endsWith('.ts')) continue;
            assert(!/from '(npm|jsr):/.test(text), `${path} imports through the import map`);
            assert(!text.includes('no-import-prefix'), `${path} needs no lint exception`);
        }
    }
});

Deno.test('an app without 0.4 has none of the 0.4 runtime files', async () => {
    const files = await familyApp('library', 'nimbus-esdb');
    const added = ['caller', 'gate', 'token', 'argon', 'fields', 'signIn', 'signInStore', 'flags', 'files'];
    assertEquals(added.filter((name) => files.has(`src/shared/${name}.ts`)), []);
    const uploads = await v04App('v04-uploads', 'nimbus-esdb');
    assertEquals(['caller', 'files'].filter((name) => uploads.has(`src/shared/${name}.ts`)), ['caller', 'files']);
    assert(uploads.get('compose.yaml')!.includes('files-data:/app/files'));
});
