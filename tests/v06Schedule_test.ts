// Recurring jobs without stores (0013, R17-4 to R17-15): the cron and every arithmetic against the vector of Python's
// zoneinfo, the lints of the annotations, and one run of the generated scheduler with its stores replaced.

import { assert, assertEquals, assertThrows } from '@std/assert';
import { isDue, nextDue, parseSchedule } from '../src/adapter/nimbus/runtime/cron.ts';
import { scheduleLint } from '../src/lint/v06/schedule.ts';
import { askApp } from './family.ts';
import { jobsApp, jobsModel, MODEL } from './v06ScheduleKit.ts';

type Case = { rule: string; schedule: string; after: string; next: string | null };
const VECTOR = JSON.parse(await Deno.readTextFile(new URL('./v06/cron.json', import.meta.url))) as {
    cases: Case[];
    invalid: { schedule: string; why: string }[];
};

const next = (c: Case): string | null => {
    const at = nextDue(parseSchedule(c.schedule), Date.parse(c.after));
    return at === null ? null : new Date(at).toISOString();
};

const casesOf = (rule: string): Case[] => VECTOR.cases.filter((c) => c.rule === rule);

// blueprint-test: R17-5.cron-next
Deno.test('cron: fields, ranges, steps, lists, either day field and Sunday as 0 and 7 give the vector', () => {
    assert(casesOf('R17-5').length >= 10);
    for (const c of casesOf('R17-5')) assertEquals(next(c), c.next, `${c.schedule} after ${c.after}`);
    for (const { schedule, why } of VECTOR.invalid) assertThrows(() => parseSchedule(schedule), Error, undefined, why);
});

// blueprint-test: R17-6.zone-gaps
Deno.test('cron: a skipped wall time runs after the gap, a repeated one once, in Berlin and New York', () => {
    assert(casesOf('R17-6').some((c) => c.schedule.includes('America/New_York')));
    for (const c of casesOf('R17-6')) assertEquals(next(c), c.next, `${c.schedule} after ${c.after}`);
    // The skipped 02:30 of Berlin's spring day is due at 03:00 summer time, once.
    const berlin = parseSchedule('30 2 * * * Europe/Berlin');
    assert(isDue(berlin, Date.parse('2026-03-29T01:00:00Z')));
    assert(!isDue(berlin, Date.parse('2026-10-25T01:30:00Z')), 'the second 02:30 of the autumn day is due');
});

// blueprint-test: R17-7.every-epoch
Deno.test('every: multiples of N minutes or hours since the epoch, the same after a restart', () => {
    for (const c of casesOf('R17-7')) assertEquals(next(c), c.next, `${c.schedule} after ${c.after}`);
    const seven = parseSchedule('every 7h');
    // Two workers started at different times inside one step agree on the due time.
    assertEquals(
        nextDue(seven, Date.parse('2026-12-16T00:00:01Z')),
        nextDue(seven, Date.parse('2026-12-16T02:59:59Z')),
    );
    assertEquals(nextDue(seven, 0)! % (7 * 3_600_000), 0);
});

/** The gate findings of the model with one edit, beginning with 0013. */
const findings = async (from: string, to: string): Promise<string[]> => {
    assertEquals(MODEL.split(from).length, 2, `the edit "${from}" fits not once`);
    const { model, dir } = await jobsModel(MODEL.replace(from, to));
    try {
        const own = scheduleLint.findings(model);
        return [...model.findings.errors, ...own.errors, ...own.warnings.map((w) => 'W ' + w)]
            .filter((line) => line.includes('0013-'));
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const RUNS = '    esdm-extensions.io/runs: close-ticket\n';
const OVER = '    esdm-extensions.io/runs-over: open-tickets\n';
const MAP = '    esdm-extensions.io/mapping: "{ id: id, closedOn: today() }"\n';

// blueprint-test: R17-4.annotations
Deno.test('lint: two commands in runs, runs-over without runs and an actor missing from a list are refused', async () => {
    assertEquals(await findings('name: jobs\n', 'name: jobs\n'), []);
    const two = await findings(RUNS, '    esdm-extensions.io/runs: close-ticket, open-ticket\n');
    assert(two.some((f) => f.startsWith('0013-E2: actor "closer": runs names 2 commands')), two.join('\n'));
    const noRuns = await findings(RUNS, '');
    assert(noRuns.some((f) => f.startsWith('0013-E2: actor "closer": runs-over and mapping need runs')), noRuns.join());
    const notListed = await findings(
        '    esdm-extensions.io/actors: closer\ndata:',
        '    esdm-extensions.io/actors: clerk\ndata:',
    );
    assert(
        notListed.some((f) => f.startsWith('0013-E3: actor "closer": the command "close-ticket"')),
        notListed.join(),
    );
    const unknown = await findings(RUNS, '    esdm-extensions.io/runs: reopen-ticket\n');
    assert(unknown.some((f) => f.includes('"reopen-ticket" is no command')), unknown.join());
    const human = await findings('type: system', 'type: human');
    assert(human.some((f) => f.startsWith('0013-E2: actor "closer": the schedule annotations sit on a human')));
    const zone = await findings('"0 3 * * * UTC"', '"0 3 * * * Mars/Base"');
    assert(zone.some((f) => f.startsWith('0013-E1: actor "closer"') && f.includes('Mars/Base')), zone.join());
    const field = await findings('closedOn: today()', 'closedOn: today(), note: id');
    assert(field.some((f) => f.startsWith('0013-E4') && f.includes('"note"')), field.join());
    const unfilled = await findings(MAP, '');
    assert(unfilled.some((f) => f.startsWith('0013-E4') && f.includes('"closedOn"')), unfilled.join());
    const noRule = await findings('    esdm-extensions.io/rows: row.status = "open"\n', '');
    assert(noRule.some((f) => f.startsWith('W 0013-W1: actor "closer": the query "open-tickets"')), noRule.join());
    const idle = await findings(RUNS + OVER + MAP, '');
    assertEquals(idle, ['W 0013-W2: actor "closer": a schedule with no runs: the actor wakes and does nothing']);
    const placed = await findings(
        '    esdm-extensions.io/lifecycle: create\n',
        '    esdm-extensions.io/lifecycle: create\n    esdm-extensions.io/schedule: every 5m\n',
    );
    assert(
        placed.some((f) => f.startsWith('0013-E2: command "open-ticket": schedule sits on a command')),
        placed.join(),
    );
});

const app = await jobsApp('nimbus-esdb');

/** A run of the generated scheduler with fake stores; `script` holds the per-test parts. */
const askRun = (script: string, input: unknown = null) =>
    askApp(
        app,
        `
import { Exception, InvalidInputException } from '@nimbus-cqrs/core';
import { runSchedule, startRun, SCHEDULE_ROWS_MAX } from './src/shared/scheduler.ts';
import { SCHEDULES } from './src/schedules.ts';
const spec = { ...SCHEDULES[0], replayed: async (body) => body.id === 'repeat' };
const trail = [];
let clock = Date.parse('2026-12-16T03:00:00.000Z');
const rowsOf = (ids) => ids.map((id) => ({ id, status: 'open' }));
const deps = (over) => ({
    read: async (_spec, caller, page, size) => {
        trail.push('read ' + page);
        return { items: [], total: 0 };
    },
    send: async (_spec, command) => void trail.push(command),
    save: async (_spec, last) => void trail.push({ saved: last }),
    now: () => clock,
    pause: async (ms) => void (clock += ms),
    ...over,
});
${script}`,
        input,
    );

// blueprint-test: R17-8.no-overlap
Deno.test('a due time during a running run of the same actor is skipped; other actors and later runs go on', async () => {
    const answer = await askRun(`
let open;
const gate = new Promise((resolve) => open = resolve);
const slow = deps({ read: async () => { await gate; return { items: [], total: 0 }; } });
const first = startRun(spec, clock, { deadline: clock + 60_000, deps: slow });
const second = startRun(spec, clock + 60_000, { deadline: clock + 120_000, deps: slow });
const other = startRun({ ...spec, actor: 'other' }, clock, { deadline: clock + 60_000, deps: deps({}) });
open();
await first;
await other;
const third = startRun(spec, clock + 120_000, { deadline: clock + 180_000, deps: deps({}) });
return { first: first !== null, second, other: other !== null, third: (await third).due };`);
    assertEquals(answer, { first: true, second: null, other: true, third: '2026-12-16T03:02:00.000Z' });
});

// blueprint-test: R17-9.rows-before-sends
Deno.test('a run reads every page before its first send; rows above SCHEDULE_ROWS_MAX wait for the next run', async () => {
    const answer = await askRun(`
const total = SCHEDULE_ROWS_MAX + 1;
const read = async (_spec, caller, page, size) => {
    trail.push('read ' + page + ' ' + size + ' ' + caller.system + ' ' + caller.subject + ' ' + caller.tenant);
    const ids = [];
    for (let i = (page - 1) * size; i < Math.min(total, page * size); i++) ids.push('t' + i);
    return { items: rowsOf(ids), total };
};
const last = await runSchedule(spec, clock, { deadline: clock + 60_000, deps: deps({ read }) });
const firstSend = trail.findIndex((step) => typeof step === 'object' && step.data !== undefined);
const reads = trail.filter((step) => typeof step === 'string');
return {
    last: { rows: last.rows, sent: last.sent, failed: last.failed },
    readsBeforeSend: trail.slice(0, firstSend).every((step) => typeof step === 'string'),
    reads: reads.length,
    first: reads[0],
    lastSend: trail.filter((step) => step.data !== undefined).at(-1).data.id,
};`);
    assertEquals(answer, {
        last: { rows: 10_000, sent: 10_000, failed: 0 },
        readsBeforeSend: true,
        reads: 50,
        first: 'read 1 200 closer null null',
        lastSend: 't9999',
    });
});

// blueprint-test: R17-11.never-halts
Deno.test('a refused, a failed and a transient row are counted, and the next row is still sent', async () => {
    const answer = await askRun(`
const read = async () => ({ items: rowsOf(['refused', 'broken', 'flaky', 'fine', 'repeat']), total: 5 });
let flaky = 0;
const send = async (_spec, command) => {
    if (command.data.id === 'refused') throw new Exception('CONFLICT', 'no', { errorCode: 'ILLEGAL_TRANSITION' }, 409);
    if (command.data.id === 'broken') throw new Error('the handler broke');
    if (command.data.id === 'flaky') {
        flaky++;
        throw Object.assign(new Error('the store is away'), { transient: true });
    }
    trail.push(command);
};
const last = await runSchedule(spec, clock, { deadline: clock + 10_000, deps: deps({ read, send }) });
const sent = trail.filter((step) => step.data !== undefined);
const { rows, sent: n, repeated, refused, failed } = last;
return { counts: { rows, sent: n, repeated, refused, failed }, flaky, sent, saved: trail.at(-1).saved.failed };`);
    assertEquals(answer.counts, { rows: 5, sent: 1, repeated: 1, refused: 1, failed: 2 });
    assert(answer.flaky > 2, `the transient row was tried ${answer.flaky} times`);
    assertEquals(answer.saved, 2);
    // R17-9, R17-10: the body of the mapping with the day of the due time, the system caller and the causation.
    assertEquals(answer.sent.length, 1);
    const [command] = answer.sent;
    assertEquals(command.data, { id: 'fine', closedOn: '2026-12-16' });
    assertEquals(command.causationid, 'schedule:closer:2026-12-16T03:00:00.000Z:fine');
    assertEquals(command.caller.system, 'closer');
    assertEquals([command.caller.subject, command.caller.tenant, command.caller.actors], [null, null, ['closer']]);
    assertEquals(command.door, true);
});

// blueprint-test: R17-15.mapping-refusal
Deno.test('a mapped body that fails the command checks or names an undeclared field is a refused row', async () => {
    const answer = await askRun(`
import { initCommandRouter } from './src/write/commandRouter.ts';
import { APP_DEPS } from './src/shared/scheduler.ts';
initCommandRouter();
const read = async () => ({ items: rowsOf(['a', 'b']), total: 2 });
const bad = {
    ...spec,
    replayed: async () => false,
    body: (row) => row.id === 'a' ? { id: 'a', closedOn: 'some day' } : { id: 'b', closedOn: '2026-12-16', note: 'x' },
};
const last = await runSchedule(bad, clock, { deadline: clock + 10_000, deps: deps({ read, send: APP_DEPS.send }) });
return { refused: last.refused, failed: last.failed, sent: last.sent };`);
    assertEquals(answer, { refused: 2, failed: 0, sent: 0 });
});
