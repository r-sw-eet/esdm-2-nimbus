// deno-lint-ignore-file no-explicit-any
// Copied into a generated app under test as `kit.ts`, so its imports are those of the app. It works on real stores.

// @ts-nocheck: the modules below exist in the generated app only
// First, so the modules of the app find the providers when they load.
import { measured as metered, spans as traced } from './telemetry.ts';
import { Event, getRouter, setupLogger } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { Buffer } from 'node:buffer';
import net from 'node:net';
import { Collection, MongoNetworkError } from 'mongodb';
import * as store from './src/eventstore/store.ts';
import { ensureIndexes, initMongoDB, upgradeReadModels } from './src/mongodb.ts';
import { rowsUpgraded } from './src/readiness.ts';
import { initQueryRouter } from './src/read/queryRouter.ts';
import { probeStores } from './src/shared/boot.ts';
import { subscriptionDocs } from './src/shared/cursor.ts';
import { statuses } from './src/shared/registry.ts';
import { run } from './src/shared/subscription.ts';
import { initCommandRouter } from './src/write/commandRouter.ts';

export const pg = Deno.env.get('POSTGRES_URL') !== undefined;
export const storeName = pg ? 'postgresql' : 'eventsourcingdb';

export type Log = { level: string; category?: string; message: string; error?: Error };
export const logs: Log[] = [];
setupLogger({
    logLevel: 'debug',
    formatter: (record: any) => {
        logs.push(record);
        return '';
    },
});
console.debug =
    console.log =
    console.info =
    console.warn =
    console.error =
        () => {};
export const logged = (level: string, ...texts: string[]): Log[] =>
    logs.filter((l) => l.level === level && texts.every((t) => (l.message + ' ' + String(l.error ?? '')).includes(t)));

export const spans = traced;
export const measured = metered;

export const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks until the answer is truthy; the last answer comes back when the time is up. */
export const until = async <T>(ask: () => T | Promise<T>, ms = 60_000): Promise<T> => {
    const end = performance.now() + ms;
    for (;;) {
        const answer = await ask();
        if (answer || performance.now() > end) return answer;
        await wait(10);
    }
};

/** Connects, makes schema and indexes, and sets up both routers, like `src/main.ts` without its HTTP server. */
export const boot = async (role: 'worker' | 'api' = 'worker'): Promise<void> => {
    store.connect();
    initMongoDB();
    await probeStores();
    await ensureIndexes();
    if (role === 'worker') {
        await upgradeReadModels();
        await rowsUpgraded();
    }
    initCommandRouter();
    initQueryRouter();
};

export const db = async () => await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
export const coll = async (name: string) => (await db()).collection<any>(name);

// ---- HTTP

const answerOf = async (response: Response) => {
    const text = await response.text();
    let body: any = text;
    try {
        body = JSON.parse(text);
    } catch {
        // not JSON
    }
    return { status: response.status, body, headers: response.headers };
};

let http: any = null;
const call = async (path: string, init: RequestInit = {}) => {
    http ??= (await import('./src/http.ts')).app;
    return await answerOf(await http.fetch(new Request('http://it' + path, init)));
};

/** The command routes take nothing before the worker has stored its start positions. */
export const started = async (): Promise<void> => {
    await (await import('./src/wiring.ts')).prepareSubscriptions();
};

export const get = (path: string, headers: Record<string, string> = {}) => call(path, { headers });
export const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });

// ---- events

export const append = async (
    type: string,
    subject: string,
    data: unknown = {},
    extra: Record<string, unknown> = {},
    preconditions: unknown[] = [],
): Promise<void> =>
    await store.append(
        [{ source: 'https://it', subject, type, correlationid: 'c', data, ...extra } as unknown as Event],
        preconditions as any,
    );

export type Stored = {
    id: string;
    type: string;
    subject: string;
    source: string;
    data: any;
    correlation: string;
    causation: string | null;
};

const storedOf = (event: any): Stored => {
    const e: any = store.storeEventToNimbusEvent(event);
    return {
        id: e.id,
        type: e.type,
        subject: e.subject,
        source: e.source,
        data: e.data,
        correlation: e.correlationid,
        causation: store.causedBy(event),
    };
};

/** Every stored event, oldest first. */
export const events = async (type?: string): Promise<Stored[]> => {
    const subjects = new Set((await store.recent(5000)).map((r: any) => `/${r.aggregate}/${r.aggregate_id}`));
    const all: Stored[] = [];
    for (const subject of subjects) for await (const e of store.load(subject)) all.push(storedOf(e));
    return all.sort((a, b) => Number(a.id) - Number(b.id)).filter((e) => type === undefined || e.type === type);
};

/** Events of type `test.row.a` on the subjects /row/1, /row/2 and /row/3 with the positions 1, 2 and 3. */
export const feed3 = async (): Promise<void> => {
    // EventSourcingDB counts from 0.
    if (!pg) await append('test.row.none', '/none/0');
    for (const n of [1, 2, 3]) await append('test.row.a', '/row/' + n);
};

// ---- subscriptions

export const ensure = async (id = 'rows_1', start: 'beginning' | 'end' = 'beginning') =>
    await (await import('./src/shared/cursor.ts')).ensure([{ id, start }], store.head);

const ROW_TYPES = ['test.row.a'];

export const subscribe = (over: Record<string, unknown> = {}): void => {
    void run({
        id: 'rows_1',
        start: 'beginning',
        subject: '/',
        types: ROW_TYPES,
        key: (e: any) => e.subject,
        handle: () => Promise.resolve(),
        ...over,
    } as any).catch((error: unknown) => logs.push({ level: 'ended', message: String(error) }));
};

const subscriptionDoc = async (id: string): Promise<any> => await (await subscriptionDocs()).findOne({ _id: id });

export const status = async (id = 'rows_1') => (await statuses([id]))[0];
export const cursor = async (id = 'rows_1') => (await subscriptionDoc(id))?.position ?? null;
export const subscriptionRecord = (id = 'rows_1') => subscriptionDoc(id);
export const untilState = (state: string, id = 'rows_1', ms?: number) =>
    until(async () => (await status(id)).state === state, ms);
export const untilCursor = (position: number, id = 'rows_1', ms?: number) =>
    until(async () => await cursor(id) === position, ms);

/** An event as the store hands it to a subscription, without a store. */
export const storeEvent = (type: string, subject: string, data: any, position: number): any => {
    const [, aggregate, aggregateId] = subject.split('/');
    const common = { id: String(position), type, subject, source: 'https://it' };
    return pg
        ? {
            ...common,
            aggregate,
            aggregateId,
            playhead: 1,
            event: type,
            correlationId: 'c',
            causationId: null,
            payload: data,
            recordedOn: new Date(),
        }
        : { ...common, time: new Date().toISOString(), data };
};

/** Starts a subscription of the app as its worker does. */
export const feed = async (id: string, extra: Record<string, unknown> = {}): Promise<void> => {
    const { subscriptions } = await import('./src/wiring.ts');
    subscribe({ ...subscriptions.find((s: any) => s.id === id), ...extra });
};

/** Waits until the subscription has handled the last event that is stored for it now. */
export const settled = async (id: string, ms?: number): Promise<boolean> => {
    const { subscriptions } = await import('./src/wiring.ts');
    const types = subscriptions.find((s: any) => s.id === id)?.types ?? ROW_TYPES;
    const last = Number((await events()).findLast((e) => types.includes(e.type))?.id ?? 0);
    return await until(async () => (await cursor(id) ?? -1) >= last, ms);
};

// ---- faults

/** The pauses the failure rule asked for; while it records, each of them is over at once. */
export const recordPauses = (): number[] => {
    const pauses: number[] = [];
    const real = globalThis.setTimeout;
    (globalThis as any).setTimeout = (task: any, ms?: number, ...rest: any[]) => {
        const caller = (new Error().stack ?? '').split('\n').slice(2, 5).join('\n');
        const ours = /shared\/failure\.ts/.test(caller) && (ms ?? 0) >= 500;
        if (ours) pauses.push(ms!);
        return real(task, ours ? 5 : ms, ...rest);
    };
    return pauses;
};

const realNow = Date.now;
let skew = 0;

/** Moves the clock the pauses of the engine are measured with; timers and due times keep the real one. */
export const advance = (ms: number): void => {
    skew += ms;
    Date.now = () => realNow() + skew;
};

type Op = 'updateOne' | 'findOne' | 'insertOne' | 'deleteOne' | 'bulkWrite' | 'find' | 'replaceOne' | 'countDocuments';
export type MongoCall = { op: Op; collection: string; args: any[] };

/** Sees every call of the read store before it runs: it may throw instead, or act first. */
export const onMongo = (see: (call: MongoCall) => unknown): () => void => {
    const proto = Collection.prototype as any;
    const ops: Op[] = ['updateOne', 'findOne', 'insertOne', 'deleteOne', 'bulkWrite', 'replaceOne', 'countDocuments'];
    const real = Object.fromEntries(ops.map((op) => [op, proto[op]]));
    for (const op of ops) {
        proto[op] = async function (...args: any[]) {
            await see({ op, collection: this.collectionName, args });
            return await real[op].apply(this, args);
        };
    }
    return () => Object.assign(proto, real);
};

export type Read = { op: string; collection: string; args: any[]; docs: any[] };

/** Records every read of the read store with the documents it gave; `see` runs before each and may throw or act. */
export const onReads = (see: (read: Read) => unknown = () => {}): Read[] => {
    const reads: Read[] = [];
    const proto = Collection.prototype as any;
    const before = async (op: string, collection: string, args: any[]): Promise<Read> => {
        const read = { op, collection, args, docs: [] as any[] };
        await see(read);
        reads.push(read);
        return read;
    };
    for (const op of ['find', 'aggregate']) {
        const real = proto[op];
        proto[op] = function (...args: any[]) {
            const cursor = real.apply(this, args);
            const { collectionName } = this;
            const toArray = cursor.toArray.bind(cursor);
            const iterate = cursor[Symbol.asyncIterator].bind(cursor);
            cursor.toArray = async () => {
                // The driver builds the list with the iterator: this read is counted once.
                cursor[Symbol.asyncIterator] = iterate;
                const read = await before(op, collectionName, args);
                return read.docs = await toArray();
            };
            cursor[Symbol.asyncIterator] = async function* () {
                const read = await before(op, collectionName, args);
                for await (const doc of iterate()) {
                    read.docs.push(doc);
                    yield doc;
                }
            };
            return cursor;
        };
    }
    for (const op of ['findOne', 'distinct', 'countDocuments']) {
        const real = proto[op];
        proto[op] = async function (...args: any[]) {
            const read = await before(op, this.collectionName, args);
            const answer = await real.apply(this, args);
            read.docs = op === 'findOne' && answer !== null ? [answer] : [];
            return answer;
        };
    }
    return reads;
};

export const lostReadStore = (): Error => new MongoNetworkError('connection 1 to 127.0.0.1:27017 closed');

/** An event store that is out of reach, as its own module reports it. */
export const lostEventStore = (): Error =>
    pg
        ? Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
        : new (store as any).StoreFailure('unreachable', 'EventSourcingDB is out of reach');

/** Runs `before` ahead of every command the router gets; it may throw in place of the command. */
export const onCommand = (before: (command: any) => unknown): any[] => {
    const router: any = getRouter('commandRouter');
    const real = router.route.bind(router);
    const sent: any[] = [];
    router.route = async (command: any) => {
        sent.push(command);
        await before(command);
        return await real(command);
    };
    return sent;
};

/** Takes every command in place of the write side. */
export const recordCommands = (answer: (command: any) => unknown = () => ({})): any[] => {
    const router: any = getRouter('commandRouter');
    const sent: any[] = [];
    router.route = async (command: any) => {
        sent.push(command);
        return await answer(command);
    };
    return sent;
};

/** Runs before every append and every load of a subject; needs the files of `STORE_CALLS`. */
export const onStore = (
    see: { append?: (events: any[], preconditions: any[]) => unknown; load?: (subject: string) => unknown },
) => {
    (globalThis as any).storeCalls = see;
};

// ---- the maintenance command, in a process of its own on the same stores

export const ops = async (...args: string[]) => {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', 'src/ops.ts', ...args],
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const text = new TextDecoder().decode(out.stdout).trim();
    return {
        code: out.code,
        answer: text === '' ? null : JSON.parse(text),
        stderr: new TextDecoder().decode(out.stderr),
    };
};

// ---- the process manager loan-watch of the library

export const HALT = {
    error: 'x',
    command: null,
    event: { id: '1', type: 'library.loan.loan-renewed' },
    attempts: 3,
    since: '2026-01-01T00:00:00.000Z',
};
export const CHARGE = {
    id: 'loan-watch:l1:1:0',
    command: 'charge-fine',
    type: 'library.fine.charge-fine',
    data: { id: 'f1', loanId: 'l1', readerId: 'r1', amount: 200 },
};
export const DUE = { armingId: 'a1', due: '2020-01-01T00:00:00.000Z' };
export const base = (over: Record<string, unknown> = {}): any => ({
    _id: 'l1',
    state: { id: 'l1' },
    position: 1,
    retired: false,
    retiredAt: null,
    timers: {},
    nextDue: null,
    outbox: [],
    halted: null,
    ...over,
});
const feedEvent = (type: string, n: number, data: Record<string, unknown>): any => ({
    id: String(n),
    position: n,
    type: 'library.loan.' + type,
    time: '2026-01-01T00:00:00.000Z',
    data: { id: 'l1', ...data },
});
const LATER = { remindAt: '2099-01-01T00:00:00.000Z', dueAt: '2099-02-01T00:00:00.000Z' };
export const RENEWED = (n: number, data = {}) => feedEvent('loan-renewed', n, { ...LATER, ...data });
export const OVERDUE = (n: number) => feedEvent('loan-overdue', n, {});
export const HELD = (n: number) => feedEvent('hold-placed', n, { heldFor: 'r2' });
export const OPENED = (n: number) => feedEvent('loan-opened', n, { copyId: 'c1', readerId: 'r1', ...LATER });

export const loanWatch = async () => {
    initMongoDB();
    initCommandRouter();
    const { loanWatchProcessManager: def } = await import('./src/process/loanWatch.process.ts');
    const engine = await import('./src/process/engine.ts');
    const rows = await coll('pm_loan_watch');
    return {
        def,
        engine,
        core: await import('./src/process/core.ts'),
        rows,
        inbox: await coll('pm_loan_watch_inbox'),
        put: async (doc: any) => void await rows.replaceOne({ _id: doc._id }, structuredClone(doc), { upsert: true }),
        doc: (id = 'l1'): Promise<any> => rows.findOne({ _id: id }),
        handle: engine.handleFeedEvent(def, 'https://it'),
        /** Without a feed of its own the engine has applied everything there is. */
        tick: (feed: any = { newest: () => Promise.resolve(null), reached: () => null, running: () => true }) =>
            engine.tick(def, 'https://it', feed),
        /** The step of an event or a timer, for a test that runs another one or makes it fail. */
        reaction: (name: string): any =>
            def.reactions.find((r: any) => r.event === 'library.loan.' + name || r.timer === name),
        dispatch: (id = 'l1') => engine.dispatch(def, 'https://it', id),
        /** Waits for the steps and sends that a tick or an event began; it also stops an engine that was started. */
        idle: engine.stopProcessManagers,
    };
};

// ---- a server in place of EventSourcingDB

export type Asked = { method: string; path: string; body: any; headers: Headers };
export type Wire = {
    /** A whole answer; a `body` that is no text is sent as JSON. */
    send: (status: number, body: unknown, headers?: Record<string, string>) => Promise<void>;
    /** The head of a streamed answer, then lines until the connection ends. */
    open: () => Promise<void>;
    line: (value: unknown) => Promise<void>;
    /** The regular end of a streamed answer. */
    last: () => Promise<void>;
    reset: () => void;
    close: () => void;
    /** Leaves the connection open without another byte. */
    hold: () => Promise<never>;
};

/** Takes one request per connection and gives each to `answer`; it records what was asked. */
export const standIn = async (answer: (asked: Asked, wire: Wire) => unknown) => {
    const asked: Asked[] = [];
    const server = net.createServer((socket: any) => {
        let text = Buffer.alloc(0);
        let taken = false;
        socket.on('error', () => {});
        const write = (part: string) => new Promise<void>((resolve) => socket.write(part, () => resolve()));
        const wire: Wire = {
            send: async (status, body, headers = {}) => {
                const payload = typeof body === 'string' ? body : JSON.stringify(body);
                const head = { 'content-length': String(Buffer.byteLength(payload)), connection: 'close', ...headers };
                await write(
                    `HTTP/1.1 ${status} X\r\n${Object.entries(head).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n` +
                        payload,
                );
                socket.end();
            },
            open: () => write('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n'),
            line: (value) => {
                const part = JSON.stringify(value) + '\n';
                return write(Buffer.byteLength(part).toString(16) + '\r\n' + part + '\r\n');
            },
            last: () => write('0\r\n\r\n'),
            reset: () => socket.resetAndDestroy(),
            close: () => socket.end(),
            hold: () => new Promise<never>(() => {}),
        };
        socket.on('data', async (part: any) => {
            text = Buffer.concat([text, part]);
            const end = text.indexOf('\r\n\r\n');
            if (taken || end < 0) return;
            const [first, ...lines] = text.subarray(0, end).toString().split('\r\n');
            const headers = new Headers(lines.map((l: string) => l.split(/:\s*(.*)/s).slice(0, 2) as [string, string]));
            const body = text.subarray(end + 4);
            if (body.length < Number(headers.get('content-length') ?? 0)) return;
            taken = true;
            const [method, path] = first.split(' ');
            const one = { method, path, headers, body: body.length === 0 ? null : JSON.parse(body.toString()) };
            asked.push(one);
            await answer(one, wire);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, asked };
};

/** The answer of EventSourcingDB to a token it accepts. */
export const VERIFIED = {
    type: 'event',
    data: { specversion: '1.0', type: 'io.eventsourcingdb.api.token-verified', data: {} },
};

/** The body of a finite answer of EventSourcingDB: the items, then its `end`. */
export const finished = (...items: unknown[]): string =>
    [...items, { type: 'end', data: {} }].map((item) => JSON.stringify(item) + '\n').join('');

/** The body with which EventSourcingDB refuses a request in an answer 200. */
export const refusedWith = (code: string): string =>
    finished({ type: 'error', data: { code: 'https://docs.eventsourcingdb.io/errors/' + code, description: 'x' } });
