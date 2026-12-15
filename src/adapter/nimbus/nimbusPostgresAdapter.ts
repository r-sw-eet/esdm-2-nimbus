import type { Model } from '../../model/types.ts';
import { snake } from '../../support/str.ts';
import { GeneratedProject } from '../adapter.ts';
import { NimbusEventSourcingDbAdapter, runtimeFile, type SubscriptionKind } from './nimbusAdapter.ts';
import { comparesPersonal, postgresBoundaryStore } from './boundaryEmitter.ts';
import { denoRights } from './appEmitter.ts';
import { v05On } from './parts.ts';
import {
    APP_ROLE_PATH,
    APP_ROLE_VOLUME,
    needsPersonalStore,
    needsSecretsKey,
    opsWithMigrate,
    OWNER_ROLE_SCRIPT,
    ownerRoleEnv,
} from './storeEmitter.ts';

/** The variable of the password of the schema's owner (R15-35), its own beside the app's. */
export const OWNER_PASSWORD = 'POSTGRES_OWNER_PASSWORD';
const LOCAL_OWNER_PASSWORD = 'owner';
import type { DecideStore } from './decideEmitter.ts';

/**
 * The PostgreSQL flavor of the Nimbus target: same generated application, but
 * the event store is a Postgres `eventstore` table instead of EventSourcingDB.
 * The architecture mirrors the Symfony/patchlevel target: the `id` bigint is
 * the global total order, `(aggregate, aggregate_id, playhead)` is the
 * optimistic-concurrency guard, and a subscription engine with durable cursors
 * in the read store's `subscriptions` collection drives projections and policies. The store
 * surface itself is emitted into the app under `src/eventstore/`, mirroring
 * the @nimbus-cqrs/eventsourcingdb function names.
 */
export class NimbusPostgresAdapter extends NimbusEventSourcingDbAdapter {
    override name(): string {
        return 'nimbus-postgres';
    }

    override description(): string {
        return 'Deno + Nimbus (@nimbus-cqrs) + PostgreSQL event store + MongoDB read models (CQRS, event-sourced, Hono HTTP).';
    }

    override slug(): string {
        return 'nimbus-postgres';
    }

    // ---- store seam ---------------------------------------------------------

    protected override targetName(): string {
        return 'nimbus-postgres';
    }

    protected override decideStore(): DecideStore {
        return 'postgres';
    }

    protected override boundaryStoreTs(): string {
        return postgresBoundaryStore(comparesPersonal(this.boundaries));
    }

    override otelFrameworks(): string {
        return 'Hono / MongoDB';
    }

    override emitStoreBootstrap(project: GeneratedProject, model: Model): void {
        this.emitOps(project, model);
        project.add(APP_ROLE_PATH, OWNER_ROLE_SCRIPT);
        project.add('src/eventstore/db.ts', runtimeFile('pgDb.ts'));
        project.add('src/eventstore/events.ts', runtimeFile('pgEvents.ts'));
        if (needsPersonalStore(model)) {
            // 0003: one transaction writes the event and its personal values and secrets, in the same database.
            project.add('src/eventstore/raw.ts', runtimeFile('pgStore.ts'));
            project.add('src/eventstore/store.ts', runtimeFile('classedPgStore.ts'));
            this.emitPersonalStore(project, model);
        } else {
            project.add('src/eventstore/store.ts', runtimeFile('pgStore.ts'));
        }
        project.add('src/eventstore/legacy.ts', this.legacyCursorsTs());
    }

    /** Where an earlier release kept each cursor: the PostgreSQL table subscriptions, position 0 the beginning. */
    protected override legacyCursorsTs(): string {
        return `// Cursors of an earlier release, read once at boot and carried over to the ids of 1001 section 4.

import type { LegacyCursors } from '../shared/cursor.ts';
import { read } from './db.ts';

const hasTable = async (): Promise<boolean> => {
    const [row] = await read((sql) => sql\`SELECT to_regclass('subscriptions') IS NOT NULL AS present\`);
    return row.present === true;
};

export const legacyCursors: LegacyCursors = {
    read: async (oldId) => {
        if (!(await hasTable())) return undefined;
        const [row] = await read((sql) => sql\`SELECT position FROM subscriptions WHERE id = \${oldId}\`);
        if (row === undefined) return undefined;
        const position = Number(row.position);
        return position > 0 ? position : null;
    },
    drop: async (oldId) => {
        if (!(await hasTable())) return;
        await read((sql) => sql\`DELETE FROM subscriptions WHERE id = \${oldId}\`);
    },
};
`;
    }

    /** The cursors move from the PostgreSQL table to the read store; only a policy's id changed (`<policy>_1`). */
    protected override legacyId(kind: SubscriptionKind, item: string): string | null {
        if (kind === 'part') return null;
        const prefix = { projection: '', policy: '', process: 'pm_', handler: 'handler_' }[kind];
        return prefix + snake(item) + '_1';
    }

    override workerHooks(): { imports: string[]; onWorker: string[] } {
        return {
            imports: ["import { serveAppends } from './eventstore/store.ts';"],
            onWorker: ['serveAppends(worker);'],
        };
    }

    // An api has 10 connections in all: the main isolate appends for everybody and reads at boot, the others share 8.
    override isolateStoreLines(): string[] {
        return ['connect(Math.max(1, Math.floor(8 / httpWorkerCount())));', 'delegateAppends();'];
    }

    override isolateImports(): string[] {
        return ["import { httpWorkerCount } from './workers.ts';"];
    }

    override isolateStoreImports(): string[] {
        return ['connect', 'delegateAppends'];
    }

    override storePackages(): Record<string, string> {
        return { postgres: 'npm:postgres@^3.4.9' };
    }

    override storeSecret(): { name: string; local: string } {
        return { name: 'POSTGRES_PASSWORD', local: 'app' };
    }

    override eventStoreEnv(secret: string): [string, string][] {
        return [['POSTGRES_URL', `postgres://app:${secret}@eventstore:5432/app`], ...this.secretsKeyEnv(secret)];
    }

    /** `ops migrate` beside the other repair commands: the owner makes the schema (R15-35). */
    protected override emitOps(project: GeneratedProject, model: Model): void {
        super.emitOps(project, model);
        const keyFree = needsPersonalStore(model) && (needsSecretsKey(model) || v05On());
        project.add('src/ops.ts', opsWithMigrate(project.files().get('src/ops.ts')!, keyFree));
    }

    protected override roleScript(): string {
        return OWNER_ROLE_SCRIPT;
    }

    override composeSecrets(): [string, string][] {
        return [['eventstore', 'POSTGRES_PASSWORD'], ['owner', OWNER_PASSWORD]];
    }

    override eventStoreSecrets(): string[] {
        return ['eventstore', 'owner'];
    }

    override migrateService(image: string): string {
        return `  migrate:
    build: .
    image: ${image}
    # R15-35: the owner of the schema brings it up to this release, then api and worker start as the role app
    command: [${['run', ...denoRights(false), 'src/ops.ts', 'migrate'].map((arg) => JSON.stringify(arg)).join(', ')}]
    restart: "no"
    cpus: "2"
    mem_limit: 1g
    environment:
      POSTGRES_URL: "postgres://owner:\${${OWNER_PASSWORD}:-}@eventstore:5432/app"
      APP_DB_ROLE: app
    depends_on:
      eventstore:
        condition: service_healthy
    secrets: [owner]
`;
    }

    override localMigrate(): string {
        return `  migrate:
    secrets: !reset []
    environment:
      POSTGRES_URL: "postgres://owner:${LOCAL_OWNER_PASSWORD}@eventstore:5432/app"

`;
    }

    override localEventStore(secret: string): string {
        return `    environment:
${ownerRoleEnv(secret, LOCAL_OWNER_PASSWORD)}    ports:
      - "127.0.0.1:5433:5432"
`;
    }

    override eventStoreService(secret: string): string {
        // R15-35: the app runs as a role that is no superuser and owns nothing of the history.
        return `  eventstore:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
${ownerRoleEnv(secret, '${' + OWNER_PASSWORD + ':-}')}    volumes:
      - eventstore-data:/var/lib/postgresql/data
${APP_ROLE_VOLUME}    healthcheck:
      # over TCP: the init-time server answers on the socket only, then restarts
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U app -d app"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 120s
      start_interval: 1s
`;
    }

    override legacyEventStoreHealthKey(): string {
        return 'postgres';
    }

    override eventStoreLabel(): string {
        return 'PostgreSQL event store';
    }

    protected override personalPasswordReadme(): string {
        return '';
    }

    protected override roleReadme(): string {
        return '';
    }

    protected override storeReadme(): string {
        return `- Upgrade from an app that was generated before 0.3: stop it before the new one starts, once. The new one adds columns to
  \`eventstore\`, and the older one misreads rows at that moment.
- Two roles, neither a superuser: \`owner\` owns the schema and \`app\` runs api and worker. The one-shot service \`migrate\`
  (\`ops migrate\`) brings the schema up to this release as \`owner\` before api and worker start; \`app\` may read and append
  events, never change or delete one, and cannot give itself more. \`${OWNER_PASSWORD}\` is the owner's password, its own
  beside \`POSTGRES_PASSWORD\`. \`${APP_ROLE_PATH}\` makes both roles when the volume is new and leaves the image's superuser
  without a password (\`docker compose exec\` still reaches it).
- On a volume of a release before 0.4, \`app\` is the image's superuser and stays one. Move the data to a new volume once:
  \`pg_dump --no-owner --no-privileges\` from the old one, restore it as \`owner\` into the new one, then start the stack.
${this.personalReadme()}`;
    }

    override appReadme(appName: string): string {
        return `# ${appName} (generated)

Generated by **esdm-2-nimbus** with the \`nimbus-postgres\` target —
a Deno/TypeScript app built on **Nimbus** (\`@nimbus-cqrs\`) with
**PostgreSQL** as the event store and **MongoDB** for read models.
Do not edit by hand — change the ESDM model and regenerate.

## Architecture

- **Write side**: \`POST /<context>/<command>\` builds a Nimbus command, the
  message router validates it and calls the handler. The handler rebuilds
  aggregate state by replaying the subject's events from the \`eventstore\`
  table, runs the pure core decider, and appends the resulting events in one
  transaction — \`(aggregate, aggregate_id, playhead)\` is unique, so a violated
  precondition is a 409, never a lost update.
- **Read side**: a subscription engine tails the global event order (the
  \`id\` column, kept gap-free for readers by serializing appends) and projects
  events into MongoDB collections (\`rm_*\`). Its durable cursors live in the
  MongoDB collection \`subscriptions\`, one document per subscription. \`GET /<context>/<query>\`
  reads the collections. Reads are eventually consistent with writes.
- **Policies** react to events and dispatch commands across aggregates; they
  are subscriptions too, each with its own cursor.
- **Tamper evidence**: every event is hash-chained to its predecessor
  (\`predecessor_hash\`/\`hash\`, computed in-database on insert), so a mutated,
  deleted or reordered event shows. \`ops verify\` in the worker's container
  computes the chain again and names the first broken event: exit 0 when it
  is intact, 1 when it is not, 3 when the store does not answer.

To rebuild a read model from zero, stop the worker, drop its \`rm_*\` collections and delete its
document \`<read model>_1\` from the collection \`subscriptions\`. On the next start the worker replays the
whole log into it.

The HTTP surface (\`/<context>/<action>\`) is identical to the other targets, so a
client can't tell which backend is behind it.

## Run

\`\`\`sh
docker compose up -d --build
curl -s localhost:8080/health
curl -s -XPOST localhost:8080/<context>/<create-command> -d '{...}'
curl -s localhost:8080/<context>/<list-query>
curl -s 'localhost:8080/<context>/<get-query>?id=<id>'
\`\`\`

The event log itself is plain SQL away:
\`docker compose exec eventstore psql -U app -c 'SELECT * FROM eventstore ORDER BY id'\`.

${this.deployReadme('letters and digits, since it is part of a URL')}
PostgreSQL takes its password when the volume is new. To change it later, change it in the database as well
(\`ALTER USER app PASSWORD '...'\`).

## Domain console

With \`DEV_CONSOLE=true\` the app serves the **domain-console contract** (esdm-extensions 1003):
\`GET /_dev/catalog\` (model catalog), \`GET /_dev/bpmn\` (authoring diagram) and
\`GET /_dev/events\` (newest slice of the event stream), plus CORS. Point the
stack-agnostic **esdm-vue-reader** viewer at \`http://localhost:8080\` to send commands,
watch events and see read models update. \`compose.override.yaml\` and \`.env.example\` set it for local
work. Without it \`/_dev/*\` answers 404 and no CORS header is sent.

\`GET /health/ready\` answers 200 once the app takes traffic, and 503 before.

## Local dev (without Docker)

\`\`\`sh
cp .env.example .env   # compose maps postgres to localhost:5433, mongo to 27018
deno task dev
\`\`\`

## Extending the application

Everything here is derived from the ESDM model — never edit generated code by
hand. To change behavior, change the **model** and regenerate:

- New behavior on the write side → add or extend **commands** and **events**
  (plus state-machine transitions and FEEL guards).
- Reactions ("whenever X happened, do Y") → model a **policy**; it is
  generated as a subscription that dispatches the follow-up command.
- Different views of the data → add or extend **read models**.

Integrations that leave the system (brokers, mail, external APIs) subscribe
to the event store downstream instead of hooking into generated code — every
state change is already a row in the \`eventstore\` table, so consumers need
nothing from this app but the log.
`;
    }
}
