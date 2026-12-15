// The production setup without a running stack (R16-56, R16-59, R16-61, R16-62): the files, the required secrets,
// the backup order with stand-in commands, the runbook and the profiles.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { parse } from '@std/yaml';
import { runGenerate } from '../src/cli/generate.ts';
import { fill } from '../src/adapter/nimbus/v05/prodSetup.ts';

const ROOT = new URL('../', import.meta.url).pathname;
const decoder = new TextDecoder();
// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

/** One app generated through the CLI, read back as path to text. */
const generate = async (app: string, target: string): Promise<{ dir: string; files: Map<string, string> }> => {
    const out = await Deno.makeTempDir({ prefix: 'esdm-v05prod-' });
    const log = console.log;
    console.log = () => {};
    try {
        assertEquals(await runGenerate([`${ROOT}examples/${app}`, '-o', out, '--skip-lint', '--target', target]), 0);
    } finally {
        console.log = log;
    }
    const [slug] = [...Deno.readDirSync(out)].map((e) => e.name);
    const dir = `${out}/${slug}`;
    const files = new Map<string, string>();
    const walk = (rel: string) => {
        for (const e of Deno.readDirSync(`${dir}/${rel}`)) {
            const path = rel === '' ? e.name : `${rel}/${e.name}`;
            if (e.isDirectory) walk(path);
            else files.set(path, Deno.readTextFileSync(`${dir}/${path}`));
        }
    };
    walk('');
    return { dir, files };
};

const TARGETS = ['nimbus-eventsourcingdb', 'nimbus-postgres'];
const apps = new Map<string, { dir: string; files: Map<string, string> }>();
for (const app of ['v04-data-classes', 'v04-uploads']) {
    for (const target of TARGETS) apps.set(`${app} ${target}`, await generate(app, target));
}

const compose = async (dir: string, env: Record<string, string>, ...args: string[]) => {
    const out = await new Deno.Command('docker', {
        args: ['compose', '-f', 'compose.prod.yaml', ...args],
        cwd: dir,
        env,
        clearEnv: true,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    return { code: out.code, stdout: decoder.decode(out.stdout), stderr: decoder.decode(out.stderr) };
};

const headerNames = (text: string): string[] =>
    text.split('\n').filter((l) => /^# {3}[A-Z0-9_]+$/.test(l)).map((l) => l.slice(4));

const PATH = { PATH: Deno.env.get('PATH') ?? '/usr/bin:/bin', HOME: Deno.env.get('HOME') ?? '/tmp' };

// blueprint-test: R16-56.prod-files
Deno.test('every app gets the production files, and the compose file refuses to start without each named secret', async () => {
    for (const [name, { dir, files }] of apps) {
        for (
            const path of [
                'compose.prod.yaml',
                'Caddyfile',
                'ops/backup.sh',
                'ops/restore-test.sh',
                'ops/mongo-init.js',
                'ops/clamd.conf',
                'ops/caddy.Dockerfile',
            ]
        ) assert(files.has(path), `${name}: no ${path}`);
        assertStringIncludes(files.get('README.md')!, '## Production', name);
        // modules.json names exactly the files the two parts emit (sbom.cdx.json is written in the image).
        const modules = JSON.parse(files.get('modules.json')!).modules;
        const listed = [...modules.prodSetup.files, ...modules.sbom.files].filter((f: string) => f !== 'sbom.cdx.json');
        const emitted = [...files.keys()].filter((f) =>
            /^(compose\.prod\.yaml|Caddyfile|security-waivers\.yaml|ops\/)/.test(f)
        );
        assertEquals(listed.sort(), emitted.sort(), name);
        const text = files.get('compose.prod.yaml')!;
        const names = headerNames(text);
        // The header names exactly the variables the file requires.
        const used = [...new Set([...text.matchAll(/\$\{([A-Z0-9_]+):\?\}/g)].map((m) => m[1]))].sort();
        assertEquals(names, used, name);
        for (const must of ['APP_DOMAIN', 'MONGO_ROOT_PASSWORD', 'MONGO_PASSWORD', 'MONGO_BACKUP_PASSWORD']) {
            assert(names.includes(must), `${name}: ${must} is not required`);
        }
        const all = Object.fromEntries(names.map((n) => [n, 'x']));
        assertEquals((await compose(dir, { ...PATH, ...all }, 'config', '-q')).code, 0, `${name} with every secret`);
        for (const missing of names) {
            const env = { ...PATH, ...all };
            delete env[missing as keyof typeof env];
            const out = await compose(dir, env, 'config', '-q');
            assert(out.code !== 0, `${name} starts without ${missing}`);
            assertStringIncludes(out.stderr, missing);
        }
        const config = parse(text) as Json;
        assertEquals(config.services.api.environment.APP_BASE_URL, 'https://${APP_DOMAIN:?}');
    }
});

// The file half of R16-57; the live half is v05ProdLive_test.ts.
Deno.test('only the proxy publishes ports; it trusts nothing but its own address; the body limit is per door', () => {
    for (const [name, { files }] of apps) {
        const config = parse(files.get('compose.prod.yaml')!) as Json;
        for (const [service, s] of Object.entries<Record<string, unknown>>(config.services)) {
            if (service !== 'caddy') assertEquals(s.ports, undefined, `${name}: ${service} publishes a port`);
        }
        assertEquals(config.services.caddy.ports, ['80:80/tcp', '443:443/tcp', '443:443/udp']);
        assertStringIncludes(config.services.caddy.image, '@sha256:');
        assertEquals(config.services.caddy.networks.edge.ipv4_address, '172.31.250.2');
        assertEquals(config.networks.edge.ipam.config[0].subnet, '172.31.250.0/24');
        assertEquals(config.services.api.environment.TRUSTED_PROXIES, '172.31.250.2/32');
        for (const s of ['caddy', 'api']) assertEquals(config.services[s].ulimits.nofile.soft, 65_536);
        const caddy = files.get('Caddyfile')!;
        assertStringIncludes(caddy, 'read_header 10s');
        assertStringIncludes(caddy, 'read_body 60s');
        assertStringIncludes(caddy, 'idle 120s');
        assertStringIncludes(caddy, 'header >Strict-Transport-Security "max-age=31536000"');
        assertStringIncludes(caddy, '@hidden path /health /health/* /_dev /_dev/*');
        assertStringIncludes(caddy, 'max_size 1048576');
        assert(!/trusted_proxies/.test(caddy), `${name}: the proxy trusts a forwarded address`);
    }
    // The upload door of v04-uploads takes its fields' limits plus MAX_BODY_BYTES.
    const uploads = apps.get('v04-uploads nimbus-postgres')!.files;
    const model = [...uploads.keys()].length > 0 ? uploads.get('Caddyfile')! : '';
    assert(/@upload0 path \/\S+\n\thandle @upload0 \{\n\t\trequest_body \{\n\t\t\tmax_size (\d+)/.test(model), model);
});

// The file half of R16-58; the live half is v05ProdLive_test.ts.
Deno.test('every store image is pinned and MongoDB gets the app and backup users of the init script', () => {
    for (const [name, { files }] of apps) {
        const config = parse(files.get('compose.prod.yaml')!) as Json;
        for (const [service, s] of Object.entries<Record<string, unknown>>(config.services)) {
            if (s.image !== undefined && !String(s.image).startsWith('${COMPOSE_PROJECT_NAME')) {
                assertStringIncludes(String(s.image), '@sha256:', `${name}: ${service}`);
            }
        }
        const mongo = config.services.readstore;
        assertEquals(mongo.environment.MONGO_INITDB_ROOT_PASSWORD, '${MONGO_ROOT_PASSWORD:?}');
        assert(mongo.volumes.includes('./ops/mongo-init.js:/docker-entrypoint-initdb.d/mongo-init.js:ro'));
        const init = files.get('ops/mongo-init.js')!;
        assertStringIncludes(init, "roles: [{ role: 'readWrite', db: process.env.MONGO_DB }]");
        assertStringIncludes(init, "user: 'backup', pwd: process.env.MONGO_BACKUP_PASSWORD, roles: [{ role: 'backup'");
    }
});

/** Runs ops/backup.sh with stand-ins for docker, wget and hostname; each call is logged, `fail` names a step. */
const backupRun = async (script: string, fail: string | null, day = '3') => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v05backup-' });
    const bin = `${dir}/bin`;
    await Deno.mkdir(bin);
    await Deno.mkdir(`${dir}/files`);
    await Deno.writeTextFile(`${dir}/files/a`, 'file');
    const stub = (name: string, body: string) => {
        Deno.writeTextFileSync(`${bin}/${name}`, `#!/bin/sh\n${body}\n`);
        Deno.chmodSync(`${bin}/${name}`, 0o755);
    };
    const step = (s: string) => `if [ "$FAIL" = ${s} ]; then exit 3; fi`;
    stub('hostname', 'echo self');
    stub('date', `[ "$1" = +%u ] && echo ${day} && exit 0; exec /bin/date "$@"`);
    stub(
        'docker',
        [
            'echo "docker $*" >>"$LOG"',
            'case "$*" in',
            '  "inspect -f {{index .Config.Labels "*) echo app ;;',
            '  inspect*) echo vol ;;',
            '  ps*) echo "id-$(echo "$*" | sed -n "s/.*service=\\([a-z]*\\).*/\\1/p")" ;;',
            `  *mongodump*) ${step('mongo')}; echo mongo ;;`,
            `  "exec id-eventstore pg_dump"*) ${step('eventstore')}; echo events ;;`,
            `  "exec id-personal pg_dump"*) ${step('postgres')}; echo personal ;;`,
            `  *forgotten-export*) ${step('forget')} ;;`,
            '  *"cat /app/ops-files"*) echo "[]" ;;',
            `  *" backup --json"*) ${step('restic')}; echo \'{"message_type":"summary","snapshot_id":"4f1c"}\' ;;`,
            'esac',
        ].join('\n'),
    );
    stub(
        'wget',
        `echo "wget $*" >>"$LOG"; ${step('eventstore')}; out=$3; printf '%s\\n' '{"type":"backup","data":{}}' ` +
            `'{"type":"lastBackedUpEvent","data":{"id":"1","hash":"h"}}' '{"type":"end","data":{}}' >"$out"`,
    );
    await Deno.writeTextFile(`${dir}/backup.sh`, script);
    const out = await new Deno.Command('sh', {
        args: [`${dir}/backup.sh`],
        env: {
            PATH: `${bin}:/usr/bin:/bin`,
            LOG: `${dir}/log`,
            FAIL: fail ?? '',
            BACKUP_WORK: `${dir}/work`,
            BACKUP_STATE: `${dir}/state`,
            BACKUP_FILES: `${dir}/files`,
            MONGO_BACKUP_PASSWORD: 'p',
            ESDB_API_TOKEN: 't',
            RESTIC_REPOSITORY: '/repo',
            RESTIC_PASSWORD: 'r',
        },
        clearEnv: true,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const log = await Deno.readTextFile(`${dir}/log`).catch(() => '');
    await Deno.remove(dir, { recursive: true });
    return { code: out.code, stdout: decoder.decode(out.stdout).trim(), log };
};

/** The steps of a log, in the order they ran. */
const stepsOf = (log: string): string[] =>
    log.split('\n').flatMap((l) =>
        l.includes('mongodump')
            ? ['mongo']
            : l.startsWith('wget') || l.includes('id-eventstore pg_dump')
            ? ['eventstore']
            : l.includes('id-personal pg_dump')
            ? ['postgres']
            : l.includes('forgotten-export')
            ? ['forget']
            : l.includes(' backup --json')
            ? ['restic']
            : []
    );

// blueprint-test: R16-59.backup-order
Deno.test('the backup runs MongoDB, event store, PostgreSQL, forget list, files, restic, and stops at the first failure', async () => {
    // Every step at once: EventSourcingDB with PostgreSQL beside it, a forget list and files.
    const template = await Deno.readTextFile(new URL('../src/adapter/nimbus/prod/backup.sh', import.meta.url));
    const esdb = fill(template, {
        app: 'a',
        eventstoreKind: 'esdb',
        personalService: 'personal',
        mongoDb: 'app',
        files: true,
        forget: true,
    });
    const all = await backupRun(esdb, null);
    assertEquals(all.code, 0, all.stdout);
    assertEquals(stepsOf(all.log), ['mongo', 'eventstore', 'postgres', 'forget', 'restic']);
    const line = JSON.parse(all.stdout.split('\n').pop()!);
    assertEquals(line.ok, true);
    assertEquals(line.snapshot, '4f1c');
    assertEquals(line.parts.map((p: { name: string }) => p.name), ['mongo', 'eventstore', 'postgres', 'files']);
    assertEquals(line.parts[1].kind, 'full');
    // The files come after the forget list and before restic: the tar runs between them.
    assert(all.log.indexOf('forgotten-export') < all.log.indexOf(' backup --json'));
    for (
        const [fail, ran] of [['mongo', ['mongo']], ['eventstore', ['mongo', 'eventstore']], [
            'postgres',
            ['mongo', 'eventstore', 'postgres'],
        ], ['forget', ['mongo', 'eventstore', 'postgres', 'forget']]] as const
    ) {
        const out = await backupRun(esdb, fail);
        assert(out.code !== 0, `a failed ${fail} must stop the backup`);
        assertEquals(stepsOf(out.log), [...ran], fail);
        assertEquals(JSON.parse(out.stdout).ok, false);
        assertEquals(JSON.parse(out.stdout).step, fail);
    }
    // The generated script of a PostgreSQL app with personal data: no second database, no files.
    const pg = apps.get('v04-data-classes nimbus-postgres')!.files.get('ops/backup.sh')!;
    const onPg = await backupRun(pg, null);
    assertEquals(onPg.code, 0, onPg.stdout);
    assertEquals(stepsOf(onPg.log), ['mongo', 'eventstore', 'forget', 'restic']);
    // No key ever enters the backup.
    for (const key of ['SECRETS_KEY', 'SECRETS_KEYS_OLD', 'AUTH_PRIVATE_KEY']) assert(!esdb.includes(key), key);
});

// blueprint-test: R16-61.runbook
Deno.test('the README runbook holds the restore steps in order and names how long a retired key stays', () => {
    for (const [name, { files }] of apps) {
        const readme = files.get('README.md')!;
        const book = readme.slice(readme.indexOf('### Restore runbook'));
        const at = [
            'Stop the app',
            'Restore MongoDB, the event store, PostgreSQL and the files from one snapshot',
            'ops forgotten-import',
            'UPDATE sessions SET ended_at = now() WHERE ended_at IS NULL',
            'Boot',
        ].map((s) => book.indexOf(s));
        assert(at.every((i) => i >= 0), `${name}: ${at}`);
        assertEquals([...at].sort((a, b) => a - b), at, name);
        assertStringIncludes(book, 'as long as a kept snapshot holds rows of its key id');
        assertStringIncludes(readme, '30 2 * * *');
        assertStringIncludes(readme, '0 4 * * 0');
    }
});

// blueprint-test: R16-62.profiles
Deno.test('each profile adds only its services; scan sets StreamMaxLength from the model', async () => {
    for (const [name, { dir, files }] of apps) {
        const names = headerNames(files.get('compose.prod.yaml')!);
        const env = { ...PATH, ...Object.fromEntries(names.map((n) => [n, 'x'])) };
        const services = async (...profiles: string[]) =>
            (await compose(dir, env, ...profiles.flatMap((p) => ['--profile', p]), 'config', '--services')).stdout
                .trim().split('\n').sort();
        const base = await services();
        assert(base.includes('caddy') && base.includes('api') && !base.includes('backup'), `${name}: ${base}`);
        const pg = name.endsWith('nimbus-postgres');
        const added: Record<string, string[]> = {
            ops: ['backup', 'restore-test'],
            scan: ['clamd'],
            crowdsec: ['caddy-plugins', 'crowdsec'],
            ratelimit: ['caddy-plugins'],
            waf: ['caddy-plugins'],
            pitr: pg ? ['pitr'] : [],
        };
        for (const [profile, extra] of Object.entries(added)) {
            assertEquals((await services(profile)).filter((s) => !base.includes(s)), extra, `${name} ${profile}`);
        }
    }
    // v04-uploads: the largest upload-max of its model, read from the model itself, plus 1 MB in whole MB.
    const model = await Deno.readTextFile(
        `${ROOT}examples/v04-uploads/model/${
            [...Deno.readDirSync(`${ROOT}examples/v04-uploads/model`)].map((e) => e.name).find((n) =>
                n.endsWith('.yaml')
            )
        }`,
    );
    const sizes = [...model.matchAll(/upload-max:\s*['"]?(\d+)\s*(MB|KB|B)?/g)].map((m) =>
        Number(m[1]) * (m[2] === 'MB' ? 1_000_000 : m[2] === 'KB' ? 1_000 : 1)
    );
    assert(sizes.length > 0, 'the uploads example has an upload-max');
    const want = Math.ceil((Math.max(...sizes) + 1_000_000) / 1_000_000);
    const conf = apps.get('v04-uploads nimbus-postgres')!.files.get('ops/clamd.conf')!;
    assertStringIncludes(conf, `StreamMaxLength ${want}M`);
});
