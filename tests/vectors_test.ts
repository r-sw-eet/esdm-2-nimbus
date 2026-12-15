import { assertEquals } from '@std/assert';
import { capture, compare, hasRows, normalize } from '../scripts/conformanceRules.ts';
import { compileRule } from '../src/adapter/nimbus/boundaryEmitter.ts';
import {
    compileFeel,
    compilePredicate,
    GUARD_SCOPE,
    MAPPING_SCOPE,
    PROCESS_SCOPE,
} from '../src/adapter/nimbus/feelTs.ts';
import { type ExternalChecks, foldedRuntime } from './foldedRuntime.ts';
import * as feelRuntime from '../src/adapter/nimbus/runtime/feel.ts';
import { addTime, armingIdOf, outboxId } from '../src/adapter/nimbus/runtime/processManager.ts';
import * as queryRuntime from '../src/adapter/nimbus/runtime/query.ts';
import { causationId, mintedId } from '../src/adapter/nimbus/runtime/reaction.ts';
import { type FeelNode, parseFeel } from '../src/feel/feel.ts';
import { checkMapping, parseMapping } from '../src/feel/mapping.ts';
import { scope, validateFeel } from './feelScope.ts';
import { paramSpec } from '../src/model/queryPlan.ts';
import { lifecycleFromName, Schema } from '../src/model/types.ts';
import { camel } from '../src/support/str.ts';
import {
    askApp,
    canonical,
    type Case,
    exampleDir,
    familyApp,
    type Json,
    ops,
    type Suite,
    type TargetName,
    VECTORS,
} from './family.ts';
import { feedEvent, PURE_RUN, schedule } from './faultSchedule.ts';
import { freshDatabase, FULL, stores } from './stores.ts';

const external = await foldedRuntime<ExternalChecks>('external.ts');

// The one runner of the shared vectors (blueprint/vectors/README.md, "The runner").

type Shape = { input: string[]; expect: string[] };
const PAGE = ['error', 'errorCode', 'query', 'parameter'];
const SHAPES: Record<string, Shape> = {
    'arming-id': { input: ['manager', 'instance', 'timer', 'trigger'], expect: [] },
    'boundary-check': { input: ['model', 'stored', 'append', 'bound', 'allowed'], expect: [] },
    'boundary-log': { input: ['model', 'appends'], expect: [] },
    'causation-id': { input: ['reactor', 'eventId', 'index'], expect: [] },
    'check-payload': { input: ['payload'], expect: ['error', 'path'] },
    'classify': {
        input: [
            'source',
            'sqlstate',
            'store',
            'code',
            'labels',
            'status',
            'body',
            'failure',
            'errorCode',
            'message',
            'root',
            'links',
        ],
        expect: [],
    },
    'delay': { input: ['n'], expect: [] },
    'door-value': { input: ['schema', 'value'], expect: ['error', 'path'] },
    'distance-m': { input: ['lat1', 'lng1', 'lat2', 'lng2'], expect: ['tolerance'] },
    'error-envelope': {
        input: [
            'errorCode',
            'command',
            'state',
            'guard',
            'boundary',
            'invariant',
            'subject',
            'message',
            'cause',
            'limit',
        ],
        expect: [],
    },
    'feel': { input: ['expression', 'fields', 'context'], expect: ['error'] },
    'feel-product': { input: ['expression', 'fields', 'over'], expect: [] },
    'hash-chain': {
        input: ['id', 'subject', 'type', 'source', 'correlation', 'causation', 'data', 'time'],
        expect: [],
    },
    'hash-chain-v2': {
        input: ['id', 'subject', 'type', 'source', 'correlation', 'causation', 'data', 'time'],
        expect: [],
    },
    'lifecycle': { input: ['name', 'annotation'], expect: ['error'] },
    'list': { input: ['query', 'rows', 'request'], expect: PAGE },
    'list-product': { input: ['query', 'filter'], expect: [] },
    'mapping': { input: ['mapping', 'event'], expect: ['error'] },
    'minted-id-v5': { input: ['causation'], expect: [] },
    'model-gates': { input: ['example', 'edits', 'strict', 'options'], expect: ['error', 'warning', 'names'] },
    'open-value': { input: ['value'], expect: ['error'] },
    'osa-distance': { input: ['a', 'b', 'max'], expect: [] },
    'outbox-id': { input: ['manager', 'instance', 'trigger', 'index'], expect: [] },
    'parse-params': { input: ['query', 'parameters', 'raw'], expect: PAGE },
    'pm-commit-guard': { input: ['stored', 'guard'], expect: [] },
    'pm-schedule': { input: ['seed'], expect: [] },
    'pm-sequence': { input: ['manager', 'triggers'], expect: [] },
    'pm-step': { input: ['manager', 'record', 'trigger'], expect: [] },
    'runner-capture': { input: ['captures', 'step', 'answer'], expect: [] },
    'runner-compare': { input: ['golden', 'got', 'target'], expect: [] },
    'runner-normalize': { input: ['endpoint', 'sorted', 'captures', 'body'], expect: [] },
    'safe-id': { input: ['id'], expect: ['error'] },
    'search': { input: ['query', 'words', 'filter'], expect: [] },
    'search-cases': { input: ['query', 'rows', 'request'], expect: PAGE },
    'signature': { input: ['kind', 'secret', 'body', 'header'], expect: [] },
    'sort-copy': { input: ['text'], expect: [] },
    'state-machine': { input: ['model', 'aggregate', 'history', 'command'], expect: ['error', 'message'] },
    'stem': { input: ['word'], expect: [] },
    'store-time': { input: ['time'], expect: [] },
    'timer-due': { input: ['from', 'value', 'unit'], expect: [] },
    'window': { input: ['start', 'steps'], expect: [] },
    'words': { input: ['text'], expect: [] },
};

const unknown = (fields: object, known: string[]): string[] => Object.keys(fields).filter((f) => !known.includes(f));

/** A suite whose every field the table of the README names; anything else would go unchecked. */
const load = (name: string): Suite => {
    const suite: Suite = JSON.parse(Deno.readTextFileSync(`${VECTORS}${name}.json`));
    const shape = SHAPES[name];
    const bad = [
        ...unknown(suite, ['suite', 'function', 'description', 'data', 'cases']),
        ...suite.cases.flatMap((c) => [
            ...unknown(c, ['id', 'input', 'expect']),
            ...unknown(c.input, shape.input).map((f) => `${c.id}: input.${f}`),
            ...unknown(c.expect, ['value', ...shape.expect]).map((f) => `${c.id}: expect.${f}`),
        ]),
    ];
    assertEquals(bad, [], `${name} has fields this runner does not know`);
    assertEquals(suite.suite, name);
    assertEquals(suite.cases.length > 0, true, `${name} has no cases`);
    return suite;
};

const report = (suite: string, failures: string[], asked: number): void => {
    if (failures.length > 0) {
        throw new Error(`${failures.length} of ${asked} of ${suite} failed:\n${failures.slice(0, 60).join('\n')}`);
    }
};

const differs = (suite: string, id: string, got: Json, want: Json): string[] =>
    canonical(got) === canonical(want) ? [] : [`${suite}/${id}: got ${canonical(got)}, want ${canonical(want)}`];

/** Asks every case and tells each failure; the answer has the form of `expect`. */
const check = async (suite: Suite, answer: (c: Case) => Json | Promise<Json>, cases = suite.cases): Promise<void> => {
    const failures: string[] = [];
    for (const c of cases) {
        let got: Json;
        try {
            got = await answer(c);
        } catch (error) {
            got = { thrown: String(error) };
        }
        const { tolerance, ...want } = c.expect;
        const near = tolerance !== undefined && Math.abs(got.value - want.value) <= tolerance;
        if (!near) failures.push(...differs(suite.suite, c.id, got, want));
    }
    report(suite.suite, failures, cases.length);
};

/** The answers of the app to all cases at once, in the form of `expect`. */
const checkAll = (suite: Suite, answers: Json[], cases = suite.cases): Promise<void> => {
    assertEquals(answers.length, cases.length);
    return check(suite, (c) => answers[cases.indexOf(c)], cases);
};

const pure = (name: string, fn: (input: Json) => Json | Promise<Json>): Promise<void> =>
    check(load(name), async (c) => ({ value: await fn(c.input) }));

const TARGETS: TargetName[] = ['nimbus-esdb', 'nimbus-postgres'];

Deno.test('the runner has a function for every vector file, and a file for every function', () => {
    const files = [...Deno.readDirSync(VECTORS)].map((f) => f.name).filter((f) => f.endsWith('.json'));
    assertEquals(files.map((f) => f.slice(0, -5)).sort(), Object.keys(SHAPES).sort());
});

Deno.test({
    name: 'the copies of the shared vectors and examples are byte-equal to the family repository',
    ignore: (() => {
        try {
            return !Deno.statSync(new URL('../../esdm-extensions/blueprint/vectors', import.meta.url)).isDirectory;
        } catch {
            return true;
        }
    })(),
    fn: async () => {
        const family = new URL('../../esdm-extensions/', import.meta.url).pathname;
        for (const [ours, theirs] of [['vectors', 'blueprint/vectors'], ['examples', 'examples']]) {
            const out = await new Deno.Command('diff', {
                args: ['-r', new URL(`./family/${ours}`, import.meta.url).pathname, family + theirs],
                stdout: 'piped',
            }).output();
            const lines = new TextDecoder().decode(out.stdout).split('\n');
            // Files only the family repository has (a README, an example no test uses) are no difference.
            const known = new RegExp(`^Only in ${family}.*(README\\.md|examples: (0001|1003)-.*|: order\\.bpmn)$`);
            assertEquals(lines.filter((l) => l !== '' && !known.test(l)), []);
        }
    },
});

// ---- FEEL ---------------------------------------------------------------------------------------------------

const errorClass = (text: string): string =>
    /takes a literal of the form/.test(text)
        ? 'FEEL_DURATION'
        : /is no existing day/.test(text)
        ? 'FEEL_DATE'
        : /arguments?, got/.test(text)
        ? 'FEEL_ARITY'
        : /unknown field/.test(text)
        ? 'FEEL_UNKNOWN_FIELD'
        : /arithmetic on/.test(text)
        ? 'FEEL_ARITHMETIC_TYPE'
        : /literal zero/.test(text)
        ? 'FEEL_ZERO_DIVISOR'
        : /has no order|do not compare|compared with a date|none of the declared|not a boolean|needs a/.test(text)
        ? 'FEEL_TYPE'
        : `no class for "${text}"`;

const run = (code: string, names: Record<string, Json>): Json =>
    new Function('feel', ...Object.keys(names), `return ${code};`)(feelRuntime, ...Object.values(names));

const PREDICATES = ['or', 'and', 'not', 'in', 'quant'];
const isPredicate = (node: FeelNode): boolean =>
    PREDICATES.includes(node.t) || (node.t === 'bin' && ['=', '!=', '<', '<=', '>', '>='].includes(node.op));

/** The same expression with its names read from `state`, as a process manager writes them. */
const underState = (node: Json, bound: string[] = []): Json => {
    if (Array.isArray(node)) return node.map((n) => underState(n, bound));
    if (node === null || typeof node !== 'object') return node;
    if (node.t === 'id') {
        return bound.includes(node.name)
            ? node
            : { t: 'path', target: { t: 'id', name: 'state' }, property: node.name };
    }
    const own = node.t === 'quant' ? [node.variable] : node.t === 'filter' ? ['item', ...node.names] : [];
    const inner = [...bound, ...own];
    return Object.fromEntries(
        Object.entries(node).map(([k, v]) => [k, underState(v, ['predicate', 'cond'].includes(k) ? inner : bound)]),
    );
};

const camelled = (context: Json): Json =>
    Object.fromEntries(Object.entries(context).map(([name, value]) => [camel(name), value]));

/** One expression through every place that compiles FEEL: the sites must agree, a predicate gives no null. */
const evaluate = (node: FeelNode): (context: Json) => Json => {
    const names = [...new Set(JSON.stringify(node).match(/"t":"id","name":"[^"]+"/g) ?? [])].map((m) =>
        m.slice(17, -1)
    );
    const process = underState(node) as FeelNode;
    const predicate = isPredicate(node);
    const site = (code: string) => {
        const compiled = new Function('feel', 'state', 'event', 'events', 'keys', `return ${code};`);
        return (state: Json, event: Json, keys: Json) => compiled(feelRuntime, state, event, [], keys);
    };
    const sites = [
        site(compileFeel(node, MAPPING_SCOPE)),
        site(compileFeel(process, PROCESS_SCOPE)),
        site(compilePredicate(node, GUARD_SCOPE)),
        site(compilePredicate(process, PROCESS_SCOPE)),
        site(compileRule(node, names)),
    ];
    return (context) => {
        const state = { ...context, ...camelled(context) };
        const [mapping, value, ...holds] = sites.map((s) => s(state, { data: state }, context) ?? null);
        assertEquals(value, mapping, 'a process manager and a mapping disagree');
        for (const held of holds) assertEquals(held, mapping === true, 'a predicate site disagrees');
        return predicate && mapping === null ? false : mapping;
    };
};

const feelAnswer = (expression: string, fields: Json): { error: string } | ((context: Json) => Json) => {
    let node: FeelNode;
    try {
        node = parseFeel(expression);
    } catch {
        return { error: 'FEEL_SYNTAX' };
    }
    const errors = validateFeel(node, Object.keys(fields), fields);
    return errors.length > 0 ? { error: errorClass(errors[0]) } : evaluate(node);
};

// blueprint-test: V.feel
Deno.test('V.feel: every expression gives its value at every site, or its error class', () =>
    check(load('feel'), ({ input }) => {
        const answer = feelAnswer(input.expression, input.fields);
        return typeof answer === 'function' ? { value: answer(input.context) } : answer;
    }));

const product = (lists: Json[][]): Json[][] =>
    lists.reduce<Json[][]>((all, list) => all.flatMap((row) => list.map((v) => [...row, v])), [[]]);

const feelProduct = (places: (c: Case) => number[] | null): void => {
    const suite = load('feel-product');
    const failures: string[] = [];
    let asked = 0;
    for (const c of suite.cases) {
        const wanted = places(c);
        if (wanted !== null && wanted.length === 0) continue;
        const answer = feelAnswer(c.input.expression, c.input.fields);
        const names = Object.keys(c.input.over);
        const contexts = product(names.map((n) => suite.data.values[c.input.over[n]]));
        assertEquals(contexts.length, c.expect.value.length, c.id);
        for (const place of wanted ?? contexts.keys()) {
            asked++;
            const context = Object.fromEntries(names.map((n, i) => [n, contexts[place][i]]));
            const got = typeof answer === 'function' ? answer(context) : answer;
            failures.push(...differs('feel-product', `${c.id} at ${place}`, got, c.expect.value[place]));
        }
    }
    report('feel-product', failures, asked);
};

// blueprint-test: V.feel-product-sample
Deno.test('V.feel-product-sample: the sampled places of every product', () => {
    const { sample } = load('feel-product').data;
    feelProduct((c) => sample.filter((s: Json) => s.case === c.id).map((s: Json) => s.place));
});

// blueprint-test: V.feel-product
Deno.test({
    name: 'V.feel-product: every combination of the values',
    ignore: !FULL,
    fn: () => feelProduct(() => null),
});

// blueprint-test: V.mapping
Deno.test('V.mapping: a 0005 mapping assigns its fields in the order of the author', () => {
    const suite = load('mapping');
    return check(suite, ({ input }) => {
        let mapping: Map<string, FeelNode>;
        try {
            mapping = parseMapping(input.mapping);
        } catch {
            return { error: 'MAPPING_SYNTAX' };
        }
        const errors = checkMapping(mapping, scope(suite.data.fields), {});
        if (errors.length > 0) return { error: errorClass(errors[0]) };
        const event = { data: input.event };
        return { value: [...mapping].map(([k, node]) => [k, run(compileFeel(node, MAPPING_SCOPE), { event })]) };
    });
});

// ---- pure functions of the runtime --------------------------------------------------------------------------

// blueprint-test: V.open-value
Deno.test('V.open-value', async () => {
    const suite = load('open-value');
    const body = `import { unkept } from './src/shared/openValue.ts';
return input.map((i: any) => unkept(i.value) === null ? { value: 'kept' } : { error: 'INVALID_INPUT' });`;
    await checkAll(suite, await askApp(await familyApp('courses', 'nimbus-esdb'), body, inputs(suite)));
});

// blueprint-test: V.door-value
Deno.test('V.door-value', async () => {
    const suite = load('door-value');
    const body = `import { judge } from './src/shared/values.ts';
return input.map((i: any) => {
    const issues: any[] = [];
    const value = judge(i.schema, i.value, [], issues);
    return issues.length === 0 ? { value } : { error: 'INVALID_INPUT', path: issues[0].path };
});`;
    await checkAll(suite, await askApp(await familyApp('courses', 'nimbus-esdb'), body, inputs(suite)));
});

// blueprint-test: V.causation-id
Deno.test('V.causation-id', () => pure('causation-id', (i) => causationId(i.reactor, i.eventId, i.index)));
// blueprint-test: V.arming-id
Deno.test('V.arming-id', () => pure('arming-id', (i) => armingIdOf(i.manager, i.instance, i.timer, i.trigger)));

// blueprint-test: V.minted-id-v5
Deno.test('V.minted-id-v5', () => pure('minted-id-v5', (i) => mintedId(i.causation)));
// blueprint-test: V.outbox-id
Deno.test('V.outbox-id', () => pure('outbox-id', (i) => outboxId(i.manager, i.instance, i.trigger, i.index)));
// blueprint-test: V.timer-due
Deno.test('V.timer-due', () => pure('timer-due', (i) => addTime(i.from, i.value, i.unit)));
// blueprint-test: V.words
Deno.test('V.words', () => pure('words', (i) => queryRuntime.words(i.text)));
// blueprint-test: V.sort-copy
Deno.test('V.sort-copy', () => pure('sort-copy', (i) => queryRuntime.sortCopy(i.text)));
// blueprint-test: V.stem
Deno.test('V.stem', () => pure('stem', (i) => queryRuntime.stem(i.word)));
// blueprint-test: V.osa-distance
Deno.test('V.osa-distance', () =>
    pure('osa-distance', (i) => {
        const distance = queryRuntime.osaDistance(i.a, i.b, i.max);
        return distance > i.max ? null : distance;
    }));
// blueprint-test: V.distance-m
Deno.test('V.distance-m', () => pure('distance-m', (i) => queryRuntime.distanceM(i.lat1, i.lng1, i.lat2, i.lng2)));

// blueprint-test: V.signature
Deno.test('V.signature', () =>
    pure('signature', async (i) => {
        Deno.env.set('VECTOR_SECRET', i.secret);
        try {
            const raw = new TextEncoder().encode(i.body);
            return await external.signatureOk(i.kind, 'VECTOR_SECRET', i.header ?? undefined, raw);
        } finally {
            Deno.env.delete('VECTOR_SECRET');
        }
    }));

// blueprint-test: V.lifecycle
Deno.test('V.lifecycle', () =>
    check(load('lifecycle'), ({ input }) => {
        try {
            return { value: lifecycleFromName(input.name, input.annotation) };
        } catch (error) {
            return /is not a valid lifecycle/.test(String(error)) ? { error: 'LIFECYCLE' } : { thrown: String(error) };
        }
    }));

// ---- the conformance runner ---------------------------------------------------------------------------------

// blueprint-test: V.runner-capture
Deno.test('V.runner-capture', () => pure('runner-capture', (i) => capture(i.captures, i.step, i.answer)));
Deno.test('a polled step waits for enough rows, and for one with the values it names', () => {
    const step = { min_rows: 1, row_has: { minimum: 2 } };
    const got = [[], [{ minimum: 1 }], [{ minimum: 1 }, { minimum: 2 }]].map((items) => hasRows(step, { items }));
    assertEquals([...got, hasRows({}, []), hasRows({}, [{}])], [false, false, true, false, true]);
});

// blueprint-test: V.runner-normalize
Deno.test('V.runner-normalize', () =>
    pure('runner-normalize', (i) => normalize(i.endpoint, i.sorted, i.captures, i.body)));
// blueprint-test: V.runner-compare
Deno.test('V.runner-compare', () => {
    const suite = load('runner-compare');
    return check(suite, ({ input: i }) => ({ value: compare(i.golden, i.got, suite.data.registry, i.target) }));
});

// ---- functions that run in the generated app ----------------------------------------------------------------

const inputs = (suite: Suite): Json[] => suite.cases.map((c) => c.input);

// blueprint-test: V.delay
Deno.test('V.delay', async () => {
    const suite = load('delay');
    const body = `import { delay } from './src/shared/failure.ts';
return input.map((i: any) => ({ value: delay(i.n) }));`;
    for (const target of TARGETS) {
        await checkAll(suite, await askApp(await familyApp('library', target), body, inputs(suite)));
    }
});

// Every transport failure comes from a real socket that breaks in the way the case names.
const CLASSIFY = `import { PostgresError } from './pgError.ts';
import { MongoDriverError, MongoServerError } from 'mongodb';
import * as errors from './src/shared/errors.ts';
import { classify, isMisconfigured } from './src/shared/failure.ts';
import { append, close, connect, load } from './src/eventstore/store.ts';
const pg = input.target === 'nimbus-postgres';
const alert = (code: number) => new Uint8Array([21, 3, 3, 0, 2, 2, code]);
const text = (s: string) => new TextEncoder().encode(s);
// A peer that closes while bytes wait unread sends a reset; one that has read them ends the connection.
const peer = (failure: string) => {
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    (async () => {
        for await (const conn of listener) {
            (async () => {
                const buf = new Uint8Array(65536);
                if (failure === 'connection-reset') {
                    await new Promise((r) => setTimeout(r, 50));
                    return conn.close();
                }
                await conn.read(buf);
                if (failure === 'broken-pipe') return conn.close();
                if (failure === 'timeout') return;
                if (pg && input.tls.includes(failure)) {
                    await conn.write(text('S'));
                    await conn.read(buf);
                }
                if (failure === 'tls-handshake') await conn.write(alert(40));
                if (failure === 'tls-version') await conn.write(alert(70));
                if (failure === 'malformed-http') await conn.write(text('NOT HTTP AT ALL\\r\\n\\r\\n'));
                if (failure === 'body-ends-early') {
                    await conn.write(text('HTTP/1.1 200 OK\\r\\ncontent-length: 500\\r\\n\\r\\n{"type":"ev'));
                }
                await new Promise((r) => setTimeout(r, 20));
                conn.close();
            })().catch(() => {});
        }
    })();
    return (listener.addr as Deno.NetAddr).port;
};
const foreignTls = () => {
    const listener = Deno.listenTls({ hostname: '127.0.0.1', port: 0, cert: input.cert, key: input.key });
    (async () => {
        for (;;) {
            const conn = await listener.accept().catch(() => null);
            conn?.handshake().catch(() => {});
        }
    })();
    return (listener.addr as Deno.NetAddr).port;
};
const freePort = () => {
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const { port } = listener.addr as Deno.NetAddr;
    listener.close();
    return port;
};
const transport = async (failure: string): Promise<unknown> => {
    const tls = input.tls.includes(failure);
    const port = failure === 'connection-refused' ? freePort() : failure === 'tls-certificate' && !pg ? foreignTls() : peer(failure);
    Deno.env.set('POSTGRES_URL', 'postgres://u:p@127.0.0.1:' + port + '/x');
    Deno.env.set('ESDB_URL', (tls ? 'https' : 'http') + '://127.0.0.1:' + port);
    Deno.env.set('ESDB_API_TOKEN', 't');
    connect();
    try {
        if (failure === 'broken-pipe') {
            await append([{ source: 'https://it', subject: '/a/1', type: 't', correlationid: 'c', data: { x: 'x'.repeat(20_000_000) } } as any]);
        } else for await (const _ of load('/a/1'));
    } catch (error) {
        return error;
    } finally {
        void close();
    }
    throw new Error(failure + ' did not fail');
};
const refused = (code: string) =>
    [{ type: 'error', data: { code: 'https://docs.eventsourcingdb.io/errors/' + code, description: 'm' } }, { type: 'end', data: {} }]
        .map((item) => JSON.stringify(item) + '\\n').join('');
const http = async (i: any): Promise<unknown> => {
    const body = i.code === undefined ? i.body : refused(i.code);
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, () => new Response(body, { status: i.status }));
    Deno.env.set('ESDB_URL', 'http://127.0.0.1:' + server.addr.port);
    Deno.env.set('ESDB_API_TOKEN', 't');
    try {
        for await (const _ of load('/a/1'));
    } catch (error) {
        return error;
    } finally {
        await server.shutdown();
    }
};
const refusals: Record<string, () => unknown> = {
    ILLEGAL_TRANSITION: () => errors.illegalTransition('c', 's'),
    GUARD_VIOLATION: () => errors.guardViolation('c', 'g'),
    INVARIANT_VIOLATION: () => errors.invariantViolation('c', 'i', 'b'),
    SUBJECT_NOT_PRISTINE: () => errors.subjectNotPristine('/a/1'),
    INVALID_ID: () => errors.invalidId(),
    INVALID_INPUT: () => errors.invalidInput('m', { errorCode: 'INVALID_INPUT' }),
    SCHEMA_MISMATCH: () => errors.invalidInput('m', { errorCode: 'SCHEMA_MISMATCH' }),
    CONCURRENCY_CONFLICT: () => errors.concurrencyConflict('c', 16),
    CONCURRENT_WRITE: () => errors.concurrentWrite('c', 'b', 16),
};
// The driver exports neither its pool error nor one for PostgreSQL, where the deadline of the call ends the wait.
class MongoWaitQueueTimeoutError extends MongoDriverError {
    override get name() { return 'MongoWaitQueueTimeoutError'; }
}
const exhausted = async (store: string): Promise<unknown> =>
    store === 'mongodb' ? new MongoWaitQueueTimeoutError('no connection in time') : new (await import('./src/eventstore/store.ts') as any).ReadTimeout('no connection in time');
const build = async (i: any): Promise<any> => {
    switch (i.source) {
        case 'postgresql': return new PostgresError({ code: i.sqlstate, message: 'm', severity: 'ERROR' });
        case 'pool': return await exhausted(i.store);
        case 'mongodb': return new MongoServerError({ code: i.code, message: 'm', errmsg: 'm', errorLabels: i.labels });
        case 'eventsourcingdb': return await http(i);
        case 'transport': return await transport(i.failure);
        case 'app': return refusals[i.errorCode]();
        case 'wrapped': {
            let error = await build(i.root);
            for (let n = 0; n < i.links; n++) error = new Error('around it', { cause: error });
            return error;
        }
        default: return new Error(i.message);
    }
};
const KINDS = { transient: 'transient', refusal: 'final' } as Record<string, string>;
const answers = [];
for (const i of input.cases) {
    const error = await build(i);
    const kind = classify(error);
    answers.push({ value: KINDS[kind] ?? (isMisconfigured(error) ? 'misconfigured' : 'counted'), told: String(error) });
}
return answers;`;

const ownCertificate = async (): Promise<{ cert: string; key: string }> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-tls-' });
    try {
        const args = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1'];
        const made = await new Deno.Command('openssl', {
            args: [...args, '-subj', '/CN=127.0.0.1', '-keyout', `${dir}/key.pem`, '-out', `${dir}/cert.pem`],
            stderr: 'piped',
        }).output();
        assertEquals(made.success, true, new TextDecoder().decode(made.stderr));
        return { cert: await Deno.readTextFile(`${dir}/cert.pem`), key: await Deno.readTextFile(`${dir}/key.pem`) };
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

// blueprint-test: V.classify
Deno.test('V.classify', async () => {
    const suite = load('classify');
    const tls = ['tls-closed-by-peer', 'tls-handshake', 'tls-certificate', 'tls-version'];
    // The store of one target never throws what only the driver of the other one knows.
    const foreign: Record<TargetName, (i: Json) => boolean> = {
        'nimbus-esdb': (i) => (i.root ?? i).source === 'postgresql' || i.store === 'postgresql',
        'nimbus-postgres': (i) =>
            i.source === 'eventsourcingdb' || tls.includes(i.failure) ||
            ['malformed-http', 'body-ends-early'].includes(i.failure),
    };
    const { cert, key } = await ownCertificate();
    const asked = new Set<string>();
    for (const target of TARGETS) {
        const cases = suite.cases.filter((c) => !foreign[target](c.input));
        const files = new Map(await familyApp('library', target));
        files.set(
            'pgError.ts',
            target === 'nimbus-postgres'
                ? "import postgres from 'postgres';\nexport const PostgresError = (postgres as any).PostgresError;\n"
                : 'export const PostgresError = Error as any;\n',
        );
        const input = { target, tls, cert, key, cases: cases.map((c) => c.input) };
        const answers: Json[] = await askApp(files, CLASSIFY, input);
        const told = cases.flatMap((c, i) =>
            answers[i].value === c.expect.value ? [] : [`${target} ${c.id}: ${answers[i].told}`]
        );
        assertEquals(told, []);
        await checkAll(suite, answers.map(({ value }) => ({ value })), cases);
        for (const c of cases) asked.add(c.id);
    }
    assertEquals(asked.size, suite.cases.length);
});

// blueprint-test: V.window
Deno.test('V.window', async () => {
    const suite = load('window');
    const body = `import { Window } from './src/shared/subscription.ts';
return input.map((i: any) => {
    const window = new Window(i.start);
    const open = new Map();
    return { value: i.steps.map((s: any) => {
        if (s.admit !== undefined) open.set(s.admit, window.admit(s.admit));
        else window.done(open.get(s.done));
        return window.savable;
    }) };
});`;
    await checkAll(suite, await askApp(await familyApp('library', 'nimbus-esdb'), body, inputs(suite)));
});

// blueprint-test: V.safe-id
Deno.test('V.safe-id', async () => {
    const suite = load('safe-id');
    const body = `import { assertSafeId } from './src/write/decide.ts';
return input.map((i: any) => {
    try {
        assertSafeId(i.id, {});
        return { value: true };
    } catch (error) {
        return { error: (error as any).details.errorCode };
    }
});`;
    for (const target of TARGETS) {
        await checkAll(suite, await askApp(await familyApp('library', target), body, inputs(suite)));
    }
});

// blueprint-test: V.error-envelope
Deno.test('V.error-envelope', async () => {
    const suite = load('error-envelope');
    const body = `import { Hono } from 'hono';
import * as errors from './src/shared/errors.ts';
import { MUTATE_ATTEMPTS } from './src/write/decide.ts';
import { BOUNDARY_ATTEMPTS } from './src/write/boundaryStore.ts';
import { app } from './src/http.ts';
const build = (i: any): unknown => {
    switch (i.errorCode) {
        case 'ILLEGAL_TRANSITION': return errors.illegalTransition(i.command, i.state ?? undefined);
        case 'GUARD_VIOLATION': return errors.guardViolation(i.command, i.guard);
        case 'INVARIANT_VIOLATION': return errors.invariantViolation(i.command, i.invariant, i.boundary);
        case 'SUBJECT_NOT_PRISTINE': return errors.subjectNotPristine(i.subject);
        case 'CONCURRENCY_CONFLICT': return errors.concurrencyConflict(i.command, MUTATE_ATTEMPTS);
        case 'CONCURRENT_WRITE': return errors.concurrentWrite(i.command, i.boundary, BOUNDARY_ATTEMPTS);
        case 'INVALID_ID': return i.limit === undefined ? errors.invalidId() : errors.idTooLong(i.limit);
        case 'BODY_TOO_LARGE': return i.limit === undefined ? errors.eventTooLarge() : errors.bodyTooLarge(i.limit);
        case 'NOT_FOUND': return errors.notFound();
        case 'UNAUTHORIZED': return errors.unauthorized();
        default: return i.cause === undefined ? new Error(i.message) : new Error(i.message, { cause: new Error(i.cause) });
    }
};
const answers = [];
for (const i of input) {
    // The same refusal through the handler every route of the app ends in.
    const route = new Hono();
    route.get('/', () => { throw build(i); });
    route.onError((app as any).errorHandler);
    const response = await route.fetch(new Request('http://it/'));
    const { status, body } = errors.toHttp(build(i));
    answers.push([{ value: { status, body } }, { value: { status: response.status, body: await response.json() } }]);
}
return answers;`;
    for (const target of TARGETS) {
        const answers = await askApp(await familyApp('library', target), body, inputs(suite));
        await checkAll(suite, answers.map((a: Json) => a[0]));
        await checkAll(suite, answers.map((a: Json) => a[1]));
    }
});

// blueprint-test: V.parse-params
Deno.test('V.parse-params', async () => {
    const suite = load('parse-params');
    const asked = inputs(suite).map((i) => ({ ...i, specs: [...Schema.fromRaw(i.parameters)].map(paramSpec) }));
    const body = `import { Hono } from 'hono';
import { parseParams, QueryRefusal } from './src/shared/query.ts';
const answers = [];
for (const i of input) {
    const app = new Hono();
    app.get('/q', (c) => {
        try {
            return c.json({ value: parseParams(i.query, i.specs, [...new URL(c.req.url).searchParams]) });
        } catch (error) {
            if (!(error instanceof QueryRefusal)) throw error;
            return c.json({ error: 'INVALID_INPUT', ...error.details });
        }
    });
    answers.push(await (await app.fetch(new Request('http://it/q?' + i.raw))).json());
}
return answers;`;
    await checkAll(suite, await askApp(await familyApp('0008-query-parameters', 'nimbus-esdb'), body, asked));
});

// blueprint-test: V.check-payload
Deno.test('V.check-payload: an event that is written and a stored event that is read', async () => {
    const suite = load('check-payload');
    const file = '0008-query-parameters';
    const schema = JSON.stringify(suite.data.schema);
    const text = await Deno.readTextFile(
        new URL(`./family/examples/${file}/model/directory.esdm.yaml`, import.meta.url),
    );
    const renamed = /kind: event\nname: renamed\n[\s\S]*?\ndata:\n([\s\S]*?)\n---/.exec(text)!;
    const edits = [{
        file: 'model/directory.esdm.yaml',
        from: renamed[0],
        to: renamed[0].replace(renamed[1], () => '  ' + schema.slice(1, -1)).replace(
            /data:\n {2}([\s\S]*)\n---/,
            () => `data: ${schema}\n---`,
        ),
    }];
    const body = `import { checkEvent, checkWritten } from './src/events.ts';
const type = 'directory.company.renamed';
const path = (error: unknown) =>
    [.../ schema: ([^:]*): /.exec(String(error))![1].matchAll(/([^.[\\]]+)|\\[(\\d+)\\]/g)].map((m) => m[2] === undefined ? m[1] : Number(m[2]));
const ask = (check: () => void) => {
    try {
        check();
        return { value: 'accepted' };
    } catch (error) {
        return { error: 'SCHEMA_MISMATCH', path: path(error) };
    }
};
return input.map((i: any) => {
    const before = JSON.stringify(i.payload);
    const answers = [
        ask(() => checkWritten([{ type, data: i.payload }])),
        ask(() => checkEvent({
            id: '1', type, event: type, subject: '/company/c1', aggregate: 'company', aggregateId: 'c1', source: 'https://it',
            time: '2026-01-01T00:00:00Z', recordedOn: new Date(), correlationId: 'c', causationId: null, playhead: 1,
            payload: i.payload, data: { payload: i.payload, nimbusMeta: { correlationid: 'c' } },
        } as any)),
    ];
    return { answers, unchanged: JSON.stringify(i.payload) === before };
});`;
    for (const target of TARGETS) {
        const answers = await askApp(await familyApp(file, target, edits), body, inputs(suite));
        await checkAll(suite, answers.map((a: Json) => a.answers[0]));
        await checkAll(suite, answers.map((a: Json) => a.answers[1]));
        assertEquals(answers.every((a: Json) => a.unchanged), true);
    }
});

// blueprint-test: V.store-time
Deno.test('V.store-time', async () => {
    const suite = load('store-time');
    const body = `import { storeEventToNimbusEvent } from './src/eventstore/store.ts';
return input.map((i: any) => ({ value: storeEventToNimbusEvent({
    specversion: '1.0', id: '1', time: i.time, source: 'https://it', subject: '/a/1', type: 't', data: {},
} as any).time }));`;
    await checkAll(suite, await askApp(await familyApp('library', 'nimbus-esdb'), body, inputs(suite)));
    // PostgreSQL keeps microseconds: what has more digits can never stand in the store.
    const held = suite.cases.filter((c) => !/\.\d{7,}/.test(c.input.time));
    const pg = `import { connect, load, prepare, storeEventToNimbusEvent } from './src/eventstore/store.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
connect();
await prepare();
const answers = [];
for (const [n, i] of input.entries()) {
    await getSql()\`INSERT INTO eventstore (aggregate, aggregate_id, playhead, event, source, correlation_id, payload, recorded_on)
        VALUES ('a', \${String(n)}, 1, 't', 's', 'c', '{}', \${i.time}::text::timestamptz)\`;
    for await (const event of load('/a/' + n)) answers.push({ value: storeEventToNimbusEvent(event).time });
}
return answers;`;
    const answers = await askApp(await familyApp('library', 'nimbus-postgres'), pg, held.map((c) => c.input), {
        POSTGRES_URL: await freshDatabase(),
    });
    await checkAll(suite, answers, held);
});

// blueprint-test: V.hash-chain
Deno.test('V.hash-chain: the store verifies the chain of formula version 1 that the vector holds', async () => {
    // Since 0.4 the trigger writes formula version 2 (R15-36); rows of version 1 keep verifying with its formula.
    const suite = load('hash-chain');
    const body = `import { connect, prepare } from './src/eventstore/store.ts';
import postgres from 'postgres';
const own = postgres(Deno.env.get('POSTGRES_URL')!, { onnotice: () => {}, fetch_types: false, idle_timeout: 1 });
const getSql = () => own;
import { subjectToStream } from './src/eventstore/events.ts';
connect();
await prepare();
await getSql().unsafe('ALTER TABLE eventstore DISABLE TRIGGER USER');
for (const i of input) {
    const { aggregate, aggregateId } = subjectToStream(i.subject);
    await getSql()\`INSERT INTO eventstore
        (id, aggregate, aggregate_id, playhead, event, source, correlation_id, causation_id, payload, recorded_on,
            predecessor_hash, hash, hash_version)
        OVERRIDING SYSTEM VALUE
        VALUES (\${i.id}, \${aggregate}, \${aggregateId}, \${i.id}, \${i.type}, \${i.source}, \${i.correlation}, \${i.causation},
            \${getSql().json(i.data)}, \${i.time}::text::timestamptz, \${i.expect.predecessorHash}, \${i.expect.hash}, 1)\`;
}
await getSql().unsafe('ALTER TABLE eventstore ENABLE TRIGGER USER');
return [];`;
    const files = await familyApp('library', 'nimbus-postgres');
    const verified = async (cases: Case[]) => {
        const env = { POSTGRES_URL: await freshDatabase() };
        await askApp(files, body, cases.map((c) => ({ ...c.input, expect: c.expect.value })), env);
        return await ops(files, ['verify'], env);
    };
    const { code, answer } = await verified(suite.cases);
    const broken = suite.cases.find((c) => String(c.input.id) === answer.brokenAt);
    report(
        suite.suite,
        broken === undefined ? [] : [`hash-chain/${broken.id}: the formula of version 1 gives another hash`],
        suite.cases.length,
    );
    assertEquals({ code, answer }, { code: 0, answer: { intact: true, brokenAt: null, checked: 12, unchecked: 0 } });
    // The check is no formality: one hash of the vector changed is found at its event.
    const [first, ...rest] = suite.cases;
    const changed = {
        ...first,
        expect: { value: { ...first.expect.value, hash: 'f' + first.expect.value.hash.slice(1) } },
    };
    assertEquals((await verified([changed, ...rest])).answer.brokenAt, String(first.input.id));
});

// ---- process managers ---------------------------------------------------------------------------------------

const PM_HEADS: Record<string, { example: string; imports: string }> = {
    'loan-watch': {
        example: 'library',
        imports: `import { loanWatchProcessManager as def } from './src/process/loanWatch.process.ts';\n`,
    },
    'trial-expiry': {
        example: '0006-process-manager',
        imports: `import { trialExpiryProcessManager as def } from './src/process/trialExpiry.process.ts';\n`,
    },
};

/** Asks the cases of each manager in the app of its example, and puts the answers back in order. */
const askManagers = async (cases: Case[], prepared: Json[], body: string): Promise<Json[]> => {
    const answers: Json[] = new Array(cases.length);
    for (const [manager, { example, imports }] of Object.entries(PM_HEADS)) {
        const places = cases.flatMap((c, i) => (c.input.manager ?? 'loan-watch') === manager ? [i] : []);
        if (places.length === 0) continue;
        const got = await askApp(
            await familyApp(example, 'nimbus-esdb'),
            imports + body,
            places.map((i) => prepared[i]),
        );
        places.forEach((place, i) => (answers[place] = got[i]));
    }
    return answers;
};

// blueprint-test: V.pm-step
Deno.test('V.pm-step', async () => {
    const suite = load('pm-step');
    const body = `import { onEvent, onTimer, stored } from './src/process/core.ts';
return input.map((i: any) => {
    const doc = stored(def, i.record);
    const step = i.trigger.event !== undefined
        ? onEvent(def, doc, i.trigger.event)
        : onTimer(def, doc, i.trigger.timer, i.trigger.armingId);
    return { value: step === null ? null : step.doc };
});`;
    await checkAll(suite, await askManagers(suite.cases, inputs(suite), body));
});

const pmSequence = async (cases: Case[], suite: Suite): Promise<void> => {
    const prepared = cases.map(({ input }) =>
        input.triggers.map((t: Json) =>
            t.event === undefined
                ? t
                : { ...t, event: feedEvent(suite.data.events[input.manager], t.event, t.instance, t.at) }
        )
    );
    const body = `import { onEvent, onTimer } from './src/process/core.ts';
return input.map((triggers: any[]) => {
    const records = new Map<string, any>();
    const applied = triggers.map((t) => {
        const doc = records.get(t.instance) ?? null;
        const step = t.event !== undefined
            ? onEvent(def, doc, t.event)
            : onTimer(def, doc, t.timer, t.armingId);
        if (step === null) return false;
        records.set(t.instance, { ...step.doc, outbox: [...(doc?.outbox ?? []), ...step.commands] });
        return true;
    });
    return { value: { applied, records: ['i1', 'i2'].flatMap((i) => records.has(i) ? [records.get(i)] : []) } };
});`;
    await checkAll(suite, await askManagers(cases, prepared, body), cases);
};

// blueprint-test: V.pm-sequence-sample
Deno.test('V.pm-sequence-sample', () => {
    const suite = load('pm-sequence');
    return pmSequence(suite.cases.filter((c) => suite.data.sample.includes(c.id)), suite);
});

// blueprint-test: V.pm-sequence
Deno.test({
    name: 'V.pm-sequence: every sequence',
    ignore: !FULL,
    fn: () => {
        const suite = load('pm-sequence');
        return pmSequence(suite.cases, suite);
    },
});

// blueprint-test: V.pm-schedule
Deno.test('V.pm-schedule', async () => {
    const suite = load('pm-schedule');
    const prepared = suite.cases.map(({ input }) =>
        schedule(input.seed).map((step) => ({
            step,
            event: feedEvent(suite.data.events, step.event, step.instance, step.at),
        }))
    );
    const body = `import { onEvent, onTimer } from './src/process/core.ts';
${PURE_RUN}
return input.map((steps: any[]) => ({ value: pureRun(def, steps) }));`;
    await checkAll(suite, await askManagers(suite.cases, prepared, body));
});

// blueprint-test: V.pm-commit-guard
Deno.test('V.pm-commit-guard: the guarded update on a real MongoDB', async () => {
    const suite = load('pm-commit-guard');
    const body = `import { MongoClient } from 'mongodb';
import { commitDocument, freshInstance } from './src/process/core.ts';
import { loanWatchProcessManager as def } from './src/process/loanWatch.process.ts';
const client = new MongoClient(Deno.env.get('MONGO_URL')!);
const rows = client.db(Deno.env.get('MONGO_DB')!).collection<any>('pm_loan_watch');
const answers = [];
for (const i of input) {
    await rows.deleteMany({});
    if (i.stored !== null) await rows.insertOne(structuredClone(i.stored));
    const id = i.stored?._id ?? 'l1';
    const doc = { ...freshInstance(def, id), state: { id, marker: 'this step' }, position: i.guard.position };
    const told = await commitDocument(rows, { doc, commands: [], warnings: [] }, i.guard);
    const written = (await rows.findOne({ _id: id }))?.state?.marker === 'this step';
    answers.push(told === written ? { value: told } : { told, written });
}
return answers;`;
    await checkAll(suite, await askApp(await familyApp('library', 'nimbus-esdb'), body, inputs(suite), stores.mongo()));
});

// ---- aggregates and boundaries ------------------------------------------------------------------------------

// blueprint-test: V.state-machine
Deno.test('V.state-machine', async () => {
    const suite = load('state-machine');
    const answers: Json[] = new Array(suite.cases.length);
    for (const [name, model] of Object.entries<Json>(suite.data.models)) {
        const places = suite.cases.flatMap((c, i) => c.input.model === name ? [i] : []);
        const of = suite.data.events[name] === undefined ? 'library' : name;
        const files = await familyApp(model.example, 'nimbus-esdb', model.edits, model.folder);
        const asked = places.map((p) => suite.cases[p].input).map((i: Json) => {
            const at = [...files.keys()].find((f) =>
                f.endsWith(`/${i.aggregate}/core/commands/${camel(i.command)}.command.ts`)
            );
            return {
                ...i,
                command: suite.data.commands[of][i.command],
                name: i.command,
                file: './' + at,
                state: './' + at!.replace(/commands\/[^/]+$/, `domain/${camel(i.aggregate)}.state.ts`),
                history: i.history.map((h: string) => suite.data.events[of][h]),
            };
        });
        const body = `const capital = (s: string) => s.split('-').map((p) => p[0].toUpperCase() + p.slice(1)).join('');
const answers = [];
for (const i of input) {
    const decide = (await import(i.file))['decide' + capital(i.name)];
    const { fold } = await import(i.state);
    const event = (e: any) => ({ specversion: '1.0', id: '1', correlationid: 'c', source: 'https://it', time: '2026-01-01T00:00:00Z',
        subject: '/' + i.aggregate + '/i1', type: e.type, data: e.data });
    const history = i.history.map(event);
    try {
        const state = fold('i1', history);
        const [decided] = decide(state, { ...i.command, source: 'https://it', correlationid: 'c', data: i.command.data ?? i.command });
        const after = fold('i1', [...history, decided]);
        answers.push({ value: { event: decided.type, state: after.status ?? null } });
    } catch (error) {
        answers.push({ error: (error as any).details?.errorCode ?? String(error), message: (error as any).message });
    }
}
return answers;`;
        const got = await askApp(files, body, asked);
        places.forEach((place, i) => (answers[place] = got[i]));
    }
    await checkAll(suite, answers);
});

const askBoundaries = async (suite: Suite, cases: Case[], body: string): Promise<Json[]> => {
    const answers: Json[] = new Array(cases.length);
    for (const [name, model] of Object.entries<Json>(suite.data.models)) {
        const places = cases.flatMap((c, i) => c.input.model === name ? [i] : []);
        if (places.length === 0) continue;
        const got = await askApp(await familyApp(model.example, 'nimbus-esdb', model.edits), body, {
            events: suite.data.events ?? null,
            cases: places.map((p) => cases[p].input),
        });
        places.forEach((place, i) => (answers[place] = got[i]));
    }
    return answers;
};

const BOUNDARY = `import { check, plan } from './src/write/boundaries.ts';
const belongs = (instance: any, e: any) => instance.clauses.some((c: any) =>
    c.type === e.type && Object.entries(c.data).every(([f, v]) => e.data[f] === v));
const judge = (stored: any[], event: any, bound?: any, allowed?: any) =>
    plan([event], bound).map((i: any) => ({
        boundary: i.boundary, keys: i.keys, breaks: check(i, stored.filter((e) => belongs(i, e)), [event], allowed),
    })).sort((a: any, b: any) => a.boundary + JSON.stringify(a.keys) < b.boundary + JSON.stringify(b.keys) ? -1 : 1);
`;

// blueprint-test: V.boundary-check
Deno.test('V.boundary-check', async () => {
    const suite = load('boundary-check');
    const body = BOUNDARY +
        `return input.cases.map((i: any) => ({ value: judge(i.stored, i.append, i.bound, i.allowed) }));`;
    await checkAll(suite, await askBoundaries(suite, suite.cases, body));
});

const boundaryLog = async (suite: Suite, cases: Case[]): Promise<void> => {
    const body = BOUNDARY + `return input.cases.map((i: any) => {
    const log: any[] = [];
    return { value: i.appends.map((name: string) => {
        const event = input.events[name];
        const broken = judge(log, event).filter((j: any) => j.breaks !== null).map((j: any) => j.keys.email);
        if (broken.length === 0) log.push(event);
        return broken;
    }) };
});`;
    await checkAll(suite, await askBoundaries(suite, cases, body), cases);
};

// blueprint-test: V.boundary-log-sample
Deno.test('V.boundary-log-sample', () => {
    const suite = load('boundary-log');
    return boundaryLog(suite, suite.cases.filter((c) => suite.data.sample.includes(c.id)));
});

// blueprint-test: V.boundary-log
Deno.test({
    name: 'V.boundary-log: every sequence of four appends',
    ignore: !FULL,
    fn: () => {
        const suite = load('boundary-log');
        return boundaryLog(suite, suite.cases);
    },
});

// ---- generate -----------------------------------------------------------------------------------------------

// blueprint-test: V.model-gates
Deno.test('V.model-gates: generate refuses a broken model by its rule and writes nothing', async () => {
    const suite = load('model-gates');
    const main = new URL('../src/main.ts', import.meta.url).pathname;
    const ansi = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
    const ask = async ({ input, expect }: Case): Promise<Json> => {
        const dir = await exampleDir(input.example, input.edits);
        if (input.options !== undefined) {
            await Deno.writeTextFile(`${dir}/esdmgen.yaml`, JSON.stringify({ options: input.options }));
        }
        try {
            const out = await new Deno.Command(Deno.execPath(), {
                args: [
                    ...['run', '-A', main, 'generate', dir, '--target', 'nimbus-postgres', '--skip-lint'],
                    ...(input.strict === true ? ['--strict'] : []),
                ],
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            const text = (new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)).replace(
                ansi,
                '',
            );
            const written = await Deno.stat(`${dir}/generated/nimbus-postgres/src/main.ts`).then(
                () => true,
                () => false,
            );
            const lines = text.split('\n').map((l) => l.trim()).filter((l) => /^(error|warning) /.test(l));
            const head = expect.error !== undefined ? `error ${expect.error}: ` : `warning ${expect.warning}: `;
            const told = lines.some((l) =>
                l.startsWith(head) && (expect.names ?? []).every((n: string) => l.includes(n))
            );
            const silent = expect.error === undefined && expect.warning === undefined;
            const right = out.code === (expect.error === undefined ? 0 : 1) && written === (expect.error === undefined);
            return right && (silent || told) ? expect : { code: out.code, written, lines };
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    };
    const answers: Json[] = new Array(suite.cases.length);
    const queue = suite.cases.map((c, i) => [c, i] as const);
    await Promise.all(Array.from({ length: 6 }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) answers[next[1]] = await ask(next[0]);
    }));
    await checkAll(suite, answers);
});

// ---- queries, on a real MongoDB through the HTTP routes ------------------------------------------------------

const QUERIES = `import { initMongoDB, ensureIndexes, upgradeReadModels } from './src/mongodb.ts';
import { initQueryRouter } from './src/read/queryRouter.ts';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { app } from './src/http.ts';
import { upsert } from './src/shared/rows.ts';
const hiddenOf: any = await import(input.hidden);
initMongoDB();
initQueryRouter();
const db = await getMongoConnectionManager().getDatabase(Deno.env.get('MONGO_DB')!);
let filled: string | null = null;
const fill = async (name: string, collection: string, rows: any[], model: string) => {
    const key = name + ':' + collection;
    if (filled === key) return;
    filled = key;
    await db.collection(collection).deleteMany({});
    for (const [n, row] of rows.entries()) {
        await upsert(db.collection(collection) as any, { id: row.id }, { ...row, ...hiddenOf[model + 'HiddenOf'](row) }, n + 1);
    }
    await ensureIndexes();
    await upgradeReadModels();
};
const ask = async (query: string, request: string) => {
    const response = await app.fetch(new Request('http://it/' + input.context + '/' + query + (request === '' ? '' : '?' + request)));
    const body = await response.json();
    if (response.status !== 200) {
        return { error: body.error, errorCode: body.details?.errorCode, query: body.details?.query, parameter: body.details?.parameter };
    }
    const { items, ...rest } = body;
    return { value: { ids: items.map((i: any) => i.id), ...rest } };
};
`;

const queryEnv = (): Record<string, string> => ({ ...stores.mongo(), ...stores.esdb() });

/** The read model of a query: its collection, and the module with its hidden fields. */
const readModelOf = (files: Map<string, string>, query: string) => {
    const file = [...files.keys()].find((f) => f.endsWith(`/queries/${camel(query)}.query.ts`))!;
    const [, , context, model] = file.split('/');
    const hidden = [...files.keys()].find((f) =>
        f.startsWith(`src/read/${context}/${model}/`) && f.endsWith('.hidden.ts')
    )!;
    const collection = /name: '([^']+)'/.exec(files.get(hidden.replace('.hidden.ts', '.collection.ts'))!)![1];
    return { context, hidden: './' + hidden, model: camel(model), collection };
};

const listAnswers = async (suite: Suite, example: string): Promise<void> => {
    const files = await familyApp(example, 'nimbus-esdb');
    const answers: Json[] = new Array(suite.cases.length);
    const body = QUERIES + `const answers: any[] = [];
for (const i of input.cases) {
    await fill(i.rows, input.collection, input.data[i.rows], input.model);
    answers.push(await ask(i.query, i.request));
}
return answers;`;
    for (const query of new Set(suite.cases.map((c) => c.input.query))) {
        const places = suite.cases.flatMap((c, i) => c.input.query === query ? [i] : []);
        const input = {
            ...readModelOf(files, query),
            data: suite.data,
            cases: places.map((p) => suite.cases[p].input),
        };
        const got = await askApp(files, body, input, queryEnv());
        places.forEach((place, i) => (answers[place] = got[i]));
    }
    await checkAll(suite, answers);
};

// blueprint-test: V.list
Deno.test('V.list', () => listAnswers(load('list'), '0008-query-parameters'));
// blueprint-test: V.search-cases
Deno.test('V.search-cases', () => listAnswers(load('search-cases'), '0009-search-index'));

const PRODUCT = QUERIES + `const answers: any[] = [];
for (const i of input.requests) {
    await fill(i.model, i.collection, input.rows[i.model], i.model);
    answers.push(await ask(i.query, i.request));
}
return answers;`;

const joined = (...parts: string[]): string => parts.filter((p) => p !== '').join('&');

const param = (page: string, name: string, fallback: number): number =>
    Number(new URLSearchParams(page).get(name) ?? fallback);

type Place = { case: string; order: number; page: number };

const everyPlace = (suite: Suite, orders: (c: Case) => string[], pages: (c: Case) => string[]): Place[] =>
    suite.cases.flatMap((c) =>
        orders(c).flatMap((_, order) => pages(c).map((_, page) => ({ case: c.id, order, page })))
    );

const judgeProduct = (suite: string, wanted: { id: string; want: Json }[], answers: Json[]): void => {
    const failures = wanted.flatMap(({ id, want }, i) => differs(suite, id, answers[i], { value: want }));
    report(suite, failures, wanted.length);
};

const listProduct = async (places: Place[], suite: Suite): Promise<void> => {
    const [model] = Object.values<Json>(suite.data.models);
    const files = await familyApp(model.example, 'nimbus-esdb', model.edits);
    const at = readModelOf(files, suite.cases[0].input.query);
    const wanted: { id: string; want: Json }[] = [];
    const requests = places.map((place) => {
        const c = suite.cases.find((x) => x.id === place.case)!;
        const [order, page] = [suite.data.orders[place.order], suite.data.pages[place.page]];
        const [n, size] = [param(page, 'page', 1), param(page, 'pageSize', 10)];
        wanted.push({
            id: `${c.id} ${joined(order, page)}`,
            want: { total: c.expect.value.total, ids: c.expect.value.ids[place.order].slice((n - 1) * size, n * size) },
        });
        return {
            query: c.input.query,
            model: at.model,
            collection: at.collection,
            request: joined(c.input.filter, order, page),
        };
    });
    const input = { ...at, rows: { [at.model]: suite.data.rows }, requests };
    judgeProduct('list-product', wanted, await askApp(files, PRODUCT, input, queryEnv()));
};

// blueprint-test: V.list-product-sample
Deno.test('V.list-product-sample', () => {
    const suite = load('list-product');
    return listProduct(suite.data.sample, suite);
});

// blueprint-test: V.list-product
Deno.test({
    name: 'V.list-product: every filter, order and page',
    ignore: !FULL,
    fn: () => {
        const suite = load('list-product');
        return listProduct(everyPlace(suite, () => suite.data.orders, () => suite.data.pages), suite);
    },
});

const searchProduct = async (places: Place[], suite: Suite): Promise<void> => {
    const files = await familyApp('0009-search-index', 'nimbus-esdb');
    const { data } = suite;
    const models: Record<string, ReturnType<typeof readModelOf>> = Object.fromEntries(
        [...new Set(suite.cases.map((c) => c.input.query))].map((query) => [query, readModelOf(files, query)]),
    );
    const tuned = data.rows.map((row: Json) => Object.fromEntries(data.tunedFields.map((f: string) => [f, row[f]])));
    for (const [query, at] of Object.entries(models)) {
        const wanted: { id: string; want: Json }[] = [];
        const requests = places.flatMap((place) => {
            const c = suite.cases.find((x) => x.id === place.case)!;
            if (c.input.query !== query) return [];
            const [order, page] = [data.orders[query][place.order], data.pages[query][place.page]];
            const [n, size] = [param(page, 'page', 1), param(page, 'pageSize', 15)];
            const want = c.expect.value;
            const ids = want.ids[place.order].slice((n - 1) * size, n * size);
            const near = new URLSearchParams(order).get('near');
            const words = new URLSearchParams(c.input.words).get('q') ?? '';
            const hits = near !== null || queryRuntime.words(words).length > 0;
            wanted.push({
                id: `${c.id} ${joined(order, page)}`,
                want: {
                    ids,
                    total: want.total,
                    ...(want.facets === undefined ? {} : { facets: want.facets }),
                    ...(hits
                        ? {
                            hits: ids.map((id: string) => ({
                                matchedIn: want.matchedIn?.[id] ?? [],
                                ...(near === null ? {} : { distance: data.distances[near][id] }),
                            })),
                        }
                        : {}),
                },
            });
            return [{
                query,
                model: at.model,
                collection: at.collection,
                request: joined(c.input.words, c.input.filter, order, page),
            }];
        });
        if (requests.length === 0) continue;
        const input = { ...at, rows: { [at.model]: query.endsWith('-tuned') ? tuned : data.rows }, requests };
        judgeProduct('search', wanted, await askApp(files, PRODUCT, input, queryEnv()));
    }
};

// blueprint-test: V.search-sample
Deno.test('V.search-sample', () => {
    const suite = load('search');
    return searchProduct(suite.data.sample, suite);
});

// blueprint-test: V.search
Deno.test({
    name: 'V.search: every request',
    ignore: !FULL,
    fn: () => {
        const suite = load('search');
        const of = (lists: Json) => (c: Case) => lists[c.input.query];
        return searchProduct(everyPlace(suite, of(suite.data.orders), of(suite.data.pages)), suite);
    },
});
