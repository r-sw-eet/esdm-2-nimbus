import { assertEquals, assertNotEquals } from '@std/assert';
import { addTime, type Definition, onEvent, onTimer } from '../src/adapter/nimbus/runtime/processManager.ts';
import { mintedId } from '../src/adapter/nimbus/runtime/reaction.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { planProcessManager } from '../src/model/pmPlan.ts';
import { compilePm, pmDefinition } from '../src/adapter/nimbus/pmEmitter.ts';
import { parseFeel } from '../src/feel/parser.ts';

const STARTED = 'trials.account.trial-started';
const SUBSCRIBED = 'trials.account.subscribed';

// The trial-expiry rules of the 0006 example, written out as the emitter compiles them.
const def: Definition = {
    name: 'trial-expiry',
    correlationField: 'id',
    stateDefaults: { id: null, paid: null, outcome: null },
    hasCorrelationProperty: true,
    feed: [STARTED, SUBSCRIBED],
    startsWhen: [STARTED],
    endsWhen: [(s) => s.outcome !== null, (s) => s.paid === false],
    timers: { 'trial-end': { after: { value: 3, unit: 'seconds' }, at: null } },
    reactions: [
        {
            event: STARTED,
            timer: null,
            condition: null,
            set: (_s, e) => ({ paid: e.paid }),
            setTimers: ['trial-end'],
            cancelTimers: [],
            emits: [],
            emit: null,
        },
        {
            event: SUBSCRIBED,
            timer: null,
            condition: null,
            set: () => ({ outcome: 'subscribed' }),
            setTimers: [],
            cancelTimers: [],
            emits: [],
            emit: null,
        },
        {
            event: null,
            timer: 'trial-end',
            condition: null,
            set: () => ({ outcome: 'expired' }),
            setTimers: [],
            cancelTimers: [],
            emits: [{ command: 'move-to-free-plan', type: 'trials.account.move-to-free-plan', identity: 'id' }],
            emit: (s) => [{ id: s.id }],
        },
    ],
};

let n = 0;
const arm = () => `arm-${++n}`;
const started = (position: number, id: string, paid: boolean) => ({
    id: String(position),
    position,
    type: STARTED,
    time: '2026-11-28T10:00:00.000Z',
    data: { id, plan: 'pro', paid },
});

// Catches a timer that counts from now instead of the trigger's recorded time (replays would drift).
Deno.test('a start event creates the instance and arms the timer from the event time', () => {
    const step = onEvent(def, null, started(1, 'a', true), arm)!;
    assertEquals(step.doc.state, { id: 'a', paid: true, outcome: null });
    assertEquals(step.doc.timers['trial-end'].due, '2026-11-28T10:00:03.000Z');
    assertEquals(step.doc.nextDue, '2026-11-28T10:00:03.000Z');
    assertEquals(step.doc.retired, false);
});

// Catches retirement that keeps the timer armed: a free trial would still move to the free plan.
Deno.test('an instance that ends in its first step retires and cancels its timers', () => {
    const step = onEvent(def, null, started(1, 'c', false), arm)!;
    assertEquals(step.doc.retired, true);
    assertEquals(step.doc.timers, {});
    assertEquals(step.doc.retiredAt, 1);
});

// Catches a firing that skips the arming id check, and an emit that reads the old state.
Deno.test('a firing applies once, emits with a deterministic id, and a stale firing is dropped', () => {
    const first = onEvent(def, null, started(1, 'a', true), arm)!;
    const armingId = first.doc.timers['trial-end'].armingId;
    assertEquals(onTimer(def, first.doc, 'trial-end', 'not-the-arming', arm), null);
    const fired = onTimer(def, first.doc, 'trial-end', armingId, arm)!;
    assertEquals(fired.commands, [{
        id: `trial-expiry:a:${armingId}:0`,
        command: 'move-to-free-plan',
        type: 'trials.account.move-to-free-plan',
        data: { id: 'a' },
    }]);
    assertEquals(fired.doc.retired, true);
    assertEquals(onTimer(def, fired.doc, 'trial-end', armingId, arm), null);
});

// Catches an idempotency check that is missing (a redelivered event would apply twice).
Deno.test('an event at or below the stored position is skipped; unknown keys are ignored', () => {
    const first = onEvent(def, null, started(5, 'a', true), arm)!;
    assertEquals(onEvent(def, first.doc, started(5, 'a', true), arm), null);
    assertEquals(
        onEvent(def, null, { id: '6', position: 6, type: SUBSCRIBED, time: '', data: { id: 'x' } }, arm),
        null,
    );
});

// Catches a retired instance that a redelivered start event revives.
Deno.test('a retired instance restarts only on a newer start event', () => {
    const retired = onEvent(def, null, started(3, 'c', false), arm)!.doc;
    assertEquals(onEvent(def, retired, started(3, 'c', false), arm), null);
    assertEquals(onEvent(def, retired, started(9, 'c', true), arm)!.doc.retired, false);
});

// Catches month arithmetic done in milliseconds (31 days is not one month from January 31).
Deno.test('addTime is calendar based in UTC; minted ids are stable', () => {
    assertEquals(addTime('2026-01-31T00:00:00.000Z', 1, 'months'), '2026-03-03T00:00:00.000Z');
    assertEquals(addTime('2026-11-28T10:00:00.000Z', 4, 'weeks'), '2026-12-26T10:00:00.000Z');
    assertEquals(mintedId('pm:a:1:0'), mintedId('pm:a:1:0'));
    assertNotEquals(mintedId('pm:a:1:0'), mintedId('pm:a:1:1'));
});

// Catches a compiler that reads `state.paid` as a field lookup on `state.state`.
Deno.test('compilePm reads the two roots and treats null as a value', () => {
    assertEquals(compilePm(parseFeel('state.outcome != null')), "((state['outcome'] ?? null) !== null)");
    const fn = new Function(
        'state',
        'event',
        'return ' + compilePm(parseFeel('if state.paid then event.plan else "free"')),
    );
    assertEquals(fn({ paid: true }, { plan: 'pro' }), 'pro');
    assertEquals(fn({ paid: null }, { plan: 'pro' }), 'free');
});

// Catches the example model slipping through the gate with an error, or losing its timer reaction.
Deno.test('the 0006 example plans cleanly and emits its timer reaction', async () => {
    const model = createModel(await loadDirectory(new URL('../examples/trials/model', import.meta.url).pathname));
    const result = planProcessManager(model.processManagers[0], model);
    assertEquals(result.errors, []);
    const source = pmDefinition(result.plan!, 'src/process/trialExpiry.process.ts');
    assertEquals(source.includes("timer: 'trial-end'"), true);
    assertEquals(source.includes("emit: (state, _event) => [{ 'id': (state['id'] ?? null) }]"), true);
});

// Catches E5/E6 not firing: a set on an undeclared property and an emit key that is not in emits.
Deno.test('the gate refuses a set of an unknown property and a foreign emit key', async () => {
    const model = createModel(await loadDirectory(new URL('../examples/trials/model', import.meta.url).pathname));
    const pm = model.processManagers[0];
    const broken = {
        ...pm,
        reactions: [{ ...pm.reactions[3], rule: '{ set: { color: "red" }, emit: { "subscribe": { id: state.id } } }' }],
    };
    const errors = planProcessManager(broken as typeof pm, model).errors.join('\n');
    assertEquals(errors.includes('E5'), true);
    assertEquals(errors.includes('E6'), true);
});
