// M1 store on PostgreSQL for a model with data classes (0003): the event store of raw.ts with the split before every
// append and the join after every load. One transaction writes `personal_events`, `secrets` and `eventstore` (R15-30).

import type { Event } from '@nimbus-cqrs/core';
import * as raw from './raw.ts';
import type { Precondition, StoreEvent } from './raw.ts';
import {
    afterWrite,
    checkKey,
    extraOf,
    joinData,
    preparePersonal,
    prepareWrite,
    rowsOfEvents,
    startRetention,
    stopRetention,
    verifyPersonalChains,
} from './personalStore.ts';
import { FORGET_TYPES, replayForgets } from './personalStore.ts'; // @v05
import { jsonb, read } from './db.ts'; // @v05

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

/** Sets the connections up; a model with an `encrypt` secret needs its key first (exit 78 without). */
export const connect = (reads?: number): void => {
    checkKey();
    raw.connect(reads);
};

/** M1 append: the values of personal and secret fields go to their tables, the event keeps references (R15-29). */
export const append = async (events: Event[], preconditions: Precondition[] = []): Promise<void> => {
    const write = await prepareWrite(events);
    await raw.append(write.events, preconditions, extraOf(write));
    await afterWrite(write);
};

/** M1 load: the events of one subject, oldest first, with their personal values joined; an erased one is null. */
export async function* load(subject: string): AsyncGenerator<StoreEvent, void, void> {
    const events: StoreEvent[] = [];
    for await (const event of raw.load(subject)) events.push(event);
    const rows = await rowsOfEvents(events.map((event) => event.id));
    for (const event of events) {
        yield { ...event, payload: joinData(event.payload, rows.get(event.id) ?? []) as Record<string, unknown> };
    }
}

// @v05 {
/** R16-26: the ids the model's forget events name, by one query on `eventstore` by type. */
const forgetSubjects = async (): Promise<string[]> => {
    if (FORGET_TYPES.length === 0) return [];
    const rows = await read((sql) =>
        sql`SELECT DISTINCT aggregate_id FROM eventstore
            WHERE event IN (SELECT jsonb_array_elements_text(${jsonb(sql, [...FORGET_TYPES])}::jsonb))`
    );
    return rows.map((row) => String(row.aggregate_id));
};

// @v05 }
/** Once at boot: the event store's schema, then the tables of 0003; the forgotten ids are erased before ready. */
export const prepare = async (): Promise<void> => {
    await raw.prepare();
    await preparePersonal(false);
    await replayForgets(await forgetSubjects()); // @v05
    startRetention();
};

export const close = async (): Promise<void> => {
    stopRetention();
    await raw.close();
};

/** `ops verify`: the event store's chain and every chain of `personal_events` (R15-37). */
export const verify = async () => {
    const [events, personal] = [await raw.verify(), await verifyPersonalChains()];
    return { ...events, intact: events.intact && personal.personalBroken.length === 0, ...personal };
};
