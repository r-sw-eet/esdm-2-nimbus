// The generator fixes of 0.6.1 that need no store: the app type-checks, and the gates name what they let through before.

import { assert, assertEquals } from '@std/assert';
import { BOTH } from './live.ts';
import { writeApp } from './liveStores.ts';
import { removeApp } from './removeApp.ts';
import { clubApp, clubFindings } from './v061Kit.ts';

for (const target of BOTH) {
    Deno.test(`${target}: the club type-checks: a row rule with and, a call named send, a mapped field with a default`, async () => {
        const files = await clubApp(target);
        const dir = await writeApp(files, '');
        try {
            const out = await new Deno.Command('deno', { args: ['check', 'src/main.ts'], cwd: dir }).output();
            assert(out.success, new TextDecoder().decode(out.stderr).slice(-3000));
        } finally {
            await removeApp(dir);
        }
        const calls = files.get('src/external/calls.ts')!;
        assert(calls.includes('export const postSend = async'), calls);
        assert(files.get('src/process/engine.ts')!.includes('new Date(clockNow())'));
        const openapi = JSON.parse(files.get('openapi.json')!);
        const row = JSON.stringify(openapi.components.schemas).match(/"lat":\{"type":\[[^\]]*\]/g);
        assert(row !== null && row[0].includes('"null"'), 'an open point is nullable in the API document');
    });
}

Deno.test('the file reads have an index: a personal column on its data subject', async () => {
    const files = await clubApp('nimbus-postgres');
    const reader = files.get('src/files.ts')!;
    assert(reader.includes('"columns":[["photo","id"]]'), reader);
    assertEquals(reader.match(/fields: (.*),/)?.[1], '[]');
});

const SILENT = /never applies|never changes|share one id/;

Deno.test('the club itself has no error and none of the new warnings', async () => {
    const found = await clubFindings();
    assertEquals(found.errors, []);
    assertEquals(found.warnings.filter((w) => SILENT.test(w)), []);
});

Deno.test('a default that the state hides is a warning; a command field of the name ends it', async () => {
    const hide = (docs: Record<string, { data: { properties: Record<string, unknown> } }>) => {
        docs['event locker-checked'].data.properties['big'] = {
            type: 'boolean',
            default: true,
            'x-data-class': 'none',
        };
    };
    const warned = (await clubFindings(hide)).warnings.filter((w) => SILENT.test(w));
    assertEquals(warned, [
        'core: command "check-locker": "locker-checked" takes "big" from the state, so its default true never applies; ' +
        'give the command a field of this name',
    ]);
    const given = await clubFindings((docs) => {
        hide(docs);
        docs['command check-locker'].data.properties['big'] = { type: 'boolean' };
    });
    assertEquals(given.warnings.filter((w) => SILENT.test(w)), []);
});

Deno.test('an event of another aggregate with the same key name is a warning', async () => {
    const found = await clubFindings((docs) =>
        docs['read-model people'].projections.push({
            boundedContext: 'desk',
            aggregate: 'locker',
            event: 'locker-checked',
            rule: 'Mark the person.',
        })
    );
    assertEquals(found.warnings.filter((w) => SILENT.test(w)).length, 1);
    assert(found.warnings.some((w) => w.includes('"locker-checked" writes the row whose "id" is the id of its own')));
});

Deno.test('a column that no event feeds, such as a count in prose, is a warning', async () => {
    const found = await clubFindings((docs) => {
        docs['read-model people'].schema.properties.visits = { type: 'integer' };
        docs['read-model people'].projections[1].rule = 'Increment visits.';
    });
    assertEquals(found.warnings.filter((w) => SILENT.test(w)).length, 1);
    assert(found.warnings.some((w) => w.includes('no projected event has a field "visits"')));
});

Deno.test('an upload annotation on list items or a nested property is 0012-E1', async () => {
    const mark = { metadata: { annotations: { 'esdm-extensions.io/upload': 'image' } } };
    const found = await clubFindings((docs) => {
        const properties = docs['command check-locker'].data.properties;
        properties.photos = { type: 'array', items: { type: 'string', ...mark } };
        properties.lid = { type: 'object', properties: { photo: { type: 'string', ...mark } } };
    });
    assertEquals(found.errors.filter((e) => e.startsWith('0012-E1')), [
        '0012-E1: command "check-locker": an item of "photos" has an upload annotation, which belongs on a data property itself',
        '0012-E1: command "check-locker": "photo" of "lid" has an upload annotation, which belongs on a data property itself',
    ]);
});

Deno.test('a pattern the typed check runs is no warning; a plain one stays one', async () => {
    const found = await clubFindings((docs) => {
        const properties = docs['command check-locker'].data.properties;
        properties.code = { type: 'string', 'x-field-type': 'text', pattern: '^[a-z]+$' };
        properties.plain = { type: 'string', pattern: '^[a-z]+$' };
    });
    assertEquals(found.warnings.filter((w) => w.includes('"pattern"')), [
        'core: command "check-locker": "plain" has "pattern", which is not checked',
    ]);
});

Deno.test('a state field named status beside a state machine is an error', async () => {
    const machine = (docs: Record<string, unknown>) => {
        docs['machine'] = {
            apiVersion: 'schema.esdm.io/state-machine/v1',
            kind: 'state-machine',
            name: 'locker-lifecycle',
            scope: { domain: 'club', boundedContext: 'desk', aggregate: 'locker' },
            initial: 'given',
            states: [{ name: 'given' }, { name: 'checked' }],
            transitions: [{ on: 'locker-given', to: 'given' }, { on: 'locker-checked', to: 'checked' }],
            admits: [{ command: 'check-locker', from: ['given'] }],
        };
    };
    const taken = (errors: string[]) => errors.filter((e) => e.includes('a field "status"')).length;
    assertEquals(taken((await clubFindings(machine)).errors), 0);
    const found = await clubFindings((docs) => {
        machine(docs);
        docs['aggregate locker'].state.properties.status = { type: 'string' };
    });
    assertEquals(taken(found.errors), 1, found.errors.join('\n'));
});
