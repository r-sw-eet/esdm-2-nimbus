// M16 worker heartbeat: `ops status --alive` reads it, so the worker's healthcheck touches no store.

import process from 'node:process';

export const HEARTBEAT_EVERY_MS = 5_000;
export const HEARTBEAT_STALE_MS = 30_000;

export const heartbeatFile = (): string => process.env.OPS_HEARTBEAT || '/tmp/esdm-worker.alive';

const beat = (): void => {
    try {
        Deno.writeTextFileSync(heartbeatFile(), new Date().toISOString() + '\n');
    } catch {
        // A full or read-only disk shows as a stale beat, which is what it is.
    }
};

/** Beats while the feeds and the process engine run, a halted feed included; a stopped one stops the beat. */
export const startHeartbeat = (): { stop: () => void } => {
    beat();
    const timer = setInterval(beat, HEARTBEAT_EVERY_MS);
    return {
        stop: () => {
            clearInterval(timer);
            try {
                Deno.removeSync(heartbeatFile());
            } catch {
                // already gone
            }
        },
    };
};

/** A beat of an earlier run must not vouch for this one before it starts its feeds. */
export const clearHeartbeat = (): void => {
    try {
        Deno.removeSync(heartbeatFile());
    } catch {
        // none yet
    }
};
