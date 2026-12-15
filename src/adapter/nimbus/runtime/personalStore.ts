// 0003 data classes on the store side: the split of an event by its field marks, the join of a loaded subject, the
// chains of `personal_events`, the secrets, forget and the erasures of custom fields. Both event stores use it; on the
// EventSourcingDB target these tables live in a PostgreSQL of their own (PG_URL). Read models join in shared/personal.ts.

import type { Event } from '@nimbus-cqrs/core';
import { Exception, getLogger } from '@nimbus-cqrs/core';
import process from 'node:process';
import {
    CLASSES,
    type Classes,
    CUSTOM_TABLES,
    FORGET_SUBJECT,
    NEEDS_SECRETS_KEY,
    SIGN_IN_PASSWORD,
} from './classes.ts';
import { appends, ensurePersonalSchema, jsonb, read, type Sql, verifyPersonalChains, WRITE_DEADLINE_MS } from './db.ts';
import { feedIndex } from '../shared/customFields.ts';
import { checkSecretsKey, keyedHash, matches, open, type PlainSecret, seal, type SealedSecret } from './secrets.ts';
import { currentKeyId, LEGACY, mac, ring, ringHashes } from './secrets.ts'; // @v05
import { Misconfigured } from '../shared/errors.ts'; // @v05

export type { Classes };
export { verifyPersonalChains };

/** The marks of one event type, from the model (generated in classes.ts). */
export type EventClasses = {
    /** The aggregate the event belongs to: the first part of a secret's key. */
    aggregate: string;
    /** Personal fields, each with the field that names its data subject (`x-data-subject`), or null for the own id. */
    personal: Record<string, string | null>;
    secrets: Record<string, 'hash' | 'encrypt'>;
    /** The `x-custom-fields` property, or null. */
    custom: string | null;
    /** Published by a command marked `forget`. */
    forget: boolean;
    /** Personal fields a boundary compares (0007): each also gets a keyed hash in `personal_lookup`. */
    lookup?: Record<string, LookupKind>;
};

/** How a looked-up value is compared: an `email` ignores case. */
export type LookupKind = 'email' | 'text';

/** The text a lookup hashes: NFC, an e-mail in lower case; a value that is no text as JSON. */
export const lookupValue = (value: unknown, kind: LookupKind): string => {
    if (typeof value !== 'string') return JSON.stringify(value ?? null);
    const text = value.normalize('NFC');
    return kind === 'email' ? text.toLowerCase() : text;
};

/** The keyed hash of a value in `personal_lookup` (R15-59): never the value. */
export const lookupHash = (value: unknown, kind: LookupKind): Promise<string> => keyedHash(lookupValue(value, kind));
// @v05 {

/** Every hash a stored row of the value may hold while the ring has several keys or 0.4 rows are left (R16-23). */
export const lookupHashes = async (value: unknown, kind: LookupKind): Promise<string[]> => [
    ...new Set((await ringHashes(lookupValue(value, kind))).map((pair) => pair.hash)),
];
// @v05 }

/** The scope of a looked-up field: the event type and the field. */
export const lookupScope = (type: string, field: string): string => type + '/' + field;

// What the event store holds in place of a value (R15-29): never the value, only where it is.
export const PERSONAL_REF = '$personal';
export const SECRET_REF = '$secret';
export const CUSTOM_REF = '$custom';

export type PersonalRow = {
    event: number;
    subject: string;
    /** The record a value is written through when its data subject is another one, else '' (R15-74). */
    record: string;
    type: string;
    source: string;
    data: Record<string, unknown>;
};
export type Erasure = { subject: string; tables: string[] };
// @v04 {
// /** One row of `personal_lookup`: erased with the chain of `subject`. */
// export type LookupRow = { event: number; scope: string; hash: string; subject: string };
// @v04 }
// @v05 {
/** One row of `personal_lookup`: erased with the chain of `subject`; `keyId` names the ring key of its hash. */
export type LookupRow = { event: number; scope: string; hash: string; subject: string; keyId?: string };
// @v05 }
type PlainLookup = Omit<LookupRow, 'hash'> & { value: unknown; kind: LookupKind };

/** One write after the split: the events as the event store keeps them, and what goes beside them. */
export type Write = {
    events: Event[];
    personal: PersonalRow[];
    lookups: LookupRow[];
    secrets: SealedSecret[];
    forget: Erasure[];
    erase: (Erasure & { aggregate: string; record: string; field: string })[];
    /** The chains the write touches: their open outbox rows go first (R15-31). */
    subjects: string[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const idOf = (subject: string): string => subject.split('/').filter((part) => part !== '').at(-1) ?? '';

/** The custom field definitions are data of the app, not of the model; their owner registers what the store needs. */
export type CustomFieldHooks = {
    /** The fields of a record whose definition, in the record's own tenant, says `until` this event (0003 section 8). */
    endedBy?: (aggregate: string, eventType: string, record: string) => Promise<string[]>;
    /** Every definition with `days: N`, one per tenant that defines it (R15-67). */
    retention?: () => Promise<{ aggregate: string; field: string; days: number; tenant?: string }[]>;
    /** The tenant of a record: the caller of its first event (R15-43). */
    tenantOf?: (aggregate: string, record: string) => Promise<string | null>;
    /** Takes the words of an erased value out of a search index in another store; retried until it passes. */
    unindex?: (aggregate: string, record: string, field: string) => Promise<void>;
    /** Records the erasure: appends `custom-field-erased` (record, field, reason), never the value. */
    erased?: (aggregate: string, record: string, field: string, reason: 'hand' | 'time' | 'event') => Promise<void>;
};

let hooks: CustomFieldHooks = {};

export const setCustomFieldHooks = (given: CustomFieldHooks): void => {
    hooks = given;
};

/** R15-29: the values of personal, secret and custom fields leave the event; references take their places. */
export const split = (
    events: readonly Event[],
    classes: Classes = CLASSES,
): Omit<Write, 'secrets' | 'erase' | 'lookups'> & { plain: PlainSecret[]; found: PlainLookup[] } => {
    const out: Event[] = [];
    const personal: PersonalRow[] = [];
    const found: PlainLookup[] = [];
    const plain: PlainSecret[] = [];
    const forget: Erasure[] = [];
    events.forEach((event, index) => {
        const marks = classes[event.type] as EventClasses | undefined;
        if (marks === undefined || !isObject(event.data)) {
            out.push(event);
            return;
        }
        const id = idOf(event.subject);
        const data: Record<string, unknown> = { ...event.data };
        const bySubject = new Map<string, Record<string, unknown>>();
        const records = new Map<string, string>();
        for (const [field, subjectField] of Object.entries(marks.personal)) {
            if (data[field] === undefined) continue;
            const subject = subjectField === null ? id : String(data[subjectField]);
            bySubject.set(subject, { ...bySubject.get(subject), [field]: data[field] });
            if (subjectField !== null) records.set(subject, id);
            const kind = marks.lookup?.[field];
            if (kind !== undefined && data[field] !== null) {
                found.push({ event: index, scope: lookupScope(event.type, field), subject, value: data[field], kind });
            }
            data[field] = { [PERSONAL_REF]: subject };
        }
        for (const [subject, values] of bySubject) {
            personal.push({
                event: index,
                subject,
                record: records.get(subject) ?? '',
                type: event.type,
                source: event.source,
                data: values,
            });
        }
        for (const [field, kind] of Object.entries(marks.secrets)) {
            if (data[field] === undefined) continue;
            const key = `${marks.aggregate}/${id}/${field}`;
            plain.push({ key, kind, value: String(data[field]) });
            data[field] = { [SECRET_REF]: key };
        }
        if (marks.custom !== null && isObject(data[marks.custom])) {
            for (const [field, value] of Object.entries(data[marks.custom] as Record<string, unknown>)) {
                personal.push({
                    event: index,
                    subject: `${id}/${field}`,
                    record: '',
                    type: event.type,
                    source: event.source,
                    data: { value },
                });
            }
            data[marks.custom] = { [CUSTOM_REF]: id };
        }
        if (marks.forget) forget.push({ subject: id, tables: CUSTOM_TABLES[marks.aggregate] ?? [] });
        out.push({ ...event, data } as Event);
    });
    const subjects = [...new Set([...personal.map((row) => row.subject), ...forget.map((f) => f.subject)])];
    return { events: out, personal, plain, found, forget, subjects };
};

/** PERSONAL_WRITES_PER_MIN of the blueprint constants: personal writes per data subject and minute; 0 means no limit. */
export const PERSONAL_WRITES_PER_MIN = 300;

const writesPerMinute = (): number => {
    const given = Number(Deno.env.get('PERSONAL_WRITES_PER_MIN') ?? PERSONAL_WRITES_PER_MIN);
    return Number.isInteger(given) && given >= 0 ? given : PERSONAL_WRITES_PER_MIN;
};

/** The 429 of a data subject over its personal write limit; `retryAfter` is the seconds to the next minute. */
export const personalWriteLimit = (limit: number, retryAfter: number): Exception =>
    new Exception('TOO_MANY_REQUESTS', `At most ${limit} personal writes per data subject and minute`, {
        errorCode: 'PERSONAL_WRITE_LIMIT',
        limit,
        retryAfter,
    }, 429);

/** R15-74: one counter row per subject and minute, counted in one statement, so parallel writes cannot pass it. */
export const countPersonalWrites = async (subjects: readonly string[], limit = writesPerMinute()): Promise<void> => {
    if (limit === 0 || subjects.length === 0) return;
    const list = [...subjects].sort();
    const rows = await write((sql) =>
        sql`INSERT INTO personal_rate AS r (subject, minute, count)
            SELECT s, date_trunc('minute', now()), 1 FROM jsonb_array_elements_text(${
            jsonb(sql, list)
        }::jsonb) s ORDER BY s
            ON CONFLICT (subject) DO UPDATE
                SET count = CASE WHEN r.minute = EXCLUDED.minute THEN r.count + 1 ELSE 1 END, minute = EXCLUDED.minute
            RETURNING count, ceil(extract(epoch FROM minute + interval '1 minute' - now()))::int AS wait`
    );
    const over = rows.find((row) => Number(row.count) > limit);
    if (over !== undefined) throw personalWriteLimit(limit, Math.max(1, Number(over.wait)));
};

/** The split, the sealed secrets, and the custom fields an end event lets go (R15-43). */
export const prepareWrite = async (events: readonly Event[]): Promise<Write> => {
    const { plain, found, ...parted } = split(events);
    await countPersonalWrites([...new Set(parted.personal.map((row) => row.subject))]);
    const erase: Write['erase'] = [];
    if (hooks.endedBy !== undefined) {
        for (const event of events) {
            const marks = CLASSES[event.type] as EventClasses | undefined;
            const tables = marks === undefined ? [] : CUSTOM_TABLES[marks.aggregate] ?? [];
            if (marks === undefined || marks.custom === null && tables.length === 0) continue;
            const record = idOf(event.subject);
            for (const field of await hooks.endedBy(marks.aggregate, event.type, record)) {
                erase.push({ subject: `${record}/${field}`, tables, aggregate: marks.aggregate, record, field });
            }
        }
    }
    const subjects = [...new Set([...parted.subjects, ...erase.map((e) => e.subject)])];
    const lookups = await Promise.all(
        found.map(async ({ value, kind, ...row }) => ({ ...row, hash: await lookupHash(value, kind) })),
    );
    // @v04 {
    // return { ...parted, lookups, secrets: await Promise.all(plain.map(seal)), erase, subjects };
    // @v04 }
    // @v05 {
    const keyId = lookups.length === 0 ? undefined : await currentKeyId();
    const keyed = lookups.map((row) => ({ ...row, keyId }));
    return { ...parted, lookups: keyed, secrets: await Promise.all(plain.map(seal)), erase, subjects };
    // @v05 }
};

/** Whether a write stores anything beside its events. */
export const classed = (write: Write): boolean =>
    write.personal.length + write.secrets.length + write.forget.length + write.erase.length > 0;

/** What the event store's append takes beside the events. */
export const extraOf = (write: Write) => ({
    personal: write.personal,
    lookups: write.lookups,
    secrets: write.secrets,
    forget: write.forget,
    erase: write.erase.map(({ subject, tables }) => ({ subject, tables })),
});

const retrying = async (what: string, step: () => Promise<void>): Promise<void> => {
    for (let attempt = 1;; attempt++) {
        try {
            return await step();
        } catch (error) {
            getLogger().warn({
                category: 'Personal',
                message: `${what} failed (${attempt}), tried again`,
                error: error as Error,
            });
            await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 250 * 2 ** attempt)));
        }
    }
};

/** The sign-in account of each forgotten id goes too; boot repeats it for every forgotten id. */
const forgetOutside = (subjects: readonly string[]): Promise<void> =>
    FORGET_SUBJECT === null
        ? Promise.resolve()
        : Promise.all(subjects.map((subject) => retrying('forget outside', () => FORGET_SUBJECT!(subject))))
            .then(() => {});

/** After the write: what a forgotten id has outside the stores, search words (retried until gone), then the erasures. */
export const afterWrite = async (write: Pick<Write, 'forget' | 'erase'>): Promise<void> => {
    await forgetOutside(write.forget.map(({ subject }) => subject));
    await Promise.all(write.erase.map(async ({ aggregate, record, field }) => {
        if (hooks.unindex !== undefined) await retrying('unindex', () => hooks.unindex!(aggregate, record, field));
        await hooks.erased?.(aggregate, record, field, 'event');
    }));
};

// ---- the join of a loaded subject (R15-32): the decision sees the real values ----

type Chained = { subject: string; data: Record<string, unknown> };

/** The data of one stored event with its values in place, from the rows written with it; a gone chain joins null. */
export const joinData = (data: unknown, rows: readonly Chained[]): unknown => {
    if (!isObject(data)) return data;
    const joined: Record<string, unknown> = { ...data };
    for (const [field, value] of Object.entries(data)) {
        if (!isObject(value)) continue;
        if (typeof value[PERSONAL_REF] === 'string') {
            const row = rows.find((r) => r.subject === value[PERSONAL_REF] && field in r.data);
            joined[field] = row === undefined ? null : row.data[field];
        } else if (typeof value[CUSTOM_REF] === 'string') {
            const prefix = value[CUSTOM_REF] + '/';
            joined[field] = Object.fromEntries(
                rows.filter((r) => r.subject.startsWith(prefix)).map((
                    r,
                ) => [r.subject.slice(prefix.length), r.data.value]),
            );
        }
    }
    return joined;
};

/** The rows written with each of the given store events, by the `event_id` they carry. */
export const rowsOfEvents = async (eventIds: readonly string[]): Promise<Map<string, Chained[]>> => {
    const byEvent = new Map<string, Chained[]>();
    if (eventIds.length === 0) return byEvent;
    const rows = await read((sql) =>
        sql`SELECT event_id, subject, data FROM personal_events
            WHERE event_id IN (SELECT jsonb_array_elements_text(${jsonb(sql, eventIds)}::jsonb)) ORDER BY position`
    );
    for (const row of rows) {
        const key = String(row.event_id);
        byEvent.set(key, [...byEvent.get(key) ?? [], { subject: String(row.subject), data: row.data }]);
    }
    return byEvent;
};

export type ChainRow = {
    id: string;
    subject: string;
    type: string;
    time: string;
    data: Record<string, unknown>;
    predecessorhash: string;
    hash: string;
    eventId: string | null;
};

/** One chain, oldest first (the console's `/_dev/personal/<id>`). */
export const chainOf = async (subject: string): Promise<ChainRow[]> => {
    const rows = await read((sql) =>
        sql`SELECT id, subject, type, time, data, predecessorhash, hash, event_id
            FROM personal_events WHERE subject = ${subject} ORDER BY position`
    );
    return rows.map((row) => ({
        id: String(row.id),
        subject: String(row.subject),
        type: String(row.type),
        time: new Date(row.time as Date).toISOString(),
        data: row.data,
        predecessorhash: String(row.predecessorhash),
        hash: String(row.hash),
        eventId: row.event_id === null ? null : String(row.event_id),
    }));
};

/** Per scope and hash the store events `personal_lookup` names (event ids, or outbox ids on EventSourcingDB). */
export const lookedUp = async (wanted: readonly { scope: string; hash: string }[]): Promise<Map<string, string[]>> => {
    const out = new Map<string, string[]>(wanted.map(({ scope, hash }) => [scope + ' ' + hash, []]));
    if (wanted.length === 0) return out;
    const rows = await read((sql) =>
        sql`SELECT scope, hash, event_id FROM personal_lookup WHERE (scope, hash) IN
            (SELECT x->>'scope', x->>'hash' FROM jsonb_array_elements(${jsonb(sql, wanted)}::jsonb) x)`
    );
    for (const row of rows) out.get(row.scope + ' ' + row.hash)?.push(String(row.event_id));
    return out;
};

// ---- secrets (0003 section 5) ----

const sealedOf = async (key: string): Promise<SealedSecret | null> => {
    // @v04 {
    // const [row] = await read((sql) => sql`SELECT key, kind, value, nonce FROM secrets WHERE key = ${key}`);
    // @v04 }
    // @v05 {
    const [row] = await read((sql) =>
        sql`SELECT key, kind, value, nonce, key_id AS "keyId" FROM secrets WHERE key = ${key}`
    );
    // @v05 }
    return row === undefined ? null : row as SealedSecret;
};

/** Whether the candidate is the secret under the key; false when there is none. */
export const verifySecret = async (key: string, candidate: string): Promise<boolean> => {
    const sealed = await sealedOf(key);
    return sealed !== null && await matches(sealed, candidate);
};

/** The value of an `encrypt` secret; null for a `hash` one or a missing key. */
export const secret = async (key: string): Promise<string | null> => {
    const sealed = await sealedOf(key);
    return sealed === null ? null : await open(sealed);
};

// R15-62: the `secrets` row of the register event owns the password hash; sign-in has no copy of it.
const passwordKey = (account: string): string => {
    if (SIGN_IN_PASSWORD === null) throw new Error('the model has no sign-in password');
    return `${SIGN_IN_PASSWORD.aggregate}/${account}/${SIGN_IN_PASSWORD.field}`;
};

/** The Argon2id hash of an account's password; null when the secret is gone or not stored yet. */
export const passwordHash = async (account: string): Promise<string | null> => {
    const sealed = await sealedOf(passwordKey(account));
    return sealed?.kind === 'hash' ? sealed.value : null;
};

/** A changed or reset password replaces the secret in place; no event is written (R15-27). */
export const setPassword = async (account: string, password: string): Promise<void> => {
    const sealed = await seal({ key: passwordKey(account), kind: 'hash', value: password });
    await write((sql) => sql`SELECT personal_secret_v1(${jsonb(sql, sealed)}::jsonb)`);
};

// @v05 {
/** Writes a sealed secret in place, with its key id; no event is written (an `encrypt` secret outside a command). */
export const storeSecret = async (sealed: SealedSecret): Promise<void> => {
    await write((sql) => sql`SELECT personal_secret_v2(${jsonb(sql, sealed)}::jsonb)`);
};

// @v05 }
// ---- erasure (R15-33, R15-41, R15-43) ----

const write = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => appends().call(query, WRITE_DEADLINE_MS);

/** One custom field chain and its index rows (where `q` reads its words) go in one transaction (R15-41). */
export const eraseCustomField = async (
    aggregate: string,
    record: string,
    field: string,
    reason: 'hand' | 'time' | 'event' = 'hand',
): Promise<void> => {
    const tables = CUSTOM_TABLES[aggregate] ?? [];
    await write((sql) =>
        sql.begin(async (tx) => {
            await tx`SELECT personal_erase_v1(${record + '/' + field}, ${jsonb(sql, tables)}::jsonb)`;
            // The reads own the shape of an index row: they feed the record again from the chains that are left.
            for (const table of tables) await feedIndex(table, [record], tx as never);
        })
    );
    if (hooks.unindex !== undefined) await retrying('unindex', () => hooks.unindex!(aggregate, record, field));
    await hooks.erased?.(aggregate, record, field, reason);
};

/** The chains of `days` definitions whose newest value is older than that, each erased on its own (R15-43). */
export const sweepRetention = async (now: number = Date.now()): Promise<number> => {
    if (hooks.retention === undefined) return 0;
    let erased = 0;
    const tenants = new Map<string, string | null>();
    const tenantOf = async (aggregate: string, record: string) => {
        const key = aggregate + '/' + record;
        if (!tenants.has(key)) tenants.set(key, await hooks.tenantOf!(aggregate, record));
        return tenants.get(key);
    };
    for (const { aggregate, field, days, tenant } of await hooks.retention()) {
        const before = new Date(now - days * 86_400_000);
        const chains = await read((sql) =>
            sql`
            SELECT subject FROM personal_events
            WHERE strpos(subject, '/') > 0 AND substr(subject, strpos(subject, '/') + 1) = ${field}
                AND split_part(type, '.', 2) = ${aggregate}
            GROUP BY subject HAVING max(time) < ${before}`
        );
        for (const { subject } of chains) {
            const record = String(subject).slice(0, String(subject).indexOf('/'));
            // R15-67: a definition erases only the records of its own tenant.
            if (tenant !== undefined && hooks.tenantOf !== undefined && await tenantOf(aggregate, record) !== tenant) {
                continue;
            }
            await eraseCustomField(aggregate, record, field, 'time');
            erased++;
        }
    }
    return erased;
};

/** RETENTION_SWEEP_MS of the blueprint constants. */
export const RETENTION_SWEEP_MS = 3_600_000;

let sweeping: ReturnType<typeof setInterval> | null = null;

/** The loop runs where the feeds run, so one process records each erasure. */
export const startRetention = (every: number = RETENTION_SWEEP_MS): void => {
    if (sweeping !== null || process.env.APP_ROLE === 'api') return;
    sweeping = setInterval(() => {
        sweepRetention().catch((error) =>
            getLogger().warn({ category: 'Personal', message: 'retention sweep failed', error: error as Error })
        );
    }, every);
    Deno.unrefTimer(sweeping);
};

export const stopRetention = (): void => {
    if (sweeping !== null) clearInterval(sweeping);
    sweeping = null;
};

/** After a restore: the chains, custom fields and secrets of every forgotten id go again before the app serves. */
export const eraseForgotten = async (): Promise<number> => {
    const tables = [...new Set(Object.values(CUSTOM_TABLES).flat())];
    const rows = await write((sql) =>
        sql`SELECT subject, personal_forget_v1(subject, ${jsonb(sql, tables)}::jsonb)::text FROM forgotten`
    );
    await forgetOutside(rows.map((row) => String(row.subject)));
    return rows.length;
};

// @v05 {
/** Erases ids as a forget does (R15-33): chains, newest rows, secrets, lookups, custom fields, then outside the tables. */
export const eraseSubjects = async (subjects: readonly string[]): Promise<void> => {
    if (subjects.length === 0) return;
    const tables = [...new Set(Object.values(CUSTOM_TABLES).flat())];
    await write((sql) =>
        sql`SELECT personal_forget_v1(s, ${jsonb(sql, tables)}::jsonb)::text
            FROM jsonb_array_elements_text(${jsonb(sql, [...subjects])}::jsonb) s`
    );
    await forgetOutside(subjects);
};

/** The id a store subject names: its last part (`/customer/cu-1` is `cu-1`). */
export const subjectId = idOf;

/** R16-26: the ids the event store's forget events name and `forgotten` does not list yet are erased; no event. */
export const replayForgets = async (storeSubjects: readonly string[]): Promise<string[]> => {
    const ids = [...new Set(storeSubjects.map(idOf).filter((id) => id !== ''))].sort();
    if (ids.length === 0) return [];
    const known = await read((sql) =>
        sql`SELECT subject FROM forgotten
            WHERE subject IN (SELECT jsonb_array_elements_text(${jsonb(sql, ids)}::jsonb))`
    );
    const listed = new Set(known.map((row) => String(row.subject)));
    const fresh = ids.filter((id) => !listed.has(id));
    await eraseSubjects(fresh);
    return fresh;
};

/** The event types of the model's forget commands (R16-26). */
export const FORGET_TYPES: readonly string[] = Object.entries(CLASSES)
    .filter(([, marks]) => (marks as EventClasses).forget).map(([type]) => type).sort();

/** Rows per key id that are not under the given key (null: every row), in `secrets` (kind `encrypt`) and lookups. */
export const rowsByKeyId = async (
    except: string | null = null,
): Promise<{ secrets: Record<string, number>; personal_lookup: Record<string, number> }> => {
    const rows = await read((sql) =>
        sql`SELECT 'secrets' AS t, key_id, count(*)::int AS n FROM secrets
                WHERE kind = 'encrypt' AND (${except}::text IS NULL OR key_id IS DISTINCT FROM ${except}) GROUP BY key_id
            UNION ALL
            SELECT 'personal_lookup', key_id, count(*)::int FROM personal_lookup
                WHERE ${except}::text IS NULL OR key_id IS DISTINCT FROM ${except} GROUP BY key_id`
    );
    const out = { secrets: {} as Record<string, number>, personal_lookup: {} as Record<string, number> };
    for (const row of rows) {
        const table = row.t === 'secrets' ? out.secrets : out.personal_lookup;
        table[row.key_id === null ? LEGACY : String(row.key_id)] = Number(row.n);
    }
    return out;
};

/** The rows of both tables per key id, summed (decision 1 after the scenarios). */
export const summed = (byTable: Record<string, Record<string, number>>): Record<string, number> => {
    const sum: Record<string, number> = {};
    for (const table of Object.values(byTable)) {
        for (const [id, n] of Object.entries(table)) sum[id] = (sum[id] ?? 0) + n;
    }
    return Object.fromEntries(Object.entries(sum).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
};

/** The 0.4 text of a lookup row, from the personal row of its event and subject; null when that row is gone. */
export const lookupText = (scope: string, data: unknown): string | null => {
    const cut = scope.lastIndexOf('/');
    const [type, field] = [scope.slice(0, cut), scope.slice(cut + 1)];
    if (!isObject(data) || data[field] === undefined) return null;
    const kind = (CLASSES[type] as EventClasses | undefined)?.lookup?.[field] ?? 'text';
    return lookupValue(data[field], kind);
};

/** R16-24, before ready: every key id of the rows is in the ring, and the ring opens the rows of the 0.4 format. */
export const checkKeyRing = async (): Promise<void> => {
    const counts = summed(await rowsByKeyId());
    if (Object.keys(counts).length === 0) return;
    const { keys } = await ring();
    for (const [id, n] of Object.entries(counts)) {
        if (id !== LEGACY && !keys.some((key) => key.id === id)) {
            throw new Misconfigured(`no key of the ring has the key id ${id} (${n} rows)`);
        }
    }
    const refused = new Misconfigured('no key of the ring opens the rows of the 0.4 format');
    const [sealed] = await read((sql) =>
        sql`SELECT key, kind, value, nonce FROM secrets WHERE kind = 'encrypt' AND key_id IS NULL ORDER BY key LIMIT 1`
    );
    if (sealed !== undefined && await open({ ...sealed, keyId: null } as SealedSecret).then(() => false, () => true)) {
        throw refused;
    }
    const [lookup] = await read((sql) =>
        sql`SELECT l.scope, l.hash, p.data FROM personal_lookup l
            JOIN personal_events p ON p.subject = l.subject AND p.event_id = l.event_id
            WHERE l.key_id IS NULL ORDER BY l.id LIMIT 1`
    );
    const text = lookup === undefined ? null : lookupText(String(lookup.scope), lookup.data);
    if (text === null) return;
    for (const key of keys) if (await mac(key.legacyLookup, text) === lookup.hash) return;
    throw refused;
};

// @v05 }
/** A model with an `encrypt` secret does not start without SECRETS_KEY (R15-34): checked before any store is asked. */
export const checkKey = (): void => checkSecretsKey(NEEDS_SECRETS_KEY);

/** The tables beside the event store, the key of `encrypt` secrets, and the forgotten ids erased (R15-33). */
export const preparePersonal = async (withOutbox: boolean): Promise<void> => {
    checkKey();
    await ensurePersonalSchema(withOutbox);
    await checkKeyRing(); // @v05
    await eraseForgotten();
};
