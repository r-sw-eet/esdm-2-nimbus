// The production setup (R16-56 to R16-62): compose.prod.yaml beside the dev compose file, built from it, with Caddy in
// front, stores that need a login, backups, a restore test and the optional profiles.

import { parse, stringify } from '@std/yaml';
import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

/** MAX_BODY_BYTES of the app (R11-20). */
export const MAX_BODY_BYTES = 1_048_576;

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

/** Images pinned by digest (R16-57, R16-58, R16-62). */
export const IMAGES = {
    caddy: 'caddy:2.11.7-alpine@sha256:e70b164da81ef698b3ad19af799ea6086ce6d9e48ed4079eb9fe26f6fbf14ee5',
    caddyBuilder: 'caddy:2.11.7-builder-alpine@sha256:95a5e7e2692b5eb9545aadc5b90a39f6f509bee59c9508a493f83ee902eaef63',
    dockerCli: 'docker:28.5.2-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d',
    restic: 'restic/restic:0.18.1@sha256:39d9072fb5651c80d75c7a811612eb60b4c06b32ffe87c2e9f3c7222e1797e76',
    clamd: 'clamav/clamav:1.4@sha256:e52e6f2993b54546561fc1f574e5ceba98c05f1b09fc74471f54297cabb3f89b',
    crowdsec: 'crowdsecurity/crowdsec:v1.7.4@sha256:4312a5109057f2a6b1237431abe638cd1026ecb3a9c2707c6ccc1ed09e4cb994',
} as const;

/** The dev images and their pinned form. */
export const STORE_IMAGES: Record<string, string> = {
    'mongo:7': 'mongo:7@sha256:81ed620b45935fb49704010b75d3fa73df547f71323cfdba49323a64412253a4',
    'postgres:16-alpine': 'postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d',
    'thenativeweb/eventsourcingdb:1.3.0':
        'thenativeweb/eventsourcingdb:1.3.0@sha256:036213845f74060a2c2774c0ba2cf5197e3e56c44ad6f9d2325ac9f0e7375c61',
};

/** The plugins of `ops/caddy.Dockerfile`, each pinned to a tag the builder's Caddy and Go accept. */
export const CADDY_PLUGINS = [
    'github.com/hslatman/caddy-crowdsec-bouncer@v0.15.1',
    'github.com/mholt/caddy-ratelimit@v0.1.0',
    'github.com/corazawaf/coraza-caddy/v2@v2.7.0',
];

export const PROXY_SUBNET = '172.31.250.0/24';
export const PROXY_ADDRESS = '172.31.250.2';
/** Addresses Docker hands out on `edge`; the proxy's fixed one lies outside them. */
export const EDGE_DYNAMIC = '172.31.250.128/25';
export const PROXY_READ_HEADER_S = 10;
export const PROXY_READ_BODY_S = 60;
export const PROXY_IDLE_S = 120;
export const PROXY_NOFILE = 65_536;
export const HSTS_MAX_AGE = 31_536_000;
export const BACKUP_SCHEDULE = '30 2 * * *';
export const RESTORE_TEST_SCHEDULE = '0 4 * * 0';

/** Variables of the dev file that are secrets or deployment values: required in production. */
const REQUIRED =
    /^(.*PASSWORD|.*_TOKEN|SECRETS_KEY|AUTH_PRIVATE_KEY|AUTH_PUBLIC_KEY|AUTH_ISSUER|CHALLENGE_HMAC_SECRET)$/;

const template = (name: string): string => Deno.readTextFileSync(new URL('../prod/' + name, import.meta.url));

/** `${NAME:-}` as `${NAME:?}` for the names production must be given. */
const required = (text: string): string =>
    text.replace(/\$\{([A-Z0-9_]+):-\}/g, (all, name: string) => (REQUIRED.test(name) ? `\${${name}:?}` : all));

const deepRequired = (value: unknown): unknown => {
    if (typeof value === 'string') return required(value);
    if (Array.isArray(value)) return value.map(deepRequired);
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepRequired(v)]));
    }
    return value;
};

const imageName = (image: string): string => image.split('@')[0].split(':')[0].split('/').pop() ?? '';

/** What the production file needs to know of the dev stack. */
export interface Stack {
    app: string;
    eventstoreKind: 'esdb' | 'postgres';
    personalService: string;
    mongoDb: string;
    files: boolean;
    forget: boolean;
}

export const stackOf = (dev: Json, files: ReadonlyMap<string, string>): Stack => {
    const services = dev.services as Json;
    const app = /\$\{COMPOSE_PROJECT_NAME:-([^}]+)\}-app/.exec(String(services.api.image))?.[1] ?? 'app';
    const personal = Object.entries(services).find(([name, s]) =>
        name !== 'eventstore' && imageName(String((s as Json).image ?? '')) === 'postgres'
    );
    return {
        app,
        eventstoreKind: imageName(String(services.eventstore.image)) === 'postgres' ? 'postgres' : 'esdb',
        personalService: personal?.[0] ?? '',
        mongoDb: String(services.api.environment?.MONGO_DB ?? 'app'),
        files: (services.api.volumes ?? []).some((v: unknown) => String(v).startsWith('files-data:')),
        forget: (files.get('src/opsVerbs.ts') ?? '').includes("'forgotten-export'"),
    };
};

/** The largest `upload-max` of the model in bytes, 0 without uploads. */
export const largestUpload = (model: Model): number =>
    Math.max(
        0,
        ...model.aggregates().flatMap((a) =>
            a.commands.flatMap((c) => c.uploadFields().map((f) => f.upload!.maxBytes))
        ),
    );

/** R16-57: the body limit of each upload door, its path to bytes. */
export const uploadLimits = (model: Model): [string, number][] =>
    model.boundedContexts.flatMap((context) =>
        context.aggregates.flatMap((aggregate) =>
            aggregate.commands.filter((c) => c.uploadFields().length > 0).map((c): [string, number] => [
                `/${context.name}/${c.name}`,
                c.uploadFields().reduce((sum, f) => sum + f.upload!.maxBytes, MAX_BODY_BYTES),
            ])
        )
    );

export const caddyfile = (model: Model): string => {
    const proxy = (
        max: number,
    ) => ['\t\trequest_body {', `\t\t\tmax_size ${max}`, '\t\t}', '\t\treverse_proxy api:3100'];
    const uploads = uploadLimits(model).flatMap(([path, max], i) => [
        `\t@upload${i} path ${path}`,
        `\thandle @upload${i} {`,
        ...proxy(max),
        '\t}',
    ]);
    return [
        "# The proxy of compose.prod.yaml (R16-57): only the app's routes and /health/ready pass. The plugin profiles",
        '# import their snippets from ops/caddy/ (PROXY_CROWDSEC, PROXY_RATELIMIT, PROXY_WAF; off by default).',
        '{',
        '\timport /etc/caddy/profiles/{$PROXY_CROWDSEC:off}-global.caddy',
        '\tservers {',
        '\t\ttimeouts {',
        `\t\t\tread_header ${PROXY_READ_HEADER_S}s`,
        `\t\t\tread_body ${PROXY_READ_BODY_S}s`,
        `\t\t\tidle ${PROXY_IDLE_S}s`,
        '\t\t}',
        '\t}',
        '}',
        '',
        '{$APP_DOMAIN} {',
        '\tlog {',
        '\t\toutput file /var/log/caddy/access.log',
        '\t\tformat json',
        '\t}',
        `\theader >Strict-Transport-Security "max-age=${HSTS_MAX_AGE}"`,
        '\timport /etc/caddy/profiles/{$PROXY_CROWDSEC:off}.caddy',
        '\timport /etc/caddy/profiles/{$PROXY_RATELIMIT:off}.caddy',
        '\timport /etc/caddy/profiles/{$PROXY_WAF:off}.caddy',
        '',
        '\t@ready path /health/ready',
        '\thandle @ready {',
        '\t\treverse_proxy api:3100',
        '\t}',
        '\t@hidden path /health /health/* /_dev /_dev/*',
        '\thandle @hidden {',
        '\t\trespond 404',
        '\t}',
        ...uploads,
        '\thandle {',
        ...proxy(MAX_BODY_BYTES),
        '\t}',
        '}',
        '',
    ].join('\n');
};

/** The snippets of the plugin profiles; `off` is the empty default. */
export const caddySnippets = (): [string, string][] => [
    ['ops/caddy/off.caddy', '# no plugin\n'],
    ['ops/caddy/off-global.caddy', '# no plugin\n'],
    ['ops/caddy/crowdsec.caddy', 'route {\n\tcrowdsec\n}\n'],
    [
        'ops/caddy/crowdsec-global.caddy',
        'crowdsec {\n\tapi_url http://crowdsec:8080\n\tapi_key {$CROWDSEC_BOUNCER_KEY}\n}\n',
    ],
    [
        'ops/caddy/ratelimit.caddy',
        'route {\n\trate_limit {\n\t\tzone per_address {\n\t\t\tkey {remote_host}\n\t\t\tevents 600\n\t\t\twindow 1m\n' +
        '\t\t}\n\t}\n}\n',
    ],
    [
        'ops/caddy/waf.caddy',
        'route {\n\tcoraza_waf {\n\t\tload_owasp_crs\n\t\tdirectives `\n\t\t\tInclude @coraza.conf-recommended\n' +
        '\t\t\tInclude @crs-setup.conf.example\n\t\t\tInclude @owasp_crs/*.conf\n\t\t\tSecRuleEngine On\n\t\t`\n\t}\n}\n',
    ],
];

export const caddyDockerfile = (): string =>
    [
        '# The proxy with the plugins of the profiles crowdsec, ratelimit and waf (R16-62), one xcaddy build:',
        '#   docker compose -f compose.prod.yaml --profile waf build caddy-plugins',
        `FROM ${IMAGES.caddyBuilder} AS build`,
        'RUN xcaddy build \\',
        ...CADDY_PLUGINS.map((p, i) => `    --with ${p}${i < CADDY_PLUGINS.length - 1 ? ' \\' : ''}`),
        '',
        `FROM ${IMAGES.caddy}`,
        'COPY --from=build /usr/bin/caddy /usr/bin/caddy',
        '',
    ].join('\n');

/** R16-62: StreamMaxLength is the largest upload plus 1 MB, rounded up to whole MB. */
export const clamdConf = (model: Model): string =>
    [
        '# clamd of the profile scan (R16-62): on the compose network only, as its protocol has no login.',
        'LogTime yes',
        'LocalSocket /tmp/clamd.sock',
        'TCPSocket 3310',
        'User clamav',
        `StreamMaxLength ${Math.ceil((largestUpload(model) + 1_000_000) / 1_000_000)}M`,
        '',
    ].join('\n');

export const mongoInit = (): string =>
    [
        "// Runs once, when the volume is new (R16-58): the app's user with readWrite on its database only, and the",
        '// user backup with the built-in role backup.',
        "const admin = db.getSiblingDB('admin');",
        'admin.createUser({',
        '    user: process.env.MONGO_USER,',
        '    pwd: process.env.MONGO_PASSWORD,',
        "    roles: [{ role: 'readWrite', db: process.env.MONGO_DB }],",
        '});',
        "admin.createUser({ user: 'backup', pwd: process.env.MONGO_BACKUP_PASSWORD, roles: [{ role: 'backup', db: 'admin' }] });",
        '',
    ].join('\n');

/** The shell scripts with the stack's facts put in. */
export const fill = (text: string, stack: Stack): string =>
    text.replaceAll('__EVENTSTORE_KIND__', stack.eventstoreKind)
        .replaceAll('__PERSONAL_SERVICE__', stack.personalService)
        .replaceAll('__HAS_FORGET__', stack.forget ? 'yes' : 'no')
        .replaceAll('__HAS_FILES__', stack.files ? 'yes' : 'no')
        .replaceAll('__MONGO_DB__', stack.mongoDb)
        .replaceAll('__RESTIC_IMAGE__', IMAGES.restic);

/** The variables a compose text requires (`${NAME:?}`), sorted. */
export const requiredNames = (text: string): string[] =>
    [...new Set([...text.matchAll(/\$\{([A-Z0-9_]+):\?[^}]*\}/g)].map((m) => m[1]))].sort();

const env = (names: string[]): Json => Object.fromEntries(names.map((n) => [n, `\${${n}:?}`]));
const optional = (names: string[]): Json => Object.fromEntries(names.map((n) => [n, `\${${n}:-}`]));
const nofile = () => ({ nofile: { soft: PROXY_NOFILE, hard: PROXY_NOFILE } });
const RESTIC_ENV = ['RESTIC_REPOSITORY', 'RESTIC_PASSWORD'];
const CLOUD_ENV = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];

const yaml = (body: Json): string => stringify(body, { lineWidth: -1 }).replaceAll(': null\n', ':\n');

/** The production compose file of a dev compose file (R16-56 to R16-58, R16-62). */
export const prodCompose = (devText: string, stack: Stack): string => {
    const dev = parse(devText) as Json;
    const services: Json = {};
    for (const [name, raw] of Object.entries(dev.services as Json)) {
        const s = deepRequired(structuredClone(raw)) as Json;
        delete s.ports;
        delete s.secrets;
        if (STORE_IMAGES[s.image] !== undefined) s.image = STORE_IMAGES[s.image];
        else if (!String(s.image).startsWith('${COMPOSE_PROJECT_NAME')) {
            throw new Error(`no pinned image for ${s.image}`);
        }
        if (name === 'readstore') {
            s.environment = {
                MONGO_INITDB_ROOT_USERNAME: 'root',
                MONGO_INITDB_ROOT_PASSWORD: '${MONGO_ROOT_PASSWORD:?}',
                MONGO_DB: stack.mongoDb,
                MONGO_USER: 'app',
                MONGO_PASSWORD: '${MONGO_PASSWORD:?}',
                MONGO_BACKUP_PASSWORD: '${MONGO_BACKUP_PASSWORD:?}',
            };
            s.volumes = [...(s.volumes ?? []), './ops/mongo-init.js:/docker-entrypoint-initdb.d/mongo-init.js:ro'];
        }
        if (name === 'api' || name === 'worker') {
            s.environment = {
                ...s.environment,
                APP_BASE_URL: 'https://${APP_DOMAIN:?}',
                ...(name === 'api' ? { TRUSTED_PROXIES: `${PROXY_ADDRESS}/32` } : {}),
            };
            s.ulimits = nofile();
        }
        if (name === 'api') s.networks = ['default', 'edge'];
        services[name] = s;
    }
    services.caddy = {
        image: `\${PROXY_IMAGE:-${IMAGES.caddy}}`,
        restart: 'unless-stopped',
        ports: ['80:80/tcp', '443:443/tcp', '443:443/udp'],
        environment: {
            APP_DOMAIN: '${APP_DOMAIN:?}',
            PROXY_CROWDSEC: '${PROXY_CROWDSEC:-off}',
            PROXY_RATELIMIT: '${PROXY_RATELIMIT:-off}',
            PROXY_WAF: '${PROXY_WAF:-off}',
            CROWDSEC_BOUNCER_KEY: '${CROWDSEC_BOUNCER_KEY:-}',
        },
        volumes: [
            './Caddyfile:/etc/caddy/Caddyfile:ro',
            './ops/caddy:/etc/caddy/profiles:ro',
            'caddy-data:/data',
            'caddy-config:/config',
            'caddy-logs:/var/log/caddy',
        ],
        networks: { edge: { ipv4_address: PROXY_ADDRESS } },
        ulimits: nofile(),
        depends_on: ['api'],
    };
    const storeLogins = ['MONGO_BACKUP_PASSWORD', ...(stack.eventstoreKind === 'esdb' ? ['ESDB_API_TOKEN'] : [])];
    services.backup = {
        image: IMAGES.dockerCli,
        profiles: ['ops'],
        restart: 'no',
        entrypoint: ['sh', '/ops/backup.sh'],
        environment: { ...env([...storeLogins, ...RESTIC_ENV]), ...optional(CLOUD_ENV) },
        volumes: [
            '/var/run/docker.sock:/var/run/docker.sock',
            './ops:/ops:ro',
            'backup-work:/work',
            'backup-state:/state',
            ...(stack.files ? ['files-data:/files:ro'] : []),
        ],
    };
    services['restore-test'] = {
        image: IMAGES.dockerCli,
        profiles: ['ops'],
        restart: 'no',
        entrypoint: ['sh', '/app/ops/restore-test.sh'],
        environment: {},
        volumes: ['/var/run/docker.sock:/var/run/docker.sock', '.:/app:ro', 'restore-work:/restore'],
    };
    services.clamd = {
        image: IMAGES.clamd,
        profiles: ['scan'],
        restart: 'unless-stopped',
        volumes: ['./ops/clamd.conf:/etc/clamav/clamd.conf:ro'],
    };
    services['caddy-plugins'] = {
        profiles: ['crowdsec', 'ratelimit', 'waf'],
        build: { context: './ops', dockerfile: 'caddy.Dockerfile' },
        image: `\${COMPOSE_PROJECT_NAME:-${stack.app}}-caddy-plugins`,
        entrypoint: ['caddy', 'version'],
        restart: 'no',
    };
    services.crowdsec = {
        image: IMAGES.crowdsec,
        profiles: ['crowdsec'],
        restart: 'unless-stopped',
        environment: { COLLECTIONS: 'crowdsecurity/caddy', BOUNCER_KEY_caddy: '${CROWDSEC_BOUNCER_KEY:-}' },
        volumes: ['caddy-logs:/var/log/caddy:ro', './ops/crowdsec-acquis.yaml:/etc/crowdsec/acquis.yaml:ro'],
    };
    if (stack.eventstoreKind === 'postgres') {
        services.pitr = {
            image: STORE_IMAGES['postgres:16-alpine'],
            profiles: ['pitr'],
            restart: 'unless-stopped',
            entrypoint: ['sh', '-c', 'apk add --no-cache pgbackrest >/dev/null && exec sleep infinity'],
            volumes: ['pitr-repo:/var/lib/pgbackrest', 'eventstore-data:/var/lib/postgresql/data:ro'],
        };
    }
    const volumes: Json = { ...(dev.volumes ?? {}) };
    const own = ['caddy-data', 'caddy-config', 'caddy-logs', 'backup-work', 'backup-state', 'restore-work'];
    for (const v of [...own, ...(stack.eventstoreKind === 'postgres' ? ['pitr-repo'] : [])]) volumes[v] = null;
    const body = {
        services,
        networks: { default: null, edge: { ipam: { config: [{ subnet: PROXY_SUBNET, ip_range: EDGE_DYNAMIC }] } } },
        volumes,
    };
    // The restore test interpolates the same file inside its container, so it needs every required variable.
    const names = requiredNames(yaml(body));
    services['restore-test'].environment = { ...env(names), ...optional(CLOUD_ENV) };
    return [
        `# Production stack of ${stack.app} (1009): Caddy in front with TLS for APP_DOMAIN, the API and every store on`,
        '# the compose network only, backups and a restore test as `ops` profile services. Start it alone:',
        '#   docker compose -f compose.prod.yaml --env-file prod.env up -d',
        '# Without each of these variables it refuses to start; keep them in your secret store, never in git:',
        ...names.map((n) => `#   ${n}`),
        '',
        yaml(body),
    ].join('\n');
};

/** R16-61: the README section with the timer lines and the restore runbook. */
export const prodReadme = (stack: Stack): string => {
    const esdb = stack.eventstoreKind === 'esdb';
    const run =
        `cd /srv/${stack.app} && docker compose -f compose.prod.yaml --env-file prod.env --profile ops run --rm`;
    const order = [
        'MongoDB',
        esdb
            ? 'the event store (the EventSourcingDB backup API: full on Sundays, an increment on other days)'
            : 'the event store (`pg_dump`)',
        ...(stack.personalService === '' ? [] : ['PostgreSQL']),
        ...(stack.forget ? ['the forget list'] : []),
        ...(stack.files ? ['the files'] : []),
    ];
    return `## Production

\`compose.prod.yaml\` is the setup for the internet (1009); \`compose.yaml\` stays the local one.

- Start: \`docker compose -f compose.prod.yaml --env-file prod.env up -d\`. The file names every variable it needs in
  its header and refuses to start without one. \`APP_DOMAIN\` is the public name: Caddy gets its certificate by ACME,
  redirects HTTP to HTTPS and sends HSTS. Only ports 80 and 443 (and 443/udp) are published.
- Caddy answers 404 for \`/health\`, every \`/health/*\` but \`/health/ready\`, and \`/_dev\`. The app reads the client
  address only from the proxy (\`TRUSTED_PROXIES=${PROXY_ADDRESS}/32\`).
- MongoDB has a root user, the app's user (\`readWrite\` on its database) and the user \`backup\`
  (\`ops/mongo-init.js\`, run once when the volume is new).

### Backups

Host timer lines (the host's crontab; the app's folder is \`/srv/${stack.app}\` here):

\`\`\`
${BACKUP_SCHEDULE} ${run} backup
${RESTORE_TEST_SCHEDULE} ${run} restore-test
\`\`\`

\`backup\` saves ${order.join(', then ')}, in this order, and pushes it all as one restic snapshot to
\`RESTIC_REPOSITORY\` (keep it off this host), then runs \`restic forget --prune --keep-daily 7 --keep-weekly 4
--keep-monthly 6\` and on Sundays \`restic check\`. It answers one JSON line \`{"ok", "snapshot", "parts"}\`. No key is
in a backup: \`SECRETS_KEY\`, \`SECRETS_KEYS_OLD\` and the signing key stay in the secret store. \`restore-test\`
restores the newest snapshot into throwaway containers, runs \`ops forgotten-import\` and \`ops verify\`, boots the app
until \`/health/ready\` and answers \`{"ok", "snapshot", "verify": {"broken", "personalBroken"}}\`. Both services
reach Docker through its socket.

### Restore runbook

1. Stop the app: \`docker compose -f compose.prod.yaml stop caddy api worker\`.
2. Restore MongoDB, the event store, PostgreSQL and the files from one snapshot: \`restic restore <id>\`, then
   \`mongorestore --drop\`, ${esdb ? 'the EventSourcingDB restore API into an empty store' : '`pg_restore`'}${
        stack.personalService === '' ? '' : ', `pg_restore` of PostgreSQL'
    }, and the files into \`files-data\`.
3. \`ops forgotten-import <file>\` of the newest forget list, which may be newer than the snapshot.
4. End every session, as the owner: \`UPDATE sessions SET ended_at = now() WHERE ended_at IS NULL\`.
5. Boot: \`docker compose -f compose.prod.yaml up -d\`. At boot the app erases every subject of a forget event again.

Keep a retired key in the secret store as long as a kept snapshot holds rows of its key id.

### Profiles

Off by default, each one switch away:

- \`scan\`: \`UPLOAD_SCAN=clamd://clamd:3310 docker compose -f compose.prod.yaml --profile scan up -d\` (clamd with
  \`ops/clamd.conf\`; give it 3 to 4 GiB of memory).
- \`crowdsec\`, \`ratelimit\`, \`waf\`: build the proxy with its plugins once
  (\`docker compose -f compose.prod.yaml --profile waf build caddy-plugins\`), then start with
  \`PROXY_IMAGE=${stack.app}-caddy-plugins\` and \`PROXY_WAF=waf\` (or \`PROXY_RATELIMIT=ratelimit\`, or
  \`PROXY_CROWDSEC=crowdsec\` with \`CROWDSEC_BOUNCER_KEY\` and \`--profile crowdsec\` for the agent).${
        esdb ? '' : '\n- `pitr`: pgBackRest beside the event store for WAL archiving (`--profile pitr`).'
    }`;
};

/** The files of the production setup; they need the dev stack, so they come in `finish`. */
export const prodFiles = (model: Model, files: ReadonlyMap<string, string>): [string, string][] => {
    const devText = files.get('compose.yaml');
    if (devText === undefined) return [];
    const stack = stackOf(parse(devText) as Json, files);
    return [
        ['compose.prod.yaml', prodCompose(devText, stack)],
        ['Caddyfile', caddyfile(model)],
        ['ops/backup.sh', fill(template('backup.sh'), stack)],
        ['ops/restore-test.sh', fill(template('restore-test.sh'), stack)],
        ['ops/mongo-init.js', mongoInit()],
        ['ops/clamd.conf', clamdConf(model)],
        ['ops/caddy.Dockerfile', caddyDockerfile()],
        ['ops/crowdsec-acquis.yaml', 'filenames:\n  - /var/log/caddy/access.log\nlabels:\n  type: caddy\n'],
        ...caddySnippets(),
        ['README.md', (files.get('README.md') ?? '').trimEnd() + '\n\n' + prodReadme(stack) + '\n'],
    ];
};

export const prodSetupPart: Part05 = {
    moduleNames: ['prodSetup'],
    // R16-56: every app gets the production files.
    used: () => true,
    filesOnly: true,
    // The production stack copies the dev stack after every part changed it (the files volume of the exports).
    finishLast: true,
    finish: (model, files) => prodFiles(model, files),
};
