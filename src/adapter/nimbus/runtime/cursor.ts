// M7 cursor: one durable document per subscription in the read store, holding its position and its status.

import { getLogger } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { VERSIONS } from '../versions.ts'; // @v06

export type SubscriptionState = 'running' | 'retrying' | 'halted';

/** The `subscriptions` document (1001 section 4); `failures` holds the durable count of each failing event. */
export type SubscriptionDoc = {
    readonly _id: string;
    readonly position: number | null;
    readonly state: SubscriptionState;
    readonly event_id: string | null;
    readonly event_type: string | null;
    readonly error: string | null;
    readonly attempts: number;
    readonly since: string;
    readonly failures?: Record<string, number>;
    /** The newest event the subscription is done with, as its store names it; absent in records of older releases. */
    readonly last?: Last;
    /** Events `ops skip` named that the cursor has not passed yet. */
    readonly skipped?: string[];
};

export type Last = { readonly id: string; readonly hash: string };

export type Start = 'beginning' | 'end';

export const subscriptionDocs = async () => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);

    return db.collection<SubscriptionDoc>('subscriptions');
};

export const runningDoc = (position: number | null): Omit<SubscriptionDoc, '_id'> => ({
    position,
    state: 'running',
    event_id: null,
    event_type: null,
    error: null,
    attempts: 0,
    since: new Date().toISOString(),
});

/** The position of the last event the subscription is done with, null before the first. */
export const load = async (id: string): Promise<number | null> =>
    (await (await subscriptionDocs()).findOne({ _id: id }))?.position ?? null;

/** Where a feed starts: its position, the event that proves the store is the same one, and what it passes over. */
export const resume = async (
    id: string,
): Promise<{ position: number | null; last: Last | null; skipped: string[] }> => {
    const doc = await (await subscriptionDocs()).findOne({ _id: id });
    return { position: doc?.position ?? null, last: doc?.last ?? null, skipped: doc?.skipped ?? [] };
};

/**
 * Moves the cursor forward, its event with it; it never moves back, so a late save of an older position does
 * nothing. The skipped events it has passed are forgotten.
 */
export const save = async (
    id: string,
    position: number,
    last: Last | null = null,
    passed: readonly string[] = [],
): Promise<void> => {
    await (await subscriptionDocs()).updateOne(
        { _id: id, $or: [{ position: { $lt: position } }, { position: null }] },
        {
            $set: { position, ...(last === null ? {} : { last }) },
            ...(passed.length === 0 ? {} : { $pull: { skipped: { $in: [...passed] } } }),
        },
    );
};

/**
 * Creates the document of every subscription that has none: at the beginning of the log, or at its head for one
 * that starts at the end. Runs before the app serves a request, so a start at the end misses nothing written later.
 */
export const ensure = async (
    subscriptions: readonly { id: string; start: Start }[],
    head: () => Promise<number | null>,
): Promise<void> => {
    const docs = await subscriptionDocs();
    await replayOnNewVersions(subscriptions); // @v06
    let end: number | null | undefined;
    for (const subscription of subscriptions) {
        if ((await docs.findOne({ _id: subscription.id })) !== null) continue;
        if (subscription.start === 'end' && end === undefined) end = await head();
        await docs.updateOne(
            { _id: subscription.id },
            { $setOnInsert: runningDoc(subscription.start === 'end' ? end ?? null : null) },
            { upsert: true },
        );
    }
};

// @v06 {
const versionsText = (): string =>
    JSON.stringify(VERSIONS, (_key, value) => typeof value === 'function' ? String(value) : value);

/**
 * R17-93: read models built under other versions replay through the upcast. Each projection (`<name>_1`, from the
 * beginning) loses its rows `rm_<name>` and its cursor before any feed runs; an app without versions never does.
 */
const replayOnNewVersions = async (subscriptions: readonly { id: string; start: Start }[]): Promise<void> => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    const marks = db.collection<{ _id: string; text: string }>('versions');
    const text = versionsText();
    const stored = (await marks.findOne({ _id: 'read-models' }))?.text ?? JSON.stringify({ events: {}, api: null });
    if (stored === text) return;
    for (const { id, start } of subscriptions) {
        const name = /^(.+)_1$/.exec(id)?.[1];
        if (start !== 'beginning' || name === undefined) continue;
        await db.collection('rm_' + name).deleteMany({});
        await (await subscriptionDocs()).deleteOne({ _id: id });
        getLogger().info({ category: 'Versions', message: `${id} replays: the versions of the model changed` });
    }
    await marks.updateOne({ _id: 'read-models' }, { $set: { text } }, { upsert: true });
};

// @v06 }
/** How long a delete is remembered at least, and how often the worker looks for older ones. */
export const DELETED_KEEP_MS = 86_400_000;
export const DELETED_SWEEP_MS = 3_600_000;

/** The memory of the deletes of one read model, and the subscription that writes the read model. */
export type Deletes = { readonly collection: string; readonly subscription: string };

/** Drops the deletes no redelivery can ask for any more: old ones, below the stored cursor. */
const forgetDeletes = async ({ collection, subscription }: Deletes): Promise<void> => {
    const position = await load(subscription);
    if (position === null) return;
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    const at = new Date(Date.now() - DELETED_KEEP_MS).toISOString();
    await db.collection(collection).deleteMany({ at: { $lt: at }, position: { $lt: position } });
};

/** In the worker, at its start and once an hour. */
export const startForgetting = (all: readonly Deletes[]): void => {
    const sweep = () => {
        for (const deletes of all) {
            forgetDeletes(deletes).catch((error) => {
                getLogger().warn({
                    category: 'Subscriptions',
                    message: `${deletes.collection} was not cleared, the next round tries it again`,
                    error: error as Error,
                });
            });
        }
    };
    if (all.length === 0) return;
    sweep();
    setInterval(sweep, DELETED_SWEEP_MS);
};

/** Where an id of an earlier release kept its cursor: read it, and drop it once it is carried over. */
export type LegacyCursors = {
    readonly read: (oldId: string) => Promise<number | null | undefined>;
    readonly drop: (oldId: string) => Promise<void>;
};

/** Copies the cursor of each renamed subscription to its new id, so a rename never replays history. */
export const carryOver = async (
    renames: readonly { id: string; from: string }[],
    legacy: LegacyCursors,
): Promise<void> => {
    const docs = await subscriptionDocs();
    for (const { id, from } of renames) {
        const position = await legacy.read(from);
        if (position === undefined) continue;
        if (position !== null) {
            // $max sets the position of a new document too; the other fields come with the insert only.
            const { position: _none, ...rest } = runningDoc(null);
            await docs.updateOne({ _id: id }, { $max: { position }, $setOnInsert: rest }, { upsert: true });
        } else {
            await docs.updateOne({ _id: id }, { $setOnInsert: runningDoc(null) }, { upsert: true });
        }
        await legacy.drop(from);
    }
};
