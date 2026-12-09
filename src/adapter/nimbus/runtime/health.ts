// M16 health: the state of every subscription and process manager instance, read from the stores (1002 section 3),
// so the api, the worker and the ops CLI give the same answer.

import { silentWorker } from './heartbeat.ts';
import {
    degraded,
    halted,
    HALTED_LIST_CAP,
    type HaltedProcess,
    haltedProcesses,
    statuses,
    type SubscriptionStatus,
} from './registry.ts';

export type HealthReport = {
    readonly status: {
        subscriptions: 'OK' | 'DEGRADED' | 'HALTED';
        processes: 'OK' | 'HALTED';
        worker: 'OK' | 'DEGRADED';
    };
    readonly subscriptions: SubscriptionStatus[];
    readonly haltedSubscriptions: SubscriptionStatus[];
    readonly haltedProcesses: HaltedProcess[];
    readonly degraded: { id: string; since: string; error: string }[];
};

/** The 1002 section 3 body; throws when the read store is away. `processCap` null lists every halted instance. */
export const healthReport = async (
    subscriptionIds: readonly string[],
    processManagers: readonly string[],
    processCap: number | null = HALTED_LIST_CAP,
): Promise<HealthReport> => {
    const all = await statuses(subscriptionIds);
    const stuck = halted(all);
    const slow = degraded(all);
    const processes = await haltedProcesses(processManagers, processCap);
    const silent = await silentWorker();

    return {
        status: {
            subscriptions: stuck.length > 0 ? 'HALTED' : slow.length > 0 ? 'DEGRADED' : 'OK',
            processes: processes.length > 0 ? 'HALTED' : 'OK',
            worker: silent === null ? 'OK' : 'DEGRADED',
        },
        subscriptions: all,
        haltedSubscriptions: stuck,
        haltedProcesses: processes,
        degraded: silent === null ? slow : [silent, ...slow],
    };
};
