// Feature flags of the 0002 amendment: one value per declared flag, read from the environment at start or polled
// from FLAGS_URL. A missing value is false. Doors answer 501 while their `when` is false; reactions skip.

import { Exception, getLogger } from '@nimbus-cqrs/core';
import { flagOff, Misconfigured } from './errors.ts';
import { describe } from './failure.ts';

/** FLAG_POLL_MS of the blueprint constants: FLAGS_URL is read at most this often. */
export const FLAG_POLL_MS = 10_000;

export interface FlagConfig {
    names: readonly string[];
    source: 'env' | 'url';
}

let config: FlagConfig = { names: [], source: 'env' };
let values: Record<string, boolean> = {};
let ready = false;
let degraded = false;
let polling: ReturnType<typeof setInterval> | null = null;

/** What one read of FLAGS_URL leaves: the main isolate reads for every HTTP worker of its process. */
type Shared = { values: Record<string, boolean>; ready: boolean; degraded: boolean };

const scope = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};
// Only a worker isolate has postMessage on its global scope.
const inWorker = typeof (globalThis as { postMessage?: unknown }).postMessage === 'function';
const workers: Worker[] = [];
let following = false;

const shared = (): { flags: Shared } => ({ flags: { values, ready, degraded } });

/** In the main isolate, once per HTTP worker: hands it the values now and after every read. */
export const shareFlags = (worker: Worker): void => {
    workers.push(worker);
    worker.addEventListener('message', (event: MessageEvent) => {
        if (event.data?.askFlags === true) worker.postMessage(shared());
    });
};

/** In an HTTP worker: a poll of its own would leave it on old values after the process has read the new ones. */
const followMain = (): void => {
    if (following) return;
    following = true;
    scope.addEventListener('message', (event: MessageEvent) => {
        const now = event.data?.flags as Shared | undefined;
        if (now !== undefined) ({ values, ready, degraded } = now);
    });
    scope.postMessage({ askFlags: true });
};

/** `newPricing` is read from FLAGS_NEW_PRICING. */
export const flagEnvName = (name: string): string =>
    'FLAGS_' + name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

const only = (read: Record<string, unknown>): Record<string, boolean> =>
    Object.fromEntries(config.names.map((name) => [name, read[name] === true]));

const readUrl = async (url: string): Promise<void> => {
    try {
        const answer = await fetch(url, { signal: AbortSignal.timeout(FLAG_POLL_MS) });
        if (!answer.ok) {
            await answer.body?.cancel();
            throw new Error(`FLAGS_URL answered ${answer.status}`);
        }
        const read = await answer.json();
        if (read === null || typeof read !== 'object' || Array.isArray(read)) {
            throw new Error('FLAGS_URL gave no object');
        }
        values = only(read as Record<string, unknown>);
        ready = true;
        degraded = false;
    } catch (error) {
        // R15-51: the last values stay.
        if (!degraded) {
            getLogger().warn({ category: 'Flags', message: `the flags could not be read: ${describe(error)}` });
        }
        degraded = true;
    }
    for (const worker of workers) worker.postMessage(shared());
};

/**
 * Reads the flags once and, for the `url` source, polls them; boot calls it in every isolate that checks a gate. An
 * HTTP worker takes the values of `url` from the main isolate.
 */
export const startFlags = async (flags: FlagConfig): Promise<void> => {
    config = flags;
    if (flags.source === 'env') {
        values = only(
            Object.fromEntries(flags.names.map((name) => [name, Deno.env.get(flagEnvName(name)) === 'true'])),
        );
        ready = true;
        return;
    }
    if (inWorker) return followMain();
    const url = Deno.env.get('FLAGS_URL');
    if (url === undefined || url === '') throw new Misconfigured('the flags are read from FLAGS_URL, which is not set');
    await readUrl(url);
    if (polling !== null) return;
    const timer = setInterval(() => void readUrl(url), FLAG_POLL_MS);
    Deno.unrefTimer(timer);
    polling = timer;
};

/** Whether the flag is on now; false while the flags are not read yet. */
export const isOn = (flag: string): boolean => values[flag] === true;

/** Whether the flags were read once: before that every reaction gate would skip for good. */
export const flagsReady = (): boolean => ready;

/** Every declared flag with its value now: one snapshot per gate (R15-51). */
export const flagValues = (): Record<string, boolean> => ({ ...values });

/** The `flags` line of /health: `degraded` after a failed read of FLAGS_URL. */
export const flagsHealth = (): 'OK' | 'degraded' | 'starting' => !ready ? 'starting' : degraded ? 'degraded' : 'OK';

/** The 0002 door gate: 501 FLAG_OFF while `holds` is false for the flags now and the request's data. */
export const flagGate = (
    door: string,
    needs: string,
    holds: (flags: Record<string, boolean>, data: unknown) => boolean,
    data: unknown = undefined,
): void => {
    // A 501 is final for the caller, so it is never given on values that were not read yet.
    if (!ready) {
        throw new Exception('SERVICE_UNAVAILABLE', 'The flags are not read yet', { errorCode: 'STARTING' }, 503);
    }
    if (!holds(flagValues(), data)) throw flagOff(door, needs);
};
