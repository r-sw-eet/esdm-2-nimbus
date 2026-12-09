// An in-memory stand-in for the part of MongoDB the emitted read side uses. Every operation takes a turn
// first, so a test can interleave lanes, or let an operation fail before or after it was applied.

// deno-lint-ignore no-explicit-any
export type Doc = Record<string, any>;

export interface Turn {
    collection: string;
    op: string;
}

export interface Hooks {
    /** Runs before an operation is applied; a throw means it never reached the store. */
    before?: (turn: Turn) => Promise<void> | void;
    /** Runs after an operation was applied; a throw means its answer was lost. */
    after?: (turn: Turn) => Promise<void> | void;
}

const plain = (value: unknown): value is Doc =>
    value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;

const clone = <T>(value: T): T =>
    Array.isArray(value)
        ? value.map(clone) as T
        : plain(value)
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)])) as T
        : value;

// An id object (ObjectId) equals another one with the same text.
const same = (a: unknown, b: unknown): boolean =>
    a === b ||
    (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !plain(a) && !plain(b) &&
        !Array.isArray(a) && !Array.isArray(b) && String(a) === String(b));

export const valueAt = (doc: Doc, path: string): unknown =>
    path.split('.').reduce<unknown>((v, k) => (v as Doc | undefined)?.[k], doc);

// As in MongoDB, a null in a query also matches a missing field.
const equal = (query: unknown, value: unknown): boolean =>
    same(query, value) || (query === null && value === undefined);

const holds = (value: unknown, test: (v: unknown) => boolean): boolean =>
    Array.isArray(value) ? value.some(test) || test(value) : test(value);

const TYPES: Record<string, (v: unknown) => boolean> = {
    string: (v) => typeof v === 'string',
    number: (v) => typeof v === 'number',
};

export const matches = (doc: Doc, filter: Doc): boolean =>
    Object.entries(filter).every(([key, cond]) => {
        if (key === '$and') return (cond as Doc[]).every((f) => matches(doc, f));
        if (key === '$or') return (cond as Doc[]).some((f) => matches(doc, f));
        if (key === '$nor') return !(cond as Doc[]).some((f) => matches(doc, f));
        const value = valueAt(doc, key);
        if (plain(cond) && Object.keys(cond).some((k) => k.startsWith('$'))) {
            return Object.entries(cond).every(([op, arg]) => {
                if (op === '$in') return holds(value, (v) => (arg as unknown[]).some((a) => equal(a, v)));
                if (op === '$nin') return !holds(value, (v) => (arg as unknown[]).some((a) => equal(a, v)));
                if (op === '$eq') return holds(value, (v) => equal(arg, v));
                if (op === '$ne') return !holds(value, (v) => equal(arg, v));
                if (op === '$lte') return value != null && (value as string) <= (arg as string);
                if (op === '$lt') return value != null && (value as string) < (arg as string);
                if (op === '$gte') return value != null && (value as string) >= (arg as string);
                if (op === '$gt') return value != null && (value as string) > (arg as string);
                if (op === '$exists') return (value !== undefined) === arg;
                if (op === '$type') return TYPES[arg as string](value);
                throw new Error('fake collection: no ' + op);
            });
        }
        return holds(value, (v) => same(v, cond)) || (cond === null && value === undefined);
    });

/** The store expressions the emitted pipelines use. */
export const evaluate = (doc: Doc, expr: unknown, vars: Doc = {}): unknown => {
    if (typeof expr === 'string') {
        if (expr.startsWith('$$')) return vars[expr.slice(2)];
        return expr.startsWith('$') ? valueAt(doc, expr.slice(1)) : expr;
    }
    if (Array.isArray(expr)) return expr.map((e) => evaluate(doc, e, vars));
    if (!plain(expr)) return expr;
    const [op, arg] = Object.entries(expr)[0];
    const ev = (e: unknown) => evaluate(doc, e, vars);
    switch (op) {
        case '$cond':
            return ev(arg[0]) ? ev(arg[1]) : ev(arg[2]);
        case '$isArray':
            return Array.isArray(ev(arg));
        case '$ifNull':
            return ev(arg[0]) ?? ev(arg[1]);
        case '$eq':
            return same(ev(arg[0]) ?? null, ev(arg[1]) ?? null);
        case '$type': {
            const value = ev(arg);
            if (value === undefined) return 'missing';
            if (value === null) return 'null';
            if (Array.isArray(value)) return 'array';
            return ({ string: 'string', number: 'double', boolean: 'bool' } as Doc)[typeof value] ?? 'object';
        }
        case '$toString': {
            const value = ev(arg);
            if (value !== null && typeof value === 'object') throw new Error('$toString: unsupported conversion');
            return value == null ? null : String(value);
        }
        // Like the store: values of different types are different values, 3 is not "3".
        case '$concatArrays':
            return (arg as unknown[]).flatMap((list) => ev(list) as unknown[]);
        case '$setUnion':
            return [...new Set((arg as unknown[]).flatMap((list) => ev(list) as unknown[]))];
        case '$map':
            return (ev(arg.input) as unknown[]).map((item) => evaluate(doc, arg.in, { ...vars, [arg.as]: item }));
        case '$filter':
            return ((ev(arg.input) ?? []) as unknown[]).filter((item) =>
                evaluate(doc, arg.cond, { ...vars, this: item })
            );
        case '$in':
            return (ev(arg[1]) as unknown[]).includes(ev(arg[0]));
    }
    throw new Error('fake collection: no ' + op);
};

const project = (doc: Doc, projection: Doc | undefined): Doc => {
    if (projection === undefined) return doc;
    const kept = Object.entries(projection).filter(([k, v]) => v !== 0 && k !== '_id');
    if (kept.length === 0) return Object.fromEntries(Object.entries(doc).filter(([k]) => projection[k] !== 0));
    const out: Doc = projection._id === 0 || doc._id === undefined ? {} : { _id: doc._id };
    for (const [k, v] of kept) {
        if (v !== 1) {
            out[k] = Object.fromEntries(Object.entries(v as Doc).map(([name, e]) => [name, evaluate(doc, e)]));
        } else if (k.includes('.')) {
            const [head, tail] = k.split('.');
            const inner = (doc[head] as Doc[] | undefined)?.map((item) => ({ [tail]: item[tail] }));
            if (inner !== undefined) out[head] = inner;
        } else if (k in doc) out[k] = doc[k];
    }
    return out;
};

const order = (a: unknown, b: unknown): number =>
    typeof a === 'number' && typeof b === 'number' ? a - b : String(a ?? '') < String(b ?? '') ? -1 : 1;

type FindOptions = {
    projection?: Doc;
    sort?: [string, 1 | -1][] | Record<string, 1 | -1>;
    skip?: number;
    limit?: number;
};

export class FakeCollection {
    docs: Doc[] = [];
    /** Every operation that reached the store, in order. */
    log: string[] = [];
    private minted = 0;

    constructor(readonly collectionName: string, readonly hooks: Hooks = {}) {}

    private async turn<T>(op: string, apply: () => T): Promise<T> {
        const turn = { collection: this.collectionName, op };
        await this.hooks.before?.(turn);
        this.log.push(op);
        const result = apply();
        await this.hooks.after?.(turn);
        return result;
    }

    private change(doc: Doc, update: Doc, inserted: boolean): boolean {
        const before = JSON.stringify(doc);
        // Like the store: a dotted key names a field inside a nested document.
        const parent = (key: string): [Doc, string] => {
            const parts = key.split('.');
            let at = doc;
            for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as Doc;
            return [at, parts.at(-1)!];
        };
        const set = (key: string, value: unknown) => {
            const [at, name] = parent(key);
            at[name] = clone(value);
        };
        for (const [key, value] of Object.entries(update.$set ?? {})) set(key, value);
        if (inserted) { for (const [key, value] of Object.entries(update.$setOnInsert ?? {})) set(key, value); }
        for (const key of Object.keys(update.$unset ?? {})) {
            const [at, name] = parent(key);
            delete at[name];
        }
        for (const [key, value] of Object.entries(update.$max ?? {})) {
            const current = valueAt(doc, key);
            if (current === undefined || current === null || order(value, current) > 0) set(key, value);
        }
        for (const [key, by] of Object.entries(update.$inc ?? {})) doc[key] = (doc[key] ?? 0) + (by as number);
        for (const [key, value] of Object.entries(update.$push ?? {})) {
            const values = plain(value) && '$each' in value ? value.$each as unknown[] : [value];
            doc[key] = [...(doc[key] ?? []), ...clone(values)];
        }
        for (const [key, value] of Object.entries(update.$addToSet ?? {})) {
            const held = (doc[key] ?? []) as unknown[];
            if (!held.some((item) => same(item, value))) doc[key] = [...held, clone(value)];
        }
        for (const [key, cond] of Object.entries(update.$pull ?? {})) {
            if (doc[key] === undefined) continue;
            doc[key] = (doc[key] as unknown[]).filter((item) =>
                plain(item) ? !matches(item, cond as Doc) : !matches({ item }, { item: cond })
            );
        }
        return JSON.stringify(doc) !== before;
    }

    private update(filter: Doc, update: Doc, upsert: boolean) {
        const doc = this.docs.find((d) => matches(d, filter));
        if (doc !== undefined) {
            return { matchedCount: 1, modifiedCount: this.change(doc, update, false) ? 1 : 0, upsertedCount: 0 };
        }
        if (!upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        const fresh = Object.fromEntries(Object.entries(filter).filter(([k, v]) => !k.startsWith('$') && !plain(v)));
        this.change(fresh, update, true);
        // Like the store: an upsert that misses its filter cannot insert an _id that already exists.
        if (fresh._id !== undefined && this.docs.some((d) => same(d._id, fresh._id))) {
            throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        }
        // Like the store: an inserted row always gets an _id.
        this.docs.push(fresh._id === undefined ? { _id: `id-${++this.minted}`, ...fresh } : fresh);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }

    private found(filter: Doc, options: FindOptions = {}): Doc[] {
        let found = this.docs.filter((d) => matches(d, filter));
        if (options.sort !== undefined) {
            const keys = Array.isArray(options.sort) ? options.sort : Object.entries(options.sort);
            found = [...found].sort((a, b) => {
                for (const [path, dir] of keys) {
                    const c = order(valueAt(a, path), valueAt(b, path));
                    if (c !== 0) return c * dir;
                }
                return 0;
            });
        }
        const from = options.skip ?? 0;
        return found.slice(from, options.limit === undefined ? undefined : from + options.limit)
            .map((d) => project(clone(d), options.projection));
    }

    find(filter: Doc, options?: FindOptions) {
        const toArray = () => this.turn('find', () => this.found(filter, options));
        return {
            toArray,
            async *[Symbol.asyncIterator]() {
                yield* await toArray();
            },
        };
    }

    findOne(filter: Doc, options?: FindOptions): Promise<Doc | null> {
        return this.turn('findOne', () => this.found(filter, { ...options, limit: 1 })[0] ?? null);
    }

    insertOne(doc: Doc): Promise<unknown> {
        return this.turn('insertOne', () => {
            if (doc._id !== undefined && this.docs.some((d) => same(d._id, doc._id))) {
                throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
            }
            this.docs.push(clone(doc));
        });
    }

    replaceOne(filter: Doc, doc: Doc, options?: { upsert?: boolean }): Promise<unknown> {
        return this.turn('replaceOne', () => {
            // Like the store: the row keeps its _id, a first row gets one.
            const at = this.docs.findIndex((d) => matches(d, filter));
            if (at >= 0) this.docs[at] = { _id: this.docs[at]._id, ...clone(doc) };
            else if (options?.upsert) this.docs.push({ _id: `id-${++this.minted}`, ...clone(doc) });
            return { matchedCount: at >= 0 ? 1 : 0 };
        });
    }

    readonly indexes: Doc[] = [];
    createIndexes(indexes: Doc[]): Promise<string[]> {
        // Like the store: an index of an identical definition is kept, a new one is added.
        for (const index of indexes) {
            if (!this.indexes.some((i) => JSON.stringify(i) === JSON.stringify(index))) this.indexes.push(index);
        }
        return Promise.resolve(indexes.map((i) => String(i.name ?? Object.keys(i.key ?? {}).join('_'))));
    }

    updateOne(filter: Doc, update: Doc, options?: { upsert?: boolean }) {
        return this.turn('updateOne', () => this.update(filter, update, options?.upsert === true));
    }

    deleteOne(filter: Doc) {
        return this.turn('deleteOne', () => {
            const at = this.docs.findIndex((d) => matches(d, filter));
            if (at >= 0) this.docs.splice(at, 1);
            return { deletedCount: at >= 0 ? 1 : 0 };
        });
    }

    bulkWrite(operations: Doc[], _options?: { ordered?: boolean }) {
        return this.turn('bulkWrite', () => {
            const results = operations.map((o) =>
                this.update(o.updateOne.filter, o.updateOne.update, o.updateOne.upsert === true)
            );
            return { upsertedCount: results.reduce((n, r) => n + r.upsertedCount, 0) };
        });
    }

    distinct(key: string): Promise<unknown[]> {
        return this.turn(
            'distinct',
            () => [...new Set(this.docs.flatMap((d) => [valueAt(d, key)].flat()).filter((v) => v !== undefined))],
        );
    }

    countDocuments(filter: Doc): Promise<number> {
        return this.turn('countDocuments', () => this.docs.filter((d) => matches(d, filter)).length);
    }

    estimatedDocumentCount(): Promise<number> {
        return this.turn('estimatedDocumentCount', () => this.docs.length);
    }

    aggregate(pipeline: Doc[]) {
        return { toArray: () => this.turn('aggregate', () => runStages(this.docs.map(clone), pipeline)) };
    }
}

/** The pipeline stages the runtime sends, applied as the store applies them. */
const runStages = (rows: Doc[], pipeline: Doc[]): Doc[] => {
    for (const stage of pipeline) {
        const [op, arg] = Object.entries(stage)[0] as [string, Doc];
        if (op === '$match') rows = rows.filter((d) => matches(d, arg));
        else if (op === '$project' && Object.values(arg).every((e) => e === 0 || e === 1)) {
            rows = rows.map((d) => project(d, arg));
        } else if (op === '$project') {
            rows = rows.map((d) =>
                Object.fromEntries(
                    Object.entries(arg).filter(([, e]) => e !== 0).map(([k, e]) => [k, evaluate(d, e)]),
                )
            );
        } else if (op === '$addFields') {
            rows = rows.map((d) => ({
                ...d,
                ...Object.fromEntries(Object.entries(arg).map(([k, e]) => [k, evaluate(d, e)])),
            }));
        } else if (op === '$sort') {
            const keys = Object.entries(arg) as [string, number][];
            rows = [...rows].sort((a, b) => {
                for (const [path, dir] of keys) {
                    const c = order(valueAt(a, path), valueAt(b, path));
                    if (c !== 0) return c * dir;
                }
                return 0;
            });
        } else if (op === '$skip') rows = rows.slice(arg as unknown as number);
        else if (op === '$limit') rows = rows.slice(0, arg as unknown as number);
        else if (op === '$count') rows = rows.length === 0 ? [] : [{ [arg as unknown as string]: rows.length }];
        else if (op === '$facet') {
            const from = rows;
            rows = [Object.fromEntries(Object.entries(arg).map(([k, sub]) => [k, runStages(from, sub as Doc[])]))];
        } else if (op === '$unwind') {
            const path = String(arg.path ?? arg).slice(1);
            rows = rows.flatMap((d) => {
                const { [path]: list, ...rest } = d;
                if ((list as unknown[]).length === 0 && arg.preserveNullAndEmptyArrays === true) return [rest];
                return (list as unknown[]).map((v) => ({ ...d, [path]: v }));
            });
        } else if (op === '$group') {
            const groups = new Map<unknown, number>();
            for (const d of rows) {
                const id = evaluate(d, arg._id);
                groups.set(id, (groups.get(id) ?? 0) + 1);
            }
            rows = [...groups].map(([_id, count]) => ({ _id, count }));
        } else throw new Error('fake collection: no ' + op);
    }
    return rows;
};

/** The collections of one database, made on first use, as `getCollection` hands them out. */
export class FakeDatabase {
    readonly collections = new Map<string, FakeCollection>();

    constructor(readonly hooks: Hooks = {}) {}

    collection(name: string): FakeCollection {
        let found = this.collections.get(name);
        if (found === undefined) {
            found = new FakeCollection(name, this.hooks);
            this.collections.set(name, found);
        }
        return found;
    }
}
