// The signed delivery of 0015 (R17-58, R17-60 to R17-64, R17-186): webhook subscriptions and their queue of rows in
// PostgreSQL on both targets. Each subscription sends its rows one at a time in the order they were written, signed,
// with retry, halt and disable. The `webhooks` feed is one sender; 0020's webhook channel writes rows the same way.

import process from 'node:process';
import { Buffer } from 'node:buffer';
import { getLogger } from '@nimbus-cqrs/core';
import {
    appends,
    commands,
    jsonb,
    read,
    SCHEMA_LOCK,
    SCHEMA_LOCK_TIMEOUT_MS,
    setupEventStore,
    type Sql,
    WRITE_DEADLINE_MS,
} from './db.ts';
import { open, seal } from './secrets.ts';
import { clockNow } from '../shared/clock.ts';
import { envelope } from '../shared/envelope.ts';
import { currentVersion } from '../shared/upcast.ts';
import { Misconfigured } from '../shared/errors.ts';
import { count, span } from '../shared/telemetry.ts';
import { pinnedPost, SendFailed } from '../shared/urlCheck.ts';

// ---- the constants of 0015 ----

export const WEBHOOK_ATTEMPTS = 6;
export const WEBHOOK_ATTEMPTS_MAX = 10;
/** WEBHOOK_DELAYS: the wait after failed attempt n is the n-th value; every later attempt waits the last. */
export const WEBHOOK_DELAYS_MS: readonly number[] = [10_000, 60_000, 300_000, 1_800_000, 7_200_000];
export const WEBHOOK_HALT_RETAIN_MS = 2_592_000_000;
export const WEBHOOK_MAX_PER_TENANT = 20;
export const WEBHOOK_SECRET_BYTES = 32;
export const WEBHOOK_SECRET_ENV_PREFIX = 'WEBHOOK_SECRET_';
export const WEBHOOK_SIGNATURE_HEADER = 'X-Signature';
export const WEBHOOK_TYPES_MAX = 50;
/** HALTED_LIST_CAP of 1002: the most entries `/health` lists per kind. */
export const HALTED_LIST_CAP = 100;
/** How often the sender looks for due rows: below RELEASE_POLL_MS (R17-63). */
export const WEBHOOK_POLL_MS = 500;
/** The content type of an event envelope row. */
export const ENVELOPE_TYPE = 'application/cloudevents+json';

/** The wait before attempt `failed + 1`, after `failed` failed attempts (1 or more). */
export const webhookDelay = (failed: number): number =>
    WEBHOOK_DELAYS_MS[Math.min(failed, WEBHOOK_DELAYS_MS.length) - 1];

export type WebhookState = 'running' | 'retrying' | 'halted' | 'disabled';

/** One subscription as the doors answer it (R17-55), with what only the dev door and `ops` show. */
export interface WebhookView {
    id: string;
    url: string;
    types: string[];
    signatureHeader: string;
    attempts: number;
    state: WebhookState;
    position: number | null;
    lastError: string | null;
    since: string | null;
    createdAt: string;
    tenant: string | null;
    pending: number;
}

// ---- the connection ----

/** A process whose store modules did not open PostgreSQL (`ops`, EventSourcingDB) opens it here. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    // On PostgreSQL the queue shares the event store's database.
    const url = process.env.PG_URL || process.env.POSTGRES_URL;
    if (url === undefined || url === '') throw new Misconfigured('PG_URL must be set: the webhooks live in it');
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    setupEventStore(url, 2);
};

const reading = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return read(query);
};

const writing = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return appends().call(query, WRITE_DEADLINE_MS);
};

const iso = (ms: number): string => new Date(ms).toISOString();

// ---- the tables (blueprint section D) ----

const TABLES = [
    `CREATE TABLE IF NOT EXISTS webhook_subscriptions (
        id TEXT PRIMARY KEY,
        tenant TEXT,
        url TEXT NOT NULL,
        types JSONB NOT NULL,
        signature_header TEXT NOT NULL,
        secret_env TEXT,
        attempts INTEGER NOT NULL,
        state TEXT NOT NULL,
        failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        since TIMESTAMPTZ,
        next_at TIMESTAMPTZ,
        position BIGINT,
        floor_position BIGINT,
        created_at TIMESTAMPTZ NOT NULL,
        created_by TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS webhook_subscriptions_tenant ON webhook_subscriptions (tenant, created_at)',
    `CREATE TABLE IF NOT EXISTS webhook_deliveries (
        subscription_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        seq BIGINT GENERATED ALWAYS AS IDENTITY,
        position BIGINT,
        body BYTEA NOT NULL,
        content_type TEXT NOT NULL,
        PRIMARY KEY (subscription_id, delivery_id)
    )`,
    'CREATE INDEX IF NOT EXISTS webhook_deliveries_order ON webhook_deliveries (subscription_id, seq)',
    // The same table the personal store keeps; an app without personal data gets it here.
    `CREATE TABLE IF NOT EXISTS secrets (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        nonce TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        key_id TEXT
    )`,
];

/** Boot of both roles: the tables, made by the app's role, which owns them (R15-35); without PG_URL exit 78. */
export const prepareWebhooks = async (): Promise<void> => {
    opened();
    const [have] = await reading((sql) =>
        sql`SELECT to_regclass('webhook_subscriptions') IS NOT NULL AND to_regclass('webhook_deliveries') IS NOT NULL
            AND to_regclass('secrets') IS NOT NULL AS present`
    );
    if (have.present === true) return;
    await writing((sql) =>
        sql.unsafe([
            `SELECT set_config('statement_timeout', '0', true), set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
            `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
            ...TABLES,
        ].join(';\n'))
    );
};

// ---- the model: what may be registered, and the newest store position ----

interface QueueModel {
    /** The stored types a subscription may list (R17-52). */
    deliverable: Set<string>;
    /** The newest store position, -1 for an empty store (R17-186: a disabled subscription resumes there). */
    newestPosition: () => Promise<number>;
}

const model: QueueModel = { deliverable: new Set(), newestPosition: () => Promise.resolve(-1) };

/** The generated webhook model sets the deliverable types of the model and how the newest position is read. */
export const configureWebhooks = (given: { deliverable: readonly string[]; newestPosition: () => Promise<number> }) => {
    for (const type of given.deliverable) model.deliverable.add(type);
    model.newestPosition = given.newestPosition;
};

/** A later proposal declares more types deliverable (0020: `notification.<name>`); call at import time. */
export const addDeliverableTypes = (types: readonly string[]): void => {
    for (const type of types) model.deliverable.add(type);
};

/** Whether a subscription may list the stored type. */
export const deliverable = (type: string): boolean => model.deliverable.has(type);

// ---- writing rows: the senders ----

/** One row to write for every subscription that lists `type` and whose tenant scope holds `tenant` (R17-57). */
export interface QueueItem {
    /** The type a subscription must list. */
    type: string;
    /** The record tenant of an event (R15-67), the notification's tenant for 0020; null for none. */
    tenant: string | null;
    /** The delivery id: the store event id for an event; with `perSubscription`, `<key>:<subscription id>`. */
    key: string;
    perSubscription?: boolean;
    /** The store position of an event row; null for a row of another sender. */
    position: number | null;
    body: Uint8Array | string;
    contentType: string;
}

/**
 * R17-58, R17-62: writes the rows of one item in one statement, keyed by (subscription, delivery id) with `ON CONFLICT
 * DO NOTHING`, so a replay writes nothing twice; an event at or below a subscription's delivered position or its start
 * is not written again. A disabled subscription gets nothing. Answers the number of rows written.
 */
export const enqueue = async (item: QueueItem): Promise<number> => {
    const body = typeof item.body === 'string' ? new TextEncoder().encode(item.body) : item.body;
    const rows = await writing((sql) =>
        sql`INSERT INTO webhook_deliveries (subscription_id, delivery_id, position, body, content_type)
            SELECT s.id, ${item.perSubscription === true ? sql`${item.key} || ':' || s.id` : sql`${item.key}`},
                ${item.position}::bigint, ${Buffer.from(body)}, ${item.contentType}
            FROM webhook_subscriptions s
            WHERE s.state <> 'disabled'
                AND s.types @> ${jsonb(sql, [item.type])}::jsonb
                AND s.tenant IS NOT DISTINCT FROM ${item.tenant}::text
                AND (${item.position}::bigint IS NULL
                    OR ${item.position}::bigint > COALESCE(GREATEST(s.position, s.floor_position), -1))
            ORDER BY s.id
            ON CONFLICT (subscription_id, delivery_id) DO NOTHING
            RETURNING subscription_id`
    );
    return rows.length;
};

// ---- the subscription `webhooks` (R17-57 to R17-59) ----

/** A stored event as the feed reads it, in the shape every store answers (`storeEventToNimbusEvent`). */
export interface FedEvent {
    id: string;
    source: string;
    type: string;
    /** The store subject, `/<aggregate>/<record id>`. */
    subject: string;
    time: string;
    data: Record<string, unknown>;
}

/** The record id of a store subject. */
export const recordOf = (subject: string): string => subject.split('/').slice(2).join('/');

/**
 * R17-58: the rows of one deliverable event, keyed by its store event id, the body its envelope built once; `hidden`
 * names the personal, secret and custom fields the envelope leaves out (R17-59), `tenant` is the record tenant.
 */
export const feedWebhookEvent = (event: FedEvent, hidden: readonly string[], tenant: string | null): Promise<number> =>
    enqueue({
        type: event.type,
        tenant,
        key: String(event.id),
        position: Number(event.id),
        body: envelope({ ...event, subject: recordOf(event.subject) }, currentVersion(event.type), hidden),
        contentType: ENVELOPE_TYPE,
    });

// ---- the doors' writes (R17-52 to R17-56) ----

export interface NewWebhook {
    tenant: string | null;
    url: string;
    types: string[];
    signatureHeader: string;
    attempts: number;
    /** The secret to seal under `webhooks/<id>`, or null with `secretEnv`. */
    secret: string | null;
    secretEnv: string | null;
    createdBy: string | null;
}

export const secretKey = (id: string): string => `webhooks/${id}`;

const newId = (): string => 'wh_' + crypto.randomUUID().replaceAll('-', '');

/** R17-54: stores a subscription and its sealed secret in one transaction; null above WEBHOOK_MAX_PER_TENANT. */
export const createWebhook = async (
    given: NewWebhook,
): Promise<{ id: string; createdAt: string } | null> => {
    const id = newId();
    const createdAt = iso(clockNow());
    const sealed = given.secret === null
        ? null
        : await seal({ key: secretKey(id), kind: 'encrypt', value: given.secret });
    const made = await writing((sql) =>
        sql.begin(async (tx) => {
            // One registration of a tenant at a time, so two at once cannot pass the limit together.
            await tx`SELECT pg_advisory_xact_lock(hashtext(${'webhooks:' + (given.tenant ?? '')}))`;
            const [count] = await tx`SELECT count(*)::int AS n FROM webhook_subscriptions
                WHERE tenant IS NOT DISTINCT FROM ${given.tenant}::text`;
            if (Number(count.n) >= WEBHOOK_MAX_PER_TENANT) return false;
            await tx`INSERT INTO webhook_subscriptions (id, tenant, url, types, signature_header, secret_env, attempts,
                    state, failures, created_at, created_by, floor_position)
                VALUES (${id}, ${given.tenant}, ${given.url}, ${jsonb(tx as unknown as Sql, given.types)}::jsonb,
                    ${given.signatureHeader}, ${given.secretEnv}, ${given.attempts}, 'running', 0,
                    ${createdAt}::timestamptz, ${given.createdBy}, NULL)`;
            if (sealed !== null) {
                await tx`INSERT INTO secrets (key, kind, value, nonce, key_id)
                    VALUES (${sealed.key}, ${sealed.kind}, ${sealed.value}, ${sealed.nonce}, ${sealed.keyId ?? null})
                    ON CONFLICT (key) DO UPDATE SET kind = EXCLUDED.kind, value = EXCLUDED.value,
                        nonce = EXCLUDED.nonce, key_id = EXCLUDED.key_id, changed_at = now()`;
            }
            return true;
        })
    );
    return made ? { id, createdAt } : null;
};

const VIEW_COLUMNS = `s.id, s.tenant, s.url, s.types, s.signature_header, s.attempts, s.state, s.position, s.last_error,
    s.since, s.created_at, (SELECT count(*)::int FROM webhook_deliveries d WHERE d.subscription_id = s.id) AS pending`;

const viewOf = (row: Record<string, unknown>): WebhookView => ({
    id: String(row.id),
    url: String(row.url),
    types: row.types as string[],
    signatureHeader: String(row.signature_header),
    attempts: Number(row.attempts),
    state: String(row.state) as WebhookState,
    position: row.position === null ? null : Number(row.position),
    lastError: row.last_error === null ? null : String(row.last_error),
    since: row.since === null ? null : new Date(row.since as Date).toISOString(),
    createdAt: new Date(row.created_at as Date).toISOString(),
    tenant: row.tenant === null ? null : String(row.tenant),
    pending: Number(row.pending ?? 0),
});

/** The subscriptions of one tenant scope, oldest first (R17-55); `every` lists them all (the dev door, `ops`). */
export const listWebhooks = async (scope: { tenant: string | null } | 'every'): Promise<WebhookView[]> => {
    const rows = await reading((sql) =>
        scope === 'every'
            ? sql.unsafe(`SELECT ${VIEW_COLUMNS} FROM webhook_subscriptions s ORDER BY s.created_at, s.id`)
            : sql.unsafe(
                `SELECT ${VIEW_COLUMNS} FROM webhook_subscriptions s WHERE s.tenant IS NOT DISTINCT FROM $1::text
                    ORDER BY s.created_at, s.id`,
                [scope.tenant] as never,
            )
    );
    return (rows as Record<string, unknown>[]).map(viewOf);
};

/** R17-56: the subscription, its secret and its rows go in one transaction; false for an unknown or foreign id. */
export const deleteWebhook = (id: string, tenant: string | null): Promise<boolean> =>
    writing((sql) =>
        sql.begin(async (tx) => {
            const gone = await tx`DELETE FROM webhook_subscriptions
                WHERE id = ${id} AND tenant IS NOT DISTINCT FROM ${tenant}::text RETURNING id`;
            if (gone.length === 0) return false;
            await tx`DELETE FROM webhook_deliveries WHERE subscription_id = ${id}`;
            await tx`DELETE FROM secrets WHERE key = ${secretKey(id)}`;
            return true;
        })
    );

/**
 * R17-56, R17-63, R17-186: a halted subscription starts its head row again at attempt 1; a disabled one starts at the
 * store's newest position with no old row; any other state is left as it is. Null for an unknown id (or one outside
 * the tenant scope).
 */
export const resumeWebhook = async (
    id: string,
    scope: { tenant: string | null } | 'every',
): Promise<WebhookState | null> => {
    const newest = await model.newestPosition();
    const rows = await writing((sql) =>
        sql`UPDATE webhook_subscriptions SET
                failures = CASE WHEN state IN ('halted', 'disabled') THEN 0 ELSE failures END,
                last_error = CASE WHEN state IN ('halted', 'disabled') THEN NULL ELSE last_error END,
                since = CASE WHEN state IN ('halted', 'disabled') THEN NULL ELSE since END,
                next_at = CASE WHEN state IN ('halted', 'disabled') THEN NULL ELSE next_at END,
                floor_position = CASE WHEN state = 'disabled'
                    THEN GREATEST(COALESCE(floor_position, -1), ${newest}::bigint) ELSE floor_position END,
                state = CASE WHEN state IN ('halted', 'disabled') THEN 'running' ELSE state END
            WHERE id = ${id} ${scope === 'every' ? sql`` : sql`AND tenant IS NOT DISTINCT FROM ${scope.tenant}::text`}
            RETURNING state`
    );
    return rows.length === 0 ? null : String(rows[0].state) as WebhookState;
};

// ---- the sender (R17-60 to R17-62) ----

/** Lowercase hex HMAC-SHA256 of the raw body under the secret: what 0010's inbound `signature_ok` checks. */
export const signature = async (secret: string, body: Uint8Array): Promise<string> => {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, new Uint8Array(body));
    return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const secretOf = async (id: string, secretEnv: string | null): Promise<string | null> => {
    if (secretEnv !== null) {
        const value = process.env[secretEnv];
        return value === undefined || value === '' ? null : value;
    }
    const [row] = await reading((sql) =>
        sql`SELECT key, kind, value, nonce, key_id AS "keyId" FROM secrets WHERE key = ${secretKey(id)}`
    );
    if (row === undefined) return null;
    return await open(row as never);
};

/** The host of a URL only: a path or a query may hold a token (R17-61). */
const hostOnly = (url: string): string => URL.canParse(url) ? new URL(url).host : '-';

type Claimed = {
    id: string;
    url: string;
    signatureHeader: string;
    secretEnv: string | null;
    attempts: number;
    failures: number;
    lease: string;
};

// An attempt holds its subscription this long; a crash frees it after, and the head row goes again (R17-62).
const LEASE_MS = 30_000;

/** Subscriptions with a row that may go now (not halted, disabled or waiting). */
const due = (now: string): Promise<string[]> =>
    reading((sql) =>
        sql`SELECT s.id FROM webhook_subscriptions s
            WHERE s.state IN ('running', 'retrying') AND (s.next_at IS NULL OR s.next_at <= ${now}::timestamptz)
                AND EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.subscription_id = s.id)
            ORDER BY s.id`
    ).then((rows) => rows.map((row) => String(row.id)));

const claim = async (id: string, now: number): Promise<Claimed | null> => {
    const lease = iso(now + LEASE_MS);
    const rows = await writing((sql) =>
        sql`UPDATE webhook_subscriptions SET next_at = ${lease}::timestamptz
            WHERE id = ${id} AND state IN ('running', 'retrying')
                AND (next_at IS NULL OR next_at <= ${iso(now)}::timestamptz)
            RETURNING id, url, signature_header, secret_env, attempts, failures, next_at`
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
        id,
        url: String(row.url),
        signatureHeader: String(row.signature_header),
        secretEnv: row.secret_env === null ? null : String(row.secret_env),
        attempts: Number(row.attempts),
        failures: Number(row.failures),
        lease: new Date(row.next_at as Date).toISOString(),
    };
};

type Head = { deliveryId: string; body: Uint8Array; contentType: string; position: number | null };

const headOf = async (id: string): Promise<Head | null> => {
    const [row] = await reading((sql) =>
        sql`SELECT delivery_id, body, content_type, position FROM webhook_deliveries
            WHERE subscription_id = ${id} ORDER BY seq LIMIT 1`
    );
    if (row === undefined) return null;
    return {
        deliveryId: String(row.delivery_id),
        body: new Uint8Array(row.body as Uint8Array),
        contentType: String(row.content_type),
        position: row.position === null ? null : Number(row.position),
    };
};

const delivered = (held: Claimed, head: Head): Promise<unknown> =>
    writing((sql) =>
        sql`WITH gone AS (
                DELETE FROM webhook_deliveries WHERE subscription_id = ${held.id} AND delivery_id = ${head.deliveryId}
                RETURNING position
            )
            UPDATE webhook_subscriptions SET state = 'running', failures = 0, last_error = NULL, since = NULL,
                next_at = NULL, position = COALESCE((SELECT position FROM gone), position)
            WHERE id = ${held.id} AND next_at = ${held.lease}::timestamptz`
    );

/** Writes a failed attempt; true when it halted the subscription. */
const failedAttempt = async (held: Claimed, head: Head, reason: string, now: number): Promise<boolean> => {
    const attempt = held.failures + 1;
    const halts = attempt >= held.attempts;
    const error = `webhook ${held.id}: ${reason}`;
    const rows = await writing((sql) =>
        sql`UPDATE webhook_subscriptions SET failures = ${attempt}, last_error = ${error},
                state = ${halts ? 'halted' : 'retrying'},
                since = CASE WHEN ${halts} OR state = 'running' THEN ${iso(now)}::timestamptz ELSE since END,
                next_at = ${halts ? null : iso(now + webhookDelay(attempt))}::timestamptz
            WHERE id = ${held.id} AND next_at = ${held.lease}::timestamptz
            RETURNING id`
    );
    if (halts && rows.length > 0) {
        getLogger().critical({
            category: 'Webhooks',
            message: `webhook ${held.id} halted at delivery ${head.deliveryId} after ${attempt} attempts: ${reason} ` +
                `(host ${hostOnly(held.url)}); ops retry webhook:${held.id} or ops skip webhook:${held.id} ` +
                head.deliveryId,
        });
    }
    return halts && rows.length > 0;
};

/** Frees a held subscription without an attempt (its head row went meanwhile). */
const release = (held: Claimed): Promise<unknown> =>
    writing((sql) =>
        sql`UPDATE webhook_subscriptions SET next_at = NULL WHERE id = ${held.id} AND next_at = ${held.lease}::timestamptz`
    );

/** Tests only: certificates a test receiver signs with. */
let testCaCerts: string[] | undefined;
export const setWebhookCaCerts = (certs: string[] | undefined): void => void (testCaCerts = certs);

/** One attempt of the head row of a held subscription (R17-60), in its span `webhook.deliver` (R17-81). */
const attemptHead = async (held: Claimed): Promise<void> => {
    const head = await headOf(held.id);
    if (head === null) return void await release(held);
    const attempt = held.failures + 1;
    const attributes = {
        'http.request.method': 'POST',
        'server.address': URL.canParse(held.url) ? new URL(held.url).hostname : '',
        'esdm.attempt': attempt,
        'esdm.delivery.id': head.deliveryId,
    };
    await span('webhook.deliver', 'client', attributes, async (open) => {
        let reason: string | null = null;
        try {
            const secret = await secretOf(held.id, held.secretEnv);
            // A secretEnv whose variable is gone signs nothing: the attempt fails without a call.
            if (secret === null) throw new SendFailed('secret');
            const status = await pinnedPost({
                url: held.url,
                headers: {
                    'Content-Type': head.contentType,
                    [held.signatureHeader]: await signature(secret, head.body),
                    'Idempotency-Key': head.deliveryId,
                    'Webhook-Attempt': String(attempt),
                },
                body: head.body,
                ...(testCaCerts === undefined ? {} : { caCerts: testCaCerts }),
            });
            open.set({ 'http.response.status_code': status });
            if (status < 200 || status > 299) reason = `HTTP ${status}`;
        } catch (error) {
            reason = error instanceof SendFailed ? error.reason : 'reset';
        }
        open.set({ 'esdm.outcome': reason === null ? 'sent' : 'failed' });
        if (reason === null) {
            await delivered(held, head);
            return count('esdm_webhook_deliveries_total', { outcome: 'delivered' });
        }
        const halted = await failedAttempt(held, head, reason, clockNow());
        count('esdm_webhook_deliveries_total', { outcome: halted ? 'halted' : 'failed' });
    });
};

/** R17-186: halted past WEBHOOK_HALT_RETAIN_MS on the app clock is disabled, its rows removed. */
export const disableStale = async (now: number = clockNow()): Promise<number> => {
    const cut = iso(now - WEBHOOK_HALT_RETAIN_MS);
    const off = await writing((sql) =>
        sql.begin(async (tx) => {
            const ids = await tx`UPDATE webhook_subscriptions SET state = 'disabled', next_at = NULL
                WHERE state = 'halted' AND since <= ${cut}::timestamptz RETURNING id`;
            const out: { id: string; removed: number }[] = [];
            for (const row of ids) {
                const gone = await tx`DELETE FROM webhook_deliveries WHERE subscription_id = ${row.id} RETURNING seq`;
                out.push({ id: String(row.id), removed: gone.length });
            }
            return out;
        })
    );
    for (const { id, removed } of off) {
        getLogger().critical({
            category: 'Webhooks',
            message: `webhook ${id} is disabled after ${WEBHOOK_HALT_RETAIN_MS} ms halted; ${removed} rows removed`,
        });
    }
    return off.length;
};

/** One pass of the sender: disables stale halts, then starts one attempt per due subscription not already held. */
export const sendDue = async (
    held: Set<string> = new Set(),
    running: Set<Promise<void>> = new Set(),
): Promise<void> => {
    await disableStale();
    const now = clockNow();
    for (const id of await due(iso(now))) {
        if (held.has(id)) continue;
        const claimed = await claim(id, now);
        if (claimed === null) continue;
        held.add(id);
        const work: Promise<void> = attemptHead(claimed)
            .catch((error) =>
                getLogger().error({ category: 'Webhooks', message: `webhook ${id}: the attempt broke`, error })
            )
            .finally(() => {
                held.delete(id);
                running.delete(work);
            });
        running.add(work);
    }
};

/** The worker loop of the signed delivery (role `worker` or `all`); `stop` waits for the attempts in flight. */
export const startWebhookSender = (): { stop(): Promise<void> } => {
    const held = new Set<string>();
    const running = new Set<Promise<void>>();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pass: Promise<void> = Promise.resolve();
    const tick = () => {
        pass = sendDue(held, running)
            .catch((error) =>
                getLogger().warn({ category: 'Webhooks', message: 'the webhook sender could not read its rows', error })
            )
            .finally(() => {
                if (!stopped) timer = setTimeout(tick, WEBHOOK_POLL_MS);
            });
    };
    tick();
    return {
        stop: async () => {
            stopped = true;
            clearTimeout(timer);
            await pass;
            await Promise.allSettled([...running]);
        },
    };
};

// ---- health and ops (R17-63, R17-64, R17-186) ----

/** `/health` `webhooks`: the halted ones with their head row, the disabled ones; never a status of its own. */
export const webhookHealth = async (): Promise<{
    halted: { id: string; delivery: string | null; error: string | null; since: string | null }[];
    disabled: { id: string; since: string | null }[];
}> => {
    const rows = await reading((sql) =>
        sql`SELECT s.id, s.state, s.last_error, s.since,
                (SELECT d.delivery_id FROM webhook_deliveries d WHERE d.subscription_id = s.id ORDER BY d.seq LIMIT 1)
                    AS delivery
            FROM webhook_subscriptions s WHERE s.state IN ('halted', 'disabled') ORDER BY s.since, s.id`
    );
    const since = (row: Record<string, unknown>) =>
        row.since === null ? null : new Date(row.since as Date).toISOString();
    return {
        halted: rows.filter((row) => row.state === 'halted').slice(0, HALTED_LIST_CAP).map((row) => ({
            id: String(row.id),
            delivery: row.delivery === null ? null : String(row.delivery),
            error: row.last_error === null ? null : String(row.last_error),
            since: since(row),
        })),
        disabled: rows.filter((row) => row.state === 'disabled').slice(0, HALTED_LIST_CAP).map((row) => ({
            id: String(row.id),
            since: since(row),
        })),
    };
};

type OpsAnswer = { code: number; body: unknown };

const unknownWebhook = (id: string): OpsAnswer => ({
    code: 2,
    body: { error: 'UNKNOWN_SUBSCRIPTION', message: `no webhook ${id}; ops status lists them` },
});

/** `ops skip webhook:<id> <delivery id>`: only the head row of a halted subscription; clears the halt. */
export const skipWebhookRow = async (id: string, deliveryId: string): Promise<OpsAnswer> => {
    const done = await writing((sql) =>
        sql.begin(async (tx) => {
            const [sub] = await tx`SELECT state FROM webhook_subscriptions WHERE id = ${id} FOR UPDATE`;
            if (sub === undefined) return 'unknown';
            const [head] = await tx`SELECT delivery_id, position FROM webhook_deliveries
                WHERE subscription_id = ${id} ORDER BY seq LIMIT 1`;
            if (sub.state !== 'halted' || head === undefined || head.delivery_id !== deliveryId) return 'wrong';
            await tx`DELETE FROM webhook_deliveries WHERE subscription_id = ${id} AND delivery_id = ${deliveryId}`;
            await tx`UPDATE webhook_subscriptions SET state = 'running', failures = 0, last_error = NULL, since = NULL,
                next_at = NULL, floor_position = GREATEST(floor_position, ${head.position}::bigint) WHERE id = ${id}`;
            return 'skipped';
        })
    );
    if (done === 'unknown') return unknownWebhook(id);
    if (done === 'wrong') {
        return {
            code: 1,
            body: { error: 'WRONG_EVENT', message: `${deliveryId} is not the head row of the halted webhook ${id}` },
        };
    }
    return { code: 0, body: { skipped: `webhook:${id}`, delivery: deliveryId } };
};

/** The `webhook:` target of `ops status|retry|skip` (R17-63). */
export const webhookOps = {
    status: async (): Promise<unknown> =>
        (await listWebhooks('every')).map(({ id, tenant, state, pending, lastError, since, position }) => ({
            id,
            tenant,
            state,
            pending,
            position,
            lastError,
            since,
        })),
    retry: async (id: string): Promise<OpsAnswer> => {
        const state = await resumeWebhook(id, 'every');
        return state === null ? unknownWebhook(id) : { code: 0, body: { retried: `webhook:${id}`, state } };
    },
    skip: skipWebhookRow,
};
