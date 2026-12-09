// M16 boot: every role probes its stores with a real authenticated call before it does anything else.

import { getLogger } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { lookup } from 'node:dns/promises';
import process from 'node:process';
import { prepare as prepareEventStore, probe as probeEventStore } from '../eventstore/store.ts';
import { doesNotResolve, Misconfigured } from './errors.ts';
import { classify, delay, describe, DETERMINISTIC_ATTEMPTS, isMisconfigured, sleep } from './failure.ts';

export const ROLES = ['api', 'worker', 'all'] as const;
export type Role = typeof ROLES[number];

/** The role from APP_ROLE; an unset or unknown one ends the process (exit 64), never a silent `all`. */
export const role = (): Role => {
    const value = process.env.APP_ROLE ?? '';
    if (!(ROLES as readonly string[]).includes(value)) {
        console.error(`APP_ROLE must be one of ${ROLES.join(', ')}, got "${value}"`);
        process.exit(64);
    }
    return value as Role;
};

// mongodb://user:secret@host1:27017,host2/db: the host names, without ports.
const mongoHosts = (url: string): string[] => {
    const authority = url.replace(/^mongodb(\+srv)?:\/\//, '').split('/')[0];
    const hosts = authority.slice(authority.lastIndexOf('@') + 1);
    return hosts.split(',').map((host) => host.replace(/:\d+$/, '').replace(/^\[|\]$/g, ''));
};

/** The read store answers an authenticated call on the app's database (a ping needs no credentials). */
export const probeReadStore = async (): Promise<void> => {
    const env = getEnv({ variables: ['MONGO_URL', 'MONGO_DB'] });
    // A seed list name resolves through SRV records; only plain host names are looked up.
    if (!env.MONGO_URL.startsWith('mongodb+srv://')) {
        for (const host of mongoHosts(env.MONGO_URL)) {
            try {
                await lookup(host);
            } catch (error) {
                if (doesNotResolve(error)) {
                    throw new Misconfigured(`MongoDB host ${host} does not resolve`, { cause: error });
                }
                throw error;
            }
        }
    }
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    await db.listCollections({}, { nameOnly: true }).toArray();
};

/** Runs a boot step until it passes. An outage is waited out, a configuration error exits 78, the third other one 1. */
export const atBoot = async (name: string, step: () => void | Promise<void>): Promise<void> => {
    let failures = 0;
    for (let attempt = 1;; attempt++) {
        try {
            await step();
            return;
        } catch (error) {
            if (isMisconfigured(error)) {
                console.error(`configuration error: ${name}: ${describe(error)}`);
                process.exit(78);
            }
            if (classify(error) !== 'transient' && ++failures >= DETERMINISTIC_ATTEMPTS) {
                console.error(`boot failed: ${name}: ${describe(error)}`);
                process.exit(1);
            }
            getLogger().warn({ message: `Waiting for ${name} (${attempt}): ${describe(error)}` });
            await sleep(delay(attempt));
        }
    }
};

/** Probes every store until it answers; a configuration error ends the process (exit 78). */
export const probeStores = async (): Promise<void> => {
    await atBoot('eventStore', prepareEventStore);
    await atBoot('eventStore', probeEventStore);
    await atBoot('readStore', probeReadStore);
};
