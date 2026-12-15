// The import door in a running app on real stores (R17-133, R17-134): a store that stops in the middle of a file,
// and the one write of mode `all` that loses its precondition every time.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, BOTH, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { generateApp } from './v06Kit.ts';

const FIXTURE = new URL('./v06/lint/1004-W1/', import.meta.url).pathname;
const AUTH = await Deno.readTextFile(FIXTURE + 'wiring/auth.yaml');
const RENAME = `---
apiVersion: schema.esdm.io/core/v1
kind: event
name: renamed
scope:
  domain: stock
  boundedContext: store
  aggregate: item
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    name: { type: string, x-data-class: none }
  required: [id, name]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: rename-item
scope:
  domain: stock
  boundedContext: store
  aggregate: item
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: clerk
    esdm-extensions.io/import: each, all
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    name: { type: string, x-data-class: none }
  required: [id, name]
publishes: [renamed]
`;
const MODEL = (await Deno.readTextFile(FIXTURE + 'model/stock.esdm.yaml')).replace(
    '    esdm-extensions.io/import: each, all\n',
    '    esdm-extensions.io/import: each, all\n    esdm-extensions.io/import-key: code\n',
) + RENAME;

const boundary = (name: string, field: string) =>
    `---
apiVersion: schema.esdm.io/core/v1
kind: dynamic-consistency-boundary
name: ${name}
metadata:
  annotations:
    esdm-extensions.io/lang: feel
scope:
  domain: stock
  boundedContext: store
identifiedBy:
  - name: ${field}
    source: command-payload
    field: ${field}
consults:
  - boundedContext: store
    aggregate: item
    event: added
    criteria: event.${field} = ${field}
invariants:
  - name: one-item
    rule: count(events) <= 1
`;
// No import key, so two rows with one code reach the boundary instead of the key check; one code and one e-mail each.
const BOUNDED = (await Deno.readTextFile(FIXTURE + 'model/stock.esdm.yaml'))
    .replaceAll(
        '    name: { type: string, x-data-class: none }\n',
        '    name: { type: string, x-data-class: none }\n    email: { type: string, x-data-class: personal }\n',
    )
    .replace(
        /(    name: \{ type: string, x-data-class: none, metadata: [^\n]*\n)/,
        '$1    email: { type: string, x-data-class: personal }\n',
    ) + boundary('one-item-per-code', 'code') + boundary('one-item-per-email', 'email');
const SECRETS_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

const key = await signer('EdDSA');
const ann = await key.sign(claims({ sub: 'u-ann', tenant: 't-1', roles: ['clerk'], aud: 'stock-test' }));

const generated = async (target: TargetName, model: string): Promise<Map<string, string>> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-import-' });
    try {
        await Deno.mkdir(`${dir}/model`);
        await Deno.mkdir(`${dir}/wiring`);
        await Deno.writeTextFile(`${dir}/model/stock.esdm.yaml`, model);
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

/** One app per target; on EventSourcingDB with a PostgreSQL of its own for `import_rows`. */
const importLive = (
    name: string,
    test: (app: App) => Promise<void>,
    targets: TargetName[] = BOTH,
    model = MODEL,
): void => {
    for (const target of targets) {
        Deno.test(`${target}: ${name}`, async () => {
            const files = await generated(target, model);
            const own = target === 'nimbus-esdb' ? await freshDatabase() : null;
            try {
                await withApp(target, {
                    files: replaceWith(files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        ...(own === null ? {} : { PG_URL: own }),
                    },
                }, test);
            } finally {
                if (own !== null) await dropPg(own);
            }
        });
    }
};

const importCsv = (url: string, command: string, idempotencyKey: string, csv: string, mode = 'each') =>
    call(`${url}/store/${command}/import?mode=${mode}`, {
        method: 'POST',
        headers: { ...bearer(ann), 'content-type': 'text/csv', 'idempotency-key': idempotencyKey },
        body: csv,
    });

type Row = { event?: string; metadata?: Record<string, unknown>; payload?: Record<string, unknown> };

/** The newest events of the app (`/_dev/events`) of one name. */
const eventsOf = async (url: string, name: string): Promise<Row[]> =>
    ((await call(`${url}/_dev/events`)).body as Row[]).filter((row) => String(row.event).endsWith('.' + name));

const docker = async (...args: string[]): Promise<string> => {
    const out = await new Deno.Command('docker', { args, stdout: 'piped', stderr: 'piped' }).output();
    if (!out.success) throw new Error(`docker ${args.join(' ')}: ${new TextDecoder().decode(out.stderr)}`);
    return new TextDecoder().decode(out.stdout).trim();
};

const statuses = (answer: Answer, at: (body: Record<string, unknown>) => unknown): string[] =>
    (at(answer.body) as { results: { status: string }[] }).results.map((r) => r.status);

const FILE_OF = (codes: string[]): string => 'Nr,Name\n' + codes.map((code) => `${code},Item ${code}\n`).join('');

// blueprint-test: R17-133.store-down
importLive(
    'the event store stops in the middle of a file: 503 with failed and not-run; sent again it stores the rest',
    async (app) => {
        const api = await serve(app, {}, 'all');
        const store = await docker(
            'ps',
            '--filter',
            `publish=${new URL(app.env.ESDB_URL).port}`,
            '--format',
            '{{.Names}}',
        );
        try {
            const first = await importCsv(api.url, 'add-item', 'k-down', FILE_OF(['A-1', 'A-2']));
            assertEquals(first.status, 200, first.text);
            await docker('pause', store);
            let down: Answer;
            try {
                down = await importCsv(api.url, 'add-item', 'k-down', FILE_OF(['A-1', 'A-2', 'A-3', 'A-4']));
            } finally {
                await docker('unpause', store);
            }
            assertEquals(down.status, 503, down.text);
            assertEquals(down.body.details.errorCode, 'STORE_UNAVAILABLE');
            assertEquals(statuses(down, (b) => (b.details as Record<string, unknown>).report), [
                'stored',
                'stored',
                'failed',
                'not-run',
            ]);
            assert(!down.text.includes('Item A-'), 'the report echoes a cell value');
            const again = await importCsv(api.url, 'add-item', 'k-down', FILE_OF(['A-1', 'A-2', 'A-3', 'A-4']));
            assertEquals(again.status, 200, again.text);
            assertEquals(statuses(again, (b) => b), ['stored', 'stored', 'stored', 'stored']);
            assertEquals(again.body.results.map((r: { repeated: boolean }) => r.repeated), [true, true, false, false]);
            const added = await eventsOf(api.url, 'added');
            assertEquals(added.map((row) => row.payload?.code).sort(), ['A-1', 'A-2', 'A-3', 'A-4']);
        } finally {
            await api.stop();
        }
    },
    ['nimbus-esdb'],
);

// blueprint-test: R17-134.all-lost-race
importLive(
    'mode all loses its precondition every time: 409 after IMPORT_RETRIES, nothing stored; alone it stores',
    async (app) => {
        const api = await serve(app, {}, 'all');
        try {
            const codes = Array.from({ length: 150 }, (_, i) => `B-${i + 1}`);
            const added = await importCsv(api.url, 'add-item', 'k-add', FILE_OF(codes));
            assertEquals(added.status, 200, added.text);
            const ids: string[] = added.body.results.map((r: { id: string }) => r.id);
            let hammering = true;
            const hammer = (async () => {
                for (let n = 0; hammering; n++) {
                    await call(`${api.url}/store/rename-item`, {
                        method: 'POST',
                        headers: { ...bearer(ann), 'content-type': 'application/json' },
                        body: JSON.stringify({ id: ids[0], name: `hammer ${n}` }),
                    });
                }
            })();
            const file = 'id,name\n' + ids.map((id, i) => `${id},Renamed ${i}\n`).join('');
            let raced: Answer;
            try {
                raced = await importCsv(api.url, 'rename-item', 'k-race', file, 'all');
            } finally {
                hammering = false;
                await hammer;
            }
            assertEquals(raced.status, 409, raced.text);
            assertEquals(raced.body.details.errorCode, 'CONCURRENCY_CONFLICT');
            const imported = (await eventsOf(api.url, 'renamed')).filter((row) =>
                String(row.metadata?.causationid ?? '').startsWith('import:')
            );
            assertEquals(imported.length, 0, 'mode all stored a row');
            const alone = await importCsv(api.url, 'rename-item', 'k-race', file, 'all');
            assertEquals(alone.status, 200, alone.text);
            assertEquals(alone.body.stored, 150);
        } finally {
            await api.stop();
        }
    },
);

// blueprint-test: R17-136.all-sees-earlier-rows
importLive(
    'mode all refuses a file whose rows clash on a boundary among themselves, plain or personal; nothing is stored',
    async (app) => {
        const api = await serve(app, {}, 'all');
        try {
            const files = [
                'Nr,Name,email\nC-1,One,one@example.test\nC-1,Two,two@example.test\n',
                'Nr,Name,email\nC-2,One,same@example.test\nC-3,Two,same@example.test\n',
            ];
            for (const [n, file] of files.entries()) {
                const refused = await importCsv(api.url, 'add-item', `k-bound-${n}`, file, 'all');
                assertEquals(refused.status, 400, refused.text);
                assertEquals(refused.body.details.errorCode, 'IMPORT_REFUSED');
                assertEquals(statuses(refused, (b) => (b.details as Record<string, unknown>).report), [
                    'passed',
                    'refused',
                ]);
            }
            assertEquals(await eventsOf(api.url, 'added'), [], 'mode all stored a row');
            const each = await importCsv(api.url, 'add-item', 'k-bound-each', files[1], 'each');
            assertEquals(statuses(each, (b) => b), ['stored', 'refused']);
            assertEquals((await eventsOf(api.url, 'added')).length, 1);
        } finally {
            await api.stop();
        }
    },
    BOTH,
    BOUNDED,
);
