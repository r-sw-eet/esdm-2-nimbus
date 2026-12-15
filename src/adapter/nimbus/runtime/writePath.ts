// What happens around a command handler beyond the decision: the flag gate of a command a reaction sends (0002 flags)
// and the custom field values (0003 section 8). The files of an upload door are the HTTP door's (R15-49).

import { getLogger, InvalidInputException } from '@nimbus-cqrs/core';
import { type Caller, callerOf } from './caller.ts';

/** The flag values of the app, as `src/shared/flags.ts` holds them. */
export interface Flags {
    ready: () => boolean;
    values: () => Record<string, boolean>;
}

export interface WriteSpec<D> {
    door: string;
    /** The door gate (`when`); a reaction's command skips the command while it is false, a final skip. */
    gate?: { needs: string; holds: (flags: Record<string, boolean>, data: D) => boolean; flags: Flags };
    /** Checks and normalises the custom field values of a command from outside; throws the 400. */
    custom?: (data: D, caller: Caller) => Promise<D>;
}

type Message<D> = { data: D; door?: unknown; causationid?: unknown; id?: unknown };

/** A command from outside carries the door mark; a reaction's command does not (door.ts). */
export const fromDoor = (command: { door?: unknown }): boolean => command.door === true;

const READY_POLL_MS = 100;

/** A reaction gate never decides on flags that were not read yet: that skip would be final for nothing. */
export const flagsRead = async (flags: Flags): Promise<void> => {
    while (!flags.ready()) await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
};

/** The one log line of a skipped reaction (0002 flags section 3). */
export const flagSkip = (document: string, event: unknown, flags: Record<string, boolean>): void => {
    getLogger().info({ category: 'Flags', message: `flag-skip ${document}`, data: { document, event, flags } });
};

/** A reaction gate on flags that are read: true runs the reaction, false logs the skip. */
export const gateNow = (
    document: string,
    event: unknown,
    flags: Flags,
    holds: (values: Record<string, boolean>) => boolean,
): boolean => {
    const values = flags.values();
    if (holds(values)) return true;
    flagSkip(document, event, values);
    return false;
};

/** 0002 flags section 3: whether a reaction runs for this event; read once per event (R15-51), a skip is final. */
export const reactionGate = async (
    document: string,
    event: unknown,
    flags: Flags,
    holds: (values: Record<string, boolean>) => boolean,
): Promise<boolean> => {
    await flagsRead(flags);
    return gateNow(document, event, flags, holds);
};

/** The handler of a command with the steps of its spec around it; the router calls it with the command alone. */
export const around = <D, C extends Message<D>, R>(
    spec: WriteSpec<D>,
    run: (command: C) => Promise<R>,
): (command: C) => Promise<R | { skipped: 'FLAG_OFF' }> =>
async (command) => {
    const outside = fromDoor(command);
    if (spec.gate !== undefined && !outside) {
        // The HTTP door ran the gate already; a command a reaction sends meets it here, once (R15-51).
        await flagsRead(spec.gate.flags);
        const values = spec.gate.flags.values();
        if (!spec.gate.holds(values, command.data)) {
            flagSkip(spec.door, command.causationid ?? command.id ?? null, values);
            return { skipped: 'FLAG_OFF' };
        }
    }
    const checked = spec.custom === undefined || !outside
        ? command
        : { ...command, data: await spec.custom(command.data, callerOf(command)) };
    return await run(checked);
};

/** R15-88: the custom field values of an app that defines none; an empty object passes, every name is unknown. */
export const noCustomValues = <D>(property: string, data: D): Promise<D> => {
    const given = (data as Record<string, unknown>)[property];
    if (given === undefined) return Promise.resolve(data);
    const names = given !== null && typeof given === 'object' && !Array.isArray(given) ? Object.keys(given) : null;
    const issues = names === null
        ? [{ path: ['data', property], rule: 'type', limit: 'object' }]
        : names.map((name) => ({ path: ['data', property, name], rule: 'unknown' }));
    if (issues.length === 0) return Promise.resolve(data);
    return Promise.reject(
        new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues }),
    );
};
