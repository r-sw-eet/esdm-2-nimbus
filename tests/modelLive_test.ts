import { assertEquals } from '@std/assert';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { familyApp, type Json, VECTORS, writeFiles } from './family.ts';
import { BOTH, live, type Options } from './live.ts';
import { aggregate, at, command, event, modelOf, policy, readModel, STRING } from './models.ts';

// What the elements of a model mean in the app: lifecycles, rows, reactions, scenarios and FEEL in every place.

const NO_EVENTS: Options = { events: false };

const lifecycles = async (yaml: string): Promise<Json> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-model-' });
    try {
        await Deno.writeTextFile(`${dir}/model.esdm.yaml`, yaml);
        const [task] = createModel(await loadDirectory(dir)).boundedContexts[0].aggregates;
        return Object.fromEntries([...task.commands, ...task.events].map((e: Json) => [e.name, e.lifecycle]));
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const tasks = (renamed: Json = {}): string =>
    modelOf(
        aggregate('task', { title: STRING }),
        event('task', 'task-added', { title: STRING }),
        event('task', 'task-renamed', { title: STRING }, renamed),
        event('task', 'task-deleted'),
        command('task', 'add-task', 'task-added', { title: STRING }),
        command('task', 'rename-task', 'task-renamed', { title: STRING }),
        command('task', 'delete-task', 'task-deleted'),
    );

// blueprint-test: R7-1.event-has-the-lifecycle-of-its-command
Deno.test('an event has the lifecycle of its command, and its own annotation wins', async () => {
    const plain = {
        'add-task': 'create',
        'rename-task': 'mutate',
        'delete-task': 'delete',
        'task-added': 'create',
        'task-renamed': 'mutate',
        'task-deleted': 'delete',
    };
    assertEquals(await lifecycles(tasks()), plain);
    assertEquals(await lifecycles(tasks({ lifecycle: 'delete' })), { ...plain, 'task-renamed': 'delete' });
});

const MORE_ROWS = `---
apiVersion: schema.esdm.io/core/v1
kind: event
name: renamed
scope: { domain: accounts, boundedContext: identity, aggregate: user }
data:
  type: object
  properties: { id: { type: string }, name: { type: string } }
  required: [id, name]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: rename-user
scope: { domain: accounts, boundedContext: identity, aggregate: user }
data:
  type: object
  properties: { id: { type: string }, name: { type: string } }
  required: [id, name]
publishes: [renamed]
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: removals
scope: { domain: accounts, boundedContext: identity }
paradigm: tabular
schema:
  type: object
  properties: { id: { type: string }, email: { type: string } }
  required: [id, email]
projections:
  - { boundedContext: identity, aggregate: user, event: removed, rule: Insert a row with id and email. }
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: names
scope: { domain: accounts, boundedContext: identity }
paradigm: tabular
schema:
  type: object
  properties: { id: { type: string }, name: { type: string } }
  required: [id, name]
projections:
  - { boundedContext: identity, aggregate: user, event: renamed, rule: Keep the row. }
  - { boundedContext: identity, aggregate: user, event: registered, rule: Keep the row. }
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-users
`;

// blueprint-test: R7-1.rows-follow-anchor-and-delete
live('the first create inserts, else the first event; a delete event removes unless it is the anchor', {
    ...NO_EVENTS,
    example: '0007-dynamic-consistency-boundary',
    edits: [{
        file: 'model/users.esdm.yaml',
        from: '---\napiVersion: schema.esdm.io/core/v1\nkind: query\nname: list-users\n',
        to: MORE_ROWS,
    }],
}, async (app) => {
    const got = await app.ask(`import { subscriptions } from './src/wiring.ts';
(await import('./src/mongodb.ts')).initMongoDB();
const rows = async (name) => await (await coll(name)).find({}, { sort: { id: 1 } }).toArray();
const seen = [];
const given = [
    ['registered', { id: 'u1', email: 'a@x', name: 'A', status: 'active' }],
    ['renamed', { id: 'u1', name: 'B' }],
    ['renamed', { id: 'u2', name: 'C' }],
    ['removed', { id: 'u1', email: 'a@x', status: 'removed' }],
];
for (const [i, [name, data]] of given.entries()) {
    const event = storeEvent('accounts.user.' + name, '/user/' + data.id, data, i + 1);
    for (const s of subscriptions) if (s.types.includes(event.type)) await s.handle(event);
    seen.push({
        users: (await rows('rm_users')).map((r) => r.id),
        removals: (await rows('rm_removals')).map((r) => r.id),
        names: (await rows('rm_names')).map((r) => [r.id, r.name]),
    });
}
return seen;`);
    assertEquals(got, [
        { users: ['u1'], removals: [], names: [['u1', 'A']] },
        { users: ['u1'], removals: [], names: [['u1', 'B']] },
        { users: ['u1'], removals: [], names: [['u1', 'B']] },
        { users: [], removals: ['u1'], names: [['u1', 'B']] },
    ]);
});

// blueprint-test: R7-2.default-source-is-the-domain
live('the source of an event is the domain', { example: '0008-query-parameters' }, async (app) => {
    const got = await app.ask(
        `await boot();
await started();
const { status } = await post('/listing/list-company', input);
return { status, sources: (await events()).map((e) => [e.type, e.source]) };`,
        {
            id: 'a',
            slug: 'a',
            name: 'A',
            city: 'Olda',
            district: 'ML',
            branchCodes: ['25'],
            listedOn: '2026-01-01',
        },
    );
    assertEquals(got, {
        status: 200,
        sources: [['directory.company.listed', 'https://esdm-extensions.io/directory']],
    });
});

// blueprint-test: R7-3.clock-texts
live('today and now are UTC texts', { ...NO_EVENTS, env: { TZ: 'Pacific/Auckland' } }, async (app) => {
    // 12:30 UTC is the next day there; the entry's moment is the afternoon of the same one.
    const got = await app.ask(`import * as feel from './src/shared/feel.ts';
const Real = Date;
const stand = (text) => { globalThis.Date = class extends Real { constructor(...a) { super(...(a.length > 0 ? a : [text])); } static now() { return Real.parse(text); } }; };
const at = (text) => { stand(text); return [feel.today(), feel.now()]; };
return { zone: new Real('2026-03-01T04:05:06.070Z').getHours(), clocks: ['2026-03-01T04:05:06.070Z', '2026-03-01T12:30:00.000Z'].map(at) };`);
    assertEquals(got, {
        zone: 17,
        clocks: [['2026-03-01', '2026-03-01T04:05:06.070Z'], ['2026-03-01', '2026-03-01T12:30:00.000Z']],
    });
});

// blueprint-test: P0001.transition-events-set-the-state
live('every transition event sets the state', { ...NO_EVENTS }, async (app) => {
    const got = await app.ask(`import { fold } from './src/write/circulation/loan/core/domain/loan.state.ts';
const all = ['loan-opened', 'loan-renewed', 'loan-overdue', 'loan-returned'].map((name) => ({ type: 'library.loan.' + name, data: { id: 'l1' } }));
return all.map((_, i) => fold('l1', all.slice(0, i + 1)).status);`);
    assertEquals(got, ['on-loan', 'on-loan', 'overdue', 'returned']);
});

const FEE_MAPPING = `metadata:
  annotations:
    esdm-extensions.io/mapping: '{ id: readerId, reason: "unpaid fee" }'
`;
const CHARGED = `import { onBlockOnFee } from './src/policies/blockOnFee.policy.ts';
(await import('./src/mongodb.ts')).initMongoDB();
(await import('./src/write/commandRouter.ts')).initCommandRouter();
const sent = recordCommands();
await onBlockOnFee(storeEvent('library.fine.fine-charged', '/fine/f1', { id: 'f1', loanId: 'l1', readerId: 'r1', amount: 200, status: 'open' }, 1));
return sent.map((c) => [c.type, c.data]);`;
const BLOCK_REASON = `    reason: { type: string }
  required: [id, reason]
publishes:
  - reader-blocked`;
const mappedTo = (mapping: string | null): Options => ({
    ...NO_EVENTS,
    edits: [{
        file: 'model/members.esdm.yaml',
        from: FEE_MAPPING,
        to: mapping === null ? '' : FEE_MAPPING.replace(/'.*'/, `'${mapping}'`),
    }, {
        file: 'model/members.esdm.yaml',
        from: BLOCK_REASON,
        to: BLOCK_REASON.replace('type: string }\n  required', 'type: string, default: "unpaid fee" }\n  required'),
    }],
});

// blueprint-test: P0005.default-mapping-changes-nothing
for (
    const [name, mapping] of [['without a mapping', null], ['with a mapping of the same names', '{ id: id }']] as const
) {
    live(`${name} the command takes the fields of the same name`, mappedTo(mapping), async (app) => {
        assertEquals(await app.ask(CHARGED), [['library.reader.block-reader', { id: 'f1', reason: 'unpaid fee' }]]);
    });
}

// blueprint-test: P0005.mapped-identity-is-the-target
live('a mapped identity is the target of the command', {}, async (app) => {
    const got = await app.ask(`await boot();
await started();
await append('library.reader.reader-registered', '/reader/r1', { id: 'r1', name: 'R', email: 'r@x' });
await append('library.reader.card-issued', '/reader/r1', { id: 'r1' });
const sent = onCommand(() => {});
await feed('policy_block_on_fee_1');
for (const id of ['f1', 'f2']) await append('library.fine.fine-charged', '/fine/' + id, { id, loanId: 'l', readerId: 'r1', amount: 1 });
await settled('policy_block_on_fee_1');
return { targets: sent.map((c) => c.data.id), blocked: (await events('library.reader.reader-blocked')).map((e) => [e.subject, e.data.id, e.data.reason]) };`);
    assertEquals(got, { targets: ['r1', 'r1'], blocked: [['/reader/r1', 'r1', 'unpaid fee']] });
});

// blueprint-test: P1001-2.row-key-is-the-declared-field
live('the key of a row is the declared field', {
    ...NO_EVENTS,
    model: modelOf(
        aggregate('invoice', { invoiceNumber: STRING }),
        event('invoice', 'invoice-raised', { invoiceNumber: STRING }),
        event('invoice', 'invoice-printed'),
        command('invoice', 'raise-invoice', 'invoice-raised', { invoiceNumber: STRING }),
        command('invoice', 'print-invoice', 'invoice-printed'),
        readModel('invoices', { invoiceNumber: STRING }, [['invoice', 'invoice-raised', 'Insert a row.']]),
    ),
}, async (app) => {
    const got = await app.ask(`import { subscriptions } from './src/wiring.ts';
await boot();
await ensure('invoices_1');
const [invoices] = subscriptions;
const rows = async () => (await (await coll('rm_invoices')).find({}).toArray()).map((r) => r.invoiceNumber);
const raised = storeEvent('lab.invoice.invoice-raised', '/invoice/i1', { id: 'i1', invoiceNumber: 'R-7' }, 1);
const printed = storeEvent('lab.invoice.invoice-printed', '/invoice/i1', { id: 'i1' }, 2);
await invoices.handle(raised);
const first = await rows();
await invoices.handle(printed);
return { first, second: await rows(), taken: invoices.types };`);
    assertEquals(got, { first: ['R-7'], second: ['R-7'], taken: ['lab.invoice.invoice-raised'] });
});

// blueprint-test: P1001-5.model-scenarios-hold
for (const target of BOTH) {
    for (const example of ['orders', 'todo', 'manufacturing']) {
        Deno.test(`${target}: every scenario of ${example} holds`, async () => {
            const folder = new URL(`../examples/${example}/model`, import.meta.url).pathname;
            const scenarios = (await loadDirectory(folder) as Json[])
                .filter((d) => d.kind === 'feature').flatMap((d) => d.scenarios.map((s: Json) => s.name));
            const dir = await writeFiles(await familyApp(example, target));
            try {
                const out = await new Deno.Command(Deno.execPath(), {
                    args: ['test', '-A', '--reporter=tap', 'tests/'],
                    cwd: dir,
                    env: { NO_COLOR: '1' },
                }).output();
                const text = new TextDecoder().decode(out.stdout);
                const passed = [...text.matchAll(/^ok \d+ - (.*?)(?: #.*)?$/gm)].map((m) => m[1]);
                assertEquals([out.code, passed.length], [0, scenarios.length], text);
                assertEquals(scenarios.filter((s) => !passed.some((p) => p.includes(s))), []);
                assertEquals(scenarios.length > 0, true);
            } finally {
                await Deno.remove(dir, { recursive: true });
            }
        });
    }
}

// blueprint-test: P1002-7.policy-without-read-models-has-a-cursor
live('a policy has a cursor in a model without a read model', {
    model: modelOf(
        aggregate('task'),
        event('task', 'task-added'),
        command('task', 'add-task', 'task-added'),
        aggregate('note'),
        event('note', 'note-written'),
        command('note', 'create-note', 'note-written', {}),
        policy(
            'note-on-task',
            at('task', { event: 'task-added' }),
            at('note', { command: 'create-note' }),
            { mapping: '{ id: id }' },
        ),
    ),
}, async (app) => {
    const got = await app.ask(`import { SUBSCRIPTION_IDS } from './src/names.ts';
await boot();
await append('lab.task.task-added', '/task/t0', { id: 't0' });
await started();
const before = await cursor('policy_note_on_task_1');
const head = Number(await (await import('./src/eventstore/store.ts')).head());
await feed('policy_note_on_task_1');
await append('lab.task.task-added', '/task/t1', { id: 't1' });
await until(async () => (await events('lab.note.note-written')).length > 0);
await settled('policy_note_on_task_1');
return { ids: SUBSCRIPTION_IDS, atEnd: before === head, moved: await cursor('policy_note_on_task_1') > head, notes: (await events('lab.note.note-written')).map((e) => e.causation.split(':')[0]),
    listed: (await ops('status')).answer.subscriptions.map((s) => s.id) };`);
    assertEquals(got, {
        ids: ['policy_note_on_task_1'],
        atEnd: true,
        moved: true,
        notes: ['policy_note_on_task_1'],
        listed: ['policy_note_on_task_1'],
    });
});

const CASES: Json[] = JSON.parse(await Deno.readTextFile(`${VECTORS}feel.json`)).cases;
const OPEN_ENDS = [
    'null-plus',
    'count-of-null',
    'null-not-equals-number',
    'null-equals-null-field',
    'text-not-equal-number',
    'false-before-true',
    'date-time-plus-days',
    'date-stays-a-date',
    'sum-of-three-tenths',
].map((id, n) => {
    const { input, expect } = CASES.find((c) => c.id === id)!;
    const field = (name: string) => `f${n}${name}`;
    /** The expression with its names under a root (`event.`) or bare. */
    const under = (root: string): string =>
        input.expression.replace(
            /"[^"]*"|\b[a-z]+\b/g,
            (word: string) => word in input.fields ? root + field(word) : word,
        );
    const isPredicate = typeof expect.value === 'boolean';
    return {
        id,
        n,
        value: expect.value,
        types: Object.fromEntries(
            Object.entries(input.fields).map(([name, type]) => [field(name), type === 'any' ? {} : { type }]),
        ),
        data: Object.fromEntries(Object.entries(input.context).map(([name, value]) => [field(name), value])),
        under,
        /** True where the case holds: the place can only answer true or false. */
        asked: (root: string): string =>
            isPredicate ? under(root) : `(${under(root)}) = ${JSON.stringify(expect.value)}`,
        holds: isPredicate ? expect.value : true,
    };
});

const FIELDS = Object.assign({}, ...OPEN_ENDS.map((c) => c.types));

type Places = { guard?: string[]; mapping?: string[]; invariant?: string[]; rule?: string[]; end?: string[] };

const feelModel = ({ guard = [], mapping = [], invariant = [], rule = [], end = [] }: Places): string => {
    const values = (list: string[]): Json => Object.fromEntries(list.map((_, n) => [`v${n}`, {}]));
    const manager = (name: string, set: string[], ends: string): Json => ({
        apiVersion: 'schema.esdm.io/core/v1',
        kind: 'process-manager',
        name,
        metadata: { annotations: { 'esdm-extensions.io/lang': 'feel' } },
        scope: { domain: 'lab' },
        deliveryGuarantee: 'at-least-once',
        idempotency: { owner: 'self', strategy: 'The position of the event.' },
        correlatedBy: { source: 'event-field', field: 'id' },
        state: {
            type: 'object',
            properties: { id: STRING, done: { ...STRING, default: 'no' }, ...FIELDS, ...values(rule) },
        },
        startsWhen: [at('probe', { event: 'probe-added' })],
        endsWhen: [{ name: 'over', condition: ends }],
        reactions: [{ when: at('probe', { event: 'probe-added' }), rule: `{ set: { ${set.join(', ')} } }` }],
    });
    const copied = Object.keys(FIELDS).map((f) => `${f}: event.${f}`);
    return modelOf(
        aggregate('probe', FIELDS),
        event('probe', 'probe-added', FIELDS),
        command('probe', 'add-probe', 'probe-added', FIELDS),
        ...guard.flatMap((_, n) => [
            event('probe', `probe-checked${n}`),
            command('probe', `check-probe${n}`, `probe-checked${n}`),
        ]),
        ...(guard.length === 0 ? [] : [{
            apiVersion: 'schema.esdm.io/state-machine/v1',
            kind: 'state-machine',
            name: 'probe-lifecycle',
            scope: { domain: 'lab', boundedContext: 'work', aggregate: 'probe' },
            initial: 'open',
            states: [{ name: 'open' }],
            transitions: [{ on: 'probe-added', to: 'open' }],
            admits: guard.map((when, n) => ({ command: `check-probe${n}`, from: ['open'], when })),
        }]),
        ...(mapping.length === 0 ? [] : [
            aggregate('copy', values(mapping)),
            event('copy', 'copy-added', values(mapping)),
            command('copy', 'add-copy', 'copy-added', values(mapping)),
            policy('copy-probe', at('probe', { event: 'probe-added' }), at('copy', { command: 'add-copy' }), {
                mapping: `{ ${['id: id', ...mapping.map((m, n) => `v${n}: ${m}`)].join(', ')} }`,
            }),
        ]),
        ...invariant.map((rule, n) => ({
            apiVersion: 'schema.esdm.io/core/v1',
            kind: 'dynamic-consistency-boundary',
            name: `limit${n}`,
            metadata: { annotations: { 'esdm-extensions.io/lang': 'feel' } },
            scope: { domain: 'lab', boundedContext: 'work' },
            identifiedBy: [{ name: 'probe', source: 'command-payload', field: 'id' }],
            consults: [at('probe', { event: 'probe-added', criteria: 'event.id = probe' })],
            invariants: [{ name: `holds${n}`, rule }],
        })),
        ...(rule.length === 0 ? [] : [manager('values', rule.map((r, n) => `v${n}: ${r}`), 'state.done = "yes"')]),
        ...end.map((condition, n) => manager(`end${n}`, copied, condition)),
        readModel('probes', { id: STRING }, [['probe', 'probe-added', 'Insert a row.']]),
    );
};

// blueprint-test: R7-15.open-ends-hold-in-every-path
live('the open ends of FEEL are the same in every place', {
    ...NO_EVENTS,
    model: feelModel({
        guard: OPEN_ENDS.map((c) => c.asked('')),
        mapping: OPEN_ENDS.map((c) => c.under('')),
        // The fields of the one event stand in the condition of a filter.
        invariant: OPEN_ENDS.map((c) => `count(events[${c.asked('data.')}]) = 1`),
        rule: OPEN_ENDS.map((c) => c.under('event.')),
        end: OPEN_ENDS.map((c) => c.asked('state.')),
    }),
}, async (app) => {
    const got = await app.ask(
        `import { onEvent } from './src/process/core.ts';
import { check } from './src/write/boundaries.ts';
(await import('./src/write/commandRouter.ts')).initCommandRouter();
const sent = recordCommands();
const data = { id: 'p1', ...input.data };
const count = input.count;
const all = Array.from({ length: count }, (_, n) => n);
const guard = await Promise.all(all.map(async (n) => {
    const decide = (await import('./src/write/work/probe/core/commands/checkProbe' + n + '.command.ts'))['decideCheckProbe' + n];
    try { decide({ ...data, status: 'open' }, { source: 'https://it', correlationid: 'c', data: { id: 'p1' } }); return true; }
    catch (error) { if (error.details?.errorCode !== 'GUARD_VIOLATION') throw error; return false; }
}));
await (await import('./src/policies/copyProbe.policy.ts')).onCopyProbe(storeEvent('lab.probe.probe-added', '/probe/p1', data, 1));
const mapping = all.map((n) => sent[0].data['v' + n] ?? null);
const invariant = all.map((n) => check({ boundary: 'limit' + n, keys: { probe: 'p1' }, clauses: [{ type: 'lab.probe.probe-added', data: {} }] }, [{ type: 'lab.probe.probe-added', data }], []) === null);
const step = async (name) => {
    const def = (await import('./src/process/' + name + '.process.ts'))[name + 'ProcessManager'];
    return onEvent(def, null, { id: '1', position: 1, type: 'lab.probe.probe-added', time: '2026-01-01T00:00:00.000Z', data }).doc;
};
const values = (await step('values')).state;
return { guard, mapping, invariant, rule: all.map((n) => values['v' + n] ?? null), end: await Promise.all(all.map(async (n) => (await step('end' + n)).retired)) };`,
        { count: OPEN_ENDS.length, data: Object.assign({}, ...OPEN_ENDS.map((c) => c.data)) },
    );
    const named = (list: Json[]) => Object.fromEntries(OPEN_ENDS.map((c, n) => [c.id, list[n]]));
    const holds = named(OPEN_ENDS.map((c) => c.holds));
    const values = named(OPEN_ENDS.map((c) => c.value));
    // A mapping and a rule give the value itself; where an order or comparison gives null, the value is null.
    const asValue = (list: Json[]) =>
        named(list.map((v, n) => typeof OPEN_ENDS[n].value === 'boolean' ? v ?? false : v));
    assertEquals({
        guard: named(got.guard),
        mapping: asValue(got.mapping),
        invariant: named(got.invariant),
        rule: asValue(got.rule),
        end: named(got.end),
    }, { guard: holds, mapping: values, invariant: holds, rule: values, end: holds });
});

// blueprint-test: R7-15.open-ends-hold-in-every-path
Deno.test('NOT in capital letters is refused in every place', async () => {
    const flag = Object.keys(OPEN_ENDS.find((c) => c.id === 'false-before-true')!.types)[0];
    const written = (not: string): Places[] => [
        { guard: [`${not}(${flag})`] },
        { mapping: [`${not}(${flag})`] },
        { invariant: [`${not}(count(events) = 2)`] },
        { rule: [`${not}(event.${flag})`] },
        { end: [`${not}(state.${flag})`] },
    ];
    const dir = await Deno.makeTempDir({ prefix: 'esdm-not-' });
    const generated = async (place: Places, target: string) => {
        await Deno.remove(`${dir}/out`, { recursive: true }).catch(() => {});
        await Deno.mkdir(`${dir}/model`, { recursive: true });
        await Deno.writeTextFile(`${dir}/model/model.esdm.yaml`, feelModel(place));
        const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
            args: ['run', '-A', new URL('../src/main.ts', import.meta.url).pathname, 'generate', dir]
                .concat('--skip-lint', '--target', target, '--model', `${dir}/model`, '--out', `${dir}/out`),
            env: { NO_COLOR: '1' },
        }).output();
        const said = [stdout, stderr].map((b) => new TextDecoder().decode(b)).join('');
        const written = await Deno.stat(`${dir}/out`).then(() => true, () => false);
        return { code, written, syntax: said.includes('Expected eof, got "("'), said };
    };
    try {
        for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
            for (const place of written('not')) {
                const { code, written, said } = await generated(place, target);
                assertEquals({ code, written }, { code: 0, written: true }, said);
            }
            for (const place of written('NOT')) {
                const { said, ...answer } = await generated(place, target);
                assertEquals(answer, { code: 1, written: false, syntax: true }, JSON.stringify(place) + said);
            }
        }
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

const OPTIONAL = { note: STRING, size: { type: 'integer', default: 7 }, extra: {} };
const manager = (rule: string): Json => ({
    apiVersion: 'schema.esdm.io/core/v1',
    kind: 'process-manager',
    name: 'copies',
    metadata: { annotations: { 'esdm-extensions.io/lang': 'feel' } },
    scope: { domain: 'lab' },
    deliveryGuarantee: 'at-least-once',
    idempotency: { owner: 'self', strategy: 'The position of the event.' },
    correlatedBy: { source: 'event-field', field: 'id' },
    state: { type: 'object', properties: { id: STRING, note: STRING } },
    startsWhen: [at('item', { event: 'item-added' })],
    endsWhen: [{ name: 'over', condition: 'state.note = "over"' }],
    reactions: [{
        when: at('item', { event: 'item-added' }),
        emits: [at('copy', { command: 'add-copy' })],
        rule,
    }],
});
const items = readModel('items', { id: STRING, ...OPTIONAL }, [['item', 'item-added'], ['item', 'item-changed']]);
items.schema.required = ['id'];
const ITEMS = modelOf(
    aggregate('item', OPTIONAL),
    event('item', 'item-added', OPTIONAL),
    command('item', 'add-item', 'item-added', OPTIONAL),
    event('item', 'item-changed', OPTIONAL),
    command('item', 'change-item', 'item-changed', { note: STRING, extra: {} }),
    aggregate('copy', { note: STRING, extra: {} }),
    event('copy', 'copy-added', { note: STRING, extra: {} }),
    command('copy', 'add-copy', 'copy-added', { note: STRING, extra: {} }),
    policy('copy-item', at('item', { event: 'item-added' }), at('copy', { command: 'add-copy' }), {
        mapping: '{ id: id, note: note, extra: extra }',
    }),
    manager('{ emit: { "add-copy": { id: event.id, note: state.note, extra: state.note } } }'),
    items,
);

// blueprint-test: R8-9.absent-optional-field-is-not-stated
live('an absent optional field changes nothing, a present null clears', { ...NO_EVENTS, model: ITEMS }, async (app) => {
    const got = await app.ask(`import { fold } from './src/write/work/item/core/domain/item.state.ts';
import { projectItems } from './src/read/work/items/projections/items.projection.ts';
await boot();
const all = [
    ['added', {}], ['changed', { note: 'a', size: 3, extra: 'x' }], ['changed', {}], ['changed', { extra: null }],
];
const seen = [];
const stored = [];
for (const [i, [name, data]] of all.entries()) {
    const event = storeEvent('lab.item.item-' + name, '/item/i1', { id: 'i1', ...data }, i + 1);
    stored.push(store.storeEventToNimbusEvent(event));
    await projectItems(event);
    const { note, size, extra } = await (await coll('rm_items')).findOne({ id: 'i1' });
    const state = fold('i1', stored);
    seen.push([[note, size, extra], [state.note ?? null, state.size ?? null, state.extra ?? null]]);
}
return seen;
import * as store from './src/eventstore/store.ts';
`);
    assertEquals(got, [[null, 7, null], ['a', 3, 'x'], ['a', 3, 'x'], ['a', 3, null]].map((v) => [v, v]));
});

// blueprint-test: R8-9.mapped-null-leaves-an-optional-field-out
live('a mapping that gives null leaves an optional field out', { ...NO_EVENTS, model: ITEMS }, async (app) => {
    const got = await app.ask(`import { onEvent } from './src/process/core.ts';
import { copiesProcessManager as def } from './src/process/copies.process.ts';
(await import('./src/write/commandRouter.ts')).initCommandRouter();
const sent = recordCommands();
const data = { id: 'i1', extra: null };
await (await import('./src/policies/copyItem.policy.ts')).onCopyItem(storeEvent('lab.item.item-added', '/item/i1', data, 1));
const step = onEvent(def, null, { id: '1', position: 1, type: 'lab.item.item-added', time: '2026-01-01T00:00:00.000Z', data });
return [sent[0].data, step.commands[0].data];`);
    assertEquals(got, Array(2).fill({ id: 'i1', extra: null }));
});

// blueprint-test: R8-17.create-under-admits-is-accepted
live('a create under admits is accepted whatever its entry says', {
    edits: [{
        file: 'model/fine.statemachine.yaml',
        from: 'admits:\n',
        to: 'admits:\n  - { command: charge-fine, from: [paid], when: "amount > 1000000" }\n',
    }],
}, async (app) => {
    const built = await new Deno.Command(Deno.execPath(), {
        args: ['check', 'src/main.ts'],
        cwd: app.dir,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    assertEquals(built.code, 0, new TextDecoder().decode(built.stderr));
    const got = await app.ask(`
await boot();
await started();
const { status } = await post('/fines/charge-fine', { loanId: 'l1', readerId: 'r1', amount: 200 });
return { accepted: status < 300, types: (await events()).map((e) => e.type) };`);
    assertEquals(got, { accepted: true, types: ['library.fine.fine-charged'] });
});
