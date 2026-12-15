// Notifications (0020, R17-24 to R17-29, R17-32 to R17-36, R17-45, R17-46): the tables in PostgreSQL on both targets,
// the directory of known subjects, the subscription that writes inbox and delivery rows, the inbox reads and the
// preferences. The generated src/notifyModel.ts configures it with the compiled notification documents.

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
import { clockNow } from '../shared/clock.ts';
import { Misconfigured } from '../shared/errors.ts';
import { holeText, pickLocale } from '../shared/mailRender.ts';
import { setDirectoryWriter } from '../shared/notifyHooks.ts';
import { mintedId } from '../shared/reaction.ts';

// ---- the constants of 0020 ----

export const NOTIFY_DIRECTORY_REFRESH_MS = 3_600_000;
export const NOTIFY_PAGE_DEFAULT = 20;
export const NOTIFY_PAGE_MAX = 100;
export const NOTIFY_ERASED_DEFAULT = '-';
export const NOTIFY_READ_IDS_MAX = 100;

export type Rec = Record<string, unknown>;

/** A personal value whose data subject is forgotten (R17-32): it renders as the template's `erased` text. */
export const ERASED: unique symbol = Symbol('erased');

/** The values a hole reads. */
export interface HoleValues {
    event: Rec;
    caller: Rec;
    recipient: { subject: string; locale: string };
}

/** A literal piece of a template text, or one compiled hole. */
export type Piece = string | ((v: HoleValues) => unknown);

export interface NoticeBlock {
    title: readonly Piece[];
    text: readonly Piece[];
    html: readonly Piece[] | null;
}

export interface Notice {
    defaultLocale: string;
    /** In file order. */
    locales: Readonly<Record<string, NoticeBlock>>;
    erased: Readonly<Record<string, string>>;
    /** The parts of `link`, joined as texts; null without a link. */
    link: readonly Piece[] | null;
}

export type Rule =
    | { kind: 'subject'; of: (event: Rec, caller: Rec) => unknown }
    | { kind: 'actors'; actors: readonly string[] }
    | { kind: 'record-callers' };

export interface Channel {
    name: string;
    on: boolean;
    locked: boolean;
}

/** One notification document, compiled. */
export interface NotifySpec {
    name: string;
    /** The stored type of its `on` event. */
    type: string;
    when: ((event: Rec, caller: Rec, id: string) => boolean | Promise<boolean>) | null;
    tenant: ((event: Rec, caller: Rec) => unknown) | null;
    rules: readonly Rule[];
    notifyCaller: boolean;
    channels: readonly Channel[];
    notice: Notice;
}

/** A stored event as the feed and the renderer read it: data joined, an erased personal value as ERASED. */
export interface Fed {
    id: string;
    type: string;
    /** The store subject, `/<aggregate>/<record id>`. */
    subject: string;
    data: Rec;
    caller: Rec;
}

/** What the generated model gives the runtime: the documents and the reads of the event store. */
export interface NotifyModel {
    specs: readonly NotifySpec[];
    /** One event of a subject, joined; null when it is gone. */
    loadEvent(subject: string, id: string): Promise<Fed | null>;
    /** R17-25: every distinct caller subject of the subject's events up to and including `id`. */
    recordCallers(subject: string, id: string): Promise<string[]>;
    /** R15-67: the caller tenant of the subject's first event. */
    recordTenant(subject: string): Promise<string | null>;
}

const model: NotifyModel = {
    specs: [],
    loadEvent: () => Promise.resolve(null),
    recordCallers: () => Promise.resolve([]),
    recordTenant: () => Promise.resolve(null),
};

/** Called by the generated src/notifyModel.ts at import time. */
export const configureNotifications = (given: NotifyModel): void => void Object.assign(model, given);

export const notifySpecs = (): readonly NotifySpec[] => model.specs;
/** One event of a subject as the notifications read it, joined; null when it is gone (render, delivery, tests). */
export const eventOf = (subject: string, id: string): Promise<Fed | null> => model.loadEvent(subject, id);

export const specNamed = (name: string): NotifySpec | undefined => model.specs.find((spec) => spec.name === name);

/** The personal channels of R17-29, in the order of R17-36. */
export const PERSONAL_CHANNELS: readonly string[] = ['inbox', 'mail', 'push', 'host-feed'];

// ---- the connection ----

/** A process whose store modules did not open PostgreSQL (`ops`, EventSourcingDB without 0003) opens it here. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    // On PostgreSQL the notification tables share the event store's database.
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

/** A text list as one PostgreSQL array, sent as JSON (the driver's own array parameters break on some types). */
const listOf = (sql: Sql, list: readonly unknown[], type = 'text') =>
    sql`ARRAY(SELECT x::${sql.unsafe(type)} FROM jsonb_array_elements_text(${JSON.stringify(list)}::text::jsonb) AS x)`;

// ---- the tables (blueprint section D) ----

const TABLES = [
    `CREATE TABLE IF NOT EXISTS notification_directory (
        subject TEXT NOT NULL,
        tenant TEXT NOT NULL,
        actors JSONB NOT NULL,
        seen_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (subject, tenant)
    )`,
    'CREATE INDEX IF NOT EXISTS notification_directory_tenant ON notification_directory (tenant)',
    `CREATE TABLE IF NOT EXISTS notification_inbox (
        id UUID PRIMARY KEY,
        notification TEXT NOT NULL,
        event_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        recipient TEXT NOT NULL,
        tenant TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        read_at TIMESTAMPTZ
    )`,
    'CREATE INDEX IF NOT EXISTS notification_inbox_recipient ON notification_inbox (recipient, created_at DESC)',
    `CREATE TABLE IF NOT EXISTS notification_deliveries (
        key TEXT PRIMARY KEY,
        notification TEXT NOT NULL,
        event_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        tenant TEXT,
        channel TEXT NOT NULL,
        recipient TEXT,
        target TEXT,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at TIMESTAMPTZ NOT NULL,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        sent_at TIMESTAMPTZ
    )`,
    'CREATE INDEX IF NOT EXISTS notification_deliveries_due ON notification_deliveries (state, next_at)',
    `CREATE TABLE IF NOT EXISTS notification_preferences (
        subject TEXT NOT NULL,
        notification TEXT NOT NULL,
        channel TEXT NOT NULL,
        "on" BOOLEAN NOT NULL,
        PRIMARY KEY (subject, notification, channel)
    )`,
    `CREATE TABLE IF NOT EXISTS notification_locales (
        subject TEXT PRIMARY KEY,
        locale TEXT NOT NULL
    )`,
];

const NAMES = [
    'notification_directory',
    'notification_inbox',
    'notification_deliveries',
    'notification_preferences',
    'notification_locales',
];

/** Boot of every role: the tables, made by the app's role, which owns them (R15-35); without PG_URL exit 78 (R17-46). */
export const prepareNotifications = async (): Promise<void> => {
    opened();
    const [have] = await reading((sql) =>
        sql`SELECT bool_and(to_regclass(name) IS NOT NULL) AS present
            FROM jsonb_array_elements_text(${jsonb(sql, NAMES)}::jsonb) AS name`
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

// ---- the directory (R17-26) ----

const noted = new Map<string, number>();

/** One row of the directory; an empty actor list (a role grant, a sign-in account) only adds a row that is missing. */
export const writeDirectory = async (
    subject: string,
    tenant: string | null,
    actors: readonly string[],
    at: number,
): Promise<void> => {
    const row = { subject, tenant: tenant ?? '', actors: [...new Set(actors)].sort(), at: iso(at) };
    await writing((sql) =>
        row.actors.length === 0
            ? sql`INSERT INTO notification_directory (subject, tenant, actors, seen_at)
                VALUES (${row.subject}, ${row.tenant}, '[]'::jsonb, ${row.at}::timestamptz)
                ON CONFLICT (subject, tenant) DO NOTHING`
            : sql`INSERT INTO notification_directory (subject, tenant, actors, seen_at)
                VALUES (${row.subject}, ${row.tenant}, ${jsonb(sql, row.actors)}::jsonb, ${row.at}::timestamptz)
                ON CONFLICT (subject, tenant) DO UPDATE SET actors = EXCLUDED.actors, seen_at = EXCLUDED.seen_at
                WHERE notification_directory.actors = '[]'::jsonb
                    OR notification_directory.seen_at <= EXCLUDED.seen_at
                        - make_interval(secs => ${NOTIFY_DIRECTORY_REFRESH_MS / 1000})`
    );
};

/** R17-26: at most one write per row and NOTIFY_DIRECTORY_REFRESH_MS from this isolate; the table guards the rest. */
const directoryWriter = (subject: string, tenant: string | null, actors: readonly string[]): void => {
    const now = clockNow();
    const key = `${subject}\u0000${tenant ?? ''}`;
    if (actors.length > 0) {
        const last = noted.get(key);
        if (last !== undefined && now - last < NOTIFY_DIRECTORY_REFRESH_MS) return;
        noted.set(key, now);
    }
    writeDirectory(subject, tenant, actors, now).catch((error) => {
        noted.delete(key);
        getLogger().warn({
            category: 'Notifications',
            message: 'The notification directory was not written',
            error: error as Error,
        });
    });
};

/** Every isolate that serves HTTP: the gate, the role grants and the sign-in accounts note their subjects. */
export const installDirectory = (): void => setDirectoryWriter(directoryWriter);

// ---- the subscription (R17-24, R17-25, R17-28, R17-29) ----

/** Erased values read as null in `when`, `tenant` and the recipient rules. */
const plain = (data: Rec): Rec =>
    Object.fromEntries(Object.entries(data).map(([field, value]) => [field, value === ERASED ? null : value]));

const text = (value: unknown): string | null =>
    typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : null;

/** R17-24: `tenant` wins, else the record tenant; null when neither gives one. */
export const tenantOf = async (spec: NotifySpec, fed: Fed, data: Rec): Promise<string | null> =>
    spec.tenant !== null ? text(spec.tenant(data, fed.caller)) : await model.recordTenant(fed.subject);

/** The subjects of the directory rows of `tenant` that hold one of `actors` (R17-25). */
export const directoryHolders = (tenant: string, actors: readonly string[]): Promise<string[]> =>
    reading((sql) =>
        sql`SELECT subject FROM notification_directory
            WHERE tenant = ${tenant} AND actors ?| ${listOf(sql, actors)} ORDER BY subject`
    ).then((rows) => rows.map((row) => String(row.subject)));

/** A recipient and whether an `actors` rule reached it (its inbox row then carries the tenant, R17-34). */
export interface Recipient {
    subject: string;
    byActors: boolean;
}

/** R17-25: the union of the rules, nulls and duplicates dropped, the caller out unless `notify-caller`. */
export const resolveRecipients = async (
    spec: NotifySpec,
    fed: Fed,
    data: Rec,
    tenant: string | null,
): Promise<Recipient[]> => {
    const found = new Map<string, boolean>();
    const add = (subject: unknown, byActors: boolean) => {
        const id = text(subject);
        if (id !== null) found.set(id, (found.get(id) ?? false) || byActors);
    };
    for (const rule of spec.rules) {
        if (rule.kind === 'subject') {
            const value = rule.of(data, fed.caller);
            for (const item of Array.isArray(value) ? value : [value]) add(item, false);
        } else if (rule.kind === 'actors') {
            if (tenant !== null) {
                for (const subject of await directoryHolders(tenant, rule.actors)) add(subject, true);
            }
        } else {
            for (const subject of await model.recordCallers(fed.subject, fed.id)) add(subject, false);
        }
    }
    if (!spec.notifyCaller) {
        for (const who of [fed.caller.subject, fed.caller.realSubject]) if (typeof who === 'string') found.delete(who);
    }
    return [...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([subject, byActors]) => ({
        subject,
        byActors,
    }));
};

/** The choices of the subjects for one notification: `<subject>\u0000<channel>` to on. */
const choicesOf = async (notification: string, subjects: readonly string[]): Promise<Map<string, boolean>> => {
    if (subjects.length === 0) return new Map();
    const rows = await reading((sql) =>
        sql`SELECT subject, channel, "on" FROM notification_preferences
            WHERE notification = ${notification} AND subject = ANY(${listOf(sql, subjects)})`
    );
    return new Map(rows.map((row) => [`${row.subject}\u0000${row.channel}`, row.on === true]));
};

/** R17-29: locked, else the subject's choice, else the default. */
export const channelOn = (channel: Channel, choice: boolean | undefined): boolean =>
    channel.locked || (choice ?? channel.on);

/** A delivery to a target of a channel per tenant (`chat`, given by its part), or a per-subscription one (`webhook`). */
export type TargetSource = (notification: string, tenant: string | null) => Promise<string[]>;
const targetSources = new Map<string, TargetSource>();

/** A later part names the targets of its channel per tenant (0020 `chat`: the chat targets of the tenant). */
export const setTargetSource = (channel: string, source: TargetSource): void => void targetSources.set(channel, source);

/** A later part keeps a personal channel only for some recipients (0011 `host-feed`: those of the host). */
export type RecipientFilter = (spec: NotifySpec, subjects: readonly string[]) => Promise<Set<string>>;
const recipientFilters = new Map<string, RecipientFilter>();
export const setRecipientFilter = (channel: string, filter: RecipientFilter): void =>
    void recipientFilters.set(channel, filter);

/** One inbox row as it is written; a later part streams it (R17-38). */
export interface InboxRow {
    id: string;
    notification: string;
    eventId: string;
    subject: string;
    recipient: string;
    tenant: string | null;
    createdAt: string;
}

const inboxListeners: ((rows: readonly InboxRow[]) => void)[] = [];
/** Called with the inbox rows each event wrote, after the commit. */
export const onInboxRows = (listener: (rows: readonly InboxRow[]) => void): void => void inboxListeners.push(listener);

/** R17-32: the item id, the UUIDv5 of `<notification>:<event id>:<recipient>`. */
export const itemId = (notification: string, eventId: string, recipient: string): string =>
    mintedId(`${notification}:${eventId}:${recipient}`);

/** R17-28: the delivery key. */
export const deliveryKey = (notification: string, eventId: string, to: string, channel: string): string =>
    `${notification}:${eventId}:${to}:${channel}`;

interface DeliveryRow {
    key: string;
    channel: string;
    recipient: string | null;
    target: string | null;
}

/**
 * R17-28: one `on` event of a notification. A false `when` skips it (counted, no log line); else the recipients and
 * their channels, then the inbox rows and the delivery rows in one transaction; a key that exists stays as it is.
 */
export const notify = async (spec: NotifySpec, fed: Fed): Promise<{ inbox: number; deliveries: number } | null> => {
    const data = plain(fed.data);
    if (spec.when !== null && !(await spec.when(data, fed.caller, fed.id))) {
        skipped.set(spec.name, (skipped.get(spec.name) ?? 0) + 1);
        return null;
    }
    const tenant = await tenantOf(spec, fed, data);
    const recipients = await resolveRecipients(spec, fed, data, tenant);
    const subjects = recipients.map((r) => r.subject);
    const choices = await choicesOf(spec.name, subjects);
    const now = iso(clockNow());
    const inbox: InboxRow[] = [];
    const deliveries: DeliveryRow[] = [];
    for (const channel of spec.channels) {
        if (PERSONAL_CHANNELS.includes(channel.name)) {
            let reached = subjects.filter((subject) =>
                channelOn(channel, choices.get(`${subject}\u0000${channel.name}`))
            );
            const filter = recipientFilters.get(channel.name);
            if (filter !== undefined && reached.length > 0) {
                const kept = await filter(spec, reached);
                reached = reached.filter((subject) => kept.has(subject));
            }
            for (const subject of reached) {
                if (channel.name === 'inbox') {
                    const byActors = recipients.find((r) => r.subject === subject)!.byActors;
                    inbox.push({
                        id: itemId(spec.name, fed.id, subject),
                        notification: spec.name,
                        eventId: fed.id,
                        subject: fed.subject,
                        recipient: subject,
                        tenant: byActors ? tenant : null,
                        createdAt: now,
                    });
                } else {
                    deliveries.push({
                        key: deliveryKey(spec.name, fed.id, subject, channel.name),
                        channel: channel.name,
                        recipient: subject,
                        target: null,
                    });
                }
            }
        } else if (channel.name === 'webhook') {
            deliveries.push({
                key: deliveryKey(spec.name, fed.id, '-', 'webhook'),
                channel: 'webhook',
                recipient: null,
                target: '-',
            });
        } else {
            const source = targetSources.get(channel.name);
            for (const target of source === undefined ? [] : await source(spec.name, tenant)) {
                deliveries.push({
                    key: deliveryKey(spec.name, fed.id, target, channel.name),
                    channel: channel.name,
                    recipient: null,
                    target,
                });
            }
        }
    }
    const written = await writing((sql) =>
        sql.begin(async (tx) => {
            const items = inbox.length === 0 ? [] : await tx`INSERT INTO notification_inbox
                    (id, notification, event_id, subject, recipient, tenant, created_at)
                SELECT x.id::uuid, x.notification, x.event_id, x.subject, x.recipient, x.tenant,
                    x.created_at::timestamptz
                FROM jsonb_to_recordset(${
                jsonb(
                    tx as unknown as Sql,
                    inbox.map((row) => ({
                        id: row.id,
                        notification: row.notification,
                        event_id: row.eventId,
                        subject: row.subject,
                        recipient: row.recipient,
                        tenant: row.tenant,
                        created_at: row.createdAt,
                    })),
                )
            }::jsonb) AS x(id text, notification text, event_id text, subject text, recipient text, tenant text,
                    created_at text)
                ON CONFLICT (id) DO NOTHING
                RETURNING id::text AS id`;
            const sent = deliveries.length === 0 ? [] : await tx`INSERT INTO notification_deliveries
                    (key, notification, event_id, subject, tenant, channel, recipient, target, state, attempts, next_at,
                    created_at)
                SELECT x.key, ${spec.name}, ${fed.id}, ${fed.subject}, ${tenant}::text, x.channel, x.recipient, x.target,
                    'pending', 0, ${now}::timestamptz, ${now}::timestamptz
                FROM jsonb_to_recordset(${jsonb(tx as unknown as Sql, deliveries)}::jsonb)
                    AS x(key text, channel text, recipient text, target text)
                ON CONFLICT (key) DO NOTHING
                RETURNING key`;
            return { items: items.map((row) => String(row.id)), deliveries: sent.length };
        })
    );
    const fresh = new Set(written.items);
    const rows = inbox.filter((row) => fresh.has(row.id));
    if (rows.length > 0) { for (const listener of inboxListeners) listener(rows); }
    return { inbox: rows.length, deliveries: written.deliveries };
};

const skipped = new Map<string, number>();

/** R17-28: the events each notification's `when` skipped in this process. */
export const skippedCounts = (): Record<string, number> => Object.fromEntries(skipped);

// ---- rendering (R17-27, R17-32) ----

/** R17-27: the subject's locale row, else null (then each template's `default-locale`). */
export const localeOf = async (subject: string): Promise<string | null> => {
    const [row] = await reading((sql) => sql`SELECT locale FROM notification_locales WHERE subject = ${subject}`);
    return row === undefined ? null : String(row.locale);
};

const oneLine = (value: string): string => value.replace(/[\r\n\t]/g, ' ');

const evaluate = (piece: (v: HoleValues) => unknown, values: HoleValues): unknown => {
    try {
        return piece(values);
    } catch {
        return null;
    }
};

const render = (pieces: readonly Piece[], values: HoleValues): string =>
    pieces.map((piece) => typeof piece === 'string' ? piece : holeText(evaluate(piece, values))).join('');

/** A path is resolved against APP_BASE_URL when it is set (R17-32); a URL with a scheme stays as it is. */
export const resolveLink = (link: string): string => {
    const base = (process.env.APP_BASE_URL ?? '').replace(/\/+$/, '');
    if (base === '' || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(link)) return link;
    return base + (link.startsWith('/') ? link : '/' + link);
};

/** One rendered notification: what every channel takes its words from. */
export interface Rendered {
    title: string;
    text: string;
    html: string | null;
    link: string | null;
    locale: string;
}

/** R17-32: title, text and link in the recipient's locale; an erased value is the locale's `erased` text. */
export const renderNotice = (spec: NotifySpec, fed: Fed, recipient: string, wanted: string | null): Rendered => {
    const notice = spec.notice;
    const locale = pickLocale(wanted ?? notice.defaultLocale, Object.keys(notice.locales), notice.defaultLocale);
    const block = notice.locales[locale] ?? notice.locales[notice.defaultLocale];
    const erased = notice.erased[locale] ?? notice.erased[notice.defaultLocale] ?? NOTIFY_ERASED_DEFAULT;
    const event = Object.fromEntries(
        Object.entries(fed.data).map(([field, value]) => [field, value === ERASED ? erased : value]),
    );
    const values: HoleValues = { event, caller: fed.caller, recipient: { subject: recipient, locale } };
    const link = notice.link === null ? '' : render(notice.link, values);
    return {
        title: oneLine(render(block.title, values)),
        text: render(block.text, values),
        html: block.html === null ? null : render(block.html, values),
        link: link === '' ? null : resolveLink(link),
        locale,
    };
};

// ---- the inbox (R17-34, R17-35) ----

/** One inbox item as the doors answer it. */
export interface Item {
    id: string;
    notification: string;
    title: string;
    text: string;
    link: string | null;
    createdAt: string;
    readAt: string | null;
}

export interface Reader {
    subject: string;
    tenant: string | null;
}

const EMPTY_EVENT = (row: Rec): Fed => ({
    id: String(row.event_id),
    type: '',
    subject: String(row.subject),
    data: {},
    caller: {},
});

/** Renders inbox rows for their recipient; a row of a notification the model no longer has is left out. */
export const renderRows = async (rows: readonly Rec[], locale: string | null): Promise<Item[]> => {
    const items: Item[] = [];
    for (const row of rows) {
        const spec = specNamed(String(row.notification));
        if (spec === undefined) continue;
        const fed = await model.loadEvent(String(row.subject), String(row.event_id)) ?? EMPTY_EVENT(row);
        const rendered = renderNotice(spec, fed, String(row.recipient), locale);
        items.push({
            id: String(row.id),
            notification: spec.name,
            title: rendered.title,
            text: rendered.text,
            link: rendered.link,
            createdAt: new Date(row.created_at as string).toISOString(),
            readAt: row.read_at === null ? null : new Date(row.read_at as string).toISOString(),
        });
    }
    return items;
};

/** R17-34: the items of the reader (theirs, of their tenant or of none), newest first. */
export const readInbox = async (
    reader: Reader,
    paging: { unread: boolean; page: number; pageSize: number },
): Promise<{ items: Item[]; total: number; unread: number }> => {
    const offset = (paging.page - 1) * paging.pageSize;
    // One statement, so the page and the counts see the same rows.
    const [found] = await reading((sql) =>
        sql`WITH mine AS (
                SELECT id, notification, event_id, subject, recipient, tenant, created_at, read_at
                FROM notification_inbox
                WHERE recipient = ${reader.subject} AND (tenant IS NULL OR tenant = ${reader.tenant}::text)
            )
            SELECT
                (SELECT count(*) FROM mine WHERE ${!paging.unread} OR read_at IS NULL)::int AS total,
                (SELECT count(*) FROM mine WHERE read_at IS NULL)::int AS unread,
                COALESCE((
                    SELECT jsonb_agg(to_jsonb(p) ORDER BY p.created_at DESC, p.id DESC) FROM (
                        SELECT id::text AS id, notification, event_id, subject, recipient, tenant, created_at, read_at
                        FROM mine WHERE ${!paging.unread} OR read_at IS NULL
                        ORDER BY created_at DESC, id DESC LIMIT ${paging.pageSize} OFFSET ${offset}
                    ) p
                ), '[]'::jsonb) AS page`
    );
    return {
        items: await renderRows(found.page as Rec[], await localeOf(reader.subject)),
        total: Number(found.total),
        unread: Number(found.unread),
    };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** R17-35: marks the reader's unread items among `ids` (or all); a foreign or unknown id is ignored. */
export const markRead = async (reader: Reader, ids: readonly string[] | 'all'): Promise<number> => {
    const wanted = ids === 'all' ? [] : ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase());
    if (ids !== 'all' && wanted.length === 0) return 0;
    const now = iso(clockNow());
    const rows = await writing((sql) =>
        sql`UPDATE notification_inbox SET read_at = ${now}::timestamptz
            WHERE recipient = ${reader.subject} AND (tenant IS NULL OR tenant = ${reader.tenant}::text)
                AND read_at IS NULL AND (${ids === 'all'} OR id = ANY(${listOf(sql, wanted, 'uuid')}))
            RETURNING id`
    );
    return rows.length;
};

// ---- preferences (R17-36) ----

export interface ChannelChoice {
    channel: string;
    on: boolean;
    locked: boolean;
}

export interface Preferences {
    locale: string;
    notifications: { notification: string; channels: ChannelChoice[] }[];
}

/** Whether a notification's rules can reach a caller with these actors (R17-36). */
export const reaches = (spec: NotifySpec, actors: readonly string[]): boolean =>
    spec.rules.some((rule) => rule.kind !== 'actors' || rule.actors.some((actor) => actors.includes(actor)));

/** The personal channels of a notification, in the order of R17-36. */
export const personalChannels = (spec: NotifySpec): Channel[] =>
    PERSONAL_CHANNELS.flatMap((name) => spec.channels.filter((channel) => channel.name === name));

/** The locale a reader without a row gets: the `default-locale` of the first notification by name. */
const fallbackLocale = (): string => model.specs[0]?.notice.defaultLocale ?? 'en';

/** R17-36: every notification that can reach the caller, its personal channels with `on` and `locked`. */
export const readPreferences = async (subject: string, actors: readonly string[]): Promise<Preferences> => {
    const specs = model.specs.filter((spec) => reaches(spec, actors));
    const rows = await reading((sql) =>
        sql`SELECT notification, channel, "on" FROM notification_preferences WHERE subject = ${subject}`
    );
    const choice = new Map(rows.map((row) => [`${row.notification}\u0000${row.channel}`, row.on === true]));
    return {
        locale: await localeOf(subject) ?? fallbackLocale(),
        notifications: specs.map((spec) => ({
            notification: spec.name,
            channels: personalChannels(spec).map((channel) => ({
                channel: channel.name,
                on: channelOn(channel, choice.get(`${spec.name}\u0000${channel.name}`)),
                locked: channel.locked,
            })),
        })),
    };
};

/** R17-36: stores the choices that differ from the default, deletes the others, and the locale when given. */
export const writePreferences = async (
    subject: string,
    locale: string | null,
    choices: readonly { notification: string; channel: string; on: boolean }[],
): Promise<void> => {
    const keep = choices.filter((c) => {
        const channel = specNamed(c.notification)?.channels.find((ch) => ch.name === c.channel);
        return channel !== undefined && c.on !== channel.on;
    });
    const drop = choices.filter((c) => !keep.includes(c));
    await writing((sql) =>
        sql.begin(async (tx) => {
            for (const c of drop) {
                await tx`DELETE FROM notification_preferences
                    WHERE subject = ${subject} AND notification = ${c.notification} AND channel = ${c.channel}`;
            }
            for (const c of keep) {
                await tx`INSERT INTO notification_preferences (subject, notification, channel, "on")
                    VALUES (${subject}, ${c.notification}, ${c.channel}, ${c.on})
                    ON CONFLICT (subject, notification, channel) DO UPDATE SET "on" = EXCLUDED."on"`;
            }
            if (locale !== null) {
                await tx`INSERT INTO notification_locales (subject, locale) VALUES (${subject}, ${locale})
                    ON CONFLICT (subject) DO UPDATE SET locale = EXCLUDED.locale`;
            }
        })
    );
};

// ---- forget (R17-45) ----

const forgetHooks: ((subject: string) => Promise<void>)[] = [];
/** A later part erases what it keeps of a forgotten recipient too (push subscriptions and their secrets). */
export const onForgetRecipient = (hook: (subject: string) => Promise<void>): void => void forgetHooks.push(hook);

/** R17-45: the inbox rows, choices, locale, directory rows and open deliveries of a forgotten subject. */
export const forgetNotifications = async (subject: string): Promise<void> => {
    await writing((sql) =>
        sql.begin(async (tx) => {
            await tx`DELETE FROM notification_inbox WHERE recipient = ${subject}`;
            await tx`DELETE FROM notification_preferences WHERE subject = ${subject}`;
            await tx`DELETE FROM notification_locales WHERE subject = ${subject}`;
            await tx`DELETE FROM notification_directory WHERE subject = ${subject}`;
            await tx`DELETE FROM notification_deliveries
                WHERE recipient = ${subject} AND state IN ('pending', 'failed')`;
        })
    );
    for (const hook of forgetHooks) await hook(subject);
};

/** R17-45: at boot, every forgotten subject of 0003 loses its notification rows again. */
export const forgetForgotten = async (): Promise<void> => {
    const rows = await reading((sql) =>
        sql`SELECT subject FROM forgotten WHERE subject IN (
                SELECT recipient FROM notification_inbox UNION SELECT subject FROM notification_preferences
                UNION SELECT subject FROM notification_locales UNION SELECT subject FROM notification_directory
                UNION SELECT recipient FROM notification_deliveries WHERE state IN ('pending', 'failed'))`
    );
    for (const row of rows) await forgetNotifications(String(row.subject));
};
