// Runs a test inside a generated app on real stores of its own, once per target.

import { askIn, type Edit, familyApp, type Json, modelApp, ops, type TargetName, writeFiles } from './family.ts';
import { dropDatabases, freshDatabase, freshEventSourcingDb, stores } from './stores.ts';
import { removeApp } from './removeApp.ts';

const KIT = await Deno.readTextFile(new URL('./kit.ts', import.meta.url));
const TELEMETRY = await Deno.readTextFile(new URL('./telemetry.ts', import.meta.url));
const PROXY = await Deno.readTextFile(new URL('./proxy.ts', import.meta.url));
const NAMES = [...KIT.matchAll(/^export const (\w+)/gm)].map((m) => m[1]);

export const BOTH: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'];

export type App = {
    target: TargetName;
    files: Map<string, string>;
    dir: string;
    env: Record<string, string>;
    /** Runs a body in a new process of the app; everything `tests/kit.ts` exports is in scope. */
    ask: (body: string, input?: Json, env?: Record<string, string>) => Promise<Json>;
    ops: (...args: string[]) => Promise<{ code: number; answer: Json }>;
    /** The app itself in a process of its own, as its container runs it. */
    start: (role: 'api' | 'worker' | 'all', more?: Record<string, string>) => Started;
};

export type Started = {
    exit: Promise<number>;
    output: () => string;
    stop: () => Promise<void>;
    /** What `docker stop` sends. */
    term: () => void;
    signal: (name: Deno.Signal) => void;
};

const start = (dir: string, env: Record<string, string>): Started => {
    const child = new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', 'src/main.ts'],
        cwd: dir,
        env: { LOG_LEVEL: 'info', OTEL_SDK_DISABLED: 'true', APP_CPUS: '1', ...env },
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    let text = '';
    const read = async (stream: ReadableStream<Uint8Array>) => {
        for await (const part of stream.pipeThrough(new TextDecoderStream() as never)) text += part;
    };
    const ended = Promise.all([read(child.stdout), read(child.stderr)]);
    const exit = child.status.then(async ({ code }) => {
        await ended;
        return code;
    });
    return {
        exit,
        output: () => text,
        term: () => child.kill('SIGTERM'),
        signal: (name) => child.kill(name),
        stop: async () => {
            try {
                child.kill('SIGKILL');
            } catch {
                // ended on its own
            }
            await exit;
        },
    };
};

/** A port nobody listens on. */
export const freePort = (): number => {
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const { port } = listener.addr as Deno.NetAddr;
    listener.close();
    return port;
};

export type Options = {
    example?: string;
    /** A model in YAML in place of an example. */
    model?: string;
    edits?: Edit[];
    targets?: TargetName[];
    env?: Record<string, string>;
    /** False for a test that reads and writes no event: it gets no event store of its own. */
    events?: boolean;
    files?: (files: Map<string, string>) => void;
};

/** Lets a test run code before each append and each load of the event store (`onStore` in the kit). */
export const STORE_CALLS = (files: Map<string, string>): void => {
    const path = 'src/eventstore/store.ts';
    const store = files.get(path)!;
    const renamed = store.replace('export const append =', 'const appendNow =')
        .replace(/export (async function\* |const )load\b/, '$1loadNow');
    if (!renamed.includes('appendNow =') || !renamed.includes('loadNow')) {
        throw new Error('the store has no load or append');
    }
    files.set(
        path,
        renamed + `
type Calls = { append?: (...args: unknown[]) => unknown; load?: (subject: string) => unknown };
const calls = (): Calls | undefined => (globalThis as { storeCalls?: Calls }).storeCalls;
export const append: typeof appendNow = async (...args) => {
    await calls()?.append?.(...args);
    return await appendNow(...args);
};
export async function* load(subject: string): ReturnType<typeof loadNow> {
    await calls()?.load?.(subject);
    yield* loadNow(subject);
}
`,
    );
};

/** App settings with a checked format: empty means their default, a filler value would stop the boot. */
const APP_SETTINGS = new Set([
    'UPLOAD_SCAN',
    'UPLOAD_SCAN_FAIL',
    'FILES_CORP',
    'FRAME_ANCESTORS',
    'CHALLENGE_COST',
    'USED_CHALLENGES_MAX',
    'RATE_LIMIT_STORE',
    'SECRETS_KEYS_OLD',
    'OPS_FILES_DIR',
]);

/** A valid 32 byte key, so an app that needs SECRETS_KEY boots; tests that check the key set their own. */
const TEST_SECRETS_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

/** The settings of the external systems of an app: no address outside this machine, and keys that open nothing. */
export const closedSystems = (files: Map<string, string>): Record<string, string> =>
    Object.fromEntries(
        [...files.get('compose.yaml')!.matchAll(/^ {6}(\w+): "\$\{\1:-\}"$/gm)]
            .filter(([, name]) => !APP_SETTINGS.has(name))
            .map(([, name]) => [
                name,
                name === 'SECRETS_KEY'
                    ? TEST_SECRETS_KEY
                    : name.endsWith('_BASE_URL')
                    ? 'http://127.0.0.1:9'
                    : 'it-' + name.toLowerCase(),
            ]),
    );

/** An app with an empty event store and an empty read store of its own. */
export const withApp = async (target: TargetName, options: Options, test: (app: App) => Promise<void>) => {
    const files = new Map(
        options.model === undefined
            ? await familyApp(options.example ?? 'library', target, options.edits ?? [])
            : await modelApp(options.model, target),
    );
    options.files?.(files);
    const esdb = target === 'nimbus-esdb' && options.events !== false ? await freshEventSourcingDb() : null;
    const dir = await writeFiles(files, { 'kit.ts': KIT, 'proxy.ts': PROXY, 'telemetry.ts': TELEMETRY });
    const own: Record<string, string> = {
        ...closedSystems(files),
        ...stores.mongo(),
        ...(target === 'nimbus-postgres' ? { POSTGRES_URL: await freshDatabase() } : esdb?.env ?? stores.esdb()),
    };
    const env: Record<string, string> = {
        ...own,
        OPS_HEARTBEAT: `${dir}/worker.alive`,
        ...options.env,
    };
    try {
        await test({
            target,
            files,
            dir,
            env,
            ask: (body, input = null, more = {}) =>
                askIn(dir, `import { ${NAMES.join(', ')} } from './kit.ts';\n${body}`, input, { ...env, ...more }),
            ops: (...args) => ops(files, args, env),
            start: (role, more = {}) => start(dir, { ...env, APP_ROLE: role, ...more }),
        });
    } finally {
        await removeApp(dir);
        await esdb?.remove();
        await dropDatabases(own);
    }
};

/** One test per target. */
export const live = (name: string, options: Options, test: (app: App) => Promise<void>): void => {
    for (const target of options.targets ?? BOTH) {
        Deno.test(`${target}: ${name}`, () => withApp(target, options, test));
    }
};
