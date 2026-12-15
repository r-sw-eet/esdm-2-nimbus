// Passkeys of own sign-in (R16-42 to R16-44): the four doors under /auth/passkey and the rows of `sign_in_passkeys`.
// The ceremonies' checks live in webauthn.ts; no passkey is ever an event.

import { getLogger } from '@nimbus-cqrs/core';
import { type Context, Hono } from 'hono';
import { commandBody } from '../write/body.ts';
import { namedDoor } from './doorChecks.ts';
import { invalidInput, Misconfigured, signInFailed, tooManyAttempts } from './errors.ts';
import { clientAddress, keySource, privateAnswer } from './gate.ts';
import { FACTOR_CHALLENGE_MS, newSession, ownFactorGate, randomToken, setPasskeyCheck } from './signIn.ts';
import * as store from './signInStore.ts';
import type { PasskeySettings } from './token.ts';
import {
    assertionIds,
    type Ceremony,
    challengeOf,
    originIssue,
    PASSKEY_ALGORITHMS,
    PasskeyError,
    toBase64url,
    verifyAssertion,
    verifyRegistration,
} from './webauthn.ts';

/** The `amr` of a passkey sign-in (R16-41): attestation `none` cannot tell a hardware key. */
export const PASSKEY_AMR = ['swk', 'mfa'] as const;

/** A sign-in challenge belongs to no account yet: its `sign_in_tokens` row names this one. */
const NO_ACCOUNT = '';

const settings = (): PasskeySettings => {
    const passkeys = keySource()?.settings.passkeys;
    if (passkeys == null) throw new Misconfigured('auth.yaml has no issue.passkeys');
    return passkeys;
};

/** 0004-E17 at boot: a passkey origin that is not `https` (or `http://localhost` in dev mode) exits 78. */
export const checkPasskeyOrigins = (passkeys: PasskeySettings | null | undefined = keySource()?.settings.passkeys) => {
    if (passkeys == null) throw new Misconfigured('auth.yaml has no issue.passkeys');
    for (const origin of passkeys.origins) {
        const issue = originIssue(origin, Deno.env.get('DEV_CONSOLE') === 'true');
        if (issue !== null) throw new Misconfigured(`auth.yaml: the issue.passkeys origin ${origin} ${issue}`);
    }
};

// ---- the rows ---------------------------------------------------------

/** The user handle of an account: the SHA-256 of its id, so no name or address reaches the authenticator. */
export const userHandle = async (account: string): Promise<string> =>
    toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(account))));

export const hasPasskey = async (account: string): Promise<boolean> => {
    const sql = await store.signInSql();
    const rows = await sql`SELECT 1 FROM sign_in_passkeys WHERE account = ${account} LIMIT 1`;
    return rows.length > 0;
};

// R16-42: an account with a passkey has a factor, so its enrollments need a token with `mfa`.
setPasskeyCheck(hasPasskey);

const accountPasskeys = async (account: string): Promise<{ id: string; transports: string[] }[]> => {
    const sql = await store.signInSql();
    const rows = await sql`
        SELECT credential_id, transports FROM sign_in_passkeys WHERE account = ${account} ORDER BY created_at`;
    return rows.map((row) => ({
        id: String(row['credential_id']),
        transports: Array.isArray(row['transports']) ? (row['transports'] as unknown[]).map(String) : [],
    }));
};

/** Stores a new passkey; false when its credential id is taken already. */
const addPasskey = async (
    account: string,
    passkey: { credentialId: string; publicKey: string; counter: number; transports: string[] },
): Promise<boolean> => {
    const sql = await store.signInSql();
    const rows = await sql`
        INSERT INTO sign_in_passkeys (credential_id, account, public_key, counter, transports, created_at)
        VALUES (${passkey.credentialId}, ${account}, ${passkey.publicKey}, ${passkey.counter},
                ${sql.json(passkey.transports)}, now())
        ON CONFLICT (credential_id) DO NOTHING
        RETURNING credential_id`;
    return rows.length === 1;
};

const passkeyRow = async (credentialId: string) => {
    const sql = await store.signInSql();
    const rows = await sql`
        SELECT account, public_key, counter FROM sign_in_passkeys WHERE credential_id = ${credentialId}`;
    return rows.length === 0 ? null : {
        account: String(rows[0]['account']),
        publicKey: String(rows[0]['public_key']),
        counter: Number(rows[0]['counter']),
    };
};

/** Compare and set: of two parallel sign-ins with one counter value, only one moves it. */
const moveCounter = async (credentialId: string, from: number, to: number): Promise<boolean> => {
    const sql = await store.signInSql();
    const rows = await sql`
        UPDATE sign_in_passkeys SET counter = ${to}
        WHERE credential_id = ${credentialId} AND counter = ${from}
        RETURNING credential_id`;
    return rows.length === 1;
};

/** A ceremony's challenge: 32 random bytes, kept as SHA-256 with purpose `passkey`, single use (R16-43). */
const newChallenge = async (account: string): Promise<string> => {
    const challenge = randomToken();
    await store.storeToken(
        await store.tokenHash(challenge),
        account,
        'passkey',
        new Date(Date.now() + FACTOR_CHALLENGE_MS),
    );
    // Sign-in challenges come from an open door; spent ones are swept now and then.
    if (Math.random() < 0.01) {
        const sql = await store.signInSql();
        await sql`DELETE FROM sign_in_tokens WHERE purpose = 'passkey' AND expires_at < now()`;
    }
    return challenge;
};

const ceremony = (challenge: string): Ceremony => ({
    challenge,
    rpId: settings().rpId,
    origins: settings().origins,
});

/** 400 INVALID_INPUT with the issue rule `passkey` (R16-43); the reason goes to the log only. */
const registrationRefused = (reason: string) => {
    getLogger().info({ category: 'Passkey', message: `registration refused: ${reason}` });
    return invalidInput('The provided input is invalid', { issues: [{ path: ['response'], rule: 'passkey' }] });
};

const signInRefused = (reason: string) => {
    getLogger().info({ category: 'Passkey', message: `sign-in refused: ${reason}` });
    return signInFailed();
};

const reasonOf = (error: unknown): string => {
    if (error instanceof PasskeyError) return error.message;
    throw error;
};

// ---- the doors --------------------------------------------------------

/** The four passkey doors of R16-43; private to the cache like every /auth door. */
export const passkeyRouter = (): Hono => {
    const router = new Hono();
    router.use('/auth/passkey/*', privateAnswer);

    router.post('/auth/passkey/register-options', async (c) => {
        const own = await ownFactorGate(c, 'auth/passkey/register-options', true);
        const name = await store.accountName(own.account) ?? own.account;
        const challenge = await newChallenge(own.account);
        const { rpId } = settings();
        return c.json({
            rp: { id: rpId, name: keySource()!.settings.audience },
            user: { id: await userHandle(own.account), name, displayName: name },
            challenge,
            pubKeyCredParams: PASSKEY_ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
            timeout: FACTOR_CHALLENGE_MS,
            excludeCredentials: (await accountPasskeys(own.account)).map((p) => ({ type: 'public-key', ...p })),
            authenticatorSelection: {
                residentKey: 'preferred',
                requireResidentKey: false,
                userVerification: 'required',
            },
            attestation: 'none',
        });
    });

    router.post('/auth/passkey/register', async (c) => {
        const own = await ownFactorGate(c, 'auth/passkey/register', true);
        const body = await commandBody(c);
        const challenge = challengeOf(body, 'webauthn.create');
        if (challenge === null) throw registrationRefused('no challenge of a registration');
        // Used up by any try, and only by the account it was issued to.
        if (!await store.useAccountToken(await store.tokenHash(challenge), 'passkey', own.account)) {
            throw registrationRefused('unknown, used or expired challenge');
        }
        let passkey;
        try {
            passkey = await verifyRegistration(body, ceremony(challenge));
        } catch (error) {
            throw registrationRefused(reasonOf(error));
        }
        if (!await addPasskey(own.account, passkey)) throw registrationRefused('the credential is registered already');
        return c.json({ credentialId: passkey.credentialId });
    });

    router.post('/auth/passkey/sign-in-options', async (c: Context) => {
        await namedDoor(c, 'auth/passkey/sign-in-options');
        const challenge = await newChallenge(NO_ACCOUNT);
        return c.json({
            challenge,
            rpId: settings().rpId,
            timeout: FACTOR_CHALLENGE_MS,
            userVerification: 'required',
            allowCredentials: [],
        });
    });

    router.post('/auth/passkey/sign-in', async (c) => {
        const body = await commandBody(c);
        await namedDoor(c, 'auth/passkey/sign-in');
        // A failure counts under the address; the try is counted before any check runs (R15-70).
        const addressKey = `address:${clientAddress(c)}`;
        const left = await store.attempt([addressKey]);
        if (left > 0) {
            const seconds = Math.ceil(left / 1000);
            c.header('Retry-After', String(seconds));
            throw tooManyAttempts(seconds);
        }
        const ids = assertionIds(body);
        const challenge = challengeOf(body, 'webauthn.get');
        if (ids === null || challenge === null) throw signInRefused('no assertion');
        if (await store.useToken(await store.tokenHash(challenge), 'passkey') !== NO_ACCOUNT) {
            throw signInRefused('unknown, used or expired challenge');
        }
        const row = await passkeyRow(ids.credentialId);
        if (row === null) throw signInRefused('unknown credential');
        if (ids.userHandle !== null && ids.userHandle !== await userHandle(row.account)) {
            throw signInRefused('user handle of another account');
        }
        let counter: number;
        try {
            counter = await verifyAssertion(body, ceremony(challenge), row);
        } catch (error) {
            throw signInRefused(reasonOf(error));
        }
        if (!await moveCounter(ids.credentialId, row.counter, counter)) throw signInRefused('counter moved meanwhile');
        const account = await store.accountById(row.account);
        if (account === null || account.locked) throw signInRefused('no account, or a locked one');
        await store.giveBack([addressKey]);
        return c.json(await newSession(account, PASSKEY_AMR));
    });

    return router;
};
