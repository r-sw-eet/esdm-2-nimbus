// M16 worker heartbeat: a file for the worker's healthcheck, which touches no store, and a time in the read store,
// where the api sees that the worker is gone.

import { getLogger } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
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

export const WORKER_BEAT_EVERY_MS = 10_000;
export const WORKER_BEAT_STALE_MS = 60_000;

const beats = async () => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    return (await getMongoConnectionManager().getDatabase(env.MONGO_DB)).collection<{ _id: string; at: Date }>(
        'heartbeats',
    );
};

// The clock of the read store on both sides: the api and the worker may run on two machines.
const storeBeat = async (): Promise<void> => {
    try {
        await (await beats()).updateOne({ _id: 'worker' }, { $currentDate: { at: true } }, { upsert: true });
    } catch (error) {
        getLogger().debug({ category: 'Worker', message: 'heartbeat not stored', error: error as Error });
    }
};

const upSince = Date.now();

/** When the newest worker was last heard of, if that is too long ago; without a beat the start of this process counts. */
export const silentWorker = async (): Promise<{ id: string; since: string; error: string } | null> => {
    const [last] = await (await beats()).aggregate<{ at: Date; age: number }>([
        { $match: { _id: 'worker' } },
        { $project: { at: 1, age: { $subtract: ['$$NOW', '$at'] } } },
    ]).toArray();
    const { at, age } = last ?? { at: new Date(upSince), age: Date.now() - upSince };
    return age <= WORKER_BEAT_STALE_MS
        ? null
        : { id: 'worker', since: at.toISOString(), error: `no heartbeat for ${WORKER_BEAT_STALE_MS / 1000} s` };
};

const WATCH_EVERY_MS = 1_000;

// Runs beside the main isolate and counts its own turns, so a machine that slept is not taken for a loop that stands.
// Only a signal ends the process from another isolate.
const WATCH = `let missed = 0;
self.onmessage = () => { missed = 0; };
setInterval(() => {
    if (++missed * ${WATCH_EVERY_MS} < ${HEARTBEAT_STALE_MS}) return;
    console.error('the worker stands still for ${HEARTBEAT_STALE_MS / 1000} s, it ends itself');
    Deno.kill(Deno.pid, 'SIGKILL');
}, ${WATCH_EVERY_MS});`;

/** Ends the process when its loop does nothing for longer than the healthcheck allows: compose restarts only an exit. */
const startWatch = (): () => void => {
    const watch = new Worker('data:application/javascript,' + encodeURIComponent(WATCH), { type: 'module' });
    const timer = setInterval(() => watch.postMessage(null), WATCH_EVERY_MS);
    return () => {
        clearInterval(timer);
        watch.terminate();
    };
};

/** Beats while the feeds and the process engine run, a halted feed included; a stopped one stops the beat. */
export const startHeartbeat = (): { stop: () => void } => {
    beat();
    void storeBeat();
    const timer = setInterval(beat, HEARTBEAT_EVERY_MS);
    const storeTimer = setInterval(storeBeat, WORKER_BEAT_EVERY_MS);
    const stopWatch = startWatch();
    return {
        stop: () => {
            clearInterval(timer);
            clearInterval(storeTimer);
            stopWatch();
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
