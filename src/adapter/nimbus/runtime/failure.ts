// M5 failure: the one rule every subscription, process manager and outbound handler follows (1002 sections 1, 2, 10).

import { getLogger } from '@nimbus-cqrs/core';
import { classify as classifyEventStore } from '../eventstore/store.ts';
import { CAUSE_DEPTH, isMisconfigured as misconfiguredError, isRefusal, isTransient } from './errors.ts';
import { type EventRef, failed, failuresOf, halt, isHalting, isTroubled, passed, retrying } from './registry.ts';

export type Kind = 'transient' | 'refusal' | 'fatal';

/** Failures not known to be transient before the subscription halts. */
export const DETERMINISTIC_ATTEMPTS = 3;
export const INITIAL_DELAY_MS = 500;
export const MAX_DELAY_MS = 30_000;

const causes = (error: unknown): unknown[] => {
    const chain: unknown[] = [];
    for (
        let e = error;
        e !== undefined && e !== null && chain.length < CAUSE_DEPTH;
        e = (e as { cause?: unknown }).cause
    ) {
        chain.push(e);
    }
    return chain;
};

// The read store's driver: a lost or refused connection, no free one in time, or a server that is going down or not yet up.
const MONGO_UNREACHABLE =
    /^Mongo(Network|NetworkTimeout|ServerSelection|NotConnected|PoolCleared|WaitQueueTimeout|TopologyClosed|ServerClosed)Error$/;
const MONGO_RETRY_LABELS = ['RetryableWriteError', 'TransientTransactionError', 'ResetPool', 'PoolRequstedRetry'];
const MONGO_TRANSIENT_CODES = new Set([6, 7, 89, 91, 189, 9001, 10107, 11600, 11602, 13435, 13436]);
// Unauthorized and AuthenticationFailed: credentials that no retry fixes; an index of the same name or keys
// but another definition (IndexAlreadyExists, IndexOptionsConflict, IndexKeySpecsConflict) needs an operator.
const MONGO_MISCONFIGURED_CODES = new Set([13, 18, 68, 85, 86]);

const readStoreKind = (error: unknown): 'transient' | 'misconfigured' | null => {
    const e = error as {
        name?: unknown;
        code?: unknown;
        errorResponse?: unknown;
        hasErrorLabel?: (label: string) => boolean;
    } | null;
    if (e === null || typeof e !== 'object' || typeof e.name !== 'string' || !e.name.startsWith('Mongo')) return null;
    // A bulk write hides what the driver threw in an error of its own.
    if (e.name === 'MongoBulkWriteError' && e.errorResponse instanceof Error) return readStoreKind(e.errorResponse);
    if (typeof e.code === 'number' && MONGO_MISCONFIGURED_CODES.has(e.code)) return 'misconfigured';
    if (MONGO_UNREACHABLE.test(e.name)) return 'transient';
    if (typeof e.code === 'number' && MONGO_TRANSIENT_CODES.has(e.code)) return 'transient';
    if (typeof e.hasErrorLabel === 'function' && MONGO_RETRY_LABELS.some((label) => e.hasErrorLabel!(label))) {
        return 'transient';
    }
    return null;
};

// An error that knows it is transient, such as an outbound call to a system that is out of reach.
const saysTransient = (error: unknown): boolean => (error as { transient?: unknown } | null)?.transient === true;

// An aborted call: the app has no shutdown that aborts a handler, so a stray abort is retried, never counted.
const interrupted = (error: unknown): boolean => (error as { name?: unknown } | null)?.name === 'AbortError';

/** Transient, a domain refusal, or fatal: the cause chain first, then the event store's own reading, then M4. */
export const classify = (error: unknown): Kind => {
    for (const e of causes(error)) {
        const store = classifyEventStore(e) ?? readStoreKind(e);
        if (store === 'transient' || (store === null && (saysTransient(e) || interrupted(e)))) return 'transient';
        if (store !== null) return 'fatal';
    }
    if (isTransient(error)) return 'transient';
    return isRefusal(error) ? 'refusal' : 'fatal';
};

/** A store set up wrong: wrong credentials, a missing database, a host that does not resolve at boot. */
export const isMisconfigured = (error: unknown): boolean =>
    causes(error).some((e) =>
        classifyEventStore(e) === 'misconfigured' || readStoreKind(e) === 'misconfigured' || misconfiguredError(e)
    );

/** The pause before attempt `attempt + 1`: 500 ms doubling, capped at 30 s. */
export const delay = (attempt: number): number => Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** (attempt - 1));

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A sleep that the signal ends early. */
const pauseFor = (ms: number, signal?: AbortSignal): Promise<void> =>
    signal === undefined ? sleep(ms) : new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done);
        if (signal.aborted) done();
    });

// The whole cause chain: a wrapper alone hides whether a lost race or a broken command stopped the feed.
// A store or driver error code (SQLSTATE, ECONNREFUSED, ...) is named, so an operator sees what to fix.
export const describe = (error: unknown): string =>
    causes(error)
        .map((e) => {
            if (!(e instanceof Error)) {
                const message = (e as { message?: unknown }).message;
                return typeof message === 'string' ? message : String(e);
            }
            const code = (e as { code?: unknown }).code;
            return e.name + (typeof code === 'string' ? ' ' + code : '') + ': ' + e.message;
        })
        .join('; caused by ');

/** The fixed text of a thrown value whose reading throws; the same in every generator. */
export const UNREADABLE_ERROR = 'unreadable error';

/** Any value can be thrown, and reading one can throw too: an unreadable one counts like any other failure. */
export const reading = (error: unknown): { kind: Kind; text: string; logged: Error } => {
    try {
        const text = describe(error);
        return { kind: classify(error), text, logged: error instanceof Error ? error : new Error(text) };
    } catch {
        const text = UNREADABLE_ERROR;
        return { kind: 'fatal', text, logged: new Error(text) };
    }
};

/** `troubled`: the event failed before it passed here, so its status and counts are still to be cleared. */
export type Outcome<T> =
    | { done: true; value: T; troubled: boolean }
    /** `passed`: it failed for good, and the stored cursor is past it already. */
    | { done: false; passed?: true };

/**
 * Runs a step of a subscription until it passes. A transient failure is retried without end and neither counts
 * nor forgives; any other failure counts (durably), and the DETERMINISTIC_ATTEMPTS-th halts the subscription.
 * A step that is not the last of its event (the lane key) passes with `settle` false: the counts of the event,
 * stored by an earlier run, stay until the event is handled. Once the signal is aborted (the feed halted or the
 * worker stops) nothing is tried again: the event stays behind the cursor.
 */
export const valueOrHalt = async <T>(
    id: string,
    event: EventRef,
    step: () => T | Promise<T>,
    settle = true,
    troubled = false,
    signal?: AbortSignal,
): Promise<Outcome<T>> => {
    let failures = failuresOf(id, event);
    for (let tries = 1;; tries++) {
        try {
            const value = await step();
            const owed = troubled || tries > 1 || failures > 0 || isTroubled(id, event);
            if (settle && owed) await passed(id, event);
            return { done: true, value, troubled: owed };
        } catch (thrown) {
            const { kind, text, logged } = reading(thrown);
            const transient = kind === 'transient';
            if (!transient) {
                failures++;
                if (failures >= DETERMINISTIC_ATTEMPTS) {
                    if (isHalting(id)) return { done: false };
                    if (!await halt(id, event, text, failures)) return { done: false, passed: true };
                    getLogger().critical({
                        category: 'Subscriptions',
                        message:
                            `Subscription ${id} halted at event ${event.id} (${event.type}); ops retry ${id} tries it again`,
                        error: logged,
                    });
                    return { done: false };
                }
                await failed(id, event, text, failures);
            } else if (!signal?.aborted) {
                await retrying(id, event, text, failures);
            }
            if (signal?.aborted) return { done: false };
            const pause = delay(tries);
            getLogger().warn({
                category: 'Subscriptions',
                message: `Subscription ${id} retries event ${event.id} in ${pause}ms (${
                    transient ? 'transient' : 'failure ' + failures + '/' + DETERMINISTIC_ATTEMPTS
                })`,
                error: logged,
            });
            await pauseFor(pause, signal);
            if (signal?.aborted) return { done: false };
        }
    }
};

/** valueOrHalt for the last step of an event: false while the event is still open, halted or not. */
export const handleOrHalt = async (
    id: string,
    event: EventRef,
    step: () => unknown,
    troubled = false,
    signal?: AbortSignal,
): Promise<boolean> => {
    const outcome = await valueOrHalt(id, event, step, true, troubled, signal);
    return outcome.done || outcome.passed === true;
};

/** The reference a failed read is shown under: the cursor it reads after (1002 section 10). */
export const readAfter = (cursor: number | null): EventRef => ({
    id: cursor === null ? 'start' : String(cursor),
    type: 'read-after',
});

/** A read of the feed under the same rule, at the cursor: the step reopens the stream after a failure. */
export const readOrHalt = <T>(
    id: string,
    cursor: number | null,
    read: () => Promise<T>,
    signal?: AbortSignal,
): Promise<Outcome<T>> => valueOrHalt(id, readAfter(cursor), read, true, false, signal);
