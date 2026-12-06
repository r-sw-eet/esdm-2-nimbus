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

/** Both filters at once; an empty one adds nothing. */
export const both = (a: Doc, b: Doc): Doc =>
    Object.keys(a).length === 0 ? b : Object.keys(b).length === 0 ? a : { $and: [a, b] };

const olderThan = (position: number): Doc => ({
    $or: [{ _position: { $exists: false } }, { _position: { $lt: position } }],
});

/** The whole row of the key as of the event at `position`. */
export const upsert = async (rows: RowWriter, key: Doc, row: Doc, position: number): Promise<void> => {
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

/** Removes the row of the key, unless a newer event wrote it. */
const remove = async (rows: RowWriter, key: Doc, position: number): Promise<void> => {
    await rows.deleteOne(both(key, olderThan(position)));
};
export { remove as delete };

/** The row of the key, or null. */
export const find = async (rows: RowReader, key: Doc, projection: Doc = { _id: 0 }): Promise<Doc | null> =>
    (await rows.find(key, { projection, limit: 1 }).toArray())[0] ?? null;

/** One page in the store's order and the count of every row the filter admits, from ONE read. */
export const page = async (
    rows: RowReader,
    filter: Doc,
    sort: Sort,
    limit: number,
    offset: number,
    projection: Doc = { _id: 0 },
): Promise<{ items: Doc[]; total: number }> => {
    // Two reads would let a row projected in between sit in only one of page and total.
    const [answer] = await rows.aggregate(pagePipeline(filter, sort, limit, offset, projection)).toArray();
    return { items: answer?.items ?? [], total: answer?.total[0]?.n ?? 0 };
};

/** The pipeline of `page`: the order sits before the split so the store can take it from an index. */
export const pagePipeline = (filter: Doc, sort: Sort, limit: number, offset: number, projection: Doc): Doc[] => [
    { $match: filter },
    ...(sort.length === 0 ? [] : [{ $sort: Object.fromEntries(sort) }]),
    {
        $facet: {
            items: [{ $skip: offset }, ...(limit > 0 ? [{ $limit: limit }] : []), { $project: projection }],
            total: [{ $count: 'n' }],
        },
    },
];

/** The values of a field over the rows the filter admits (facets, the vocabulary of a search). */
export const distinct = (rows: RowReader, field: string, filter: Doc = {}): Promise<unknown[]> =>
    Object.keys(filter).length === 0 ? rows.distinct(field) : rows.distinct(field, filter);

/** The rows a search can match: those holding the words, under the filter, with only the fields scoring reads. */
export const candidates = (rows: RowReader, words: Doc, filter: Doc, projection: Doc): Promise<Doc[]> =>
    rows.find(both(words, filter), { projection }).toArray();

/** Creates the indexes the read model declares; an existing index of the same definition is kept. */
export const ensureIndexes = async (rows: RowWriter, indexes: Doc[]): Promise<void> => {
    if (indexes.length > 0) await rows.createIndexes(indexes);
};
