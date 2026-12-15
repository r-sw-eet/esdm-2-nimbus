// The docker side of the 0.5 step keys: boot, ops, snapshot and restore, services, the scanner, the production
// stack, open ports and stores (step-keys-0.5 sections 3, 4, 8, 10, 13, 15).

import { createSocket } from 'node:dgram';
import type { Json } from './conformanceRules.ts';

const decoder = new TextDecoder();

export interface Stack {
    project: string;
    /** The compose file the commands name. */
    file: string;
    /** Extra environment of `docker compose` itself (the production stack reads its secrets from there). */
    env?: Record<string, string>;
}

export interface Ran {
    code: number;
    stdout: string;
    stderr: string;
    bytes: Uint8Array;
}

export async function run(args: string[], opts: { stdin?: Uint8Array; env?: Record<string, string> } = {}) {
    const child = new Deno.Command(args[0], {
        args: args.slice(1),
        stdin: opts.stdin === undefined ? 'null' : 'piped',
        stdout: 'piped',
        stderr: 'piped',
        env: opts.env,
    }).spawn();
    if (opts.stdin !== undefined) {
        const writer = child.stdin.getWriter();
        await writer.write(opts.stdin);
        await writer.close();
    }
    const out = await child.output();
    return {
        code: out.code,
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr),
        bytes: out.stdout,
    } satisfies Ran;
}

const compose = (stack: Stack, ...args: string[]): string[] => [
    'docker',
    'compose',
    '-p',
    stack.project,
    '-f',
    stack.file,
    ...args,
];

export async function dc(stack: Stack, args: string[], opts: { stdin?: Uint8Array } = {}): Promise<Ran> {
    return await run(compose(stack, ...args), { ...opts, env: stack.env });
}

async function must(stack: Stack, args: string[], opts: { stdin?: Uint8Array } = {}): Promise<Ran> {
    const out = await dc(stack, args, opts);
    if (out.code !== 0) {
        throw new Error(`docker compose ${args.join(' ')} exited ${out.code}: ${out.stderr.slice(-600)}`);
    }
    return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- what each service of a compose file is ------------------------------------------------------------

export type StoreKind = 'postgres' | 'mongo' | 'esdb' | 'caddy' | 'other';

export const kindOfImage = (image: string): StoreKind => {
    const name = image.split('@')[0].split(':')[0].split('/').pop() ?? '';
    if (name === 'postgres') return 'postgres';
    if (name === 'mongo') return 'mongo';
    if (name === 'eventsourcingdb') return 'esdb';
    if (name === 'caddy') return 'caddy';
    return 'other';
};

export const serviceKinds = (file: Json): Record<string, StoreKind> =>
    Object.fromEntries(
        Object.entries<Json>(file?.services ?? {}).map(([name, s]) => [name, kindOfImage(String(s?.image ?? ''))]),
    );

/** The port each kind of store listens on inside its container. */
export const CONTAINER_PORTS: Record<string, number> = { api: 3100, postgres: 5432, mongo: 27017, esdb: 3000 };

/** The service a store name of `port-open:` or `store-open:` means, and its kind. */
export const storeService = (file: Json, store: string): { service: string; kind: StoreKind | 'api' } => {
    const kinds = serviceKinds(file);
    if (store === 'api') return { service: 'api', kind: 'api' };
    if (store === 'eventstore') {
        if (kinds.eventstore === undefined) throw new Error('the stack has no service eventstore');
        return { service: 'eventstore', kind: kinds.eventstore };
    }
    const wanted = store === 'mongo' ? 'mongo' : store === 'postgres' ? 'postgres' : null;
    if (wanted === null) throw new Error(`unknown store ${store}: api, postgres, mongo or eventstore`);
    const found = Object.entries(kinds).find(([, k]) => k === wanted);
    if (found === undefined) throw new Error(`the stack has no ${store} service`);
    return { service: found[0], kind: wanted };
};

/** The container port of a `port-open:` value: a number, or a store name. */
export const portOf = (file: Json, value: Json): { port: number; proto: 'tcp' | 'udp' } => {
    const spec = value !== null && typeof value === 'object' ? value : { port: value };
    const proto = spec.proto === 'udp' ? 'udp' : 'tcp';
    if (typeof spec.port === 'number') return { port: spec.port, proto };
    const { kind } = storeService(file, String(spec.port));
    const port = CONTAINER_PORTS[kind];
    if (port === undefined) throw new Error(`no known port for ${spec.port}`);
    return { port, proto };
};

// ---- boot (section 3) ------------------------------------------------------------------------------------

export const APP_ROLES = ['api', 'worker'];

/**
 * The compose file of one `boot:`: the run's file with `env` on top of both roles (`null` removes a variable), each
 * written file mounted into the app folder, and no restart while an exit is expected.
 */
export const bootCompose = (
    base: Json,
    env: Record<string, string | null>,
    mounts: Record<string, string>,
    expectExit: boolean,
): Json => {
    const out = structuredClone(base);
    for (const role of APP_ROLES) {
        const service = out.services?.[role];
        if (service === undefined) continue;
        const environment = { ...(service.environment ?? {}) };
        for (const [name, value] of Object.entries(env)) {
            if (value === null) delete environment[name];
            else environment[name] = String(value);
        }
        service.environment = environment;
        const files = Object.entries(mounts).map(([rel, source]) => ({
            type: 'bind',
            source,
            target: `/app/${rel.replace(/^\/+/, '')}`,
            read_only: true,
        }));
        if (files.length > 0) service.volumes = [...(service.volumes ?? []), ...files];
        if (expectExit) service.restart = 'no';
    }
    return out;
};

/** The container id of a service, or null when it has none. */
export async function containerOf(stack: Stack, service: string): Promise<string | null> {
    const out = await dc(stack, ['ps', '-a', '-q', service]);
    const id = out.stdout.trim().split('\n')[0];
    return id === '' ? null : id;
}

/** Waits until the service's container stops; its exit code. */
export async function waitExit(stack: Stack, service: string, timeoutMs: number): Promise<number | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const id = await containerOf(stack, service);
        if (id !== null) {
            const state = await run(['docker', 'inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', id]);
            const [status, code] = state.stdout.trim().split(' ');
            if (status === 'exited' || status === 'dead') return Number(code);
        }
        await sleep(1000);
    }
    return null;
}

/** Waits until the service's healthcheck says healthy (or it runs, when it has none). */
export async function waitHealthy(stack: Stack, service: string, timeoutMs = 180_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const id = await containerOf(stack, service);
        if (id !== null) {
            const state = await run([
                'docker',
                'inspect',
                '-f',
                '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
                id,
            ]);
            const [status, health] = state.stdout.trim().split(' ');
            if (status === 'running' && (health === undefined || health === '' || health === 'healthy')) return;
        }
        await sleep(1000);
    }
    throw new Error(`${service} not healthy in ${timeoutMs / 1000}s`);
}

/** Every line of the logs of one service, case kept. */
export async function logsOf(stack: Stack, service: string): Promise<string> {
    const out = await dc(stack, ['logs', '--no-color', service]);
    return out.stdout + out.stderr;
}

/** `log-contains` and `log-absent` of a boot (case-insensitive substrings); the misses. */
export const logMisses = (logs: string, contains: Json, absent: Json): string[] => {
    const text = logs.toLowerCase();
    const list = (v: Json): string[] =>
        v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)];
    return [
        ...list(contains).filter((s) => !text.includes(s.toLowerCase())).map((s) =>
            `log-contains: no ${JSON.stringify(s)}`
        ),
        ...list(absent).filter((s) => text.includes(s.toLowerCase())).map((s) =>
            `log-absent: found ${JSON.stringify(s)}`
        ),
    ];
};

// ---- ops (section 4) and ops-service (section 13) --------------------------------------------------------

export const OPS_FOLDER = '/c4-ops';

/** Verbs that run with the owner of the schema (as the migrate service does); every other verb as the api. */
export const OWNER_VERBS = new Set(['migrate']);

/** The JSON of a verb's answer: the last line of its output that parses as JSON. */
export const lastJsonLine = (text: string): Json => {
    for (const line of text.split('\n').map((l) => l.trim()).reverse()) {
        if (line === '') continue;
        try {
            return JSON.parse(line);
        } catch { /* not JSON */ }
    }
    return null;
};

/** `ops: verb` or `ops: [verb, arg, ...]` as an argument list. */
export const opsArgs = (value: Json): string[] => (Array.isArray(value) ? value : [value]).map(String);

export async function opsExec(stack: Stack, args: string[], ownerEnv: Record<string, string>): Promise<Ran> {
    const env = OWNER_VERBS.has(args[0]) ? Object.entries(ownerEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`]) : [];
    return await dc(stack, ['exec', '-T', ...env, 'api', 'ops', ...args]);
}

/** The owner credentials of the migrate service, for the verbs that need them. */
export const ownerEnvOf = (file: Json): Record<string, string> => {
    const migrate = file?.services?.migrate;
    if (migrate === undefined) return {};
    const env = migrate.environment ?? {};
    return Object.fromEntries(
        Object.entries<Json>(env).filter(([k]) => /URL|ROLE/.test(k)).map(([k, v]) => [k, String(v)]),
    );
};

export async function opsService(stack: Stack, name: string): Promise<Ran> {
    return await dc(stack, ['--profile', 'ops', 'run', '--rm', '-T', name]);
}

// ---- snapshot and restore (section 8) --------------------------------------------------------------------

/** The tables of 0003 and 0004 that `parts: [personal]` restores. */
export const isPersonalTable = (name: string): boolean =>
    ['personal_events', 'personal_newest', 'personal_lookup', 'secrets', 'forgotten', 'sessions'].includes(name) ||
    name.startsWith('sign_in_');

/** The entries of a `pg_restore -l` listing that put back the data of the given tables (and their sequences). */
export const restoreList = (toc: string, keep: (table: string) => boolean): { list: string; tables: string[] } => {
    const tables = new Set<string>();
    const lines: string[] = [];
    for (const line of toc.split('\n')) {
        const data = /^\d+;\s*\d+\s+\d+\s+TABLE DATA\s+(\S+)\s+(\S+)\s/.exec(line);
        if (data !== null && keep(data[2])) {
            tables.add(`${data[1]}.${data[2]}`);
            lines.push(line);
        }
    }
    for (const line of toc.split('\n')) {
        const seq = /^\d+;\s*\d+\s+\d+\s+SEQUENCE SET\s+(\S+)\s+(\S+)\s/.exec(line);
        if (seq !== null && [...tables].some((t) => seq[2].startsWith(t.split('.')[1] + '_'))) lines.push(line);
    }
    return { list: lines.join('\n') + '\n', tables: [...tables].sort() };
};

const PG_USER = '-U "${POSTGRES_USER:-postgres}"';
const PG_DB = '"${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"';
const MONGO_LOGIN =
    '-u "$MONGO_INITDB_ROOT_USERNAME" -p "${MONGO_INITDB_ROOT_PASSWORD:-$(cat "$MONGO_INITDB_ROOT_PASSWORD_FILE" 2>/dev/null)}" --authenticationDatabase admin';

/** The data folder of an EventSourcingDB service: the target of its first volume. */
const esdbDataDir = (file: Json, service: string): string => {
    const volume = (file.services[service].volumes ?? [])[0];
    const target = typeof volume === 'string' ? volume.split(':')[1] : volume?.target;
    if (typeof target !== 'string') throw new Error(`${service} has no data volume`);
    return target;
};

const HELPER_IMAGE = 'denoland/deno:2.9.2';

async function copyDir(from: string, to: string): Promise<void> {
    await Deno.remove(to, { recursive: true }).catch(() => {});
    await Deno.mkdir(to, { recursive: true });
    const out = await run(['cp', '-a', `${from}/.`, to]);
    if (out.code !== 0) throw new Error(`copy ${from}: ${out.stderr}`);
}

/** Dumps every store of the run under `dir` while the app runs; an EventSourcingDB volume is copied while stopped. */
export async function snapshot(stack: Stack, file: Json, dir: string, uploadDir: string | null): Promise<void> {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await Deno.mkdir(dir, { recursive: true });
    for (const [service, kind] of Object.entries(serviceKinds(file))) {
        if (kind === 'postgres') {
            const out = await must(stack, ['exec', '-T', service, 'sh', '-c', `pg_dump -Fc ${PG_USER} ${PG_DB}`]);
            await Deno.writeFile(`${dir}/${service}.pgdump`, out.bytes);
        } else if (kind === 'mongo') {
            const out = await must(stack, [
                'exec',
                '-T',
                service,
                'sh',
                '-c',
                `mongodump --quiet --archive ${MONGO_LOGIN}`,
            ]);
            await Deno.writeFile(`${dir}/${service}.archive`, out.bytes);
        } else if (kind === 'esdb') {
            const data = esdbDataDir(file, service);
            await must(stack, ['stop', service]);
            try {
                const id = await containerOf(stack, service);
                const out = await run([
                    'docker',
                    'run',
                    '--rm',
                    '--volumes-from',
                    id!,
                    '-v',
                    `${dir}:/c4snap`,
                    HELPER_IMAGE,
                    'tar',
                    'czf',
                    `/c4snap/${service}.tgz`,
                    '-C',
                    data,
                    '.',
                ]);
                if (out.code !== 0) throw new Error(`esdb copy: ${out.stderr}`);
            } finally {
                await must(stack, ['start', service]);
            }
            await waitHealthy(stack, service);
        }
    }
    if (uploadDir !== null) {
        await dc(stack, ['exec', '-T', 'api', 'chmod', '-R', 'a+rwX', '/app/files']);
        await copyDir(uploadDir, `${dir}/files`);
    }
}

/**
 * Stops the app roles, puts back the named parts of a snapshot (`all`, or `personal`: only the tables of
 * isPersonalTable, the rest untouched) and starts the roles again.
 */
export async function restore(
    stack: Stack,
    file: Json,
    dir: string,
    parts: 'all' | 'personal',
    uploadDir: string | null,
): Promise<void> {
    await must(stack, ['stop', ...APP_ROLES.filter((r) => file.services?.[r] !== undefined)]);
    for (const [service, kind] of Object.entries(serviceKinds(file))) {
        if (kind === 'postgres') {
            const dump = await Deno.readFile(`${dir}/${service}.pgdump`);
            if (parts === 'all') {
                await must(stack, [
                    'exec',
                    '-T',
                    service,
                    'sh',
                    '-c',
                    `pg_restore --clean --if-exists --single-transaction ${PG_USER} -d ${PG_DB}`,
                ], { stdin: dump });
                continue;
            }
            const listing = await run([
                'docker',
                'run',
                '--rm',
                '-i',
                '--entrypoint',
                'pg_restore',
                String(file.services[service].image),
                '-l',
            ], { stdin: dump });
            if (listing.code !== 0) throw new Error(`pg_restore -l: ${listing.stderr}`);
            const { list, tables } = restoreList(listing.stdout, isPersonalTable);
            if (tables.length === 0) continue;
            const script = [
                'set -e',
                'cat > /tmp/c4.dump',
                `printf '%s' '${btoa(list)}' | base64 -d > /tmp/c4.list`,
                `psql -v ON_ERROR_STOP=1 -q ${PG_USER} -d ${PG_DB} -c 'TRUNCATE ${tables.join(', ')}'`,
                `pg_restore --data-only --disable-triggers --single-transaction -L /tmp/c4.list ${PG_USER} -d ${PG_DB} /tmp/c4.dump`,
                'rm -f /tmp/c4.dump /tmp/c4.list',
            ].join('\n');
            await must(stack, ['exec', '-T', service, 'sh', '-c', script], { stdin: dump });
        } else if (kind === 'mongo' && parts === 'all') {
            const archive = await Deno.readFile(`${dir}/${service}.archive`);
            await must(stack, [
                'exec',
                '-T',
                service,
                'sh',
                '-c',
                `mongorestore --quiet --drop --archive ${MONGO_LOGIN}`,
            ], { stdin: archive });
        } else if (kind === 'esdb' && parts === 'all') {
            const data = esdbDataDir(file, service);
            await must(stack, ['stop', service]);
            try {
                const id = await containerOf(stack, service);
                const out = await run([
                    'docker',
                    'run',
                    '--rm',
                    '--volumes-from',
                    id!,
                    '-v',
                    `${dir}:/c4snap:ro`,
                    HELPER_IMAGE,
                    'sh',
                    '-c',
                    `find ${data} -mindepth 1 -delete && tar xzf /c4snap/${service}.tgz -C ${data}`,
                ]);
                if (out.code !== 0) throw new Error(`esdb restore: ${out.stderr}`);
            } finally {
                await must(stack, ['start', service]);
            }
            await waitHealthy(stack, service);
        }
    }
    if (parts === 'all' && uploadDir !== null) {
        await copyDir(`${dir}/files`, uploadDir);
        await Deno.chmod(uploadDir, 0o777);
    }
    await must(stack, ['start', ...APP_ROLES.filter((r) => file.services?.[r] !== undefined)]);
}

// ---- services and the scanner (section 10) ---------------------------------------------------------------

export const CLAMD_IMAGE = 'clamav/clamav@sha256:e52e6f2993b54546561fc1f574e5ceba98c05f1b09fc74471f54297cabb3f89b';
export const CLAMD_PORT = 3310;

/** The clamd settings: the image's own, with StreamMaxLength the largest upload plus 1 MB in whole MB. */
export const clamdConf = (largestUploadBytes: number): string => {
    const mb = Math.ceil((largestUploadBytes + 1_000_000) / 1_000_000);
    return [
        'LogFile /var/log/clamav/clamd.log',
        'LogTime yes',
        'LocalSocket /tmp/clamd.sock',
        `TCPSocket ${CLAMD_PORT}`,
        'User clamav',
        `StreamMaxLength ${mb}M`,
        '',
    ].join('\n');
};

/** The service `clamd` on the app's network, never published, without the signature updater (no network). */
export const withClamd = (file: Json, confFile: string): Json => {
    const out = structuredClone(file);
    out.services.clamd = {
        image: CLAMD_IMAGE,
        environment: { CLAMAV_NO_FRESHCLAMD: 'true' },
        volumes: [{ type: 'bind', source: confFile, target: '/etc/clamav/clamd.conf', read_only: true }],
    };
    return out;
};

/** Waits for clamd's PONG (up to 120 s, decision 9 of the draft). */
export async function waitPong(stack: Stack, timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const out = await dc(stack, [
            'exec',
            '-T',
            'clamd',
            'sh',
            '-c',
            `printf 'zPING\\0' | nc -w 2 127.0.0.1 ${CLAMD_PORT}`,
        ]);
        if (out.stdout.includes('PONG')) return;
        await sleep(2000);
    }
    throw new Error(`clamd answered no PONG in ${timeoutMs / 1000}s`);
}

/** `service: { stop | start: <name> }`. */
export async function serviceStep(stack: Stack, spec: Json): Promise<void> {
    const op = spec?.stop !== undefined ? 'stop' : spec?.start !== undefined ? 'start' : null;
    if (op === null) throw new Error('service: takes stop or start');
    await must(stack, [op, String(spec[op])]);
}

// ---- the production stack (section 13) -------------------------------------------------------------------

/** The variables a compose file requires (`${NAME:?...}`). */
export const requiredVars = (text: string): string[] =>
    [...new Set([...text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):?\?/g)].map((m) => m[1]))].sort();

/** A throwaway value for each required variable, APP_DOMAIN=localhost and the local restic repository. */
export const prodEnv = (text: string, resticDir: string): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const name of requiredVars(text)) {
        env[name] = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join(
            '',
        );
    }
    return { ...env, APP_DOMAIN: 'localhost', RESTIC_REPOSITORY: resticDir };
};

/** The root of the proxy's own CA, which the runner trusts for https://localhost. */
export async function proxyCa(stack: Stack, file: Json, timeoutMs = 120_000): Promise<string> {
    const proxy = Object.entries(serviceKinds(file)).find(([, k]) => k === 'caddy')?.[0];
    if (proxy === undefined) throw new Error('the production stack has no caddy service');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const out = await dc(stack, ['exec', '-T', proxy, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
        if (out.code === 0 && out.stdout.includes('BEGIN CERTIFICATE')) return out.stdout;
        await sleep(1000);
    }
    throw new Error(`the proxy made no local CA in ${timeoutMs / 1000}s`);
}

// ---- open ports (section 13) and open stores (section 15) ------------------------------------------------

/** The host's outward IPv4 address: the first one that is neither loopback nor a container bridge. */
export const outwardAddress = (): string | null =>
    Deno.networkInterfaces().find((i) =>
        i.family === 'IPv4' && !i.address.startsWith('127.') && !/^(docker|br-|veth|virbr|lo)/.test(i.name)
    )?.address ?? null;

export async function tcpOpen(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
    const attempt = Deno.connect({ hostname: host, port }).then((conn) => {
        conn.close();
        return true;
    }, () => false);
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs));
    return await Promise.race([attempt, timeout]);
}

/**
 * A QUIC long-header packet of a reserved version, padded to 1200 bytes: a QUIC server answers it with a version
 * negotiation packet (RFC 9000 section 6), so any answer means the port is served.
 */
export const quicProbe = (): Uint8Array => {
    const packet = new Uint8Array(1200);
    packet.set([0xc0, 0x1a, 0x2a, 0x3a, 0x4a, 8]);
    packet.set(crypto.getRandomValues(new Uint8Array(8)), 6);
    packet.set([8], 14);
    packet.set(crypto.getRandomValues(new Uint8Array(8)), 15);
    return packet;
};

export function udpOpen(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = createSocket('udp4');
        const done = (open: boolean) => {
            clearTimeout(timer);
            try {
                socket.close();
            } catch { /* closed */ }
            resolve(open);
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        socket.on('message', () => done(true));
        socket.on('error', () => done(false));
        socket.send(quicProbe(), port, host);
    });
}

/** Whether the host answers on the port at 127.0.0.1 and at its outward address. */
export async function portAnswers(
    port: number,
    proto: 'tcp' | 'udp',
): Promise<{ local: boolean; outward: boolean | null }> {
    const probe = proto === 'udp' ? udpOpen : tcpOpen;
    const address = outwardAddress();
    return { local: await probe('127.0.0.1', port), outward: address === null ? null : await probe(address, port) };
}

/**
 * Whether a service of the stack (`docker compose config --format json`) publishes the host port: a `ports` entry
 * (a range too), or a service on the host's network. A port the stack does not publish is someone else's.
 */
export const stackPublishes = (file: Json, port: number, proto: 'tcp' | 'udp'): boolean =>
    Object.values<Json>(file?.services ?? {}).some((service) =>
        service?.network_mode === 'host' ||
        (service?.ports ?? []).some((p: Json) => {
            if ((p?.protocol ?? 'tcp') !== proto) return false;
            const [from, to] = String(p?.published ?? p?.target ?? '').split('-').map(Number);
            return port >= from && port <= (to ?? from);
        })
    );

/** `true` when both answer, `false` when neither does, else `mixed`. */
export const openValue = (r: { local: boolean; outward: boolean | null }): boolean | 'mixed' => {
    const seen = [r.local, ...(r.outward === null ? [] : [r.outward])];
    return seen.every((v) => v) ? true : seen.every((v) => !v) ? false : 'mixed';
};

/** The network of a service's container, for a throwaway probe container. */
async function networkOf(stack: Stack, service: string): Promise<string> {
    const id = await containerOf(stack, service);
    if (id === null) throw new Error(`${service} has no container`);
    const out = await run([
        'docker',
        'inspect',
        '-f',
        '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}',
        id,
    ]);
    const net = out.stdout.trim().split(/\s+/)[0];
    if (!net) throw new Error(`${service} is on no network`);
    return net;
}

/** The command a throwaway container runs to reach a store without credentials; exit 0 means it got in. */
export const storeProbe = (kind: StoreKind, host: string, image: string): string[] => {
    if (kind === 'mongo') {
        return [
            image,
            'mongosh',
            '--quiet',
            '--host',
            host,
            '--eval',
            'db.adminCommand({ ping: 1 }); quit(db.adminCommand({ listDatabases: 1 }).ok === 1 ? 0 : 1)',
        ];
    }
    if (kind === 'postgres') {
        return [
            '-e',
            'PGPASSWORD=',
            '-e',
            'PGCONNECT_TIMEOUT=5',
            image,
            'psql',
            '-w',
            '-h',
            host,
            '-U',
            'postgres',
            '-d',
            'postgres',
            '-c',
            'select 1',
        ];
    }
    if (kind === 'esdb') {
        const code =
            `const r = await fetch('http://${host}:${CONTAINER_PORTS.esdb}/api/v1/read-events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject: '/', options: { recursive: true } }) }); await r.body?.cancel(); Deno.exit(r.ok ? 0 : 1);`;
        return [HELPER_IMAGE, 'eval', code];
    }
    throw new Error(`no store probe for ${kind}`);
};

/** `store-open:`: true when a connection without credentials got in. */
export async function storeOpen(stack: Stack, file: Json, store: string): Promise<boolean> {
    const { service, kind } = storeService(file, store);
    if (kind === 'api' || kind === 'caddy' || kind === 'other') throw new Error(`store-open: ${store} is no store`);
    const network = await networkOf(stack, service);
    const out = await run([
        'docker',
        'run',
        '--rm',
        '--network',
        network,
        ...storeProbe(kind, service, String(file.services[service].image)),
    ]);
    return out.code === 0;
}
