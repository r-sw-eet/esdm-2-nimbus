// The export door and its background jobs in a running app on real stores (R17-112, R17-113, R17-117).

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, BOTH, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { K1, K1_ID } from './v05KeyRingKit.ts';
import { generateApp } from './v06Kit.ts';

const FIXTURE = new URL('./v06/lint/0008-W4/', import.meta.url).pathname;
const BASE = (await Deno.readTextFile(FIXTURE + 'model/shelf.esdm.yaml')).replace(
    'export: csv\n',
    'export: csv, json\n',
);
const AUTH = await Deno.readTextFile(FIXTURE + 'wiring/auth.yaml');
const PHONE = '    phone: { type: string, x-data-class: personal }\n';

/** No personal value and no key ring: the jobs are the only reason for PostgreSQL on EventSourcingDB. */
const PLAIN = BASE.replaceAll(PHONE, PHONE.replace('personal', 'none'));
/** A personal phone and an `encrypt` secret: the app has the key ring, so the files are sealed. */
const SEALED = BASE.replaceAll(PHONE, PHONE + '    note: { type: string, x-data-class: secret, x-secret: encrypt }\n');

const key = await signer('EdDSA');
const token = (sub: string) => key.sign(claims({ sub, tenant: 't-1', roles: ['clerk'], aud: 'shelf-test' }));
const ann = await token('u-ann');
const bob = await token('u-bob');

const generated = async (model: string, target: TargetName): Promise<Map<string, string>> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-exports-' });
    try {
        await Deno.mkdir(`${dir}/model`);
        await Deno.mkdir(`${dir}/wiring`);
        await Deno.writeTextFile(`${dir}/model/shelf.esdm.yaml`, model);
        await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, AUTH);
        const out = await generateApp(dir, target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres');
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const dropPg = async (url: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(Deno.env.get('ESDM_IT_POSTGRES_URL')!, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

/** One app per target; on EventSourcingDB with a PostgreSQL of its own for the jobs unless `pg` is false. */
const exportLive = (
    name: string,
    model: string,
    test: (app: App) => Promise<void>,
    { targets = BOTH, pg = true }: { targets?: TargetName[]; pg?: boolean } = {},
): void => {
    for (const target of targets) {
        Deno.test(`${target}: ${name}`, async () => {
            const files = await generated(model, target);
            const own = target === 'nimbus-esdb' && pg ? await freshDatabase() : null;
            try {
                await withApp(target, {
                    files: replaceWith(files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        SECRETS_KEY: K1,
                        SECRETS_KEYS_OLD: '',
                        ...(own === null ? {} : { PG_URL: own }),
                    },
                }, test);
            } finally {
                if (own !== null) await dropPg(own);
            }
        });
    }
};

const idOf = (n: number): string => 'i-' + String(n).padStart(5, '0');

/** Rows straight into the read model, as the projection writes them. */
const seed = async (app: App, numbers: number[]): Promise<void> => {
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(app.env.MONGO_URL);
    try {
        await client.db(app.env.MONGO_DB).collection('rm_items').insertMany(
            numbers.map((n) => ({ id: idOf(n), name: `Item ${n}`, phone: null })),
        );
    } finally {
        await client.close();
    }
};

const jobsSql = async (app: App) => {
    const { default: postgres } = await import('postgres');
    return postgres(app.env.PG_URL ?? app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });
};

const get = (url: string, path: string, as: string, headers: Record<string, string> = {}): Promise<Answer> =>
    call(url + path, { headers: { ...bearer(as), ...headers } });

const until = async <T>(ask: () => Promise<T | null>, what: string, ms = 60_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
        const got = await ask();
        if (got !== null) return got;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
};

const statusOf = async (url: string, job: string): Promise<string> =>
    (await get(url, `/exports/${job}`, ann)).body?.status;

// blueprint-test: R17-113.pg-needed
exportLive('an EventSourcingDB app with an export and no PG_URL exits 78 at boot', PLAIN, async (app) => {
    const started = app.start('api', { PG_URL: '' });
    const code = await Promise.race([
        started.exit,
        new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 60_000)),
    ]);
    await started.stop();
    assertEquals(code, 78, started.output());
    assertStringIncludes(started.output(), 'PG_URL');
}, { targets: ['nimbus-esdb'], pg: false });

// blueprint-test: R17-117.keyset-and-snapshot
exportLive('the export reads every row once in key order while rows arrive, without a snapshot', PLAIN, async (app) => {
    const rows = Array.from({ length: 2500 }, (_, i) => 2 * (i + 1));
    const api = await serve(app, {}, 'all');
    await seed(app, rows);
    try {
        const response = await fetch(`${api.url}/desk/list-items/export?format=json`, { headers: bearer(ann) });
        assertEquals(response.status, 200);
        assertEquals(response.headers.get('X-Export-Total'), '2500');
        const reader = response.body!.getReader();
        const parts: Uint8Array[] = [];
        const first = await reader.read();
        parts.push(first.value!);
        // A row behind the read position and one ahead of it arrive while the file streams.
        await seed(app, [1, 9001]);
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            parts.push(next.value);
        }
        const file = JSON.parse(new TextDecoder().decode(new Uint8Array(parts.flatMap((p) => [...p]))));
        assertEquals(file.total, 2500);
        assertEquals(file.snapshot, false);
        assertEquals(file.complete, true);
        const ids: string[] = file.items.map((item: { id: string }) => item.id);
        assertEquals(ids.filter((id) => id !== idOf(9001)), rows.map(idOf));
        assert(!ids.includes(idOf(1)), 'a row behind the keyset position appeared');
    } finally {
        await api.stop();
    }
});

// blueprint-test: R17-112.lease-and-limits
exportLive(
    'a killed worker loses its lease, the job runs again and ends; a fourth open job is busy',
    PLAIN,
    async (app) => {
        // The api is ready once a worker has set up the read models; no worker runs while the jobs queue.
        const setup = app.start('worker');
        const api = await serve(app, {}, 'api');
        await setup.stop();
        await seed(app, Array.from({ length: 20_000 }, (_, i) => i + 1));
        const sql = await jobsSql(app);
        try {
            const jobs: string[] = [];
            for (let i = 0; i < 3; i++) {
                const made = await get(api.url, '/desk/list-items/export?format=csv', ann, { Prefer: 'respond-async' });
                assertEquals(made.status, 202, made.text);
                assertEquals(made.headers.get('Location'), `/exports/${made.body.job}`);
                jobs.push(made.body.job);
            }
            const busy = await get(api.url, '/desk/list-items/export?format=csv', ann, { Prefer: 'respond-async' });
            assertEquals(busy.status, 429, busy.text);
            assertEquals(busy.body.details.errorCode, 'EXPORT_JOBS_BUSY');
            assert(Number(busy.headers.get('Retry-After')) > 0);
            assertEquals(
                (await get(api.url, '/desk/list-items/export?format=csv', bob, { Prefer: 'respond-async' })).status,
                202,
            );

            const first = app.start('worker');
            const running = await until(async () => {
                const [row] = await sql`SELECT id FROM export_jobs WHERE status = 'running'`;
                return row?.id ?? null;
            }, 'a running job');
            await first.stop();
            // The lease of the killed worker runs out (EXPORT_JOB_LEASE_MS), shortened here instead of waited for.
            await sql`UPDATE export_jobs SET lease_until = now() - interval '1 second' WHERE id = ${running}`;
            const second = app.start('worker');
            try {
                await until(
                    async () => (await statusOf(api.url, running)) === 'ready' ? true : null,
                    'the job taken again',
                    120_000,
                );
                const [row] = await sql`SELECT attempts FROM export_jobs WHERE id = ${running}`;
                assertEquals(row.attempts, 2);
                const file = await get(api.url, `/exports/${running}/file`, ann);
                assertEquals(file.status, 200);
                assertEquals(file.text.split('\r\n').filter((line) => line !== '').length, 20_001);
                for (const job of jobs) {
                    await until(async () => (await statusOf(api.url, job)) === 'ready' ? true : null, job, 120_000);
                }
            } finally {
                await second.stop();
            }
        } finally {
            await sql.end();
            await api.stop();
        }
    },
);

// blueprint-test: R17-113.sealed-at-rest
exportLive(
    'a stored file holds no joined personal value; a file of a key gone from the ring answers 410',
    SEALED,
    async (app) => {
        const api = await serve(app, {}, 'all');
        const sql = await jobsSql(app);
        try {
            for (const id of ['a-1', 'a-2']) {
                const added = await call(`${api.url}/desk/add-item`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', ...bearer(ann) },
                    body: JSON.stringify({ id, name: `Name ${id}`, phone: '+49 5550 777', note: 'n' }),
                });
                assertEquals(added.status, 200, added.text);
            }
            await until(async () => {
                const page = await get(api.url, '/desk/list-items', ann);
                return page.body?.total === 2 ? true : null;
            }, 'the projection');
            const made = await get(api.url, '/desk/list-items/export?format=csv', ann, { Prefer: 'respond-async' });
            assertEquals(made.status, 202, made.text);
            const job: string = made.body.job;
            await until(async () => (await statusOf(api.url, job)) === 'ready' ? true : null, 'the job');
            const plain = await get(api.url, `/exports/${job}/file`, ann);
            assertEquals(plain.status, 200);
            assertStringIncludes(plain.text, '+49 5550 777');
            const stored = new TextDecoder('latin1').decode(await Deno.readFile(`${app.dir}/files/exports/${job}`));
            assert(!stored.includes('5550 777') && !stored.includes('Name a-1'), 'the stored file is not sealed');
            const [row] = await sql`SELECT key_id FROM export_jobs WHERE id = ${job}`;
            assertEquals(row.key_id, K1_ID);
            // A key id the ring does not hold, as after a rekey that dropped the old key.
            await sql`UPDATE export_jobs SET key_id = 'ffffffffffffffff' WHERE id = ${job}`;
            const gone = await get(api.url, `/exports/${job}/file`, ann);
            assertEquals(gone.status, 410, gone.text);
            assertEquals(gone.body.details.errorCode, 'EXPORT_EXPIRED');
        } finally {
            await sql.end();
            await api.stop();
        }
    },
);
