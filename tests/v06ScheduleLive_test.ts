// Recurring jobs in a running app on real stores, both targets (R17-8, R17-10, R17-12, R17-13): the worker's scheduler
// with `every 1m`, two workers on one store, the dev door with its run line, and `/health` after a failed run.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, BOTH, withApp } from './live.ts';
import { type Answer, bearer, call, claims, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { jobsApp } from './v06ScheduleKit.ts';

const key = await signer('EdDSA');
const clerk = await key.sign(claims({ sub: 'u-clerk', tenant: 'c-a', roles: ['clerk'], aud: 'jobs-test' }));

const TICKETS = ['t-1', 't-2', 't-3'];

const REPLAYED = 'replayed: (body: Row, causation: string): Promise<boolean> => ';

/** The app with its schedule replaced and, for `failing`, a row that fails on the due times of that year. */
const scheduleApp = async (target: TargetName, schedule: string, failing: string | null = null) => {
    const files = await jobsApp(target);
    let text = files.get('src/schedules.ts')!.replace("'0 3 * * * UTC'", `'${schedule}'`);
    assert(text.includes(REPLAYED));
    if (failing !== null) {
        text = text.replace(
            REPLAYED,
            REPLAYED + `body['id'] === 't-fail' && causation.includes(':${failing}-') ` +
                "? Promise.reject(new Error('the test breaks this row')) : ",
        );
    }
    files.set('src/schedules.ts', text);
    return files;
};

const scheduleLive = (
    name: string,
    schedule: string,
    failing: string | null,
    test: (app: App) => Promise<void>,
): void => {
    for (const target of BOTH) {
        Deno.test(`${target}: ${name}`, async () => {
            await withApp(target, {
                files: replaceWith(await scheduleApp(target, schedule, failing)),
                env: { AUTH_PUBLIC_KEY: key.publicPem, DEV_CONSOLE: 'true' },
            }, test);
        });
    }
};

const until = async (what: string, ask: () => Promise<boolean>, ms = 60_000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!(await ask())) {
        if (Date.now() > deadline) throw new Error(`waited ${ms} ms for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};

const openTickets = async (url: string, ids: string[]): Promise<void> => {
    for (const id of ids) {
        const answer = await postJson(`${url}/desk/open-ticket`, { id }, bearer(clerk));
        assertEquals(answer.status, 200, answer.text);
    }
    await until('the rows', async () => {
        const answer = await call(`${url}/desk/list-tickets?pageSize=200`, { headers: bearer(clerk) });
        return answer.status === 200 && answer.body.total === ids.length;
    });
};

/** The `closed` events of the tickets, with their callers and causations, read from the store. */
const closedEvents = async (app: App, ids: string[]): Promise<{ id: string; caller: unknown; causation: unknown }[]> =>
    await app.ask(
        `
import { causedBy, load, storeEventToNimbusEvent } from './src/eventstore/store.ts';
await boot('api');
const out = [];
for (const id of input) {
    for await (const raw of load('/ticket/' + id)) {
        const event = storeEventToNimbusEvent(raw);
        if (event.type.endsWith('.closed')) out.push({ id, caller: event.caller ?? null, causation: causedBy(raw) });
    }
}
return out;`,
        ids,
    );

const runAt = (url: string, at: string, actor = 'closer'): Promise<Answer> =>
    postJson(`${url}/_dev/run-schedule`, { actor, at });

// blueprint-test: R17-12.run-line-and-health
scheduleLive(
    'a run ends in its line; a failed run puts the actor under degraded until a clean run',
    '0 3 29 2 * UTC',
    '2028',
    async (app) => {
        const api = await serve(app, {}, 'all');
        try {
            await openTickets(api.url, ['t-1', 't-2', 't-fail']);
            const first = await runAt(api.url, '2028-02-29T03:00:00Z');
            assertEquals(first.status, 200, first.text);
            assertEquals(first.body, {
                actor: 'closer',
                command: 'close-ticket',
                due: '2028-02-29T03:00:00.000Z',
                rows: 3,
                sent: 2,
                repeated: 0,
                refused: 0,
                failed: 1,
            });
            await until('the run line', () =>
                Promise.resolve(
                    api.output().includes(
                        'scheduled closer close-ticket due=2028-02-29T03:00:00.000Z rows=3 sent=2 repeated=0 refused=0 failed=1',
                    ),
                ));
            const health = await call(`${api.url}/health`);
            assertEquals(health.status, 200);
            assert(
                health.body.degraded.some((d: Record<string, unknown>) =>
                    d.id === 'schedule:closer' && d.since === '2028-02-29T03:00:00.000Z' &&
                    d.error === '1 commands failed'
                ),
                JSON.stringify(health.body.degraded),
            );
            // R17-14: the dev list names the schedule, the command, the query and the last run.
            const listed = await call(`${api.url}/_dev/schedules`);
            assertEquals(listed.body.items.length, 1);
            const [item] = listed.body.items;
            assertEquals([item.actor, item.schedule, item.command, item.query], [
                'closer',
                '0 3 29 2 * UTC',
                'close-ticket',
                'open-tickets',
            ]);
            assertEquals([item.last.due, item.last.sent, item.last.failed], ['2028-02-29T03:00:00.000Z', 2, 1]);
            assert(Date.parse(item.next) > Date.now());
            // R17-9, R17-10: each closed ticket once, by the system actor, with the causation of its row.
            const closed = await closedEvents(app, ['t-1', 't-2', 't-fail']);
            assertEquals(closed.map((e) => e.id).sort(), ['t-1', 't-2']);
            for (const e of closed) {
                assertEquals(e.causation, `schedule:closer:2028-02-29T03:00:00.000Z:${e.id}`);
                assertEquals(e.caller, { subject: null, tenant: null, system: 'closer' });
            }
            // R17-13: a time off the schedule and an actor without one.
            const off = await runAt(api.url, '2028-02-29T04:00:00Z');
            assertEquals([off.status, off.body.details.issues[0].path], [400, ['at']]);
            const human = await runAt(api.url, '2028-02-29T03:00:00Z', 'clerk');
            assertEquals([human.status, human.body.details.issues[0].path], [400, ['actor']]);
            // A clean run of a later due time ends the degraded entry.
            const clean = await runAt(api.url, '2032-02-29T03:00:00Z');
            assertEquals([clean.body.sent, clean.body.failed], [1, 0], clean.text);
            const after = await call(`${api.url}/health`);
            assert(!after.body.degraded.some((d: Record<string, unknown>) => d.id === 'schedule:closer'), after.text);
        } finally {
            await api.stop();
        }
    },
);

// blueprint-test: R17-8.no-catch-up
// blueprint-test: R17-10.two-workers
scheduleLive(
    'two workers run every due time after their start once, write each event once; the api runs none',
    'every 1m',
    null,
    async (app) => {
        const startedAt = Date.now();
        // The api is ready once a worker has fixed the start positions.
        const workers = [app.start('worker'), app.start('worker')];
        let api: Awaited<ReturnType<typeof serve>> | null = null;
        try {
            api = await serve(app, {}, 'api');
            await openTickets(api.url, TICKETS);
            await until('three closed tickets', async () => (await closedEvents(app, TICKETS)).length >= 3, 150_000);
            // A worker that runs late would write a second event now.
            await new Promise((resolve) => setTimeout(resolve, 3_000));
            const closed = await closedEvents(app, TICKETS);
            assertEquals(closed.map((e) => e.id).sort(), TICKETS);
            for (const worker of workers) {
                const dues = [...worker.output().matchAll(/scheduled closer close-ticket due=(\S+)/g)].map((m) => m[1]);
                assert(dues.length > 0, worker.output());
                // No catch-up: every due time a worker ran lies after its start.
                for (const due of dues) assert(Date.parse(due) > startedAt, `${due} is before the start`);
            }
            assert(!api.output().includes('scheduled closer'), 'the api role ran the scheduler');
        } finally {
            await Promise.all([api?.stop(), ...workers.map((worker) => worker.stop())]);
        }
    },
);
