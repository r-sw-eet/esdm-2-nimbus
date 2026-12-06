// M7 cursor: one durable document per subscription in the read store, holding its position and its status.

import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';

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
};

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

/** Moves the cursor forward; it never moves back, so a late save of an older position does nothing. */
export const save = async (id: string, position: number): Promise<void> => {
    await (await subscriptionDocs()).updateOne({ _id: id }, { $max: { position } });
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
