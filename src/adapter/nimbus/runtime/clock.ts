// The app clock: every rule that measures time reads it (buckets, challenges, codes, not-before rows, token times).
// In dev mode (DEV_CONSOLE=true) `POST /_dev/advance-clock` moves it ahead in every isolate of the process; in
// production it is the system clock.

import { askMain, castAll, handleMain, onCast } from './mainIsolate.ts';
// @v06 {
import { getEnv } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
// @v06 }

/** The largest step of one advance-clock call: one day. */
export const CLOCK_STEP_MAX_S = 86_400;

const devMode = Deno.env.get('DEV_CONSOLE') === 'true';
let aheadMs = 0;

/** Milliseconds since the epoch on the app clock. */
export const clockNow = (): number => (devMode ? Date.now() + aheadMs : Date.now());

/** Whole seconds since the epoch on the app clock, as `iat` and `exp` count. */
export const clockNowS = (): number => Math.floor(clockNow() / 1000);

/** How far the app clock is ahead of the system clock. */
export const clockAhead = (): number => (devMode ? aheadMs : 0);

handleMain('clock', async (body) => {
    const next = aheadMs + Number((body as { ms: number }).ms);
    await castAll('clock', { aheadMs: next });
    await shareClock(next); // @v06
    return next;
});

onCast('clock', (body) => void (aheadMs = Number((body as { aheadMs: number }).aheadMs)));

/** Moves the app clock ahead by `ms` in every isolate of the process; answers the new app time. */
export const advanceClock = async (ms: number): Promise<number> => {
    if (!devMode) throw new Error('the app clock moves only with DEV_CONSOLE=true');
    if (!Number.isFinite(ms) || ms < 0) throw new Error('the clock moves ahead only');
    aheadMs = await askMain<number>('clock', { ms });
    return clockNow();
};

/**
 * The step of an advance-clock body in milliseconds, or null when it is no step: `{seconds}` a whole number from 1
 * to CLOCK_STEP_MAX_S, or the older `{minutes, days}`, numbers of at least 0.
 */
export const clockStep = (body: Record<string, unknown>): number | null => {
    if (body['seconds'] !== undefined) {
        const seconds = body['seconds'];
        if (body['minutes'] !== undefined || body['days'] !== undefined) return null;
        return typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 1 &&
                seconds <= CLOCK_STEP_MAX_S
            ? seconds * 1000
            : null;
    }
    const { minutes = 0, days = 0 } = body;
    if (typeof minutes !== 'number' || typeof days !== 'number' || minutes < 0 || days < 0) return null;
    return (minutes + days * 1440) * 60_000;
};
// @v06 {

/** How often a process reads the lead of the app clock that another process stored. */
export const CLOCK_FOLLOW_MS = 1_000;

/** The read store's collection that holds the lead of the app clock for every process of the app (dev mode). */
const CLOCK_COLLECTION = 'dev_clock';

const clockStore = async () =>
    (await getMongoConnectionManager().getDatabase(getEnv({ variables: ['MONGO_DB'] }).MONGO_DB))
        .collection<{ _id: string; aheadMs: number }>(CLOCK_COLLECTION);

/** Stores the lead of the app clock, so the worker role (another process) reads the same time; never moves it back. */
const shareClock = async (ms: number): Promise<void> => {
    if (!devMode) return;
    await (await clockStore()).updateOne({ _id: 'app' }, { $max: { aheadMs: ms } }, { upsert: true });
};

/** In the main isolate: takes the lead another process stored when it is further ahead; answers the lead in force. */
export const followClock = async (): Promise<number> => {
    if (!devMode) return 0;
    const stored = Number((await (await clockStore()).findOne({ _id: 'app' }))?.aheadMs ?? 0);
    if (stored > aheadMs) await castAll('clock', { aheadMs: stored });
    return aheadMs;
};

/** The loop of {@linkcode followClock} in dev mode: every rule of the worker reads the clock the api moved. */
export const startClockFollow = (): { stop(): Promise<void> } => {
    if (!devMode) return { stop: () => Promise.resolve() };
    let pass: Promise<unknown> = Promise.resolve();
    const timer = setInterval(() => void (pass = followClock().catch(() => 0)), CLOCK_FOLLOW_MS);
    return {
        stop: async () => {
            clearInterval(timer);
            await pass;
        },
    };
};
// @v06 }
