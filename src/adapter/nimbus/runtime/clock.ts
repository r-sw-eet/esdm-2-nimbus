// The app clock: every rule that measures time reads it (buckets, challenges, codes, not-before rows, token times).
// In dev mode (DEV_CONSOLE=true) `POST /_dev/advance-clock` moves it ahead in every isolate of the process; in
// production it is the system clock.

import { askMain, castAll, handleMain, onCast } from './mainIsolate.ts';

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
