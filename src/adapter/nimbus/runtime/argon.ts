// Argon2id for passwords (0004 section 10) and `hash` secrets (0003): the OWASP minimum, as a PHC string.

import { argon2id, argon2Verify } from 'hash-wasm';

/** m in KiB, t passes, p lanes (blueprint constant ARGON2). */
export const ARGON2 = { memoryKiB: 19_456, iterations: 2, parallelism: 1, hashBytes: 32, saltBytes: 16 } as const;

/** Verified when a sign-in name is unknown, so the answer takes as long as a wrong password (R15-22). */
export const DUMMY_HASH =
    '$argon2id$v=19$m=19456,t=2,p=1$QAvy9ISM+aLHUFJsIA7C/w$NGJV/F8NcufmNr8rdfC8DyVi3Lm8+FufqMjf9n8ZZUU';

/** The PHC string of a fresh salted hash. */
export const argonHash = (text: string): Promise<string> =>
    argon2id({
        password: text,
        salt: crypto.getRandomValues(new Uint8Array(ARGON2.saltBytes)),
        parallelism: ARGON2.parallelism,
        iterations: ARGON2.iterations,
        memorySize: ARGON2.memoryKiB,
        hashLength: ARGON2.hashBytes,
        outputType: 'encoded',
    });

/** Whether the text matches the hash; a hash that is no PHC string never matches. */
export const argonVerify = async (text: string, hash: string): Promise<boolean> => {
    try {
        return await argon2Verify({ password: text, hash });
    } catch {
        return false;
    }
};

/** Verifies against the dummy when there is no hash, so both paths cost one Argon2id run. */
export const argonVerifyOrDummy = async (text: string, hash: string | null): Promise<boolean> => {
    const matches = await argonVerify(text, hash ?? DUMMY_HASH);
    return hash !== null && matches;
};
