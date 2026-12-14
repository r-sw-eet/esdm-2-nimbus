import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { bodyModule, decideModule, type DecideStore, reactionModule } from '../src/adapter/nimbus/decideEmitter.ts';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { indexedFields, planQuery, type QueryPlan } from '../src/model/queryPlan.ts';
import { removeApp } from './removeApp.ts';

// Level 2 load conformance (esdm-bench conform): the emitted write path under racing writers and odd
// input, and the read-model indexes. The emitted modules run here against small in-memory stores.

const library = async () =>
    createModel(await loadDirectory(new URL('../examples/library/model', import.meta.url).pathname));
const directory = async () =>
    createModel(await loadDirectory(new URL('../examples/directory/model', import.meta.url).pathname));

// ---- stubs the emitted modules import -------------------------------------------------------

const CORE = `export type Event = { subject: string; type: string; data?: unknown };
export class Exception extends Error {
    constructor(public name: string, message: string, public details?: Record<string, unknown>, public statusCode = 500) {
        super(message);
    }
}
export class InvalidInputException extends Exception {
    constructor(message?: string, details?: Record<string, unknown>) {
        super('INVALID_INPUT', message ?? 'Invalid input', details, 400);
    }
}
`;

// One in-memory log; a read and a write each yield, so 16 racing handlers interleave like HTTP requests.
const LOG = `export type Stored = { id: string; type: string; subject: string; playhead: number };
export const log: Stored[] = [];
export const reads: string[] = [];
const tick = () => new Promise((r) => setTimeout(r, Math.random() * 3));
export const head = (subject: string) => log.filter((e) => e.subject === subject).at(-1);
export const append = (events: { subject: string; type: string }[]) => {
    for (const e of events) log.push({ id: String(log.length), type: e.type, subject: e.subject, playhead: (head(e.subject)?.playhead ?? 0) + 1 });
};
// EventSourcingDB refuses a subject with characters outside its alphabet: HTTP 400, a 500 in the app.
export async function* readEvents(subject: string, _o: unknown) {
    if (!/^(\\/[A-Za-z0-9_-]+)+$/.test(subject)) {
        throw new Error("Failed to read events, got HTTP status code '400', expected '200'.");
    }
    reads.push(subject);
    await tick();
    for (const e of log.filter((x) => x.subject === subject)) yield e;
}
export { tick };
`;

// The M1 face decide.ts uses on EventSourcingDB: a failed precondition is a conflict.
const ESDB_STORE = `import { append as add, head, tick } from '../log.ts';
export { readEvents as load } from '../log.ts';
export type StoreEvent = { id: string; type: string; subject: string };
export type Precondition = { type: string; payload: { subject: string; eventId?: string } };
export class StoreFailure extends Error {
    constructor(readonly kind: string, message: string) {
        super(message);
    }
}
export const isSubjectOnEventId = (subject: string, eventId: string) => ({ type: 'isSubjectOnEventId', payload: { subject, eventId } });
export const isSubjectPopulated = (subject: string) => ({ type: 'isSubjectPopulated', payload: { subject } });
export const isSubjectPristine = (subject: string) => ({ type: 'isSubjectPristine', payload: { subject } });
export const causedBy = () => null;
export const append = async (events: { subject: string; type: string }[], preconditions: Precondition[] = []) => {
    await tick();
    for (const p of preconditions) {
        const newest = head(p.payload.subject);
        const holds = p.type === 'isSubjectOnEventId'
            ? newest?.id === p.payload.eventId
            : p.type === 'isSubjectPristine' ? newest === undefined : newest !== undefined;
        if (!holds) throw new StoreFailure('conflict', 'EventSourcingDB answered precondition-violated: x');
    }
    add(events);
};
`;

// A span runs its body; nothing is recorded.
const OTEL = `const inert = () => {};
export const trace = { getTracer: () => ({ startActiveSpan: (...args: unknown[]) => (args.at(-1) as (span: unknown) => unknown)({ setStatus: inert, recordException: inert, end: inert }) }) };
export const metrics = { getMeter: () => ({ createCounter: () => ({ add: inert }), createHistogram: () => ({ record: inert }) }) };
export const context = { active: () => ({}) };
export const propagation = { inject: inert };
export const SpanKind = { CLIENT: 2 };
export const SpanStatusCode = { ERROR: 2 };
`;

const PG_STORE = `import { Exception } from '@nimbus-cqrs/core';
import { append as add, head, tick } from '../log.ts';
export { readEvents as load } from '../log.ts';
export const causedBy = () => null;
export type StoreEvent = { playhead: number };
export type Precondition = { type: string; subject: string; playhead?: number };
export const isSubjectPopulated = (subject: string): Precondition => ({ type: 'isSubjectPopulated', subject });
export const isSubjectOnPlayhead = (subject: string, playhead: number): Precondition => ({ type: 'isSubjectOnPlayhead', subject, playhead });
export const isSubjectPristine = (subject: string): Precondition => ({ type: 'isSubjectPristine', subject });
export const append = async (events: { subject: string; type: string }[], preconditions: Precondition[] = []) => {
    await tick();
    for (const p of preconditions) {
        const now = head(p.subject)?.playhead ?? 0;
        if (p.type === 'isSubjectOnPlayhead' && now !== p.playhead) {
            throw new Exception('CONFLICT', 'moved', { errorCode: 'CONCURRENCY_CONFLICT' }, 409);
        }
        if (p.type === 'isSubjectPristine' && now > 0) {
            throw new Exception('CONFLICT', \`Subject \${p.subject} already has events\`, { errorCode: 'SUBJECT_NOT_PRISTINE' }, 409);
        }
        if (p.type === 'isSubjectPopulated' && now === 0) {
            throw new Exception('CONFLICT', 'none', { errorCode: 'SUBJECT_NOT_POPULATED' }, 409);
        }
    }
    add(events);
};
`;

// 16 check-outs of one available copy at once, each the generated handler shape: replay, decide, append.
const DRIVER = `import { Exception } from '@nimbus-cqrs/core';
import { log, reads } from './log.ts';
import { create, mutate, onVersion, subjectEvents, type Version, versionOf } from './write/decide.ts';

log.push({ id: '0', type: 'copy-added', subject: '/copy/c1', playhead: 1 });
const checkOut = (id: string) => mutate('check-out-copy', async () => {
    let status: string | undefined;
    let version: Version = null;
    for await (const e of subjectEvents('/copy', id)) {
        status = e.type === 'copy-checked-out' ? 'on-loan' : 'available';
        version = versionOf(e as never);
    }
    if (status !== 'available') {
        throw new Exception('CONFLICT', \`check-out-copy is not allowed while "\${status}"\`, { errorCode: 'ILLEGAL_TRANSITION' }, 409);
    }
    return { events: [{ subject: '/copy/' + id, type: 'copy-checked-out' }], preconditions: [onVersion('/copy/' + id, version)], result: {} };
});
const answers = await Promise.allSettled(Array.from({ length: 16 }, () => checkOut('c1')));
const malformed = await Promise.allSettled(['bad$.~:@ü', 'a/b/../c', '..', 'a.b', 'a~b'].map(checkOut));
const code = (a: PromiseSettledResult<unknown>) =>
    a.status === 'fulfilled' ? 'ok' : String((a.reason as Exception).details?.errorCode ?? a.reason);
// The same caller-assigned id created 8 times at once: what the HTTP layer would answer each.
const creates = await Promise.allSettled(Array.from({ length: 8 }, () =>
    create([{ subject: '/copy/n1', type: 'copy-added' }] as never)));
const answer = (a: PromiseSettledResult<unknown>) => {
    if (a.status === 'fulfilled') return 'ok';
    const e = a.reason as Exception;
    return e instanceof Exception ? \`\${e.statusCode} \${e.name} \${e.details?.errorCode} \${e.message}\` : '500';
};
console.log(JSON.stringify({
    accepted: answers.filter((a) => a.status === 'fulfilled').length,
    checkedOut: log.filter((e) => e.type === 'copy-checked-out').length,
    refusals: [...new Set(answers.filter((a) => a.status === 'rejected').map(code))].sort(),
    malformed: malformed.map(code),
    readsOfMalformed: reads.filter((s) => s !== '/copy/c1' && s !== '/copy/n1'),
    creates: [...new Set(creates.map(answer))].sort(),
    created: log.filter((e) => e.subject === '/copy/n1').length,
}));
`;

const run = async (store: DecideStore, decide: string): Promise<Record<string, unknown>> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-l2-' });
    try {
        const files: Record<string, string> = {
            'core.ts': CORE,
            'log.ts': LOG,
            'driver.ts': DRIVER,
            'write/decide.ts': decide,
            'shared/reaction.ts': reactionModule(),
            'shared/errors.ts': Deno.readTextFileSync(
                new URL('../src/adapter/nimbus/runtime/errors.ts', import.meta.url),
            ),
            'otel.ts': OTEL,
            'ulid.ts': 'export const ulid = () => crypto.randomUUID();\n',
            'deno.json': JSON.stringify({
                imports: {
                    '@nimbus-cqrs/core': './core.ts',
                    '@opentelemetry/api': './otel.ts',
                    '@std/ulid': './ulid.ts',
                },
            }),
            'eventstore/store.ts': store === 'eventsourcingdb' ? ESDB_STORE : PG_STORE,
            // The race checks write events without a schema of their own.
            'events.ts': 'export const checkWritten = (_events: unknown[]): void => {};\n',
        };
        for (const [path, text] of Object.entries(files)) {
            await Deno.mkdir(`${dir}/${path}`.split('/').slice(0, -1).join('/'), { recursive: true });
            await Deno.writeTextFile(`${dir}/${path}`, text);
        }
        const out = await new Deno.Command(Deno.execPath(), {
            args: ['run', '--no-check', '--no-lock', '--config', `${dir}/deno.json`, `${dir}/driver.ts`],
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        const text = new TextDecoder().decode(out.stdout);
        assert(out.success, new TextDecoder().decode(out.stderr));

        return JSON.parse(text.trim().split('\n').at(-1)!);
    } finally {
        await removeApp(dir);
    }
};

for (const store of ['eventsourcingdb', 'postgres'] as const) {
    // Catches the decide-then-append whose append only checks isSubjectPopulated: all 16 racing check-outs
    // of one copy then decide on "available" and land (the 11-12 accepted the bench saw).
    Deno.test(`${store}: racing check-outs of one copy: exactly one lands, the rest re-decide and are refused`, async () => {
        const answer = await run(store, decideModule(store));
        assertEquals(answer.accepted, 1);
        assertEquals(answer.checkedOut, 1);
        for (const code of answer.refusals as string[]) {
            assert(['ILLEGAL_TRANSITION', 'CONCURRENCY_CONFLICT'].includes(code), code);
        }
        assert((answer.refusals as string[]).includes('ILLEGAL_TRANSITION'), 'a lost race must re-decide');
    });

    Deno.test(`${store}: the race check itself fails on the old precondition (isSubjectPopulated only)`, async () => {
        const wrong = decideModule(store).replace(
            store === 'eventsourcingdb'
                ? 'isSubjectOnEventId(subject, version)'
                : 'isSubjectOnPlayhead(subject, version)',
            'isSubjectPopulated(subject)',
        );
        const answer = await run(store, wrong);
        assert(
            (answer.accepted as number) > 1,
            `the stand-in store must expose the lost update, got ${answer.accepted}`,
        );
    });

    // Catches the EventSourcingDB create that let the store's bare 409 through as a 500: racing creates of one
    // caller-assigned id give one 201 and the family 409 SUBJECT_NOT_PRISTINE, word for word as on PostgreSQL.
    Deno.test(`${store}: racing creates of one id: one lands, the rest answer 409 SUBJECT_NOT_PRISTINE`, async () => {
        const answer = await run(store, decideModule(store));
        assertEquals(answer.created, 1);
        assertEquals(answer.creates, ['409 CONFLICT SUBJECT_NOT_PRISTINE Subject /copy/n1 already has events', 'ok']);
    });

    Deno.test(`${store}: the create check fails a create that rethrows the store's conflict unexplained`, async () => {
        const wrong = decideModule(store).replace('(await explainLostRace(preconditions)) ?? error', 'error');
        const answer = await run(store, wrong);
        if (store === 'eventsourcingdb') {
            assert((answer.creates as string[]).includes('500'), JSON.stringify(answer.creates));
        } else {
            assertEquals(answer.creates, [
                '409 CONFLICT SUBJECT_NOT_PRISTINE Subject /copy/n1 already has events',
                'ok',
            ]);
        }
    });

    // Catches a malformed or slashed id reaching the store: EventSourcingDB answers 400 and the app 500.
    Deno.test(`${store}: a malformed, slashed or dot id reads as an unknown subject, never as a store read`, async () => {
        const answer = await run(store, decideModule(store));
        assertEquals(answer.malformed, Array(5).fill('ILLEGAL_TRANSITION'));
        assertEquals(answer.readsOfMalformed, []);
    });
}

// Catches handlers that still call readEvents/writeEvents themselves (no version kept, no re-decision).
Deno.test('every mutate handler of both targets replays through subjectEvents and appends on the read version', async () => {
    const model = await library();
    for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
        const files = adapter.generate(model, { appName: 'library' }).files();
        for (const [path, text] of files) {
            if (!/\/shell\/commands\/[a-zA-Z]+\.command\.ts$/.test(path) || !text.includes('applyEventTo')) continue;
            assertStringIncludes(text, 'subjectEvents(', path);
            assertStringIncludes(text, 'preconditions: [onVersion(events[0].subject, version)],', path);
            assertEquals(text.includes('readEvents('), false, path);
            assertEquals(text.includes('isSubjectPopulated'), false, path);
        }
        const checkOut = files.get('src/write/circulation/copy/shell/commands/checkOutCopy.command.ts')!;
        assertStringIncludes(checkOut, "return await mutate('check-out-copy', async () => {");
    }
});

// Catches the PG append function that ignores the expected playhead (it checked only pristine/populated).
Deno.test('nimbus-postgres: the append function refuses a moved playhead', async () => {
    const files = new NimbusPostgresAdapter().generate(await library(), { appName: 'library' }).files();
    assertStringIncludes(
        files.get('src/eventstore/db.ts')!,
        "IF p->>'type' = 'isSubjectOnPlayhead' AND head <> (p->>'playhead')::INTEGER THEN",
    );
    const store = files.get('src/eventstore/store.ts')!;
    assertStringIncludes(store, 'playhead: p.playhead ?? null');
    assertStringIncludes(files.get('src/write/boundaryStore.ts')!, 'if (!lostRace(refusal)) {');
});

// Catches a process manager or policy that drops a command which only lost a race (a 409 is otherwise final).
Deno.test('a lost race is retried by process managers and policies, not treated as a domain refusal', async () => {
    for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
        const files = adapter.generate(await library(), { appName: 'library' }).files();
        assertStringIncludes(files.get('src/process/engine.ts')!, "if (kind === 'refusal') {");
        assertStringIncludes(files.get('src/policies/blockOnFee.policy.ts')!, "if (classify(error) !== 'refusal') {");
        assertStringIncludes(
            files.get('src/shared/errors.ts')!,
            "['CONCURRENCY_CONFLICT', 'CONCURRENT_WRITE'].includes(String(error.details?.errorCode));",
        );
    }
});

// Catches c.req.json(): an empty or broken body threw a SyntaxError, which the error handler answers 500.
Deno.test('an empty or broken command body is a 400 INVALID_BODY, a JSON body passes through', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-body-' });
    try {
        await Deno.writeTextFile(`${dir}/core.ts`, CORE);
        await Deno.writeTextFile(`${dir}/hono.ts`, 'export type Context = unknown;\n');
        await Deno.writeTextFile(
            `${dir}/deno.json`,
            JSON.stringify({ imports: { '@nimbus-cqrs/core': './core.ts', 'hono': './hono.ts' } }),
        );
        await Deno.mkdir(`${dir}/write`);
        await Deno.mkdir(`${dir}/shared`);
        await Deno.writeTextFile(`${dir}/write/body.ts`, bodyModule());
        await Deno.copyFile('src/adapter/nimbus/runtime/errors.ts', `${dir}/shared/errors.ts`);
        await Deno.writeTextFile(
            `${dir}/driver.ts`,
            `import { commandBody } from './write/body.ts';
const answer = async (text: string) => {
    try {
        return JSON.stringify(await commandBody({ req: { raw: new Request('http://it', { method: 'POST', body: text }) } } as never));
    } catch (e) {
        return (e as { statusCode: number; details: { errorCode: string } }).statusCode + ' ' + (e as { details: { errorCode: string } }).details.errorCode;
    }
};
console.log(JSON.stringify([await answer(''), await answer('{'), await answer('{"id":"x"}'), await answer('null')]));
`,
        );
        const out = await new Deno.Command(Deno.execPath(), {
            args: ['run', '--no-check', '--no-lock', '--config', `${dir}/deno.json`, `${dir}/driver.ts`],
            stdout: 'piped',
            stderr: 'piped',
        }).output();
        assert(out.success, new TextDecoder().decode(out.stderr));
        assertEquals(JSON.parse(new TextDecoder().decode(out.stdout)), [
            '400 INVALID_BODY',
            '400 INVALID_BODY',
            '{"id":"x"}',
            'null',
        ]);
    } finally {
        await removeApp(dir);
    }
    const http = new NimbusEventSourcingDbAdapter().generate(await library(), { appName: 'library' }).files()
        .get('src/write/circulation/copy/shell/http.ts')!;
    assertEquals(http.includes('c.req.json()'), false);
    assertStringIncludes(http, 'const body = await commandBody(c);');
});

// Catches read models left with the primary-key index only: every constraint and lookup then scans the collection.
Deno.test('read-model indexes follow from query constraints and lookups', async () => {
    const plansOf = (model: Awaited<ReturnType<typeof library>>) => {
        const out = new Map<string, { plans: QueryPlan[]; searchIndex: boolean }>();
        for (const context of model.boundedContexts) {
            for (const readModel of context.readModels) {
                const plans = context.queries.filter((q) => q.readModel === readModel.name)
                    .map((q) => planQuery(q, readModel, 'id').plan)
                    .filter((p): p is QueryPlan => p !== null);
                out.set(readModel.name, { plans, searchIndex: readModel.paradigm === 'search-index' });
            }
        }
        return out;
    };
    const expected: Record<string, string[]> = {
        catalog: ['status'],
        fines: ['readerId', 'status'],
        loans: ['readerId', 'copyId', 'status'],
        readers: ['status', 'cardNumber'],
        titles: ['genre', 'authors', 'isbn'],
    };
    const lib = plansOf(await library());
    for (const [readModel, fields] of Object.entries(expected)) {
        const { plans, searchIndex } = lib.get(readModel)!;
        const got = indexedFields(plans, searchIndex);
        for (const field of fields) assert(got.includes(field), `${readModel}: ${field} missing in ${got}`);
    }
    const dir = plansOf(await directory()).get('companies')!;
    const got = indexedFields(dir.plans, dir.searchIndex);
    for (const field of ['district', 'branchCodes', 'slug']) {
        assert(got.includes(field), `companies: ${field} in ${got}`);
    }

    for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
        const files = adapter.generate(await directory(), { appName: 'directory' }).files();
        const collection = [...files].find(([path]) => path.endsWith('/companies.collection.ts'))![1];
        for (const field of ['district', 'branchCodes', 'slug']) {
            assertStringIncludes(collection, `{ key: { ${field}: 1 } },`);
        }
        assertEquals(collection.includes('{ key: { id: 1 } },'), false, 'the primary key keeps its unique index only');
    }
});

// Catches a constraint evaluated in the app after a full read: the filter must reach the store read.
Deno.test('directory queries push the 0008 constraint filter into the store query', async () => {
    const files = new NimbusEventSourcingDbAdapter().generate(await directory(), { appName: 'directory' }).files();
    const find = [...files].find(([path]) => path.endsWith('/findCompanies.query.ts'))![1];
    assertStringIncludes(find, 'const filter = mongoFilter(CONSTRAINTS, p);');
    assertStringIncludes(find, 'await pageOf(collection, filter, order, size, (page - 1) * size, COLUMNS);');
    const bySlug = [...files].find(([path]) => path.endsWith('/getCompanyBySlug.query.ts'))![1];
    assertStringIncludes(bySlug, 'await pageOf(collection, filter, [[');
});

// Catches the boundary write that ran its checks in a transaction holding the global append lock across
// several round trips: under load every append of the app queued behind it, so process-manager timers and
// policies fell minutes behind (the lost await-blocked of the library benchmark on nimbus-postgres).
Deno.test('nimbus-postgres: a 0007 boundary write checks outside the append lock and appends in one statement', async () => {
    const files = new NimbusPostgresAdapter().generate(await library(), { appName: 'library' }).files();
    const store = files.get('src/write/boundaryStore.ts')!;
    assertEquals(store.includes('async (tx)'), false, 'no guard callback inside the append transaction');
    assertEquals(store.includes('pg_advisory'), false);
    assertStringIncludes(store, 'return [isInstanceUnchangedSince(clauses, position)];');
    assertStringIncludes(store, 'await writeEvents(events, [...preconditions, ...checks]);');
    const db = files.get('src/eventstore/db.ts')!;
    assertStringIncludes(db, "IF p->>'type' = 'isInstanceUnchangedSince' THEN");
    assertStringIncludes(
        db,
        'CREATE INDEX IF NOT EXISTS eventstore_payload ON eventstore USING gin (payload jsonb_path_ops)',
    );
});

// Catches the process-manager engine with one global queue that awaited every command before the next step:
// under load the timers and feed steps of all loans queued behind each other, so remind, overdue and fee came
// late. It also catches a PM feed that drags every event through it.
Deno.test('process managers step instances side by side and dispatch the outbox after the commit', async () => {
    for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
        const files = adapter.generate(await library(), { appName: 'library' }).files();
        const engine = files.get('src/process/engine.ts')!;
        assertEquals(engine.includes('let queue: Promise<unknown>'), false, 'no global queue');
        assertStringIncludes(engine, 'const serial = <T>(lane: string, task: () => Promise<T>): Promise<T> => {');
        const feed = engine.slice(engine.indexOf('export const handleFeedEvent'), engine.indexOf('const drainInbox'));
        assert(feed.indexOf('def.feed.includes(event.type)') < feed.indexOf('serial('), 'type check before queueing');
        assertEquals(feed.includes('await dispatch('), false, 'the feed does not wait for the commands');
        assertStringIncludes(feed, 'dispatchLater(def, source, instance);');
        assertStringIncludes(engine, "alone(def, _id, 'timers', () => fireDue(def, _id, now))");
    }
    const wiring = new NimbusPostgresAdapter().generate(await library(), { appName: 'library' }).files().get(
        'src/wiring.ts',
    )!;
    const pm = wiring.slice(wiring.indexOf("id: 'pm_loan_watch_1'"));
    assert(pm.indexOf('types: [') < pm.indexOf('handle:'), 'the PM feed filters its event types in the store');
});

// Subscriptions (halt, retry, cursors, start at the end) run on one shared runner: see wave3_test.ts.
