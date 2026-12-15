// The outside channels of 0020 (R17-30, R17-31, R17-38 to R17-44, R17-156): the delivery worker that sends the rows
// the subscription wrote, the push subscriptions and chat targets with their sealed URLs, the ops verb, the health
// and dev views, and the feed of new inbox items for the live stream. The generated src/notifyChannels.ts
// configures it with the calls, queries and host reads of the model.

import { Buffer } from 'node:buffer';
import process from 'node:process';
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
import {
    eventOf,
    type Fed,
    itemId,
    localeOf,
    onForgetRecipient,
    type Rendered,
    renderNotice,
    renderRows,
    setRecipientFilter,
    setTargetSource,
    specNamed,
} from './notifyFeed.ts';
import { open, seal } from './secrets.ts';
import { clockNow } from '../shared/clock.ts';
import { subscriptionDocs } from '../shared/cursor.ts';
import { Misconfigured } from '../shared/errors.ts';
import { delay, describe, sleep } from '../shared/failure.ts';
import { storedTypes } from '../shared/upcast.ts';
import { pinnedPost, SendFailed } from '../shared/urlCheck.ts';
import {
    encryptPush,
    publicKeyText,
    pushHeaders,
    pushPayload,
    readVapid,
    VAPID_KEY_ENV,
    VAPID_SUBJECT_ENV,
    type VapidKeys,
} from '../shared/webPush.ts';

// ---- the constants of 0020 ----

export const NOTIFY_ATTEMPTS = 5;
export const NOTIFY_MAX_AGE_MS = 86_400_000;
export const NOTIFY_BATCH = 100;
export const PUSH_SUBSCRIPTIONS_MAX = 10;
export const CHAT_TARGETS_MAX = 20;
/** How often the worker looks for due rows. */
export const NOTIFY_POLL_MS = 500;
/** A row being sent is held this long (its `next_at` moved ahead), so a dead worker's row is sent again after it. */
export const NOTIFY_LEASE_MS = 30_000;
/** How many rows of one pass are sent at the same time. */
export const NOTIFY_PARALLEL = 4;
/** An answer that a later attempt gets past, like one that never came (R11-7). */
export const NOTIFY_TRANSIENT_STATUSES: readonly number[] = [429, 502, 503, 504];
/** How far back the stream feed looks for inbox rows that committed late. */
export const NOTIFY_STREAM_LOOKBACK_MS = 60_000;
export const NOTIFY_STREAM_POLL_MS = 500;

type Rec = Record<string, unknown>;

// ---- what the generated module gives ----

/** The directory row of a recipient as the mail address query calls it (R17-39). */
export interface Recipient {
    subject: string;
    tenant: string | null;
    actors: string[];
}

export interface MailChannel {
    /** The outbound call of `call`, its body reading `mail`. */
    send(input: { mail: Rec; key: string }): Promise<number>;
    /** The address of `address` (the query called as the recipient), else the own sign-in name; null for none. */
    address(recipient: Recipient): Promise<string | null>;
}

export interface FeedChannel {
    host: string;
    /** The host's `feed` call, its params and body reading `feed`. */
    send(input: { feed: Rec; key: string }): Promise<number>;
    /** R17-156: the host user of a recipient: an unlinked `<host>:<user>` subject, or its `host-accounts` row. */
    user(subject: string): Promise<string | null>;
    /** The organisation of the notification's tenant in `host-tenants`. */
    organisation(tenant: string | null): Promise<string | null>;
    /** The subjects among these that the host can reach. */
    reachable(subjects: readonly string[]): Promise<Set<string>>;
}

/** What the generated module hands the worker: the calls and reads of the model. */
export interface ChannelModel {
    /** The stored event source of the app: the CloudEvent `source` of a webhook hand-off. */
    source: string;
    mail: Readonly<Record<string, MailChannel>>;
    feed: Readonly<Record<string, FeedChannel>>;
    /** The notifications with a chat channel, by name. */
    chat: readonly string[];
    push: boolean;
    /** The signed queue of 0015, null in an app without one. */
    enqueue:
        | ((item: {
            type: string;
            tenant: string | null;
            key: string;
            perSubscription: boolean;
            position: null;
            body: string;
            contentType: string;
        }) => Promise<number>)
        | null;
    /** R17-31: the stored types each notification's subscription reads, and its handler for a rewind. */
    feeds: Readonly<Record<string, { types: readonly string[]; handle(stored: unknown): Promise<void> }>>;
    /** The store's feed and head, for a rewind and the `behind` count. */
    observe(
        after: number | null,
        filter: { subject: string; types: readonly string[] },
        signal: AbortSignal,
    ): AsyncIterable<unknown>;
    head(): Promise<number | null>;
}

const model: ChannelModel = {
    source: '',
    mail: {},
    feed: {},
    chat: [],
    push: false,
    enqueue: null,
    feeds: {},
    observe: async function* () {},
    head: () => Promise.resolve(null),
};

/** The subscription id of a notification (R17-28). */
const subscriptionOf = (name: string): string => `notification:${name}`;

/** Called by the generated src/notifyChannels.ts at import, in every isolate and role. */
export const configureChannels = (given: ChannelModel): void => {
    Object.assign(model, given);
    // R17-42, R17-43: one chat row per target of the tenant that lists the notification.
    if (given.chat.length > 0) setTargetSource('chat', chatTargetsFor);
    // R17-156: the host feed reaches the host's users only.
    if (Object.keys(given.feed).length > 0) {
        setRecipientFilter('host-feed', (spec, subjects) => {
            const channel = given.feed[spec.name];
            return channel === undefined ? Promise.resolve(new Set()) : channel.reachable(subjects);
        });
    }
    // R17-45: a forgotten recipient loses its push subscriptions and their sealed endpoints.
    if (given.push) onForgetRecipient(forgetPush);
};

export const channelModel = (): ChannelModel => model;

// ---- the connection ----

/** A process whose store modules did not open PostgreSQL (`ops`, EventSourcingDB) opens it here. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    const url = process.env.PG_URL || process.env.POSTGRES_URL;
    if (url === undefined || url === '') throw new Misconfigured('PG_URL must be set: the notifications live in it');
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
const isoOf = (value: unknown): string => new Date(value as string).toISOString();

// ---- the tables (blueprint section D) ----

const TABLES = [
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
        id UUID PRIMARY KEY,
        subject TEXT NOT NULL,
        origin TEXT NOT NULL,
        secret_key TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS push_subscriptions_subject ON push_subscriptions (subject)',
    `CREATE TABLE IF NOT EXISTS chat_targets (
        id UUID PRIMARY KEY,
        tenant TEXT NOT NULL,
        platform TEXT NOT NULL,
        secret_key TEXT NOT NULL,
        notifications JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS chat_targets_tenant ON chat_targets (tenant)',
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

/** Boot of both roles, after the tables of the subscription: the push and chat tables (R17-41, R17-42). */
export const prepareChannels = async (): Promise<void> => {
    opened();
    const [have] = await reading((sql) =>
        sql`SELECT to_regclass('push_subscriptions') IS NOT NULL AND to_regclass('chat_targets') IS NOT NULL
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

// ---- VAPID (R17-40) ----

let vapid: VapidKeys | null = null;

/** The VAPID settings; a missing or bad one is a misconfiguration (exit 78 at boot). */
export const vapidKeys = (): VapidKeys => {
    if (vapid !== null) return vapid;
    const read = readVapid(process.env[VAPID_KEY_ENV] ?? '', process.env[VAPID_SUBJECT_ENV] ?? '');
    if (typeof read === 'string') throw new Misconfigured(read);
    vapid = read;
    return vapid;
};

/** At boot of both roles: a push model does not start without its VAPID settings. */
export const checkVapid = (): void => void vapidKeys();

/** `GET /notifications/push-key`: the VAPID public key. */
export const pushKey = (): string => publicKeyText(vapidKeys());

// ---- the push subscriptions (R17-41) ----

export interface PushEndpoint {
    endpoint: string;
    p256dh: string;
    auth: string;
}

const pushSecret = (id: string): string => `notifications/push/${id}`;
const chatSecret = (id: string): string => `notifications/chat/${id}`;

const sealedOf = (row: Rec) => ({
    key: String(row.key),
    kind: String(row.kind) as 'encrypt',
    value: String(row.value),
    nonce: row.nonce === null ? null : String(row.nonce),
    keyId: row.key_id === null ? null : String(row.key_id),
});

const upsertSecret = (tx: Sql, sealed: Awaited<ReturnType<typeof seal>>) =>
    tx`INSERT INTO secrets (key, kind, value, nonce, key_id)
        VALUES (${sealed.key}, ${sealed.kind}, ${sealed.value}, ${sealed.nonce}, ${sealed.keyId ?? null})
        ON CONFLICT (key) DO UPDATE SET kind = EXCLUDED.kind, value = EXCLUDED.value, nonce = EXCLUDED.nonce,
            key_id = EXCLUDED.key_id, changed_at = now()`;

/** The subscriptions of a subject with their opened endpoints and keys. */
export const pushSubscriptionsOf = async (subject: string): Promise<({ id: string } & PushEndpoint)[]> => {
    const rows = await reading((sql) =>
        sql`SELECT p.id::text AS id, s.key, s.kind, s.value, s.nonce, s.key_id
            FROM push_subscriptions p JOIN secrets s ON s.key = p.secret_key
            WHERE p.subject = ${subject} ORDER BY p.created_at, p.id`
    );
    const out: ({ id: string } & PushEndpoint)[] = [];
    for (const row of rows) {
        const text = await open(sealedOf(row));
        if (text === null) continue;
        out.push({ id: String(row.id), ...(JSON.parse(text) as PushEndpoint) });
    }
    return out;
};

/** R17-41: stores a subscription; the same endpoint again replaces the old row; null above the limit. */
export const addPushSubscription = async (subject: string, given: PushEndpoint): Promise<string | null> => {
    const same = (await pushSubscriptionsOf(subject)).filter((row) => row.endpoint === given.endpoint);
    const id = crypto.randomUUID();
    const sealed = await seal({ key: pushSecret(id), kind: 'encrypt', value: JSON.stringify(given) });
    const now = iso(clockNow());
    return await writing((sql) =>
        sql.begin(async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(hashtext(${'push:' + subject}))`;
            for (const old of same) {
                await tx`DELETE FROM push_subscriptions WHERE id = ${old.id}::uuid AND subject = ${subject}`;
                await tx`DELETE FROM secrets WHERE key = ${pushSecret(old.id)}`;
            }
            const [count] = await tx`SELECT count(*)::int AS n FROM push_subscriptions WHERE subject = ${subject}`;
            if (Number(count.n) >= PUSH_SUBSCRIPTIONS_MAX) return null;
            await upsertSecret(tx as unknown as Sql, sealed);
            await tx`INSERT INTO push_subscriptions (id, subject, origin, secret_key, created_at)
                VALUES (${id}::uuid, ${subject}, ${new URL(given.endpoint).origin}, ${sealed.key},
                    ${now}::timestamptz)`;
            return id;
        })
    );
};

/** `GET /notifications/push-subscriptions`: the origin only, never the endpoint. */
export const listPushSubscriptions = async (
    subject: string,
): Promise<{ id: string; origin: string; createdAt: string }[]> =>
    (await reading((sql) =>
        sql`SELECT id::text AS id, origin, created_at FROM push_subscriptions WHERE subject = ${subject}
            ORDER BY created_at, id`
    )).map((row) => ({ id: String(row.id), origin: String(row.origin), createdAt: isoOf(row.created_at) }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Removes one subscription with its secret; false for an unknown id or one of another subject. */
export const deletePushSubscription = async (subject: string | null, id: string): Promise<boolean> => {
    if (!UUID.test(id)) return false;
    return await writing((sql) =>
        sql.begin(async (tx) => {
            const gone = subject === null
                ? await tx`DELETE FROM push_subscriptions WHERE id = ${id}::uuid RETURNING secret_key`
                : await tx`DELETE FROM push_subscriptions WHERE id = ${id}::uuid AND subject = ${subject}
                    RETURNING secret_key`;
            if (gone.length === 0) return false;
            await tx`DELETE FROM secrets WHERE key = ${String(gone[0].secret_key)}`;
            return true;
        })
    );
};

/** R17-45: every subscription of a forgotten subject goes, with its secret. */
export const forgetPush = async (subject: string): Promise<void> => {
    await writing((sql) =>
        sql.begin(async (tx) => {
            const gone = await tx`DELETE FROM push_subscriptions WHERE subject = ${subject} RETURNING secret_key`;
            for (const row of gone) await tx`DELETE FROM secrets WHERE key = ${String(row.secret_key)}`;
        })
    );
};

// ---- the chat targets (R17-42) ----

export const CHAT_PLATFORMS: readonly string[] = ['slack', 'teams', 'mattermost'];

/** R17-42: stores a target of the tenant with its sealed URL; null above CHAT_TARGETS_MAX. */
export const addChatTarget = async (
    tenant: string,
    given: { platform: string; url: string; notifications: string[] },
): Promise<{ id: string } | null> => {
    const id = crypto.randomUUID();
    const sealed = await seal({ key: chatSecret(id), kind: 'encrypt', value: given.url });
    const now = iso(clockNow());
    return await writing((sql) =>
        sql.begin(async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(hashtext(${'chat:' + tenant}))`;
            const [count] = await tx`SELECT count(*)::int AS n FROM chat_targets WHERE tenant = ${tenant}`;
            if (Number(count.n) >= CHAT_TARGETS_MAX) return null;
            await upsertSecret(tx as unknown as Sql, sealed);
            await tx`INSERT INTO chat_targets (id, tenant, platform, secret_key, notifications, created_at)
                VALUES (${id}::uuid, ${tenant}, ${given.platform}, ${sealed.key},
                    ${jsonb(tx as unknown as Sql, given.notifications)}::jsonb, ${now}::timestamptz)`;
            return { id };
        })
    );
};

/** `GET /notifications/chat-targets`: the tenant's targets without their URLs. */
export const listChatTargets = async (
    tenant: string,
): Promise<{ id: string; platform: string; notifications: string[]; createdAt: string }[]> =>
    (await reading((sql) =>
        sql`SELECT id::text AS id, platform, notifications, created_at FROM chat_targets WHERE tenant = ${tenant}
            ORDER BY created_at, id`
    )).map((row) => ({
        id: String(row.id),
        platform: String(row.platform),
        notifications: row.notifications as string[],
        createdAt: isoOf(row.created_at),
    }));

/** Removes one target of the tenant with its secret; false for an unknown or foreign id. */
export const deleteChatTarget = async (tenant: string, id: string): Promise<boolean> => {
    if (!UUID.test(id)) return false;
    return await writing((sql) =>
        sql.begin(async (tx) => {
            const gone = await tx`DELETE FROM chat_targets WHERE id = ${id}::uuid AND tenant = ${tenant}
                RETURNING secret_key`;
            if (gone.length === 0) return false;
            await tx`DELETE FROM secrets WHERE key = ${String(gone[0].secret_key)}`;
            return true;
        })
    );
};

/** The targets of a tenant that list the notification, by id (the delivery rows of R17-43). */
export const chatTargetsFor = async (notification: string, tenant: string | null): Promise<string[]> =>
    tenant === null ? [] : (await reading((sql) =>
        sql`SELECT id::text AS id FROM chat_targets
            WHERE tenant = ${tenant} AND notifications @> ${jsonb(sql, [notification])}::jsonb ORDER BY id`
    )).map((row) => String(row.id));

/** One target with its opened URL; null when it is gone. */
const chatTarget = async (id: string): Promise<{ platform: string; url: string } | null> => {
    if (!UUID.test(id)) return null;
    const [row] = await reading((sql) =>
        sql`SELECT c.platform, s.key, s.kind, s.value, s.nonce, s.key_id
            FROM chat_targets c JOIN secrets s ON s.key = c.secret_key WHERE c.id = ${id}::uuid`
    );
    if (row === undefined) return null;
    const url = await open(sealedOf(row));
    return url === null ? null : { platform: String(row.platform), url };
};

/** R17-43: the fixed body of a post, in the template's `default-locale`. */
export const chatBody = (platform: string, rendered: { title: string; text: string; link: string | null }): unknown => {
    if (platform === 'teams') {
        return {
            type: 'message',
            attachments: [{
                contentType: 'application/vnd.microsoft.card.adaptive',
                content: {
                    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
                    type: 'AdaptiveCard',
                    version: '1.4',
                    body: [
                        { type: 'TextBlock', text: rendered.title, weight: 'Bolder', wrap: true },
                        { type: 'TextBlock', text: rendered.text, wrap: true },
                    ],
                    ...(rendered.link === null
                        ? {}
                        : { actions: [{ type: 'Action.OpenUrl', title: 'Open', url: rendered.link }] }),
                },
            }],
        };
    }
    return {
        text: [`*${rendered.title}*`, rendered.text, ...(rendered.link === null ? [] : [rendered.link])].join('\n'),
    };
};

// ---- the directory as the address query reads it (R17-39) ----

/** The recipient as its directory row of the tenant has it, else any row of the subject. */
export const directoryRecipient = async (subject: string, tenant: string | null): Promise<Recipient> => {
    const rows = await reading((sql) =>
        sql`SELECT tenant, actors FROM notification_directory WHERE subject = ${subject}
            ORDER BY (tenant = ${tenant ?? ''}) DESC, seen_at DESC LIMIT 1`
    );
    const row = rows[0];
    if (row === undefined) return { subject, tenant, actors: [] };
    return {
        subject,
        tenant: row.tenant === '' ? null : String(row.tenant),
        actors: Array.isArray(row.actors) ? (row.actors as unknown[]).map(String) : [],
    };
};

// ---- the delivery worker (R17-30) ----

interface DeliveryRow {
    key: string;
    notification: string;
    eventId: string;
    subject: string;
    tenant: string | null;
    channel: string;
    recipient: string | null;
    target: string | null;
    attempts: number;
    createdAt: number;
}

/** The end of one attempt: sent, gone (404 or 410 of a push service), skipped, or a failure that may pass. */
export type Outcome =
    | { kind: 'sent' }
    | { kind: 'gone' }
    | { kind: 'skipped'; reason: string }
    | { kind: 'transient'; error: string }
    | { kind: 'failed'; error: string };

const SENT: Outcome = { kind: 'sent' };

/** An answer status as an outcome: 2xx sent, R11-7 transient, anything else a failure that counts. */
export const statusOutcome = (status: number): Outcome =>
    status >= 200 && status < 300
        ? SENT
        : NOTIFY_TRANSIENT_STATUSES.includes(status)
        ? { kind: 'transient', error: `HTTP ${status}` }
        : { kind: 'failed', error: `HTTP ${status}` };

/** A failed outbound call of 0010 (`CallFailed`): transient only when no attempt got an answer that counts. */
const callOutcome = (error: unknown): Outcome => {
    const failed = error as { name?: string; transient?: unknown; message?: string };
    if (failed?.name !== 'CallFailed') throw error;
    // The message names the call and its path with holes, never the filled URL.
    const text = String(failed.message ?? 'the call failed');
    return failed.transient === true ? { kind: 'transient', error: text } : { kind: 'failed', error: text };
};

const sendCall = async (work: () => Promise<number>): Promise<Outcome> => {
    try {
        await work();
        return SENT;
    } catch (error) {
        return callOutcome(error);
    }
};

/** A POST to a sealed URL, its address checked (R17-44); no answer at all is transient. */
const post = async (url: string, headers: Record<string, string>, body: Uint8Array): Promise<Outcome> => {
    try {
        return statusOutcome(await pinnedPost({ url, headers, body }));
    } catch (error) {
        if (error instanceof SendFailed) {
            return error.reason === 'blocked'
                ? { kind: 'failed', error: 'blocked address' }
                : { kind: 'transient', error: error.reason };
        }
        throw error;
    }
};

const EMPTY = (row: DeliveryRow): Fed => ({ id: row.eventId, type: '', subject: row.subject, data: {}, caller: {} });

const rendered = async (row: DeliveryRow, locale: string | null): Promise<Rendered | null> => {
    const spec = specNamed(row.notification);
    if (spec === undefined) return null;
    const fed = await eventOf(row.subject, row.eventId) ?? EMPTY(row);
    return renderNotice(spec, fed, row.recipient ?? '', locale);
};

const recordOf = (subject: string): string => subject.split('/').slice(2).join('/');

/** R17-44: the recipients of one notified event, the subjects of its inbox and delivery rows. */
const recipientsOf = async (row: DeliveryRow): Promise<string[]> =>
    (await reading((sql) =>
        sql`SELECT recipient FROM notification_inbox WHERE notification = ${row.notification}
                AND event_id = ${row.eventId}
            UNION SELECT recipient FROM notification_deliveries WHERE notification = ${row.notification}
                AND event_id = ${row.eventId} AND recipient IS NOT NULL
            ORDER BY recipient`
    )).map((r) => String(r.recipient));

/** R17-44: the CloudEvent of a webhook hand-off, keys in a fixed order. */
export const handOffBody = (
    row: { key: string; notification: string; subject: string; createdAt: number },
    words: Rendered,
    recipients: readonly string[],
    source: string,
): string =>
    JSON.stringify({
        specversion: '1.0',
        id: row.key,
        source,
        type: `notification.${row.notification}`,
        subject: recordOf(row.subject),
        time: iso(row.createdAt),
        datacontenttype: 'application/json',
        data: {
            notification: row.notification,
            title: words.title,
            text: words.text,
            link: words.link,
            locale: words.locale,
            recipients,
        },
    });

const skippedFor = (reason: string): Outcome => ({ kind: 'skipped', reason });

/** One attempt of one row, by its channel. */
const attempt = async (row: DeliveryRow): Promise<Outcome> => {
    if (specNamed(row.notification) === undefined) return skippedFor('the model has no such notification');
    if (row.channel === 'mail') {
        const channel = model.mail[row.notification];
        if (channel === undefined) return skippedFor('the notification has no mail call');
        const words = (await rendered(row, await localeOf(row.recipient!)))!;
        const to = await channel.address(await directoryRecipient(row.recipient!, row.tenant));
        if (to === null) return skippedFor('the recipient has no address');
        const text = words.link === null ? words.text : `${words.text}\n\n${words.link}`;
        const mail = { to, subject: words.title, text, html: words.html, locale: words.locale, sender: null };
        return await sendCall(() => channel.send({ mail, key: row.key }));
    }
    if (row.channel === 'host-feed') {
        const channel = model.feed[row.notification];
        if (channel === undefined) return skippedFor('the notification has no host feed');
        const user = await channel.user(row.recipient!);
        const organisation = await channel.organisation(row.tenant);
        if (user === null || organisation === null) return skippedFor('the host knows no organisation of the tenant');
        const words = (await rendered(row, await localeOf(row.recipient!)))!;
        const feed = {
            user,
            organisation,
            title: words.title,
            text: words.text,
            link: words.link,
            locale: words.locale,
        };
        return await sendCall(() => channel.send({ feed, key: row.key }));
    }
    if (row.channel === 'push') {
        const subscriptions = await pushSubscriptionsOf(row.recipient!);
        if (subscriptions.length === 0) return skippedFor('the recipient has no push subscription');
        const words = (await rendered(row, await localeOf(row.recipient!)))!;
        const payload = new TextEncoder().encode(pushPayload({
            id: itemId(row.notification, row.eventId, row.recipient!),
            title: words.title,
            text: words.text,
            link: words.link,
        }));
        const keys = vapidKeys();
        const outcomes: Outcome[] = [];
        for (const subscription of subscriptions) {
            const body = encryptPush(payload, {
                p256dh: new Uint8Array(Buffer.from(subscription.p256dh, 'base64url')),
                auth: new Uint8Array(Buffer.from(subscription.auth, 'base64url')),
            });
            const headers = pushHeaders(subscription.endpoint, row.key, Date.now() / 1000, keys);
            const outcome = await post(subscription.endpoint, headers, body);
            if (outcome.kind === 'failed' && /^HTTP (404|410)$/.test(outcome.error)) {
                // R17-40: the push service forgot the subscription; so does the app.
                await deletePushSubscription(null, subscription.id);
                outcomes.push({ kind: 'gone' });
            } else outcomes.push(outcome);
        }
        return outcomes.find((o) => o.kind === 'failed') ?? outcomes.find((o) => o.kind === 'transient') ??
            (outcomes.some((o) => o.kind === 'sent') ? SENT : { kind: 'gone' });
    }
    if (row.channel === 'chat') {
        const target = await chatTarget(row.target ?? '');
        if (target === null) return { kind: 'gone' };
        const words = (await rendered(row, null))!;
        const body = new TextEncoder().encode(JSON.stringify(chatBody(target.platform, words)));
        return await post(target.url, { 'Content-Type': 'application/json', 'Idempotency-Key': row.key }, body);
    }
    if (row.channel === 'webhook') {
        if (model.enqueue === null) return skippedFor('the app has no webhook queue');
        const words = (await rendered(row, null))!;
        await model.enqueue({
            type: `notification.${row.notification}`,
            tenant: row.tenant,
            key: row.key,
            perSubscription: true,
            position: null,
            body: handOffBody(row, words, await recipientsOf(row), model.source),
            contentType: 'application/cloudevents+json',
        });
        return SENT;
    }
    return skippedFor(`the channel ${row.channel} has no sender`);
};

/** The next state of a row after an attempt (R17-30). */
export const nextState = (
    row: { attempts: number; createdAt: number },
    outcome: Outcome,
    now: number,
): { state: string; attempts: number; nextAt: number; error: string | null } => {
    if (outcome.kind === 'sent' || outcome.kind === 'gone') {
        return { state: outcome.kind, attempts: row.attempts, nextAt: now, error: null };
    }
    if (outcome.kind === 'skipped') return { state: 'skipped', attempts: row.attempts, nextAt: now, error: null };
    if (outcome.kind === 'transient') {
        const age = now - row.createdAt;
        if (age >= NOTIFY_MAX_AGE_MS) {
            return { state: 'failed', attempts: row.attempts, nextAt: now, error: outcome.error };
        }
        // The pause grows with the age of the row, as `delay` grows with attempts.
        const step = 1 + Math.floor(Math.log2(1 + age / 500));
        return { state: 'pending', attempts: row.attempts, nextAt: now + delay(step), error: outcome.error };
    }
    const attempts = row.attempts + 1;
    return attempts >= NOTIFY_ATTEMPTS
        ? { state: 'failed', attempts, nextAt: now, error: outcome.error }
        : { state: 'pending', attempts, nextAt: now + delay(attempts), error: outcome.error };
};

const rowOf = (row: Rec): DeliveryRow => ({
    key: String(row.key),
    notification: String(row.notification),
    eventId: String(row.event_id),
    subject: String(row.subject),
    tenant: row.tenant === null ? null : String(row.tenant),
    channel: String(row.channel),
    recipient: row.recipient === null ? null : String(row.recipient),
    target: row.target === null ? null : String(row.target),
    attempts: Number(row.attempts),
    createdAt: new Date(row.created_at as string).getTime(),
});

/** The due rows of one pass, held for NOTIFY_LEASE_MS. */
const claimDue = async (now: number): Promise<DeliveryRow[]> =>
    (await writing((sql) =>
        sql`UPDATE notification_deliveries d SET next_at = ${iso(now + NOTIFY_LEASE_MS)}::timestamptz
            WHERE d.key IN (
                SELECT key FROM notification_deliveries
                WHERE state = 'pending' AND next_at <= ${iso(now)}::timestamptz
                ORDER BY next_at, key LIMIT ${NOTIFY_BATCH} FOR UPDATE SKIP LOCKED
            )
            RETURNING d.key, d.notification, d.event_id, d.subject, d.tenant, d.channel, d.recipient, d.target,
                d.attempts, d.created_at`
    )).map(rowOf);

const who = (row: DeliveryRow): string =>
    row.channel === 'chat' ? `chat:${row.target}` : row.channel === 'webhook' ? 'webhook' : `${row.recipient}`;

/** Sends one row and stores what came of it; a failed row logs one error line and halts nothing. */
export const deliverRow = async (row: DeliveryRow): Promise<string> => {
    let outcome: Outcome;
    try {
        outcome = await attempt(row);
    } catch (error) {
        // A store or render that failed: the row waits and is tried again, as a transient answer.
        outcome = { kind: 'transient', error: describe(error).slice(0, 200) };
    }
    const now = clockNow();
    const next = nextState(row, outcome, now);
    await writing((sql) =>
        sql`UPDATE notification_deliveries SET state = ${next.state}, attempts = ${next.attempts},
                next_at = ${iso(next.nextAt)}::timestamptz, last_error = ${next.error},
                sent_at = ${next.state === 'sent' ? iso(now) : null}::timestamptz
            WHERE key = ${row.key}`
    );
    if (outcome.kind === 'skipped') {
        getLogger().info({
            category: 'Notifications',
            message: `${row.channel} of ${row.notification} to ${who(row)} skipped: ${outcome.reason}`,
        });
    } else if (next.state === 'failed') {
        getLogger().error({
            category: 'Notifications',
            message: `${row.channel} of ${row.notification} to ${who(row)} failed: ${next.error}`,
        });
    }
    return next.state;
};

/** One pass of the worker: the due rows, NOTIFY_PARALLEL at a time. */
export const sendDueNotifications = async (): Promise<number> => {
    const rows = await claimDue(clockNow());
    for (let i = 0; i < rows.length; i += NOTIFY_PARALLEL) {
        await Promise.all(rows.slice(i, i + NOTIFY_PARALLEL).map(deliverRow));
    }
    return rows.length;
};

/** The worker loop of the outside channels (role `worker` or `all`); `stop` waits for the pass in flight. */
export const startNotifyDelivery = (): { stop(): Promise<void> } => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pass: Promise<void> = Promise.resolve();
    const tick = () => {
        pass = (async () => {
            await rewindRequested();
            await sendDueNotifications();
        })()
            .catch((error) =>
                getLogger().warn({
                    category: 'Notifications',
                    message: `the delivery worker could not read its rows: ${describe(error)}`,
                })
            )
            .finally(() => {
                if (!stopped) timer = setTimeout(tick, NOTIFY_POLL_MS);
            });
    };
    tick();
    return {
        stop: async () => {
            stopped = true;
            clearTimeout(timer);
            await pass;
        },
    };
};

// ---- rewind (R17-31) ----

type Feedable = { position?: number; event?: unknown };

/** Every stored event of the types after `after` up to the head as it is now. */
async function* storedUpToHead(
    after: number | null,
    types: readonly string[],
): AsyncGenerator<{ position: number; event: unknown | null }> {
    const top = await model.head();
    if (top === null || (after !== null && after >= top)) return;
    const stop = new AbortController();
    try {
        // R17-96: a rewind also reads the events stored under an earlier name of their type.
        for await (const item of model.observe(after, { subject: '/', types: storedTypes(types) }, stop.signal)) {
            const step = item as Feedable;
            if (step.position === undefined) continue;
            const event = step.event ?? null;
            const taken = event !== null && types.includes(String((event as { type?: unknown }).type));
            yield { position: step.position, event: taken ? event : null };
            if (step.position >= top) return;
        }
    } finally {
        stop.abort();
    }
}

/** R17-31: handles every event of the notification again; the unique keys write nothing twice. */
const replay = async (name: string): Promise<void> => {
    const feed = model.feeds[name];
    if (feed === undefined) return;
    let last: number | null = null;
    for await (const step of storedUpToHead(null, feed.types)) {
        if (step.event !== null) await feed.handle(step.event);
        last = step.position;
    }
    if (last !== null) {
        await (await subscriptionDocs()).updateOne(
            { _id: subscriptionOf(name), $or: [{ position: { $lt: last } }, { position: null }] },
            { $set: { position: last } },
        );
    }
};

/** The worker reads the rewinds `ops notifications rewind` asked for, and replays each one. */
const rewindRequested = async (): Promise<void> => {
    const names = Object.keys(model.feeds);
    if (names.length === 0) return;
    const docs = await subscriptionDocs();
    const asked = await docs.find({
        _id: { $in: names.map(subscriptionOf) },
        rewind_at: { $exists: true },
    } as never).toArray() as unknown as { _id: string; rewind_at: string }[];
    for (const doc of asked) {
        const name = doc._id.slice('notification:'.length);
        await replay(name);
        await docs.updateOne(
            { _id: doc._id, rewind_at: doc.rewind_at } as never,
            { $unset: { rewind_at: '' } } as never,
        );
        getLogger().info({ category: 'Notifications', message: `${doc._id} read its feed again from the start` });
    }
};

/** `ops notifications rewind <notification>`: the cursor goes to the start; the worker reads the feed again. */
export const rewindNotification = async (name: string): Promise<boolean> => {
    if (model.feeds[name] === undefined) return false;
    await (await subscriptionDocs()).updateOne(
        { _id: subscriptionOf(name) },
        {
            $set: { position: null, rewind_at: new Date().toISOString() },
            $unset: { last: '', skipped: '' },
        } as never,
        { upsert: true },
    );
    return true;
};

/** `ops notifications retry <key> | --failed`: failed rows are pending again with zero attempts. */
export const retryDeliveries = async (key: string | null): Promise<number> =>
    (await writing((sql) =>
        sql`UPDATE notification_deliveries SET state = 'pending', attempts = 0, last_error = NULL,
                next_at = ${iso(clockNow())}::timestamptz
            WHERE state = 'failed' AND (${key === null} OR key = ${key ?? ''})
            RETURNING key`
    )).length;

type OpsAnswer = { code: number; body: unknown };

/** The verb `ops notifications retry <delivery key> | retry --failed | rewind <notification>` (R17-31). */
export const notificationsVerb = async (rest: string[]): Promise<OpsAnswer | null> => {
    const [what, arg, ...more] = rest;
    if (more.length > 0 || arg === undefined) return null;
    if (what === 'retry') {
        const retried = await retryDeliveries(arg === '--failed' ? null : arg);
        if (arg !== '--failed' && retried === 0) {
            return { code: 2, body: { error: 'NOT_FAILED', message: `no failed delivery has the key ${arg}` } };
        }
        return { code: 0, body: { retried } };
    }
    if (what === 'rewind') {
        if (!await rewindNotification(arg)) {
            return {
                code: 2,
                body: { error: 'UNKNOWN_NOTIFICATION', message: `the model has no notification ${arg}` },
            };
        }
        return { code: 0, body: { rewound: subscriptionOf(arg) } };
    }
    return null;
};

// ---- health and the dev view (R17-30, R17-31) ----

const counts = async (): Promise<{ pending: number; failed: number }> => {
    const [row] = await reading((sql) =>
        sql`SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
                count(*) FILTER (WHERE state = 'failed')::int AS failed
            FROM notification_deliveries`
    );
    return { pending: Number(row.pending), failed: Number(row.failed) };
};

/** `/health` `notifications`: the rows waiting and the failed ones; never a status of its own. */
export const notifyHealth = (): Promise<{ pending: number; failed: number }> => counts();

/** The feed events of a notification's subscription that its cursor has not passed. */
const behind = async (name: string): Promise<number> => {
    const feed = model.feeds[name];
    if (feed === undefined) return 0;
    const doc = await (await subscriptionDocs()).findOne({ _id: subscriptionOf(name) }) as
        | { position?: number | null }
        | null;
    let count = 0;
    for await (const step of storedUpToHead(doc?.position ?? null, feed.types)) if (step.event !== null) count++;
    return count;
};

/** `GET /_dev/notifications` (R17-31). */
export const notificationsDevView = async (): Promise<{
    subscriptions: { notification: string; behind: number }[];
    pending: number;
    failed: number;
}> => {
    const subscriptions = [];
    for (const name of Object.keys(model.feeds).sort()) {
        subscriptions.push({ notification: name, behind: await behind(name) });
    }
    return { subscriptions, ...(await counts()) };
};

// ---- the live stream (R17-38) ----

/** One new inbox item for the stream: the rendered item, and whom it is for. */
export interface InboxStreamItem {
    data: string;
    audience: { subject: string; tenant: string | null };
}

/**
 * The inbox items committed after the feed started, rendered for their recipient. The rows come from the worker role,
 * maybe in another process, so the committed table is read again every NOTIFY_STREAM_POLL_MS.
 */
export async function* inboxItems(signal: AbortSignal): AsyncGenerator<InboxStreamItem> {
    const seen = new Map<string, number>();
    const window = async () => {
        const since = iso(clockNow() - NOTIFY_STREAM_LOOKBACK_MS);
        return await reading((sql) =>
            sql`SELECT id::text AS id, notification, event_id, subject, recipient, tenant, created_at, read_at
                FROM notification_inbox WHERE created_at >= ${since}::timestamptz ORDER BY created_at, id`
        );
    };
    for (const row of await window()) seen.set(String(row.id), clockNow());
    while (!signal.aborted) {
        await sleep(NOTIFY_STREAM_POLL_MS);
        if (signal.aborted) return;
        const now = clockNow();
        for (const row of await window()) {
            const id = String(row.id);
            if (seen.has(id)) continue;
            seen.set(id, now);
            const recipient = String(row.recipient);
            const [item] = await renderRows([row], await localeOf(recipient));
            if (item === undefined) continue;
            yield {
                data: JSON.stringify(item),
                audience: { subject: recipient, tenant: row.tenant === null ? null : String(row.tenant) },
            };
        }
        for (const [id, at] of seen) if (now - at > 2 * NOTIFY_STREAM_LOOKBACK_MS) seen.delete(id);
    }
}

/** R17-34: an item goes to its recipient, from a token of its tenant or of none. */
export const inboxVisible = (
    audience: unknown,
    caller: { subject: string | null; tenant: string | null },
): boolean => {
    const to = audience as { subject?: unknown; tenant?: unknown } | null;
    return caller.subject !== null && to?.subject === caller.subject &&
        (to.tenant === null || to.tenant === caller.tenant);
};
