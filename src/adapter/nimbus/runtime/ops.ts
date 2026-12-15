// M16 repair CLI `ops`: talks to the stores only, never to a running process (1001 section 2, 1002 section 13).
// Every command prints one JSON document on stdout; exit 0 ok, 1 halted or refused, 2 unknown id, 3 store error.

import { parseLogLevel, setupLogger } from '@nimbus-cqrs/core';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import '@std/dotenv/load';
import process from 'node:process';
import { close as closeEventStore, connect, verify } from './eventstore/store.ts';
import { initMongoDB } from './mongodb.ts';
import { PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './names.ts';
import { OPS_VERBS } from './opsVerbs.ts'; // @v05
import { OPS_TARGETS } from './opsVerbs.ts'; // @v06
import { classify, isMisconfigured } from './shared/failure.ts';
import { healthReport } from './shared/health.ts';
import { HEARTBEAT_STALE_MS, heartbeatFile } from './shared/heartbeat.ts';
import { retry, retryInstance, skip, skipInstance } from './shared/registry.ts';

const USAGE = `usage: ops status [--alive]
       ops retry <subscription>
       ops skip <subscription> <eventId>
       ops retry-instance <pm> <instance>
       ops skip-instance <pm> <instance> <commandId>` + (verify === null ? '' : '\n       ops verify');
const ACCOUNT_USAGE = '\n       ops lock-account <name>\n       ops unlock-account <name>';

const answer = (code: number, body: unknown): never => {
    console.log(JSON.stringify(body));
    process.exit(code);
};

const refuse = (code: number, error: string, message: string): never => answer(code, { error, message });

const usage = (): never => {
    // @v05 {
    console.error(
        USAGE + ACCOUNT_USAGE + Object.values(OPS_VERBS).map((verb) => '\n       ops ' + verb.usage).join(''),
    );
    // @v05 }
    // @v04 {
    // console.error(USAGE + ACCOUNT_USAGE);
    // @v04 }
    process.exit(64);
};

// pm_loan_watch_1 names the process manager loan-watch.
const managerOf = (pm: string): string | undefined =>
    PROCESS_MANAGERS.find((name) => 'pm_' + name.replaceAll('-', '_') + '_1' === pm);

const alive = async (): Promise<never> => {
    let beat: string | null = null;
    try {
        beat = (await Deno.readTextFile(heartbeatFile())).trim();
    } catch {
        beat = null;
    }
    const fresh = beat !== null && Date.now() - Date.parse(beat) < HEARTBEAT_STALE_MS;
    return answer(fresh ? 0 : 1, { alive: fresh, beat });
};

// @v06 {
/** R17-63: a target of a 0.6 part by its prefix (`webhook:<id>`), with the id after the colon; null for any other. */
const partTarget = (id: string): { prefix: string; id: string } | null => {
    const colon = id.indexOf(':');
    const prefix = colon < 0 ? '' : id.slice(0, colon);
    return Object.hasOwn(OPS_TARGETS, prefix) ? { prefix, id: id.slice(colon + 1) } : null;
};

/** The entries `ops status` lists per prefix of the 0.6 parts. */
const targetStatus = async (): Promise<Record<string, unknown>> =>
    Object.fromEntries(
        await Promise.all(Object.entries(OPS_TARGETS).map(async ([prefix, target]) => [prefix, await target.status()])),
    );

// @v06 }
const opsStatus = async (rest: string[]): Promise<never> => {
    if (rest.length === 1 && rest[0] === '--alive') return await alive();
    if (rest.length !== 0) return usage();
    const report = await healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS, null);
    const ok = Object.values(report.status).every((status) => status === 'OK');
    // @v05only {
    // return answer(ok ? 0 : 1, report);
    // @v05only }
    return answer(ok ? 0 : 1, { ...report, ...await targetStatus() }); // @v06
};

const knownSubscription = (id: string): void => {
    if (!SUBSCRIPTION_IDS.includes(id)) {
        refuse(2, 'UNKNOWN_SUBSCRIPTION', `no subscription ${id}; ops status lists them`);
    }
};

const opsRetry = async (rest: string[]): Promise<never> => {
    if (rest.length !== 1) return usage();
    const [id] = rest;
    // @v06 {
    const target = partTarget(id);
    if (target !== null) {
        const done = await OPS_TARGETS[target.prefix].retry(target.id);
        return answer(done.code, done.body);
    }
    // @v06 }
    knownSubscription(id);
    const done = await retry(id);
    if (!done.ok) return refuse(1, done.code, done.message);
    return answer(0, { retried: id, event: done.event });
};

const opsSkip = async (rest: string[]): Promise<never> => {
    if (rest.length !== 2) return usage();
    const [id, eventId] = rest;
    // @v06 {
    const target = partTarget(id);
    if (target !== null) {
        const done = await OPS_TARGETS[target.prefix].skip(target.id, eventId);
        return answer(done.code, done.body);
    }
    // @v06 }
    knownSubscription(id);
    const done = await skip(id, eventId);
    if (!done.ok) return refuse(1, done.code, done.message);
    return answer(0, { skipped: id, event: done.event });
};

const managerOrRefuse = (pm: string): string =>
    managerOf(pm) ?? refuse(2, 'UNKNOWN_PROCESS', `no process manager ${pm}`);

const opsRetryInstance = async (rest: string[]): Promise<never> => {
    if (rest.length !== 2) return usage();
    const [pm, instance] = rest;
    const done = await retryInstance(managerOrRefuse(pm), instance);
    if (!done.ok) return refuse(done.code === 'UNKNOWN_INSTANCE' ? 2 : 1, done.code, done.message);
    return answer(0, { retried: pm, instance, inbox: done.inbox });
};

const opsSkipInstance = async (rest: string[]): Promise<never> => {
    if (rest.length !== 3) return usage();
    const [pm, instance, commandId] = rest;
    const done = await skipInstance(managerOrRefuse(pm), instance, commandId);
    if (!done.ok) return refuse(done.code === 'UNKNOWN_INSTANCE' ? 2 : 1, done.code, done.message);
    return answer(0, { skipped: pm, instance, command: done.command, event: done.event, inbox: done.inbox });
};

const opsVerify = async (rest: string[]): Promise<never> => {
    if (rest.length !== 0 || verify === null) return usage();
    connect();
    const report = await verify();
    return answer(report.intact ? 0 : 1, report);
};

/** What the lock verbs need of `shared/signInStore.ts`; typed here, as an app without own sign-in has no such file. */
type SignInStore = {
    accountByName: (name: string) => Promise<{ account: string } | null>;
    lockAccount: (account: string) => Promise<void>;
    unlockAccount: (account: string) => Promise<void>;
    closeSignInStore: () => Promise<void>;
};

/** The own sign-in store, in an app that has one; the path is a variable so other apps need no such file. */
const signInStore = async (): Promise<SignInStore> => {
    const path = './shared/signInStore.ts';
    try {
        return await import(path) as SignInStore;
    } catch {
        return refuse(2, 'NO_SIGN_IN', 'this app has no own sign-in');
    }
};

/** R15-80: `lock-account` ends every session of the account at once; `unlock-account` lets it sign in again. */
const opsLockAccount = (lock: boolean) => async (rest: string[]): Promise<never> => {
    if (rest.length !== 1) return usage();
    const store = await signInStore();
    try {
        const account = await store.accountByName(rest[0]);
        if (account === null) return refuse(2, 'UNKNOWN_ACCOUNT', `no account signs in as ${rest[0]}`);
        await (lock ? store.lockAccount(account.account) : store.unlockAccount(account.account));
        return answer(0, { [lock ? 'locked' : 'unlocked']: account.account });
    } finally {
        await store.closeSignInStore();
    }
};

// @v05 {
/** The verbs of the 0.5 parts (src/opsVerbs.ts): null from a verb prints the usage. */
const partVerbs = (): Record<string, (rest: string[]) => Promise<never>> =>
    Object.fromEntries(
        Object.entries(OPS_VERBS).map(([name, verb]) => [name, async (rest: string[]): Promise<never> => {
            const done = await verb.run(rest);
            return done === null ? usage() : answer(done.code, done.body);
        }]),
    );

// @v05 }
const COMMANDS: Record<string, (rest: string[]) => Promise<never>> = {
    status: opsStatus,
    retry: opsRetry,
    skip: opsSkip,
    'retry-instance': opsRetryInstance,
    'skip-instance': opsSkipInstance,
    verify: opsVerify,
    'lock-account': opsLockAccount(true),
    'unlock-account': opsLockAccount(false),
    ...partVerbs(), // @v05
};

const run = async (args: string[]): Promise<never> => {
    const [command, ...rest] = args;
    const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
    return handler === undefined ? usage() : await handler(rest);
};

// Informational lines go to stdout, which carries the one JSON answer; warnings and worse go to stderr.
setupLogger({ logLevel: parseLogLevel('warn') });
const args = process.argv.slice(2);
if (args.length === 0) usage();
try {
    // The check of the event store needs no read store, the heartbeat needs no store at all.
    if (args[0] !== 'verify' && !(args[0] === 'status' && args[1] === '--alive')) initMongoDB();
    await run(args);
} catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isMisconfigured(error)) refuse(3, 'MISCONFIGURED', message);
    refuse(3, 'STORE_UNAVAILABLE', classify(error) === 'transient' ? message : 'the store failed: ' + message);
} finally {
    await closeEventStore().catch(() => {});
    await getMongoConnectionManager('default').close().catch(() => {});
}
