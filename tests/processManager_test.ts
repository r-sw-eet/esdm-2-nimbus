import { assertEquals, assertNotEquals } from '@std/assert';
import {
    addTime,
    commitDocument,
    type Definition,
    onEvent,
    onTimer,
} from '../src/adapter/nimbus/runtime/processManager.ts';
import { mintedId } from '../src/adapter/nimbus/runtime/reaction.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { planProcessManager } from '../src/model/pmPlan.ts';
import { compilePm, pmDefinition } from '../src/adapter/nimbus/pmEmitter.ts';
import { parseFeel } from '../src/feel/parser.ts';
import { FakeCollection } from './fakeMongo.ts';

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

Deno.test('a stale step neither drops a queued command nor resends a flushed one', async () => {
    const RETURNED = 'trials.account.returned';
    const raceDef: Definition = {
        ...def,
        feed: [...def.feed, RETURNED],
        reactions: [
            ...def.reactions.map((reaction) =>
                reaction.event === SUBSCRIBED
                    ? {
                        ...reaction,
                        emits: [{ command: 'charge-fine', type: 'charge-fine', identity: null }],
                        emit: () => [{ id: 'race' }],
                    }
                    : reaction
            ),
            {
                event: RETURNED,
                timer: null,
                condition: null,
                set: () => ({ outcome: 'returned' }),
                setTimers: [],
                cancelTimers: [],
                emits: [],
                emit: null,
            },
        ],
    };
    const event = (position: number, type: string, extra: Record<string, unknown> = {}) => ({
        id: `${position}`,
        position,
        type,
        time: `2026-11-28T10:00:${String(position).padStart(2, '0')}.000Z`,
        data: { id: 'race', ...extra },
    });
    const base = onEvent(raceDef, null, started(10, 'race', true), arm)!.doc;
    const overdue = onEvent(raceDef, base, event(11, SUBSCRIBED, { plan: 'pro' }), arm)!;
    // Read before the overdue step landed, so its copy of the outbox is empty.
    const staleReturned = onEvent(raceDef, base, event(12, RETURNED), arm)!;
    const outboxIds = () => collection.docs[0].outbox.map((command: { id: string }) => command.id);
    const collection = new FakeCollection('pm_race');

    assertEquals(await commitDocument(collection, overdue, { kind: 'event', position: 11 }), true);
    assertEquals(await commitDocument(collection, staleReturned, { kind: 'event', position: 12 }), true);
    assertEquals(outboxIds(), [overdue.commands[0].id]);

    // Read before the flush, so its copy still holds the sent command.
    // A live row as another worker read it: the command is still queued.
    const readBeforeFlush = { ...staleReturned.doc, retired: false, retiredAt: null, outbox: overdue.doc.outbox };
    const staleAfterFlush = onEvent(raceDef, readBeforeFlush, event(13, RETURNED), arm)!;
    await collection.updateOne({ _id: 'race' }, { $pull: { outbox: { id: overdue.commands[0].id } } });
    assertEquals(await commitDocument(collection, staleAfterFlush, { kind: 'event', position: 13 }), true);
    assertEquals(outboxIds(), []);

    // A step already applied is refused by the position guard and changes nothing.
    assertEquals(await commitDocument(collection, staleReturned, { kind: 'event', position: 12 }), false);
    assertEquals(collection.docs[0].position, 13);
});

const commitOf = async (collection: FakeCollection, step: ReturnType<typeof onEvent>, position: number) =>
    await commitDocument(collection, step!, { kind: 'event', position });

// Catches a step guard without the live check: a step on a halted instance moved it on instead of parking.
Deno.test('a step on a halted instance misses both guards and changes nothing', async () => {
    const collection = new FakeCollection('pm_halted');
    const first = onEvent(def, null, started(1, 'h', true), arm)!;
    assertEquals(await commitOf(collection, first, 1), true);
    const halt = { error: 'x', command: null, event: { id: '9', type: 't' }, attempts: 3, since: 'now' };
    await collection.updateOne({ _id: 'h' }, { $set: { halted: halt } });
    const later = onEvent(def, first.doc, { ...started(2, 'h', true), type: SUBSCRIBED }, arm)!;
    assertEquals(await commitOf(collection, later, 2), false, 'an event step went through on a halted instance');
    const armingId = first.doc.timers['trial-end'].armingId;
    const fired = onTimer(def, first.doc, 'trial-end', armingId, arm)!;
    const guard = { kind: 'timer', position: 1, timer: 'trial-end', armingId } as const;
    assertEquals(await commitDocument(collection, fired, guard), false, 'a timer fired on a halted instance');
    assertEquals(collection.docs[0].position, 1);
    assertEquals(collection.docs[0].outbox, []);
    assertEquals(collection.docs[0].halted, halt);
});

// Catches a timer guard on the position alone: a timer step keeps the position, so two firings both matched.
Deno.test('two workers firing the same due timer queue its command once', async () => {
    const collection = new FakeCollection('pm_timer');
    const first = onEvent(def, null, started(1, 't', true), arm)!;
    await commitOf(collection, first, 1);
    const armingId = first.doc.timers['trial-end'].armingId;
    const guard = { kind: 'timer', position: 1, timer: 'trial-end', armingId } as const;
    const one = onTimer(def, first.doc, 'trial-end', armingId, arm)!;
    const two = onTimer(def, first.doc, 'trial-end', armingId, arm)!;
    assertEquals(await commitDocument(collection, one, guard), true);
    assertEquals(await commitDocument(collection, two, guard), false, 'the second firing of one arming went through');
    assertEquals(collection.docs[0].outbox.length, 1);
});

// Catches a timer guard that needs a stored position: a record without one (another worker, an older release)
// reads as position -1, and an exact match on -1 missed it forever, so its timer never fired.
Deno.test('R6-1.timer-fires-on-record-without-position: the timer guard matches a missing position', async () => {
    const collection = new FakeCollection('pm_no_position');
    const first = onEvent(def, null, started(1, 'p', true), arm)!;
    const armingId = first.doc.timers['trial-end'].armingId;
    const { position: _position, ...planted } = first.doc;
    collection.docs.push(planted as never);
    const fired = onTimer(def, { ...first.doc, position: -1 }, 'trial-end', armingId, arm)!;
    const guard = { kind: 'timer', position: -1, timer: 'trial-end', armingId } as const;
    assertEquals(
        await commitDocument(collection, fired, guard),
        true,
        'the timer of a record without position never fired',
    );
    assertEquals(collection.docs[0].outbox.length, 1);
});

// Catches a first record written without halted and outbox: readers that filter on them never saw it.
Deno.test('a new record starts with halted null and an empty outbox', async () => {
    const collection = new FakeCollection('pm_new');
    assertEquals(await commitOf(collection, onEvent(def, null, started(1, 'n', true), arm), 1), true);
    assertEquals(collection.docs[0].halted, null);
    assertEquals(collection.docs[0].outbox, []);
});

// Catches a step that rewrites a legacy `halted: false` (or drops the outbox of a revived retired instance).
Deno.test('a legacy halted false stays as stored and a revived instance keeps its unsent commands', async () => {
    const collection = new FakeCollection('pm_legacy');
    const owed = { id: 'trial-expiry:l:old:0', command: 'c', type: 't', data: {} };
    collection.docs.push({
        _id: 'l',
        state: { id: 'l', paid: false, outcome: null },
        position: 1,
        retired: true,
        retiredAt: 1,
        timers: {},
        nextDue: null,
        outbox: [owed],
        halted: false,
    });
    const revived = onEvent(def, { ...collection.docs[0], halted: null } as never, started(2, 'l', true), arm)!;
    assertEquals(await commitOf(collection, revived, 2), true);
    assertEquals(collection.docs[0].halted, false);
    assertEquals(collection.docs[0].outbox, [owed]);
    assertEquals(collection.docs[0].position, 2);
});
