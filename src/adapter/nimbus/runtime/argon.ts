// Argon2id for passwords (0004 section 10) and `hash` secrets (0003): the OWASP minimum, as a PHC string.

import { Exception } from '@nimbus-cqrs/core';
import { argon2id, argon2Verify } from 'hash-wasm';

/** m in KiB, t passes, p lanes (blueprint constant ARGON2). */
export const ARGON2 = { memoryKiB: 19_456, iterations: 2, parallelism: 1, hashBytes: 32, saltBytes: 16 } as const;

/** R15-73: Argon2id runs at once per isolate; each holds about 19 MiB. */
export const ARGON2_MAX_INFLIGHT = 4;
/** How long a run waits for a free place before the request answers 503. */
export const ARGON2_QUEUE_MS = 2_000;
/** The `Retry-After` of that 503, in seconds. */
export const ARGON2_RETRY_AFTER_S = 1;

/** Verified when a sign-in name is unknown, so the answer takes as long as a wrong password (R15-22). */
export const DUMMY_HASH =
    '$argon2id$v=19$m=19456,t=2,p=1$QAvy9ISM+aLHUFJsIA7C/w$NGJV/F8NcufmNr8rdfC8DyVi3Lm8+FufqMjf9n8ZZUU';

/** 503 BUSY: every place for an Argon2id run stayed taken for ARGON2_QUEUE_MS. */
export const argonBusy = (): Exception =>
    new Exception('SERVICE_UNAVAILABLE', 'The server is busy, try again', {
        errorCode: 'BUSY',
        retryAfter: ARGON2_RETRY_AFTER_S,
    }, 503);

let inflight = 0;
const waiting: (() => void)[] = [];

/** Runs `work` when fewer than ARGON2_MAX_INFLIGHT runs are in flight, waiting up to ARGON2_QUEUE_MS for a place. */
const limited = async <T>(work: () => Promise<T>): Promise<T> => {
    if (inflight >= ARGON2_MAX_INFLIGHT) {
        await new Promise<void>((resolve, reject) => {
            const turn = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                waiting.splice(waiting.indexOf(turn), 1);
                reject(argonBusy());
            }, ARGON2_QUEUE_MS);
            waiting.push(turn);
        });
    } else {
        inflight++;
    }
    try {
        // The hash blocks this thread; one turn of the loop first lets parallel requests reach the cap, not queue unseen.
        await new Promise((resolve) => setTimeout(resolve, 0));
        return await work();
    } finally {
        // The place passes straight to the next waiter, so a new caller cannot jump the queue.
        const next = waiting.shift();
        if (next === undefined) inflight--;
        else next();
    }
};

/** The PHC string of a fresh salted hash. */
export const argonHash = (text: string): Promise<string> =>
    limited(() =>
        argon2id({
            password: text,
            salt: crypto.getRandomValues(new Uint8Array(ARGON2.saltBytes)),
            parallelism: ARGON2.parallelism,
            iterations: ARGON2.iterations,
            memorySize: ARGON2.memoryKiB,
            hashLength: ARGON2.hashBytes,
            outputType: 'encoded',
        })
    );

/** Whether the text matches the hash; a hash that is no PHC string never matches. */
export const argonVerify = (text: string, hash: string): Promise<boolean> =>
    limited(async () => {
        try {
            return await argon2Verify({ password: text, hash });
        } catch {
            return false;
        }
    });

/** Verifies against the dummy when there is no hash, so both paths cost one Argon2id run. */
export const argonVerifyOrDummy = async (text: string, hash: string | null): Promise<boolean> => {
    const matches = await argonVerify(text, hash ?? DUMMY_HASH);
    return hash !== null && matches;
};
