// The store side of 0003 under test: an app of the data classes example on real stores, both targets. On the
// EventSourcingDB target the shared store holds the events and a PostgreSQL database of its own the personal tables.

import { askIn, type Json, modelApp, ops, type TargetName, writeFiles } from './family.ts';
import { dropDatabases, freshDatabase, stores } from './stores.ts';
import { removeApp } from './removeApp.ts';

const KIT = await Deno.readTextFile(new URL('./kit.ts', import.meta.url));
const TELEMETRY = await Deno.readTextFile(new URL('./telemetry.ts', import.meta.url));
const PROXY = await Deno.readTextFile(new URL('./proxy.ts', import.meta.url));
const NAMES = [...KIT.matchAll(/^export const (\w+)/gm)].map((m) => m[1]);

export const BOTH: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'];

/** The example of 0003: customers with a name and an e-mail (personal), a password (secret), custom fields. */
export const DATA_CLASSES = await Deno.readTextFile(
    new URL('../examples/v04-data-classes/model/crm.esdm.yaml', import.meta.url),
);

/** The example with one more secret, kept with `x-secret: encrypt`. */
export const WITH_ENCRYPT = DATA_CLASSES.replaceAll(
    '    password: { type: string, x-data-class: secret, x-secret: hash }\n',
    '    password: { type: string, x-data-class: secret, x-secret: hash }\n' +
        '    apiKey: { type: string, x-data-class: secret, x-secret: encrypt }\n',
);

/** A model without a 0003 mark: the app keeps the plain event store. */
export const PLAIN = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: plain
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: notes
scope: { domain: plain }
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: note
scope: { domain: plain, boundedContext: notes }
identifiedBy: { source: state, field: id }
state:
  type: object
  properties:
    id: { type: string }
    text: { type: string }
  required: [id, text]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: written
scope: { domain: plain, boundedContext: notes, aggregate: note }
data:
  type: object
  properties:
    id: { type: string }
    text: { type: string }
  required: [id, text]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: write-note
scope: { domain: plain, boundedContext: notes, aggregate: note }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
data:
  type: object
  properties:
    id: { type: string }
    text: { type: string }
  required: [id, text]
publishes: [written]
`;

export const REGISTERED = 'crm.customer.registered';
export const EMAIL_CHANGED = 'crm.customer.email-changed';
export const FORGOTTEN = 'crm.customer.forgotten';

export type StoresApp = {
    target: TargetName;
    files: Map<string, string>;
    dir: string;
    env: Record<string, string>;
    /** Runs a body in a new process of the app; `tests/kit.ts` and the helpers below are in scope. */
    ask: (body: string, input?: Json, env?: Record<string, string>) => Promise<Json>;
    ops: (...args: string[]) => Promise<{ code: number; answer: Json }>;
    /** The app in a process of its own: its exit code and output once it ended, or after `ms`. */
    run: (
        role: 'api' | 'worker',
        more: Record<string, string>,
        ms?: number,
    ) => Promise<{ code: number | null; output: string }>;
};

/** In the app beside kit.ts: SQL on the PostgreSQL of the personal tables, and a unique id per test run. */
const HELPERS = `// deno-lint-ignore-file
// @ts-nocheck: the modules exist in the generated app only
import postgres from 'npm:postgres@^3.4.9';

const url = Deno.env.get('PG_URL') ?? Deno.env.get('POSTGRES_URL');
export const personalDb = postgres(url!, { max: 2, onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
export const unique = (prefix: string) => prefix + '-' + crypto.randomUUID().slice(0, 8);
export const caller = { subject: 'u-1', tenant: 't-1' };
export const event = (type: string, id: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ source: 'https://it', subject: '/customer/' + id, type, correlationid: 'c-' + id, data, caller, ...extra });
`;

/** One app per target on stores of its own (the EventSourcingDB is shared: tests use unique ids). */
export const storesLive = (
    name: string,
    options: { model?: string; targets?: TargetName[]; env?: Record<string, string> },
    test: (app: StoresApp) => Promise<void>,
): void => {
    for (const target of options.targets ?? BOTH) {
        Deno.test(`${target}: ${name}`, async () => {
            const files = await modelApp(options.model ?? DATA_CLASSES, target);
            const dir = await writeFiles(files, {
                'kit.ts': KIT,
                'proxy.ts': PROXY,
                'telemetry.ts': TELEMETRY,
                'helpers.ts': HELPERS,
            });
            const own: Record<string, string> = {
                ...stores.mongo(),
                ...(target === 'nimbus-postgres'
                    ? { POSTGRES_URL: await freshDatabase() }
                    : { ...stores.esdb(), PG_URL: await freshDatabase() }),
            };
            const env = { ...own, OPS_HEARTBEAT: `${dir}/worker.alive`, ...options.env };
            try {
                await test({
                    target,
                    files,
                    dir,
                    env,
                    ask: (body, input = null, more = {}) =>
                        askIn(
                            dir,
                            `import { ${NAMES.join(', ')} } from './kit.ts';\n` +
                                `import { personalDb, unique, caller, event } from './helpers.ts';\n${body}`,
                            input,
                            { ...env, ...more },
                        ),
                    ops: (...args) => ops(files, args, env),
                    run: (role, more, ms = 60_000) => runApp(dir, { ...env, APP_ROLE: role, ...more }, ms),
                });
            } finally {
                await removeApp(dir);
                await dropDatabases(own);
                if (own.PG_URL !== undefined) await dropDatabases({ ...own, POSTGRES_URL: own.PG_URL });
            }
        });
    }
};

const runApp = async (dir: string, env: Record<string, string>, ms: number) => {
    const child = new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', 'src/main.ts'],
        cwd: dir,
        env: { LOG_LEVEL: 'info', OTEL_SDK_DISABLED: 'true', APP_CPUS: '1', HTTP_WORKERS: '0', ...env },
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
    const out = await child.output();
    clearTimeout(timer);
    const text = new TextDecoder();
    return { code: out.signal === null ? out.code : null, output: text.decode(out.stdout) + text.decode(out.stderr) };
};

/** The hash of version 2 as the official EventSourcingDB client computes it (client 2.3.x, `hashOfVersion2`). */
export const officialHashV2 = async (event: {
    specversion: string;
    id: string;
    predecessorhash: string;
    time: string;
    source: string;
    subject: string;
    type: string;
    datacontenttype: string;
    traceparent?: string | null;
    tracestate?: string | null;
    data: string;
}): Promise<string> => {
    const prefix = 'esdb:hash:v2:';
    const input = [
        prefix,
        event.specversion,
        event.id,
        event.predecessorhash,
        rfc3339Nano(event.time),
        event.source,
        event.subject,
        event.type,
        event.datacontenttype,
        event.traceparent ?? '-',
        event.tracestate ?? '-',
        event.data,
    ].join('\n');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)));
    return prefix + [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/** Go's `time.RFC3339Nano` of a UTC time: the fraction without its trailing zeros, none when it is zero. */
export const rfc3339Nano = (time: string): string => {
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(time);
    if (match === null) throw new Error('no RFC 3339 time: ' + time);
    const fraction = (match[2] ?? '').replace(/0+$/, '');
    return match[1] + (fraction === '' ? '' : '.' + fraction) + (match[3] === '+00:00' ? 'Z' : match[3]);
};

/** The official client's own fixtures (event_hash_test.go of client 2.3.6): the hash of version 2 of each. */
export const OFFICIAL_FIXTURES = [
    {
        source: 'https://library.eventsourcingdb.io',
        subject: '/books/42',
        type: 'io.eventsourcingdb.library.book-acquired',
        specversion: '1.0',
        id: '0',
        time: '2026-10-18T13:55:32.849857379Z',
        datacontenttype: 'application/json',
        predecessorhash: '0000000000000000000000000000000000000000000000000000000000000000',
        data:
            '{"author":"Arthur C. Clarke","isbn":"978-0756906788","note":"\\u003ca \\u0026 b\\u003e \\"quoted\\"","pages":296,"title":"2001 \u2013 A Space Odyssey"}',
        hash: 'esdb:hash:v2:7ef3618cc49755d22c23804cfaf5ebbd47da29fbfcfd2ac17c3c3cb30fc7c33a',
    },
    {
        source: 'https://library.eventsourcingdb.io',
        subject: '/books/42',
        type: 'io.eventsourcingdb.library.book-borrowed',
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        tracestate: 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE',
        specversion: '1.0',
        id: '1',
        time: '2026-10-18T13:55:32.849857379Z',
        datacontenttype: 'application/json',
        predecessorhash: 'esdb:hash:v2:7ef3618cc49755d22c23804cfaf5ebbd47da29fbfcfd2ac17c3c3cb30fc7c33a',
        data: '{"borrowedBy":"/readers/23"}',
        hash: 'esdb:hash:v2:db3605968caafd0bef77fec0625d1e5a969c4588cee6d98d236821ec7f78e2f0',
    },
];
