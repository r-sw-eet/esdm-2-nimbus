// M1 store on EventSourcingDB for a model with data classes (0003): personal values, secrets and an outbox row go to
// PostgreSQL (PG_URL) first, then the event to EventSourcingDB, then the outbox row is done (0003 section 6, R15-30).
// A relay settles the rows of a process that ended in between (R15-31).

import { type Event, getLogger } from '@nimbus-cqrs/core';
import { context, propagation } from '@opentelemetry/api';
import process from 'node:process';
import * as raw from './raw.ts';
import { outboxOf, type Precondition, type StoreEvent, StoreFailure } from './raw.ts';
import {
    classifyPostgres,
    closeEventStore,
    commands,
    jsonb,
    read,
    setupEventStore,
    type Sql,
    WRITE_DEADLINE_MS,
} from './db.ts';
import {
    afterWrite,
    checkKey,
    classed,
    joinData,
    preparePersonal,
    prepareWrite,
    rowsOfEvents,
    startRetention,
    stopRetention,
    verifyPersonalChains,
    type Write,
} from './personalStore.ts';
import { FORGET_TYPES, replayForgets } from './personalStore.ts'; // @v05
import { Misconfigured } from '../shared/errors.ts';

export * from './raw.ts';
// What the rest of the app reads of 0003 through the store (1001: one module talks to the stores).
export {
    chainOf,
    eraseCustomField,
    passwordHash,
    secret,
    setCustomFieldHooks,
    setPassword,
    sweepRetention,
    verifySecret,
} from './personalStore.ts';

/** OUTBOX_GRACE_MS of the blueprint constants: the relay leaves a younger row to the command that wrote it. */
export const OUTBOX_GRACE_MS = 5_000;
const RELAY_EVERY_MS = 1_000;
const BUSY = 'ES423';
const CONFLICT = 'ES409';

const pgUrl = (): string => {
    const url = process.env.PG_URL;
    if (url === undefined || url === '') {
        throw new Misconfigured('PG_URL must be set: the model keeps personal values, secrets or custom fields');
    }
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    return url;
};

/** M1 classify: a failure of either store; PostgreSQL holds the personal tables here. */
export const classify = (error: unknown): 'transient' | 'misconfigured' | 'fatal' | null =>
    raw.classify(error) ?? classifyPostgres(error);

const pg = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => commands().call(query, WRITE_DEADLINE_MS);

/** Checks the settings of both stores and opens the connections to PostgreSQL. */
export const connect = (connections?: number): void => {
    checkKey();
    raw.connect(connections);
    setupEventStore(pgUrl(), 4);
};

const traced = (): { traceparent?: string; tracestate?: string } => {
    const carrier: Record<string, string> = {};
    propagation.inject(context.active(), carrier);
    return {
        ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
        ...(carrier.tracestate ? { tracestate: carrier.tracestate } : {}),
    };
};

type Outbox = {
    write: { events: Event[]; preconditions: Precondition[] };
    forget?: Write['forget'];
    erase: Write['erase'];
};

/** Step 1: the personal rows and the outbox row in one transaction; an open row of the same subject goes first. */
const openOutbox = async (id: string, write: Write, preconditions: Precondition[]): Promise<void> => {
    const trace = traced();
    const checks = preconditions.flatMap((p) => p.type === 'isLookupUnchanged' ? p.payload.checks : []);
    const item = {
        id,
        subjects: write.subjects,
        personal: write.personal.map((row) => ({ ...row, ...trace })),
        lookups: write.lookups,
        checks,
        event: {
            write: { events: write.events, preconditions },
            secrets: write.secrets,
            forget: write.forget,
            erase: write.erase,
        },
    };
    const until = performance.now() + WRITE_DEADLINE_MS;
    for (let wait = 10;; wait = Math.min(wait * 2, 250)) {
        try {
            // @v04 {
            // await pg((sql) => sql`SELECT outbox_open_v1(${jsonb(sql, item)}::jsonb)::text`);
            // @v04 }
            await pg((sql) => sql`SELECT outbox_open_v2(${jsonb(sql, item)}::jsonb)::text`); // @v05
            return;
        } catch (error) {
            if ((error as { code?: unknown }).code === CONFLICT) {
                throw new StoreFailure('conflict', 'a consistency boundary over a personal value moved on');
            }
            if ((error as { code?: unknown }).code !== BUSY) throw error;
            if (performance.now() + wait > until) {
                throw new StoreFailure('unreachable', 'an earlier write of the same data subject is still open');
            }
            await new Promise((resolve) => setTimeout(resolve, wait));
        }
    }
};

// @v04 {
// const complete = (id: string) => pg((sql) => sql`SELECT outbox_complete_v1(${id})::text`);
// @v04 }
// @v05 {
const complete = (id: string) => pg((sql) => sql`SELECT outbox_complete_v2(${id})::text`);
// @v05 }
const abandon = (id: string) => pg((sql) => sql`SELECT outbox_abandon_v1(${id})::text`);

/** Whether the event store holds the events of this outbox row: they carry its id. */
const storedFrom = async (id: string, events: readonly Event[]): Promise<boolean> => {
    if (events.length === 0) return false;
    for await (const event of raw.load(events[0].subject)) if (outboxOf(event) === id) return true;
    return false;
};

/** What an attempt to store the events of an outbox row tells: stored, refused for good, or not known. */
const settled = async (id: string, events: Event[], error: unknown): Promise<'stored' | 'refused' | 'unknown'> => {
    if (!(error instanceof StoreFailure) || (error.kind !== 'conflict' && error.kind !== 'refused')) return 'unknown';
    // A lost precondition is also how the store answers when this very write got there first.
    if (error.kind === 'conflict' && await storedFrom(id, events)) return 'stored';
    await abandon(id);
    return 'refused';
};

/** M1 append (R15-30): PostgreSQL, then EventSourcingDB with the precondition of the decision, then the outbox row. */
export const append = async (events: Event[], preconditions: Precondition[] = []): Promise<void> => {
    const write = await prepareWrite(events);
    if (!classed(write)) return await raw.append(write.events, preconditions);
    const id = crypto.randomUUID();
    await openOutbox(id, write, preconditions);
    try {
        await raw.append(write.events, preconditions, { outbox: id });
    } catch (error) {
        // Not known whether it is stored: the row stays, and the relay settles it.
        if (await settled(id, write.events, error) !== 'stored') throw error;
    }
    await complete(id);
    await afterWrite(write);
};

/** R15-31: every outbox row older than the grace is stored once, or its rows go when another write came first. */
export const relayOnce = async (grace: number = OUTBOX_GRACE_MS): Promise<number> => {
    const rows = await pg((sql) =>
        sql`SELECT id, event FROM outbox WHERE created_at < now() - make_interval(secs => ${grace / 1000})
            ORDER BY created_at LIMIT 100`
    );
    for (const row of rows) {
        const id = String(row.id);
        const outbox = row.event as Outbox;
        const { events, preconditions } = outbox.write;
        if (!(await storedFrom(id, events))) {
            try {
                await raw.append(events, preconditions, { outbox: id });
            } catch (error) {
                const outcome = await settled(id, events, error);
                if (outcome === 'unknown') throw error;
                if (outcome === 'refused') continue;
            }
        }
        await complete(id);
        await afterWrite({ forget: outbox.forget ?? [], erase: outbox.erase ?? [] });
    }
    return rows.length;
};

let relaying: ReturnType<typeof setInterval> | null = null;

const startRelay = (): void => {
    if (relaying !== null) return;
    let busy = false;
    relaying = setInterval(() => {
        if (busy) return;
        busy = true;
        relayOnce().catch((error) =>
            getLogger().warn({ category: 'Outbox', message: 'relay failed', error: error as Error })
        )
            .finally(() => busy = false);
    }, RELAY_EVERY_MS);
    Deno.unrefTimer(relaying);
};

/** M1 load: the events of one subject, oldest first, with their personal values joined; an erased one is null. */
export async function* load(subject: string): AsyncGenerator<StoreEvent, void, void> {
    const events: StoreEvent[] = [];
    for await (const event of raw.load(subject)) events.push(event);
    const rows = await rowsOfEvents(events.map(outboxOf).filter((id): id is string => id !== null));
    for (const event of events) {
        const outbox = outboxOf(event);
        if (outbox === null) {
            yield event;
            continue;
        }
        const payload = joinData((event.data as { payload?: unknown }).payload, rows.get(outbox) ?? []);
        yield { ...event, data: { ...event.data, payload } };
    }
}

// @v05 {
/** R16-26: the subjects of the model's forget events, by one EventQL query by type. */
const forgetSubjects = async (): Promise<string[]> => {
    if (FORGET_TYPES.length === 0) return [];
    const types = FORGET_TYPES.map((type) => 'e.type == "' + type + '"').join(' OR ');
    const subjects: string[] = [];
    for await (const row of raw.query(`FROM e IN events WHERE ${types} PROJECT INTO e`)) {
        subjects.push(String(row.subject));
    }
    return subjects;
};

// @v05 }
/** Once at boot: the tables of 0003 in PostgreSQL, the forgotten ids erased before ready, then the relay. */
export const prepare = async (): Promise<void> => {
    await raw.prepare();
    await preparePersonal(true);
    await replayForgets(await forgetSubjects()); // @v05
    startRelay();
    startRetention();
};

/** M1 probe: EventSourcingDB takes the token, and the app may read its tables in PostgreSQL. */
export const probe = async (): Promise<void> => {
    await raw.probe();
    await read((sql) => sql`SELECT 1 FROM personal_events LIMIT 1`);
};

export const close = async (): Promise<void> => {
    if (relaying !== null) clearInterval(relaying);
    relaying = null;
    stopRetention();
    await Promise.all([raw.close(), closeEventStore()]);
};

/** `ops verify`: EventSourcingDB checks its own chain; the chains of `personal_events` are checked here (R15-37). */
export const verify = async () => {
    const personal = await verifyPersonalChains();
    return { intact: personal.personalBroken.length === 0, ...personal };
};
