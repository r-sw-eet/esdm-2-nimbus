// What a caller may do and what it leaves behind (0004): the access rule between load and guards, the caller on
// every event a command writes, and the caller a reaction passes on.

import { getLogger } from '@nimbus-cqrs/core';
import { ANONYMOUS, type Caller, type CallerMeta, callerMeta, callerOf, reactionCaller } from './caller.ts';
import { accessDenied } from './errors.ts';

export { ANONYMOUS, type Caller, callerOf };

/** Raised when an access rule gives no answer: a 500, logged, never a pass (R15-14). */
export class AccessRuleFailed extends Error {
    constructor(readonly door: string, reason: string) {
        super(`The access rule of ${door} gave no answer: ${reason}`);
        this.name = 'AccessRuleFailed';
    }
}

const failed = (door: string, reason: string): AccessRuleFailed => {
    const error = new AccessRuleFailed(door, reason);
    getLogger().error({ category: 'Access', message: error.message });
    return error;
};

/**
 * R15-14: true lets the command on, false answers 403 ACCESS_DENIED, anything else is an error of the rule.
 * A command sent by a reaction skips the check: the model wired it (R15-9).
 */
export const permit = (door: string, caller: Caller, rule: () => unknown): void => {
    if (caller.system !== null) return;
    let answer: unknown;
    try {
        answer = rule();
    } catch (error) {
        throw failed(door, error instanceof Error ? error.message : String(error));
    }
    if (answer === true) return;
    if (answer === false) throw accessDenied(door);
    throw failed(door, `it gives ${answer === undefined ? 'null' : JSON.stringify(answer)}`);
};

/** Every event of a command carries its caller (R15-12). */
export const stamped = <E extends object>(events: E[], caller: Caller): (E & { caller: CallerMeta })[] => {
    const metadata = callerMeta(caller);
    return events.map((event) => ({ ...event, caller: metadata }));
};

const metaOf = (trigger: unknown): CallerMeta | null => {
    const caller = (trigger as { caller?: unknown } | null)?.caller;
    return caller !== null && typeof caller === 'object' ? caller as CallerMeta : null;
};

/** R15-9: what a policy spreads into the command it sends, so the command type stays as the model has it. */
export const sentBy = (system: string, trigger: unknown): { caller: Caller } => ({
    caller: reactionCaller(system, metaOf(trigger)),
});

type Sent = { readonly id: string };
type Stepped = { readonly doc: { readonly outbox: readonly Sent[] }; readonly commands: readonly Sent[] };

/** R15-9 for a process manager: the commands of one step carry its name and the person of its trigger. */
export const called = <S extends Stepped>(step: S | null, system: string, trigger: unknown): S | null => {
    if (step === null || step.commands.length === 0) return step;
    const { caller } = sentBy(system, trigger);
    const ids = new Set(step.commands.map((command) => command.id));
    const mark = <C extends Sent>(command: C): C => ids.has(command.id) ? { ...command, caller } : command;
    return { ...step, commands: step.commands.map(mark), doc: { ...step.doc, outbox: step.doc.outbox.map(mark) } };
};

/** The caller an outbox entry keeps, spread into the command it sends. */
export const carried = (outgoing: object): { caller?: Caller } => {
    const caller = (outgoing as { caller?: unknown }).caller;
    return caller === undefined ? {} : { caller: callerOf(outgoing) };
};
