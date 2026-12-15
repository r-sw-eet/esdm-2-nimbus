// Own sign-in (0004 section 10): the register door's account, and the doors under /auth. Every answer is the 1003
// shape; no password, token or hash goes into an event, a log line or an answer (R15-28).

import { getLogger } from '@nimbus-cqrs/core';
import { type Context, Hono } from 'hono';
import { commandBody } from '../write/body.ts';
import { passwordHash, setPassword } from '../eventstore/store.ts';
import { argonVerifyOrDummy } from './argon.ts';
import { ANONYMOUS } from './caller.ts'; // @v05
import { clockNow } from './clock.ts'; // @v05
import { namedDoor } from './doorChecks.ts'; // @v05
import {
    actingAsRefused,
    invalidInput,
    nameTaken,
    signInFailed,
    subjectNotPristine,
    tokenInvalid,
    tokenMissing,
    tooManyAttempts,
} from './errors.ts';
import { describe } from './failure.ts';
import { bearer, clientAddress, keySource, privateAnswer, setOwnTokenCheck } from './gate.ts';
import * as store from './signInStore.ts';
import { base64url, signJwt, TokenError } from './token.ts';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export const RESET_MS = 1_800_000;
export const CONFIRM_MS = 604_800_000;

/** The register command of the model, as the generator found it. */
export interface RegisterSpec {
    /** The field that holds the account id. */
    identity: string;
    name: string;
    password: string;
    tenant: string | null;
    actors: string | null;
    /** `sign-in-actors`: the actors of an account whose command sets none. */
    defaultActors: readonly string[];
}

// ---- the stub of 1005 --------------------------------------------------

/** Sends a reset or confirmation token to the person; the product's own code. */
export type Delivery = (account: string, purpose: store.Purpose, token: string) => Promise<void>;

/** Without a stub of the product: POST to SIGN_IN_DELIVERY_URL when set, else only a log line without the token. */
let delivery: Delivery = async (account, purpose, token) => {
    const url = Deno.env.get('SIGN_IN_DELIVERY_URL');
    if (url === undefined || url === '') {
        getLogger().warn({ category: 'SignIn', message: `no delivery for the ${purpose} token of ${account}` });
        return;
    }
    const answer = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account, purpose, token }),
    });
    await answer.body?.cancel();
    if (!answer.ok) throw new Error(`the delivery answered ${answer.status}`);
};

export const setSignInDelivery = (stub: Delivery): void => void (delivery = stub);

export const deliverSignInToken = (account: string, purpose: store.Purpose, token: string): void =>
    void delivery(account, purpose, token).catch((error) =>
        getLogger().error({
            category: 'SignIn',
            message: `the ${purpose} token of ${account} was not delivered: ${describe(error)}`,
        })
    );

// ---- passwords --------------------------------------------------------

/** R15-21: NFC first, then PASSWORD_MIN to PASSWORD_MAX code points. */
export const passwordIssue = (password: unknown, path: (string | number)[]) => {
    if (typeof password !== 'string') return { path, rule: 'type', limit: 'string' };
    const length = [...password.normalize('NFC')].length;
    if (length < PASSWORD_MIN) return { path, rule: 'minLength', limit: PASSWORD_MIN };
    if (length > PASSWORD_MAX) return { path, rule: 'maxLength', limit: PASSWORD_MAX };
    return null;
};

/** The body with its password in NFC, so the hash and the length see the same text. */
export const withNfcPassword = (body: unknown, field: string): unknown => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return body;
    const value = (body as Record<string, unknown>)[field];
    return typeof value === 'string' ? { ...body, [field]: value.normalize('NFC') } : body;
};

// ---- the register door ------------------------------------------------

export interface Reservation {
    name: string;
    account: string;
    /** The client address of the register request, for the mail limit (R15-72); null without the request. */
    address: string | null;
}

/**
 * Reserves the name of a register command whose fields passed. The reservation is the gate (R15-69): only the request
 * that holds it sends the command. A taken name is 409 NAME_TAKEN, an account id that holds a name already 409
 * SUBJECT_NOT_PRISTINE, as the write side answers it.
 */
export const reserveName = async (
    spec: RegisterSpec,
    data: Record<string, unknown>,
    c?: Context,
): Promise<Reservation | null> => {
    const account = data[spec.identity];
    const name = data[spec.name];
    const password = data[spec.password];
    if (typeof account !== 'string' || typeof name !== 'string' || typeof password !== 'string') return null;
    const actors = spec.actors === null ? [] : data[spec.actors];
    const tenant = spec.tenant === null ? null : data[spec.tenant];
    const reserved = await store.reserveAccount(name, {
        account,
        tenant: typeof tenant === 'string' ? tenant : null,
        actors: Array.isArray(actors) && actors.length > 0 ? actors.map(String) : [...spec.defaultActors],
    });
    if (reserved === 'account') throw subjectNotPristine(account);
    if (reserved === 'name') throw nameTaken(name);
    return { name, account, address: c === undefined ? null : clientAddress(c) };
};

/** The mail keys of a name and an address (R15-72). */
const mailKeys = (name: string, address: string | null): string[] => [
    `name:${store.foldName(name)}`,
    ...(address === null ? [] : [`address:${address}`]),
];

/** After the register command: the confirmation token goes to the stub, unless the mail limit holds it back. */
export const registered = async (reservation: Reservation | null): Promise<void> => {
    if (reservation === null) return;
    if (!await store.mailAllowed(mailKeys(reservation.name, reservation.address))) {
        getLogger().warn({ category: 'SignIn', message: `mail limit: no confirm token for ${reservation.account}` });
        return;
    }
    const token = randomToken();
    await store.storeToken(
        await store.tokenHash(token),
        reservation.account,
        'confirm',
        new Date(Date.now() + CONFIRM_MS),
    );
    deliverSignInToken(reservation.account, 'confirm', token);
};

/** A refused register command gives its name back. */
export const unreserve = async (reservation: Reservation | null): Promise<void> => {
    if (reservation !== null) await store.releaseAccount(reservation.name, reservation.account);
};

// ---- tokens -----------------------------------------------------------

/** R15-25, R15-26: 32 random bytes, base64url. */
export const randomToken = (): string => base64url(crypto.getRandomValues(new Uint8Array(32)));

const setClaim = (payload: Record<string, unknown>, path: string, value: unknown): void => {
    const keys = path.split('.');
    let at = payload;
    for (const key of keys.slice(0, -1)) {
        at[key] = at[key] !== null && typeof at[key] === 'object' ? at[key] : {};
        at = at[key] as Record<string, unknown>;
    }
    at[keys[keys.length - 1]] = value;
};

/** R15-24: the access token of an account in a session family. */
export const accessToken = async (
    account: store.Account,
    family: string,
    amr?: readonly string[], // @v05
): Promise<{ token: string; seconds: number }> => {
    const keys = keySource();
    if (keys?.signing == null) throw new Error('own sign-in has no signing key');
    const settings = keys.settings;
    const seconds = settings.issue!.accessMinutes * 60;
    // @v05 {
    const iat = Math.floor(clockNow() / 1000);
    // @v05 }
    // @v04 {
    // const iat = Math.floor(Date.now() / 1000);
    // @v04 }
    const payload: Record<string, unknown> = {};
    setClaim(payload, settings.claims.subject, account.account);
    setClaim(payload, settings.claims.tenant, account.tenant);
    setClaim(payload, settings.claims.actors, account.actors);
    Object.assign(payload, {
        aud: settings.audience,
        iss: settings.issue!.issuer,
        iat,
        exp: iat + seconds,
        jti: `${family}.${randomToken().slice(0, 16)}`,
        ...(amr === undefined ? {} : { amr: [...amr] }), // @v05
    });
    return { token: await signJwt(payload, keys.signing), seconds };
};

const refreshMs = (): number => keySource()!.settings.issue!.refreshDays * 86_400_000;

// @v04 {
// const pair = async (account: store.Account, family: string, refresh: string) => {
//     const { token, seconds } = await accessToken(account, family);
// @v04 }
// @v05 {
const pair = async (account: store.Account, family: string, refresh: string, amr?: readonly string[]) => {
    const { token, seconds } = await accessToken(account, family, amr);
    // @v05 }
    return { accessToken: token, refreshToken: refresh, tokenType: 'Bearer', expiresIn: seconds };
};

// @v04 {
// const newSession = async (account: store.Account) => {
// @v04 }
// @v05 {
/** A new session family of the account; `amr` says how it signed in (R16-41). */
export const newSession = async (account: store.Account, amr: readonly string[] = ['pwd']) => {
    // @v05 }
    const family = crypto.randomUUID();
    const refresh = randomToken();
    await store.startSession(
        await store.tokenHash(refresh),
        family,
        account.account,
        new Date(Date.now() + refreshMs()),
    );
    return pair(account, family, refresh, amr); // @v05
    // @v04 {
    // return pair(account, family, refresh);
    // @v04 }
};

/** The family of an access token of this app: the part of `jti` before the dot. */
const familyOf = (payload: Record<string, unknown>): string | null => {
    const jti = payload['jti'];
    return typeof jti === 'string' && jti.includes('.') ? jti.slice(0, jti.indexOf('.')) : null;
};

/** Opens the store of own sign-in; boot calls it, so a missing PG_URL exits 78. */
export const prepareSignIn = (): Promise<void> => store.prepareSignInStore();

// The gate asks whether an issued token's session lives (sign-out, R15-27) and whether its account is confirmed.
setOwnTokenCheck(async (payload) => {
    await prepareSignIn();
    const family = familyOf(payload);
    const subject = keySource()?.settings.claims.subject ?? 'sub';
    const account = payload[subject];
    if (family === null || typeof account !== 'string') return { alive: false, confirmed: false, actors: [] };
    return await store.tokenState(family, account);
});

// ---- the /auth doors --------------------------------------------------

/** R15-73: a 503 BUSY of the Argon2id cap carries its `Retry-After`. */
const busyAnswer = async <T>(c: Context, work: () => Promise<T>): Promise<T> => {
    try {
        return await work();
    } catch (error) {
        const after = (error as { details?: { errorCode?: unknown; retryAfter?: unknown } }).details;
        if (after?.errorCode === 'BUSY') c.header('Retry-After', String(after.retryAfter));
        throw error;
    }
};

const texts = async (c: Context, names: string[]): Promise<Record<string, string>> => {
    const body = await commandBody(c);
    const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const issues = names.flatMap((name) =>
        typeof record[name] === 'string'
            ? []
            : [{ path: [name], rule: record[name] === undefined ? 'required' : 'type' }]
    );
    if (issues.length > 0) throw invalidInput('The provided input is invalid', { issues });
    return Object.fromEntries(names.map((name) => [name, record[name] as string]));
};

const newPasswordChecked = (password: string, field: string): string => {
    const issue = passwordIssue(password, [field]);
    if (issue !== null) throw invalidInput('The provided input is invalid', { issues: [issue] });
    return password.normalize('NFC');
};

/** The payload of this app's own access token sent with the request; acting tokens are refused here (R15-20). */
const ownPayload = async (c: Context): Promise<{ account: string; family: string }> => {
    const token = bearer(c);
    if (token === null) throw tokenMissing();
    const keys = keySource()!;
    let payload: Record<string, unknown>;
    try {
        payload = await keys.verify(token);
    } catch (error) {
        if (!(error instanceof TokenError)) throw error;
        getLogger().info({ category: 'Auth', message: `token refused: ${error.reason}`, data: { kid: error.kid } });
        throw tokenInvalid();
    }
    if (payload['act'] !== undefined) throw actingAsRefused('change-password');
    const family = familyOf(payload);
    const account = payload[keys.settings.claims.subject];
    if (family === null || typeof account !== 'string' || !(await store.tokenState(family, account)).alive) {
        throw tokenInvalid();
    }
    return { account, family };
};

/** R15-92: a door of section 10 that hands nothing back answers 200 with this body, as 1004 lists no 204. */
const DONE = { ok: true };

/** The doors of section 10 and the key set; all public, all private to the cache (R15-4). */
export const signInRouter = (): Hono => {
    const router = new Hono();
    router.use('/auth/*', privateAnswer);
    router.use('/auth/*', async (_c, next) => {
        await prepareSignIn();
        await next();
    });

    router.post('/auth/sign-in', async (c) => {
        const { name, password } = await texts(c, ['name', 'password']);
        await namedDoor(c, 'auth/sign-in'); // @v05
        const nameKey = `name:${store.foldName(name)}`;
        const addressKey = `address:${clientAddress(c)}`;
        // R15-70: the check and the count are one step; the try is counted before the hash runs.
        const left = await store.attempt([nameKey, addressKey]);
        if (left > 0) {
            const seconds = Math.ceil(left / 1000);
            c.header('Retry-After', String(seconds));
            throw tooManyAttempts(seconds);
        }
        const account = await store.accountByName(name);
        const hash = account === null ? null : await passwordHash(account.account);
        // R15-22: an unknown name costs one Argon2id run too, and answers the same body.
        const passed = await busyAnswer(c, () => argonVerifyOrDummy(password.normalize('NFC'), hash));
        if (!passed || account!.locked) throw signInFailed();
        await store.succeeded(nameKey, addressKey);
        return c.json(await newSession(account!));
    });

    router.post('/auth/refresh', async (c) => {
        const { refreshToken } = await texts(c, ['refreshToken']);
        await namedDoor(c, 'auth/refresh'); // @v05
        const next = randomToken();
        const rotated = await store.rotateSession(
            await store.tokenHash(refreshToken),
            await store.tokenHash(next),
            new Date(Date.now() + refreshMs()),
        );
        if (rotated === 'reused' || rotated === 'unknown') {
            if (rotated === 'reused') {
                getLogger().warn({ category: 'Auth', message: 'a used refresh token came again; its family ends' });
            }
            throw tokenInvalid();
        }
        const account = await store.accountById(rotated.account);
        if (account === null || account.locked) throw tokenInvalid();
        return c.json(await pair(account, rotated.family, next));
    });

    router.post('/auth/sign-out', async (c) => {
        const { refreshToken } = await texts(c, ['refreshToken']);
        await namedDoor(c, 'auth/sign-out'); // @v05
        const family = await store.liveFamily(await store.tokenHash(refreshToken));
        if (family === null) throw tokenInvalid();
        await store.endFamily(family);
        return c.json(DONE);
    });

    router.post('/auth/change-password', async (c) => {
        const { account, family } = await ownPayload(c);
        const { currentPassword, newPassword } = await texts(c, ['currentPassword', 'newPassword']);
        await namedDoor(c, 'auth/change-password', { ...ANONYMOUS, subject: account }); // @v05
        const next = newPasswordChecked(newPassword, 'newPassword');
        const hash = await passwordHash(account);
        if (!await busyAnswer(c, () => argonVerifyOrDummy(currentPassword.normalize('NFC'), hash))) {
            throw signInFailed();
        }
        await busyAnswer(c, () => setPassword(account, next));
        await store.endAccountSessions(account, family);
        return c.json(DONE);
    });

    router.post('/auth/reset-request', async (c) => {
        const { name } = await texts(c, ['name']);
        await namedDoor(c, 'auth/reset-request'); // @v05
        const address = clientAddress(c);
        // The same answer whether the name exists or not, or the mail limit holds the mail back (R15-72).
        void (async () => {
            const account = await store.accountByName(name);
            if (account === null) return;
            if (!await store.mailAllowed(mailKeys(name, address))) return;
            const token = randomToken();
            await store.storeToken(
                await store.tokenHash(token),
                account.account,
                'reset',
                new Date(Date.now() + RESET_MS),
            );
            deliverSignInToken(account.account, 'reset', token);
        })().catch((error) => getLogger().error({ category: 'SignIn', message: `reset request: ${describe(error)}` }));
        return c.json({ accepted: true }, 202);
    });

    router.post('/auth/reset', async (c) => {
        // R15-91: one new password, so its field is `password`.
        const { token, password } = await texts(c, ['token', 'password']);
        await namedDoor(c, 'auth/reset'); // @v05
        const next = newPasswordChecked(password, 'password');
        const account = await store.useToken(await store.tokenHash(token), 'reset');
        if (account === null) throw tokenInvalid();
        await busyAnswer(c, () => setPassword(account, next));
        // The reset token came by mail, so it proves the mailbox as a confirmation would (R15-72).
        await store.confirmAccount(account);
        await store.endAccountSessions(account, null);
        return c.json(DONE);
    });

    router.post('/auth/confirm', async (c) => {
        const { token } = await texts(c, ['token']);
        await namedDoor(c, 'auth/confirm'); // @v05
        const account = await store.useToken(await store.tokenHash(token), 'confirm');
        if (account === null) throw tokenInvalid();
        await store.confirmAccount(account);
        return c.json(DONE);
    });

    router.get('/.well-known/jwks.json', (c) => {
        c.header('Cache-Control', 'public, max-age=300');
        // R15-79: the previous key stays in the set while its tokens may still live.
        return c.json({ keys: keySource()!.ownKeys().map((key) => key.publicJwk) });
    });

    return router;
};
