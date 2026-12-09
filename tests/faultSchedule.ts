// The schedule of the fault tests (blueprint/vectors/README.md, "The fault tests"), drawn from a seed.

import type { Json } from './family.ts';

const EVENTS = [
    'opened',
    'opened-due',
    'renewed',
    'renewed-due',
    'renewed-due',
    'held',
    'reminded',
    'overdue',
    'overdue',
    'returned',
];
const FAULTS = ['none', 'again', 'older', 'rival', 'kill', 'lost-send', 'lost-answer', 'halt'];

export type FaultStep = {
    event: string;
    instance: string;
    at: number;
    fault: string;
    after?: number;
    repair?: 'retry' | 'skip';
};

export const schedule = (seed: number): FaultStep[] => {
    let x = seed;
    const pick = (n: number): number => {
        x = (x * 48271) % 2147483647;
        return x % n;
    };
    for (let i = 0; i < 10; i++) pick(1);
    return Array.from({ length: 16 }, (_, i) => {
        const instance = ['i1', 'i2'][pick(2)];
        const event = EVENTS[pick(10)];
        const fault = FAULTS[pick(8)];
        const k = pick(10);
        return {
            event,
            instance,
            at: i + 1,
            fault,
            ...(fault === 'kill' ? { after: k % 5 } : {}),
            ...(fault === 'halt' ? { repair: k % 2 === 0 ? 'retry' as const : 'skip' as const } : {}),
        };
    });
};

/** The event `at` n as `pm-sequence` and `pm-schedule` build it from their data. */
export const feedEvent = (events: Json, name: string, instance: string, at: number): Json => ({
    id: String(at),
    position: at,
    type: events[name].type,
    time: `2026-01-01T00:00:${String(at).padStart(2, '0')}.000Z`,
    data: { id: instance, ...events[name].data },
});

/** Runs a schedule without its faults through the pure steps of a generated app (`onEvent`, `onTimer`). */
export const PURE_RUN = `const pureRun = (def: any, steps: any[]): any => {
    const records = new Map<string, any>();
    const sent: any[] = [];
    const skipped: string[] = [];
    for (const { step, event } of steps) {
        let doc = records.get(step.instance) ?? null;
        const first = onEvent(def, doc, event);
        if (first !== null) doc = first.doc;
        for (;;) {
            if (doc !== null && doc.outbox.length > 0) {
                const [command, ...rest] = doc.outbox;
                if (step.repair === 'skip') skipped.push(command.id);
                else sent.push(command);
                doc = { ...doc, outbox: rest };
                continue;
            }
            const due = Object.entries<any>(doc?.timers ?? {}).find(([, t]) => Date.parse(t.due) <= Date.now());
            if (due === undefined) break;
            doc = onTimer(def, doc, due[0], due[1].armingId)!.doc;
        }
        if (doc !== null) records.set(step.instance, doc);
    }
    return {
        steps: steps.map((s) => s.step), sent, skipped,
        records: ['i1', 'i2'].flatMap((i) => records.has(i) ? [records.get(i)] : []),
    };
};`;
