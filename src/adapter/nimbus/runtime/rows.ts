// M13 rows: the read store port over MongoDB, the same on every target (1001 section 2).
// A write lands only on a row whose `_position` is absent or older, so an event handled again never sets a row back.

// deno-lint-ignore no-explicit-any
export type Doc = Record<string, any>;

type Sort = [string, 1 | -1][];

/** The part of a MongoDB collection the queries read. */
export interface RowReader {
    find(
        filter: Doc,
        options?: { projection?: Doc; sort?: Sort; skip?: number; limit?: number },
    ): { toArray(): Promise<Doc[]> };
    distinct(key: string, filter?: Doc): Promise<unknown[]>;
    aggregate(pipeline: Doc[]): { toArray(): Promise<Doc[]> };
}

/** The part of a MongoDB collection the projections write. */
export interface RowWriter {
    replaceOne(filter: Doc, row: Doc): Promise<{ matchedCount: number }>;
    updateOne(filter: Doc, update: Doc, options?: { upsert?: boolean }): Promise<unknown>;
    deleteOne(filter: Doc): Promise<unknown>;
    createIndexes(indexes: Doc[]): Promise<unknown>;
}

/** The deletes of a read model: the key of a removed row, the position of its delete and when that was handled. */
export interface Deleted {
    findOne(filter: Doc): Promise<Doc | null>;
    updateOne(filter: Doc, update: Doc, options?: { upsert?: boolean }): Promise<unknown>;
}

const keyValue = (key: Doc): unknown => Object.values(key)[0];

/** The position at which the row of the key was last removed, or null. */
const removedAt = async (deleted: Deleted, key: Doc): Promise<number | null> =>
    (await deleted.findOne({ _id: keyValue(key) }))?.position ?? null;

/** Both filters at once; an empty one adds nothing. */
export const both = (a: Doc, b: Doc): Doc =>
    Object.keys(a).length === 0 ? b : Object.keys(b).length === 0 ? a : { $and: [a, b] };

const olderThan = (position: number): Doc => ({
    $or: [{ _position: { $exists: false } }, { _position: { $lt: position } }],
});

/** The whole row of the key as of the event at `position`; a row that a later event removed stays removed. */
export const upsert = async (
    rows: RowWriter,
    key: Doc,
    row: Doc,
    position: number,
    deleted: Deleted | null = null,
): Promise<void> => {
    // Removed later than this event: a worker may have written the row after the delete and ended, so it goes here.
    const removedLater = async (): Promise<boolean> => {
        const removed = deleted === null ? null : await removedAt(deleted, key);
        if (removed === null || removed < position) return false;
        await rows.deleteOne(both(key, olderThan(removed)));
        return true;
    };
    if (await removedLater()) return;
    await write(rows, key, row, position);
    // Again, since another worker may have removed it while it was written.
    await removedLater();
};

const write = async (rows: RowWriter, key: Doc, row: Doc, position: number): Promise<void> => {
    const { _id: _kept, ...fields } = row;
    const stored = { ...fields, _position: position };
    if ((await rows.replaceOne(both(key, olderThan(position)), stored)).matchedCount > 0) return;
    // Either no row of the key yet, or one at least as new: only the first is written.
    await rows.updateOne(key, { $setOnInsert: stored }, { upsert: true });
};

/** Some fields of the row of the key as of the event at `position`. */
export const update = async (rows: RowWriter, key: Doc, fields: Doc, position: number): Promise<void> => {
    await rows.updateOne(both(key, olderThan(position)), { $set: { ...fields, _position: position } });
};

/** Removes the row of the key, unless a newer event wrote it, and keeps the position of the delete. */
const remove = async (rows: RowWriter, key: Doc, position: number, deleted: Deleted): Promise<void> => {
    await deleted.updateOne(
        { _id: keyValue(key) },
        { $max: { position }, $set: { at: new Date().toISOString() } },
        { upsert: true },
    );
    await rows.deleteOne(both(key, olderThan(position)));
};
export { remove as delete };

/** The row of the key, or null. */
export const find = async (rows: RowReader, key: Doc, projection: Doc = { _id: 0 }): Promise<Doc | null> =>
    (await rows.find(key, { projection, limit: 1 }).toArray())[0] ?? null;

/** More rows than any store holds, and still a number MongoDB takes as a count. */
export const MAX_ROWS = 2 ** 50;

/** One page in the store's order and the count of every row the filter admits, from ONE read. */
export const page = async (
    rows: RowReader,
    filter: Doc,
    sort: Sort,
    limit: number,
    offset: number,
    projection: Doc = { _id: 0 },
): Promise<{ items: Doc[]; total: number }> => {
    // The order sits before the split so the store can take it from an index.
    const admitted = [{ $match: filter }, ...(sort.length === 0 ? [] : [{ $sort: Object.fromEntries(sort) }])];
    const cut = [{ $skip: Math.min(offset, MAX_ROWS) }, ...(limit > 0 ? [{ $limit: limit }] : [])];
    const read = await counted(rows, admitted, [...cut, { $project: projection }]);
    return read ?? await largePage(rows, admitted, cut, projection);
};

// What the store answers when the items of `$facet` are more than its 100 MB.
const FACET_TOO_LARGE = 4031700;

/** The items and the count of every admitted row from ONE read, or null when the store cannot hold the items at once. */
export const counted = async (
    rows: RowReader,
    admitted: Doc[],
    items: Doc[],
): Promise<{ items: Doc[]; total: number } | null> => {
    try {
        // Two reads would let a row projected in between sit in only one of items and total. Unwound, each item is
        // a document of the answer, since one document holds 16 MB only.
        const read = await rows.aggregate([
            ...admitted,
            { $facet: { items, total: [{ $count: 'n' }] } },
            { $unwind: { path: '$items', preserveNullAndEmptyArrays: true } },
        ]).toArray();
        return {
            items: read.filter((doc) => doc.items !== undefined).map((doc) => doc.items),
            total: read[0]?.total[0]?.n ?? 0,
        };
    } catch (error) {
        if ((error as { code?: unknown }).code === FACET_TOO_LARGE) return null;
        throw error;
    }
};

/** A page of very large rows: keys and count first, then exactly these versions of the rows; changed ones start it again. */
const largePage = async (
    rows: RowReader,
    admitted: Doc[],
    cut: Doc[],
    projection: Doc,
): Promise<{ items: Doc[]; total: number }> => {
    const { _id: _key, ...fields } = projection;
    for (let attempt = 1;; attempt++) {
        const { items: keys, total } = (await counted(rows, admitted, [...cut, { $project: { _position: 1 } }]))!;
        if (keys.length === 0) return { items: [], total };
        const versions = { $or: keys.map(({ _id, _position }) => ({ _id, _position: _position ?? null })) };
        const found = new Map(
            (await rows.find(versions, { projection: fields }).toArray()).map(({ _id, ...row }) => [String(_id), row]),
        );
        if (found.size < keys.length && attempt < 3) continue;
        return { items: keys.flatMap(({ _id }) => found.get(String(_id)) ?? []), total };
    }
};

/** The values of a field over the rows the filter admits; all of them together are one document of 16 MB at most. */
export const distinct = async (rows: RowReader, field: string, filter: Doc = {}): Promise<unknown[]> => {
    const values = await (Object.keys(filter).length === 0 ? rows.distinct(field) : rows.distinct(field, filter));
    // An index holds an empty list as undefined, and the store answers from the index.
    return values.filter((value) => value !== undefined);
};

/** Rows of one step of `everyWord`, so that no step runs into the time a read may take. */
export const WORDS_BATCH = 10_000;

/** Every text in the lists of the given paths, over all rows and however many there are. */
export const everyWord = async (rows: RowReader, paths: string[]): Promise<Set<string>> => {
    const words = new Set<string>();
    const lists = paths.map((path) => ({ $ifNull: ['$' + path, []] }));
    for (let after: Doc = {};;) {
        const order: Sort = [['_id', 1]];
        const [last] = await rows.find(after, { projection: { _id: 1 }, sort: order, skip: WORDS_BATCH - 1, limit: 1 })
            .toArray();
        const read = await rows.aggregate([
            { $match: last === undefined ? after : both(after, { _id: { $lte: last._id } }) },
            { $project: { word: { $concatArrays: lists } } },
            { $unwind: '$word' },
            { $group: { _id: '$word' } },
        ]).toArray();
        for (const { _id } of read) words.add(String(_id));
        if (last === undefined) return words;
        after = { _id: { $gt: last._id } };
    }
};

/** The rows a search can match: those holding the words, under the filter, with only the fields scoring reads. */
export const candidates = (rows: RowReader, words: Doc, filter: Doc, projection: Doc): Promise<Doc[]> =>
    rows.find(both(words, filter), { projection }).toArray();

/** Rows of one batch of an upgrade. */
export const UPGRADE_BATCH = 500;
/** Derived fields are written once they reach this many characters, so large rows are never held together. */
const UPGRADE_PART = 4_194_304;

export interface UpgradeRows {
    readonly collectionName: string;
    find(filter: Doc, options?: { sort?: Doc; limit?: number }): AsyncIterable<Doc>;
    bulkWrite(operations: Doc[], options?: { ordered?: boolean }): Promise<unknown>;
}

/** The collection `derived_fields`: per collection the definition its rows follow, and how far an upgrade is. */
export interface DerivedMarks {
    findOne(filter: Doc): Promise<Doc | null>;
    updateOne(filter: Doc, update: Doc, options?: { upsert?: boolean }): Promise<unknown>;
}

const follows = (row: Doc, derived: Doc): boolean =>
    Object.entries(derived).every(([part, fields]) => JSON.stringify(row[part]) === JSON.stringify(fields));

/**
 * Gives every row the derived fields of this release, unless the mark of the collection says they have them. It goes
 * on where an upgrade before it stopped; two workers may do it at once. `settle` runs at every start, before the mark.
 */
export const upgradeRows = async (
    rows: UpgradeRows,
    marks: DerivedMarks,
    definition: string,
    derive: (row: Doc) => Doc,
    settle: () => Promise<void>,
    log: (message: string) => void,
): Promise<void> => {
    const _id = rows.collectionName;
    if ((await marks.findOne({ _id }))?.definition === definition) return await settle();
    const fresh = { definition, after: null };
    await marks.updateOne({ _id }, { $setOnInsert: { upgrading: fresh } }, { upsert: true });
    await marks.updateOne({ _id, 'upgrading.definition': { $ne: definition } }, { $set: { upgrading: fresh } });
    let after = (await marks.findOne({ _id }))?.upgrading?.after ?? null;
    let seen = 0;
    log(`${_id}: upgrade of the rows to "${definition}" starts ${
        after === null ? 'at the first row' : 'after ' + after
    }`);
    for (;;) {
        let inBatch = 0;
        let last: Doc = {};
        let writes: Doc[] = [];
        let size = 0;
        const write = async () => {
            if (writes.length > 0) await rows.bulkWrite(writes, { ordered: false });
            writes = [];
            size = 0;
        };
        const next = after === null ? {} : { _id: { $gt: after } };
        for await (const row of rows.find(next, { sort: { _id: 1 }, limit: UPGRADE_BATCH })) {
            inBatch++;
            last = row;
            const derived = derive(row);
            if (follows(row, derived)) continue;
            // A row that a projection wrote since the read has its derived fields already.
            const filter = { _id: row._id, _position: row._position ?? null };
            writes.push({ updateOne: { filter, update: { $set: derived } } });
            size += JSON.stringify(derived).length;
            if (size >= UPGRADE_PART) await write();
        }
        await write();
        seen += inBatch;
        if (inBatch < UPGRADE_BATCH) break;
        after = last._id;
        await marks.updateOne({ _id, 'upgrading.definition': definition }, { $max: { 'upgrading.after': after } });
        if (seen % (20 * UPGRADE_BATCH) === 0) log(`${_id}: ${seen} rows looked at`);
    }
    await settle();
    // Another release that upgrades to its own definition keeps its progress.
    await marks.updateOne({ _id, 'upgrading.definition': definition }, {
        $set: { definition },
        $unset: { upgrading: '' },
    });
    log(`${_id}: upgrade done, ${seen} rows looked at`);
};

/** Creates the indexes the read model declares; an existing index of the same definition is kept. */
export const ensureIndexes = async (rows: RowWriter, indexes: Doc[]): Promise<void> => {
    if (indexes.length > 0) await rows.createIndexes(indexes);
};
