import { assertEquals } from '@std/assert';
import { feedEvent, PURE_RUN, schedule } from './faultSchedule.ts';
import { type Json, VECTORS } from './family.ts';
import { type App, BOTH, live, withApp } from './live.ts';
import { FULL, seedsOf } from './stores.ts';

// The process engine under faults that a seed draws (blueprint/vectors/README.md, "The fault tests").

const SUITE: Json = JSON.parse(await Deno.readTextFile(`${VECTORS}pm-schedule.json`));

const RUN = `import { AsyncLocalStorage } from 'node:async_hooks';
import { onEvent, onTimer } from './src/process/core.ts';
${PURE_RUN}
const pm = await loanWatch();
const acting = new AsyncLocalStorage();
let engines = 0;
// A module of its own per engine: queues and pauses are not shared, the read store is.
const newEngine = async () => {
    const module = await import('./src/process/engine.ts?engine=' + ++engines);
    const self = { dead: false, writes: 0, dies: null };
    const gone = new Promise((resolve) => self.die = () => { self.dead = true; resolve(); });
    const alive = (task) => Promise.race([acting.run(self, task), gone]);
    return Object.assign(self, {
        give: (event) => alive(() => module.handleFeedEvent(pm.def, 'https://it')(event)),
        tick: () => alive(() => module.tick(pm.def, 'https://it', { newest: () => Promise.resolve(null), reached: () => null, running: () => true })),
    });
};
const forever = new Promise(() => {});
const WRITES = ['updateOne', 'insertOne', 'deleteOne', 'bulkWrite', 'replaceOne'];
onMongo(({ op }) => {
    const engine = acting.getStore();
    if (engine === undefined) return;
    if (!engine.dead && WRITES.includes(op) && engine.dies !== null && engine.writes++ >= engine.dies) engine.die();
    if (engine.dead) return forever;
});

// The receiver: the first receipt of an id takes effect, a later one answers the same.
let effects = new Map();
let sends = new Map();
let skipped = [];
let failing = null;
let failed = 0;
recordCommands((command) => {
    if (acting.getStore()?.dead) return forever;
    const { causationid: id, type, data } = command;
    sends.set(id, [...(sends.get(id) ?? []), JSON.stringify([type, data])]);
    if (effects.has(id)) return {};
    const transient = () => Object.assign(new Error('the receiver is gone'), { transient: true });
    if (failing === 'halt') { failed++; throw new Error('the receiver is broken'); }
    if (failing === 'lost-send') { failing = null; failed++; throw transient(); }
    effects.set(id, { type, data });
    if (failing === 'lost-answer') { failing = null; failed++; throw transient(); }
    return {};
});

const waits = async (id) => {
    const doc = await pm.doc(id);
    if (doc === null || doc.halted) return false;
    return doc.outbox.length > 0 || doc.parked === true || await pm.inbox.countDocuments({ instance: id }) > 0 ||
        Object.values(doc.timers).some((t) => t.due <= new Date().toISOString());
};
const idle = async (engine, id) => {
    const end = performance.now() + 20_000;
    while (!engine.dead && await waits(id)) {
        if (performance.now() > end) throw new Error(id + ' is never idle: ' + JSON.stringify(await pm.doc(id)));
        await engine.tick();
        await wait(2);
        // Past the pause before a command is sent again.
        advance(31_000);
    }
};
const whole = async (engine, event, id) => { await engine.give(event); await idle(engine, id); };

const FAULTS = {
    none: whole,
    again: async (engine, event, id) => { await engine.give(event); await whole(engine, event, id); },
    older: async (engine, event, id, step, steps) => {
        const before = steps[Math.floor(step.at / 2) - 1];
        if (before !== undefined) { await engine.give(before.event); await idle(engine, before.step.instance); }
        await whole(engine, event, id);
    },
    rival: async (engine, event, id) => { const rival = await newEngine(); await Promise.all([whole(engine, event, id), whole(rival, event, id)]); },
    kill: async (engine, event, id, step) => {
        Object.assign(engine, { writes: 0, dies: step.after });
        await whole(engine, event, id);
        engine.dies = null;
        if (!engine.dead) return;
        counts.kill++;
        current = await newEngine();
        await whole(current, event, id);
    },
    'lost-send': async (engine, event, id) => { failing = 'lost-send'; await whole(engine, event, id); counts['lost-send'] += failing === null ? 1 : 0; failing = null; },
    'lost-answer': async (engine, event, id) => { failing = 'lost-answer'; await whole(engine, event, id); counts['lost-answer'] += failing === null ? 1 : 0; failing = null; },
    halt: async (engine, event, id, step) => {
        failing = 'halt';
        failed = 0;
        await whole(engine, event, id);
        const halted = (await pm.doc(id))?.halted ?? null;
        failing = null;
        if (halted === null) return;
        if (failed !== 3 || halted.attempts !== 3) throw new Error('halted after ' + failed);
        counts.halt++;
        await engine.give(event);
        await engine.tick();
        await wait(5);
        const still = (await pm.doc(id)).halted;
        if (JSON.stringify(still) !== JSON.stringify(halted)) throw new Error('the halt changed: ' + JSON.stringify([halted, still]));
        const args = step.repair === 'retry' ? ['retry-instance', 'pm_loan_watch_1', id] : ['skip-instance', 'pm_loan_watch_1', id, halted.command.id];
        const done = input.ops
            ? (await ops(...args)).code === 0
            : (step.repair === 'retry' ? await pm.engine.retryInstance('loan-watch', id) : await pm.engine.skipInstance('loan-watch', id, halted.command.id)).ok;
        if (!done) throw new Error(args.join(' ') + ' was refused');
        if (step.repair === 'skip') skipped.push(halted.command.id);
        await idle(engine, id);
    },
};
const counts = { kill: 0, 'lost-send': 0, 'lost-answer': 0, halt: 0 };
// Arming ids, also those in the ids of commands, by their order of appearance.
const numbered = ({ sent, skipped, records }) => {
    const seen = [];
    const place = (id) => { if (!seen.includes(id)) seen.push(id); return 'arming ' + seen.indexOf(id); };
    const command = (id) => { const [manager, instance, trigger, n] = id.split(':'); return [manager, instance, /^\\d+$/.test(trigger) ? trigger : place(trigger), n].join(':'); };
    return {
        sent: sent.map(({ id, type, data }) => ({ id: command(id), type, data })),
        skipped: skipped.map(command),
        records: records.map(shape).map((r) => ({ ...r, timers: Object.fromEntries(Object.entries(r.timers).sort(([a], [b]) => a < b ? -1 : 1).map(([name, t]) => [name, { ...t, armingId: place(t.armingId) }])) })),
    };
};
const shape = ({ _id, state, position, retired, retiredAt, timers, nextDue, outbox, halted }) => ({ _id, state, position, retired, retiredAt, timers, nextDue, outbox, halted });

let current;
const problems = [];
for (const { seed, steps, expect } of input.runs) {
    await pm.rows.deleteMany({});
    await pm.inbox.deleteMany({});
    effects = new Map();
    sends = new Map();
    skipped = [];
    current = await newEngine();
    const tell = (text, got) => problems.push('seed ' + seed + ' ' + text + ': ' + JSON.stringify(got));
    try {
        for (const { step, event } of steps) {
            const before = (await pm.doc(step.instance))?.position ?? -1;
            await FAULTS[step.fault](current, event, step.instance, step, steps);
            const after = await pm.doc(step.instance);
            if ((after?.position ?? -1) < before) tell('step ' + step.at + ' went back', [before, after]);
            if (after?.halted) tell('step ' + step.at + ' is halted', after.halted);
        }
    } catch (error) { tell('stopped', String(error)); continue; }
    const want = expect ?? pureRun(pm.def, steps);
    const sent = [...effects].map(([id, e]) => ({ id, ...e }));
    const got = numbered({ sent, skipped, records: await pm.rows.find({}, { sort: { _id: 1 } }).toArray() });
    const wanted = numbered(want);
    for (const part of ['sent', 'skipped', 'records']) if (!equal(got[part], wanted[part])) tell(part, { got: got[part], wanted: wanted[part] });
    for (const [id, all] of sends) {
        if (new Set(all).size !== 1) tell('sends of ' + id, all);
        if (!effects.has(id) && !skipped.includes(id)) tell('sent without effect', id);
    }
}
return { problems: problems.slice(0, 10), counts };
function equal(a, b) {
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
    const keys = Object.keys(a);
    return Array.isArray(a) === Array.isArray(b) && keys.length === Object.keys(b).length && keys.every((k) => k in b && equal(a[k], b[k]));
}`;

const prepared = (seed: number): Json =>
    schedule(seed).map((step) => ({
        step,
        event: feedEvent(SUITE.data.events, step.event, step.instance, step.at),
    }));

const faults = async (app: App, runs: Json[], ops: boolean): Promise<void> => {
    const { problems, counts } = await app.ask(RUN, { runs, ops });
    assertEquals(problems, []);
    if (runs.length > 1) assertEquals(Object.entries(counts).filter(([, n]) => n === 0), [], 'a fault never struck');
};

// blueprint-test: P0006-5.faults-of-a-seed-change-nothing
live('the faults of a seed change nothing', { events: false }, (app) =>
    faults(
        app,
        seedsOf(20).map((seed) => ({
            seed,
            steps: prepared(seed),
            expect: SUITE.cases.find((c: Json) => c.input.seed === seed)?.expect.value ?? null,
        })),
        true,
    ));

for (const target of BOTH) {
    // blueprint-test: P0006-5.faults-of-many-seeds-change-nothing
    Deno.test({
        name: `${target}: the faults of 200 seeds change nothing`,
        ignore: !FULL,
        fn: () =>
            withApp(target, { events: false }, async (app) => {
                const seeds = seedsOf(200);
                for (let at = 0; at < seeds.length; at += 25) {
                    const runs = seeds.slice(at, at + 25).map((seed) => ({
                        seed,
                        steps: prepared(seed),
                        expect: null,
                    }));
                    await faults(app, runs, false);
                }
            }),
    });
}
