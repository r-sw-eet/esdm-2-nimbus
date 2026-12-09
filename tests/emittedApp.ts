// Runs emitted modules of a generated app for real: the whole app is written to a temp dir, every package
// it imports is replaced by a stub, MongoDB by the in-memory stand-in, and a driver script prints one JSON line.

import { removeApp } from './removeApp.ts';

const STUBS = `import { FakeDatabase } from './fakeMongo.ts';

const noop = () => {};
// Stands in for whatever a package exports that no driver looks at: callable, constructible, chainable.
// deno-lint-ignore no-explicit-any
const universal: any = new Proxy(function () {}, {
    get: (_target, key) => (typeof key === 'symbol' || key === 'then' ? undefined : universal),
    apply: () => universal,
    construct: () => universal,
});
export default universal;

export const db = new FakeDatabase();
// Critical lines are recorded so a driver can assert what an operator would see in the container log.
const criticals: { category: string; message: string }[] = [];
export const getLogger = () => ({
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    critical: (line: { category: string; message: string }) => void criticals.push(line),
});
export const criticalLog = criticals;
export const getEnv = () => new Proxy({}, { get: () => 'http://stub' });
export const getMongoConnectionManager = () => ({
    getCollection: (_db: string, name: string) => Promise.resolve(db.collection(name)),
    getDatabase: () => Promise.resolve({ collection: (name: string) => db.collection(name) }),
});
export class MongoDBRepository {
    // deno-lint-ignore no-explicit-any
    constructor(readonly _getCollection: () => Promise<any>) {}
    // deno-lint-ignore no-explicit-any
    async updateOne({ filter, update }: any) {
        return (await this._getCollection()).updateOne(filter, update);
    }
}
export class ObjectId {
    readonly text: string;
    constructor(text?: string) {
        this.text = text ?? crypto.randomUUID().replaceAll('-', '').slice(0, 24);
    }
    toString() {
        return this.text;
    }
}
// The package's shape: (name, message, details, statusCode); a lone argument is the message.
export class Exception extends Error {
    statusCode?: number;
    details?: Record<string, unknown>;
    constructor(name?: string, message?: string, details?: Record<string, unknown>, statusCode?: number) {
        super(message ?? name);
        if (message !== undefined && name !== undefined) this.name = name;
        this.details = details;
        this.statusCode = statusCode;
    }
}
export class InvalidInputException extends Exception {
    constructor(message: string, details?: Record<string, unknown>) {
        super('INVALID_INPUT', message, details, 400);
    }
}
export const z = universal;
// deno-lint-ignore no-explicit-any
export const createCommand = (command: any) => command;
// deno-lint-ignore no-explicit-any
export const createEvent = (event: any) => ({ id: crypto.randomUUID(), time: new Date().toISOString(), ...event });
export const ulid = () => crypto.randomUUID().replaceAll('-', '');
// A span runs its body; nothing is recorded.
// deno-lint-ignore no-explicit-any
export const trace = { getTracer: () => ({ startActiveSpan: (...args: any[]) => args.at(-1)(universal) }) };

// As the package does: a stored event carries its payload beside the Nimbus metadata, a bare one is taken as is.
// deno-lint-ignore no-explicit-any
export const eventSourcingDBEventToNimbusEvent = (event: any) =>
    event?.data?.nimbusMeta === undefined
        ? event
        : { ...event, correlationid: event.data.nimbusMeta.correlationid, data: event.data.payload };
// deno-lint-ignore no-explicit-any
export const nimbusEventToEventSourcingDBEventCandidate = (event: any) => ({
    source: event.source,
    subject: event.subject,
    type: event.type,
    data: { payload: event.data, nimbusMeta: { correlationid: event.correlationid } },
});
export const isSubjectPristine = (subject: string) => ({ type: 'isSubjectPristine', payload: { subject } });
export const isSubjectPopulated = (subject: string) => ({ type: 'isSubjectPopulated', payload: { subject } });
export const isSubjectOnEventId = (subject: string, eventId: string) => ({
    type: 'isSubjectOnEventId',
    payload: { subject, eventId },
});

// An in-memory stand-in for EventSourcingDB: one log, read by subject, written under the subject preconditions.
export const esdb = {
    // deno-lint-ignore no-explicit-any
    events: [] as any[],
    // deno-lint-ignore no-explicit-any
    writeEvents(candidates: any[], preconditions: any[] = []): Promise<void> {
        for (const p of preconditions) {
            const newest = this.events.filter((e) => e.subject === p.payload.subject).at(-1);
            const holds = p.type === 'isSubjectOnEventId'
                ? newest?.id === p.payload.eventId
                : p.type === 'isSubjectPristine'
                ? newest === undefined
                : newest !== undefined;
            if (!holds) {
                return Promise.reject(
                    new Error('a precondition failed'),
                );
            }
        }
        for (const candidate of candidates) {
            this.events.push({ ...structuredClone(candidate), id: String(this.events.length), time: new Date() });
        }
        return Promise.resolve();
    },
    async *readEvents(subject: string) {
        for (const event of this.events.filter((e) => e.subject === subject)) yield event;
    },
};
// The same log behind the store's HTTP API, so the emitted store module itself reads and writes it.
export const serveEsdb = (): void => {
    const lines = (rows: unknown[]) =>
        [...rows, { type: 'end', data: {} }].map((row) => JSON.stringify(row) + '\\n').join('');
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
        const headers = { server: 'EventSourcingDB (stand-in)' };
        const body = await request.json();
        if (new URL(request.url).pathname === '/api/v2/data/read-events') {
            const rows = esdb.events.filter((e) => e.subject === body.subject).map((data) => ({ type: 'event', data }));
            return new Response(lines(rows), { headers });
        }
        try {
            await esdb.writeEvents(body.events, body.preconditions);
            return new Response(lines(body.events.map((data: unknown) => ({ type: 'event', data }))), { headers });
        } catch {
            const code = 'https://docs.eventsourcingdb.io/errors/precondition-violated';
            const data = { code, description: 'a precondition failed', details: { precondition: 0 } };
            return new Response(lines([{ type: 'error', data }]), { headers });
        }
    });
    Deno.env.set('ESDB_URL', 'http://127.0.0.1:' + server.addr.port);
    Deno.env.set('ESDB_API_TOKEN', 'stand-in');
};
export const getEventSourcingDBClient = () => esdb;
export const readEvents = (subject: string) => esdb.readEvents(subject);
// The package's own writeEvents: of an event's extensions it keeps the correlation id only.
// deno-lint-ignore no-explicit-any
export const writeEvents = (events: any[], preconditions?: any[]) =>
    esdb.writeEvents(events.map(nimbusEventToEventSourcingDBEventCandidate), preconditions);

// What a driver sees of the app's wiring: the commands it routes and the observers it registers.
// deno-lint-ignore no-explicit-any
export const wiring: { route: (command: any) => Promise<unknown>; observers: any[] } = {
    route: () => Promise.resolve(),
    observers: [],
};
// deno-lint-ignore no-explicit-any
export const getRouter = () => ({ route: (message: any) => wiring.route(message) });
// deno-lint-ignore no-explicit-any
export const setupEventSourcingDBClient = (config: any) => {
    wiring.observers = config.eventObservers;
    return Promise.resolve();
};
export class Client {
    async *readEvents() {}
}
`;

const DEFINED = [
    'db',
    'getLogger',
    'criticalLog',
    'getEnv',
    'getMongoConnectionManager',
    'MongoDBRepository',
    'ObjectId',
    'Exception',
    'InvalidInputException',
    'z',
    'createCommand',
    'createEvent',
    'ulid',
    'trace',
    'eventSourcingDBEventToNimbusEvent',
    'nimbusEventToEventSourcingDBEventCandidate',
    'isSubjectPristine',
    'isSubjectPopulated',
    'isSubjectOnEventId',
    'esdb',
    'serveEsdb',
    'getEventSourcingDBClient',
    'readEvents',
    'writeEvents',
    'wiring',
    'getRouter',
    'setupEventSourcingDBClient',
    'Client',
];

/** Every package the files import, and every name they take from one. */
const packageImports = (files: Iterable<string>): { packages: Set<string>; names: Set<string> } => {
    const packages = new Set<string>();
    const names = new Set<string>();
    for (const text of files) {
        for (const m of text.matchAll(/^import\s+(?:([^'"]*?)\s+from\s+)?'([^'.][^']*)';/gm)) {
            if (m[2].startsWith('node:')) continue;
            packages.add(m[2]);
            const braces = /\{([^}]*)\}/.exec(m[1] ?? '');
            for (const part of braces?.[1].split(',') ?? []) {
                const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
                if (name !== '') names.add(name);
            }
        }
    }
    return { packages, names };
};

/** Writes the app with `extra` files over it, the stubs and the driver; returns the directory. */
const writeEmitted = async (
    files: Map<string, string>,
    driver: string,
    extra: Record<string, string>,
): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-emitted-' });
    const sources = new Map([...files].filter(([path]) => path.startsWith('src/')));
    for (const [path, text] of Object.entries(extra)) sources.set('src/' + path, text);
    const { packages, names } = packageImports(sources.values());
    const auto = [...names].filter((name) => !DEFINED.includes(name)).sort();
    sources.set('src/stubs.ts', STUBS + auto.map((name) => `export const ${name} = universal;\n`).join(''));
    sources.set('src/fakeMongo.ts', await Deno.readTextFile(new URL('./fakeMongo.ts', import.meta.url)));
    sources.set('src/driver.ts', driver);
    for (const [path, text] of sources) {
        await Deno.mkdir(`${dir}/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true });
        await Deno.writeTextFile(`${dir}/${path}`, text);
    }
    await Deno.writeTextFile(
        `${dir}/deno.json`,
        JSON.stringify({ imports: Object.fromEntries([...packages].map((name) => [name, './src/stubs.ts'])) }),
    );
    return dir;
};

/** Runs the driver with arguments and environment; its exit code and output, whatever they are. */
export const runEmittedRaw = async (
    files: Map<string, string>,
    driver: string,
    extra: Record<string, string> = {},
    args: string[] = [],
    env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> => {
    const dir = await writeEmitted(files, driver, extra);
    try {
        const out = await new Deno.Command(Deno.execPath(), {
            args: [
                'run',
                '-A',
                '--no-check',
                '--no-lock',
                '--config',
                `${dir}/deno.json`,
                `${dir}/src/driver.ts`,
                ...args,
            ],
            env,
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        return {
            code: out.code,
            stdout: new TextDecoder().decode(out.stdout).trim(),
            stderr: new TextDecoder().decode(out.stderr),
        };
    } finally {
        await removeApp(dir);
    }
};

/**
 * Writes the app with `extra` files over it and runs `driver.ts` in it; the last line it prints is the answer.
 * Paths are relative to the app's `src/`, where the driver lives as well.
 */
export const runEmitted = async (
    files: Map<string, string>,
    driver: string,
    extra: Record<string, string> = {},
    // deno-lint-ignore no-explicit-any
): Promise<any> => {
    const out = await runEmittedRaw(files, driver, extra);
    if (out.code !== 0) throw new Error(out.stderr);
    return JSON.parse(out.stdout.split('\n').at(-1)!);
};
