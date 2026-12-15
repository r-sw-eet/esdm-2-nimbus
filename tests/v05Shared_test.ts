import { assert, assertEquals } from '@std/assert';
import { askApp, familyApp, modelApp, ops } from './family.ts';
import { KEY_RING_MODEL } from './v05KeyRingKit.ts';
import { limitsApp } from './v05LimitsKit.ts';

// Shared parts of every 0.5 app: `ops migrate` without SECRETS_KEY, FRAME_ANCESTORS beside any 0.5 part, the folder
// the `ops` wrapper may read and write, and the limits of the 1003 catalog (R16-8, R16-18).

const keyRingPg = await modelApp(KEY_RING_MODEL, 'nimbus-postgres');
const keyRingEsdb = await modelApp(KEY_RING_MODEL, 'nimbus-esdb');

/** A PostgreSQL that does not answer: the verb gets as far as its first store call. */
const CLOSED_PG = 'postgres://owner:pw@127.0.0.1:1/app';

Deno.test('ops migrate of an app with an encrypt secret needs no SECRETS_KEY; the other verbs still do', async () => {
    const migrate = await ops(keyRingPg, ['migrate'], { POSTGRES_URL: CLOSED_PG });
    const text = JSON.stringify(migrate.answer);
    assert(!text.includes('SECRETS_KEY'), text);
    assertEquals((migrate.answer as { error: string }).error, 'STORE_UNAVAILABLE', text);
    const status = await ops(keyRingPg, ['verify'], { POSTGRES_URL: CLOSED_PG });
    assertEquals(status.code, 3);
    assertEquals((status.answer as { error: string }).error, 'MISCONFIGURED');
    assert(JSON.stringify(status.answer).includes('SECRETS_KEY'), JSON.stringify(status.answer));
});

Deno.test('ops migrate of an app without a 0.5 part and without a key need is generated as in 0.4', async () => {
    const plain = await familyApp('library', 'nimbus-postgres');
    assert(!plain.get('src/ops.ts')!.includes('connectSchema'));
});

Deno.test('FRAME_ANCESTORS is in .env.example and compose of an app with a 0.5 part but no limits', async () => {
    for (const files of [keyRingPg, keyRingEsdb]) {
        assert(!files.has('src/limits.ts'), 'the key ring app has no limits part');
        assert(/^FRAME_ANCESTORS=$/m.test(files.get('.env.example')!), files.get('.env.example'));
        const compose = files.get('compose.yaml')!;
        assertEquals(compose.match(/^ {6}FRAME_ANCESTORS: "\$\{FRAME_ANCESTORS:-\}"$/gm)?.length, 2, compose);
    }
    const limits = await limitsApp('nimbus-esdb');
    assertEquals(limits.get('.env.example')!.match(/^FRAME_ANCESTORS=/gm)?.length, 1);
    const plain = await familyApp('library', 'nimbus-esdb');
    assert(!plain.get('.env.example')!.includes('FRAME_ANCESTORS'));
});

Deno.test('the ops wrapper reads and writes OPS_FILES_DIR when a verb takes a file, and only then', async () => {
    const wrapper = (files: Map<string, string>) =>
        files.get('Dockerfile')!.split('\n').find((l) => l.includes('#!/bin/sh'))!;
    for (const files of [keyRingPg, keyRingEsdb]) {
        const line = wrapper(files);
        assert(line.includes('--allow-read=/app,/tmp/esdm-worker.alive,${OPS_FILES_DIR:-/app/ops-files} '), line);
        assert(line.includes('--allow-write=/tmp/esdm-worker.alive,${OPS_FILES_DIR:-/app/ops-files} '), line);
        assert(files.get('Dockerfile')!.includes('mkdir -p /app/ops-files && chown deno:deno /app/ops-files'));
        // The api and the worker keep the rights of the image.
        assert(!files.get('Dockerfile')!.split('\n').find((l) => l.startsWith('CMD'))!.includes('OPS_FILES_DIR'));
    }
    const limits = wrapper(await limitsApp('nimbus-esdb'));
    assert(!limits.includes('OPS_FILES_DIR'), limits);
});

Deno.test('forgotten-export and forgotten-import refuse a file outside OPS_FILES_DIR before any store', async () => {
    const outside = await Deno.makeTempDir({ prefix: 'esdm-ops-outside-' });
    const inside = await Deno.makeTempDir({ prefix: 'esdm-ops-files-' });
    try {
        const list = JSON.stringify({ forgotten: [{ subject: 'c-1', at: '2026-01-01T00:00:00Z' }] });
        await Deno.writeTextFile(`${outside}/list.json`, list);
        await Deno.writeTextFile(`${inside}/list.json`, list);
        const env = {
            POSTGRES_URL: CLOSED_PG,
            MONGO_URL: 'mongodb://127.0.0.1:1',
            SECRETS_KEY: '01'.repeat(32),
            OPS_FILES_DIR: inside,
        };
        for (const verb of ['forgotten-export', 'forgotten-import']) {
            for (const file of [`${outside}/list.json`, `${inside}/../${outside.split('/').pop()}/list.json`]) {
                const got = await ops(keyRingPg, [verb, file], env);
                assertEquals(got.code, 1, `${verb} ${file}: ${JSON.stringify(got.answer)}`);
                assertEquals((got.answer as { error: string }).error, 'BAD_FORGET_LIST');
                assert(JSON.stringify(got.answer).includes('not inside OPS_FILES_DIR'));
            }
            // Inside the folder the verb goes on to the store.
            const fine = await ops(keyRingPg, [verb, `${inside}/list.json`], env);
            assertEquals((fine.answer as { error: string }).error, 'STORE_UNAVAILABLE', JSON.stringify(fine.answer));
        }
    } finally {
        await Deno.remove(outside, { recursive: true });
        await Deno.remove(inside, { recursive: true });
    }
});

Deno.test('the dev catalog lists each door with its limit, key and "store": "per process", and "replay" on challenges', async () => {
    const files = await limitsApp('nimbus-esdb');
    assert(files.get('src/dev/http.ts')!.includes('c.json({ ...catalog, limits: limitsCatalog() })'));
    const doors = await askApp(
        files,
        `import { LIMITS } from './src/limits.ts';
import { installLimits, limitsCatalog } from './src/shared/rateLimit.ts';
installLimits(LIMITS);
return limitsCatalog();`,
    ) as { door: string; limit: Record<string, unknown> | null; challenge: Record<string, unknown> | null }[];
    const byDoor = new Map(doors.map((d) => [d.door, d]));
    // The settings file's 3/1m wins over the door's own limit, its key stays; `limit: off` switches a door off.
    assertEquals(byDoor.get('list-companies')?.limit, {
        count: 3,
        window: '1m',
        burst: 3,
        key: ['address'],
        store: 'per process',
    });
    assertEquals(byDoor.get('list-company')?.limit, null);
    assertEquals(byDoor.get('unsubscribe')?.challenge, { replay: 'per process' });
    assertEquals(byDoor.get('challenge')?.limit?.store, 'per process');
    for (const door of doors) {
        if (door.limit !== null) assertEquals(door.limit.store, 'per process', door.door);
        if (door.challenge !== null) assertEquals(door.challenge, { replay: 'per process' }, door.door);
    }
    const sorted = doors.map((d) => d.door);
    assertEquals(sorted, [...sorted].sort());
});
