// Own sign-in (0004 section 10): the register door's account, and the doors under /auth. Every answer is the 1003
// shape; no password, token or hash goes into an event, a log line or an answer (R15-28).

import { getLogger } from '@nimbus-cqrs/core';
import { Exception } from '@nimbus-cqrs/core'; // @v05
import { type Context, Hono } from 'hono';
import { commandBody } from '../write/body.ts';
import { passwordHash, setPassword } from '../eventstore/store.ts';
import { argonVerifyOrDummy } from './argon.ts';
import { ANONYMOUS } from './caller.ts'; // @v05
import { clockNow } from './clock.ts'; // @v05
import { namedDoor } from './doorChecks.ts'; // @v05
import { factorHeader, foldRecoveryCode, matchingSteps, newRecoveryCode, newTotpSecret } from './factor.ts'; // @v05
import { otpauthUri, RECOVERY_CODES } from './factor.ts'; // @v05
import { SIGN_IN_PASSWORD } from '../eventstore/classes.ts'; // @v05
import { secret, storeSecret } from '../eventstore/personalStore.ts'; // @v05
import { seal } from '../eventstore/secrets.ts'; // @v05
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
import { count } from './telemetry.ts'; // @v06
import { bearer, clientAddress, keySource, privateAnswer, setActingTokenIssuer, setOwnTokenCheck } from './gate.ts';
import { callerOfToken } from './gate.ts'; // @v05
import * as store from './signInStore.ts';
import { base64url, signJwt, TokenError } from './token.ts';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export const RESET_MS = 1_800_000;
export const CONFIRM_MS = 604_800_000;
/** An acting token lives 15 minutes; `start-acting` again gives the next one (0004 section 10). */
export const ACTING_TOKEN_S = 900;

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
        count('esdm_mail_suppressed_total', { purpose: 'confirm' }); // @v06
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

/** R15-24: the access token of an account in a session family; with `real` an acting token of that person's session. */
export const accessToken = async (
    account: store.Account,
    family: string,
    amr?: readonly string[], // @v05
    real: string | null = null,
): Promise<{ token: string; seconds: number }> => {
    const keys = keySource();
    if (keys?.signing == null) throw new Error('own sign-in has no signing key');
    const settings = keys.settings;
    const seconds = real === null ? settings.issue!.accessMinutes * 60 : ACTING_TOKEN_S;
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
        ...(real === null ? {} : { act: { sub: real } }),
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
    // @v05 {
    const expires = new Date(Date.now() + refreshMs());
    await store.startSessionWith(await store.tokenHash(refresh), family, account.account, expires, amr);
    // @v05 }
    // @v04 {
    // await store.startSession(
    //     await store.tokenHash(refresh),
    //     family,
    //     account.account,
    //     new Date(Date.now() + refreshMs()),
    // );
    // @v04 }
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
    const act = payload['act'];
    if (act === undefined) return await store.tokenState(family, account);
    // An acting token lives in the session of the real person and carries the rights the acted-for account has now.
    const real = (act as { sub?: unknown } | null)?.sub;
    const target = await store.accountById(account);
    const alive = typeof real === 'string' && target !== null && !target.locked &&
        (await store.tokenState(family, real)).alive;
    return { alive, confirmed: target?.confirmed === true, actors: target?.actors ?? [] };
});

setActingTokenIssuer(async (realToken, subject) => {
    await prepareSignIn();
    const own = await ownPayload(realToken);
    const target = await store.accountById(subject);
    if (target === null || target.locked) {
        throw invalidInput('The provided input is invalid', { issues: [{ path: ['subject'], rule: 'account' }] });
    }
    // @v05 {
    // The second factor of the token is the one the real person showed (R16-35).
    const { token, seconds } = await accessToken(target, own.family, own.amr, own.account);
    // @v05 }
    // @v04 {
    // const { token, seconds } = await accessToken(target, own.family, own.account);
    // @v04 }
    return { tenant: target.tenant, answer: { accessToken: token, tokenType: 'Bearer', expiresIn: seconds } };
});

// ---- the /auth doors --------------------------------------------------

/** R15-73: a 503 BUSY of the Argon2id cap carries its `Retry-After`. */
const busyAnswer = async <T>(c: Context, work: () => Promise<T>): Promise<T> => {
    try {
        return await work();
    } catch (error) {
        const after = (error as { details?: { errorCode?: unknown; retryAfter?: unknown } }).details;
        if (after?.errorCode === 'BUSY') count('esdm_hash_busy_total'); // @v06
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
const ownPayload = async (token: string | null): Promise<{ account: string; family: string; amr?: string[] }> => {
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
    const amr = payload['amr'];
    return { account, family, ...(Array.isArray(amr) ? { amr: amr.map(String) } : {}) };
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
            count('esdm_sign_in_total', { outcome: 'slowed' }); // @v06
            count('esdm_rate_limited_total', { door: 'auth/sign-in', code: 'TOO_MANY_ATTEMPTS' }); // @v06
            throw tooManyAttempts(seconds);
        }
        const account = await store.accountByName(name);
        const hash = account === null ? null : await passwordHash(account.account);
        // R15-22: an unknown name costs one Argon2id run too, and answers the same body.
        const passed = await busyAnswer(c, () => argonVerifyOrDummy(password.normalize('NFC'), hash));
        if (!passed || account!.locked) count('esdm_sign_in_total', { outcome: 'failed' }); // @v06
        if (!passed || account!.locked) throw signInFailed();
        // @v05 {
        // R16-39: with TOTP on the right password gives its try back, but clears no count, and asks for the code.
        if (await store.totpOn(account!.account)) {
            await store.giveBack([nameKey, addressKey]);
            throw await factorChallenge(account!.account);
        }
        // @v05 }
        await store.succeeded(nameKey, addressKey);
        count('esdm_sign_in_total', { outcome: 'ok' }); // @v06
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
                count('esdm_refresh_reuse_total'); // @v06
                getLogger().warn({ category: 'Auth', message: 'a used refresh token came again; its family ends' });
            }
            throw tokenInvalid();
        }
        const account = await store.accountById(rotated.account);
        if (account === null || account.locked) throw tokenInvalid();
        return c.json(await pair(account, rotated.family, next, await store.familyAmr(rotated.family))); // @v05
        // @v04 {
        // return c.json(await pair(account, rotated.family, next));
        // @v04 }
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
        const { account, family } = await ownPayload(bearer(c));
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

    // @v05 {
    factorRoutes(router);

    // @v05 }
    router.get('/.well-known/jwks.json', (c) => {
        c.header('Cache-Control', 'public, max-age=300');
        // R15-79: the previous key stays in the set while its tokens may still live.
        return c.json({ keys: keySource()!.ownKeys().map((key) => key.publicJwk) });
    });

    return router;
};
// @v05 {

// ---- the second factor (R16-37 to R16-42) -----------------------------

/** FACTOR_CHALLENGE_MS: how long the challenge of a two-step sign-in lives. */
export const FACTOR_CHALLENGE_MS = 300_000;

const conflict = (code: 'FACTOR_ON' | 'FACTOR_OFF', message: string): Exception =>
    new Exception('CONFLICT', message, { errorCode: code }, 409);
const factorOn = () => conflict('FACTOR_ON', 'TOTP is on already');
const factorOff = () => conflict('FACTOR_OFF', 'TOTP is not on');
/** 401 FACTOR_REQUIRED of an enrollment door (R16-42), as factorGate.ts answers it for a model door. */
const factorRequired = (door: string): Exception =>
    new Exception('UNAUTHORIZED', 'A second factor is required', { errorCode: 'FACTOR_REQUIRED', door }, 401);
const wrongCode = () => invalidInput('The provided input is invalid', { issues: [{ path: ['code'], rule: 'code' }] });

/** The `secrets` key of a TOTP secret of the account: `<aggregate>/<account>/totp` or `.../totp-pending`. */
const totpKey = (account: string, field: 'totp' | 'totp-pending'): string =>
    `${SIGN_IN_PASSWORD?.aggregate ?? 'account'}/${account}/${field}`;

/** Whether an account has a passkey; the passkey doors set it (R16-42). */
export type PasskeyCheck = (account: string) => Promise<boolean>;
let passkeyCheck: PasskeyCheck = () => Promise.resolve(false);
export const setPasskeyCheck = (check: PasskeyCheck): void => void (passkeyCheck = check);

/** R16-42: an account with a factor (TOTP on or a passkey) enrolls only with a token whose `amr` holds `mfa`. */
export const enrollmentNeedsMfa = async (account: string): Promise<boolean> =>
    await store.totpOn(account) || await passkeyCheck(account);

/** What a factor door knows of its caller: the account, the session family and the `amr` of the token. */
export interface OwnCaller {
    account: string;
    family: string;
    amr: readonly string[];
}

const jti = (token: string): unknown => {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return (JSON.parse(atob(part)) as Record<string, unknown>)['jti'];
};

/**
 * The gate of a door that takes the app's own token (R16-1): the token (401), the rate check, the factor an
 * enrollment needs (401 FACTOR_REQUIRED, R16-42, before any state check), then an acting token is refused (403).
 */
export const ownFactorGate = async (c: Context, door: string, enrollment: boolean): Promise<OwnCaller> => {
    const token = bearer(c);
    const caller = await callerOfToken(token);
    if (caller === null) throw tokenMissing();
    const family = familyOf({ jti: jti(token!) });
    if (family === null) throw tokenInvalid();
    const account = caller.subject!;
    await namedDoor(c, door, { ...ANONYMOUS, subject: account, tenant: caller.tenant });
    const amr = caller.factor?.amr ?? [];
    if (enrollment && !amr.includes('mfa') && await enrollmentNeedsMfa(account)) {
        c.header('WWW-Authenticate', factorHeader(keySource()!.settings.factor ?? null));
        throw factorRequired(door);
    }
    if (caller.realSubject !== null) throw actingAsRefused(door);
    return { account, family, amr };
};

/** The `code` of a factor door's body: a text, else 400. */
const codeOf = (body: unknown, field = 'code'): string => {
    const value = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)[field] : undefined;
    if (typeof value === 'string') return value;
    throw invalidInput('The provided input is invalid', {
        issues: [{ path: [field], rule: value === undefined ? 'required' : 'type' }],
    });
};

/** A wrong code of a factor door counts as a failure of the account's name (R16-37). */
const countName = async (account: string): Promise<void> => {
    const name = await store.accountName(account);
    if (name !== null) await store.attempt([`name:${name}`]);
};

/** R16-38: a current code of the account's TOTP secret, taken once. */
const currentCode = async (account: string, field: 'totp' | 'totp-pending', code: string): Promise<boolean> => {
    const value = await secret(totpKey(account, field));
    if (value === null) return false;
    const steps = await matchingSteps(value, code, clockNow());
    return steps.length > 0 && await store.takeTotpStep(account, steps, field === 'totp-pending');
};

/** R16-40: RECOVERY_CODES new codes; only their hashes are kept, and the old set goes. */
const newRecoveryCodes = async (account: string): Promise<string[]> => {
    const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
    await store.replaceRecovery(
        account,
        await Promise.all(codes.map((code) => store.tokenHash(foldRecoveryCode(code)))),
    );
    return codes;
};

/** R16-39: the right password of an account with TOTP on: a single-use challenge for the second step. */
const factorChallenge = async (account: string): Promise<Exception> => {
    count('esdm_sign_in_total', { outcome: 'factor_required' }); // @v06
    const challenge = randomToken();
    await store.storeToken(
        await store.tokenHash(challenge),
        account,
        'factor',
        new Date(Date.now() + FACTOR_CHALLENGE_MS),
    );
    return new Exception('UNAUTHORIZED', 'A second factor is required', {
        errorCode: 'FACTOR_REQUIRED',
        challenge,
        methods: ['totp', 'recovery'],
    }, 401);
};

const objectBody = async (c: Context): Promise<Record<string, unknown>> => {
    const body = await commandBody(c);
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
};

/** The second step of a sign-in and the TOTP and recovery doors; no event is written by any of them. */
const factorRoutes = (router: Hono): void => {
    router.post('/auth/sign-in/factor', async (c) => {
        const body = await objectBody(c);
        const challenge = codeOf(body, 'challenge');
        const byCode = typeof body['code'] === 'string';
        const given = byCode ? body['code'] as string : codeOf(body, 'recoveryCode');
        await namedDoor(c, 'auth/sign-in/factor');
        // The challenge is used up by any try; its account names the key the try counts under.
        const used = await store.useFactorChallenge(await store.tokenHash(challenge));
        const name = used === null ? null : await store.accountName(used.account);
        const nameKey = name === null ? null : `name:${name}`;
        const addressKey = `address:${clientAddress(c)}`;
        const left = await store.attempt(nameKey === null ? [addressKey] : [nameKey, addressKey]);
        if (left > 0) {
            const seconds = Math.ceil(left / 1000);
            c.header('Retry-After', String(seconds));
            throw tooManyAttempts(seconds);
        }
        if (used === null || !used.live) throw signInFailed();
        const account = await store.accountById(used.account);
        if (account === null || account.locked) throw signInFailed();
        const passed = byCode
            ? await currentCode(account.account, 'totp', given)
            : await store.useAccountToken(await store.tokenHash(foldRecoveryCode(given)), 'recovery', account.account);
        if (!passed) throw signInFailed();
        if (nameKey !== null) await store.succeeded(nameKey, addressKey);
        return c.json(await newSession(account, byCode ? ['pwd', 'otp', 'mfa'] : ['pwd', 'mfa']));
    });

    router.post('/auth/factor/totp/start', async (c) => {
        const own = await ownFactorGate(c, 'auth/factor/totp/start', true);
        if (await store.totpOn(own.account)) throw factorOn();
        const value = newTotpSecret();
        await storeSecret(await seal({ key: totpKey(own.account, 'totp-pending'), kind: 'encrypt', value }));
        const name = await store.accountName(own.account) ?? own.account;
        return c.json({ uri: otpauthUri(keySource()!.settings.audience, name, value) });
    });

    router.post('/auth/factor/totp/confirm', async (c) => {
        const body = await objectBody(c);
        const own = await ownFactorGate(c, 'auth/factor/totp/confirm', false);
        const code = codeOf(body);
        const pending = await secret(totpKey(own.account, 'totp-pending'));
        if (pending === null || await store.totpOn(own.account)) throw factorOff();
        if ((await matchingSteps(pending, code, clockNow())).length === 0) {
            await countName(own.account);
            throw wrongCode();
        }
        await storeSecret(await seal({ key: totpKey(own.account, 'totp'), kind: 'encrypt', value: pending }));
        if (!await currentCode(own.account, 'totp-pending', code)) {
            await countName(own.account);
            throw wrongCode();
        }
        await store.deleteSecrets([totpKey(own.account, 'totp-pending')]);
        const recoveryCodes = await newRecoveryCodes(own.account);
        await store.endAccountSessions(own.account, own.family);
        return c.json({ recoveryCodes });
    });

    router.post('/auth/factor/totp/remove', async (c) => {
        const body = await objectBody(c);
        const own = await ownFactorGate(c, 'auth/factor/totp/remove', false);
        const code = codeOf(body);
        if (!await store.totpOn(own.account)) throw factorOff();
        if (!await currentCode(own.account, 'totp', code)) {
            await countName(own.account);
            throw wrongCode();
        }
        await store.totpOff(own.account, [totpKey(own.account, 'totp'), totpKey(own.account, 'totp-pending')]);
        await store.endAccountSessions(own.account, own.family);
        return c.json(DONE);
    });

    router.post('/auth/factor/recovery/renew', async (c) => {
        const body = await objectBody(c);
        const own = await ownFactorGate(c, 'auth/factor/recovery/renew', true);
        const code = codeOf(body);
        if (!await store.totpOn(own.account)) throw factorOff();
        if (!await currentCode(own.account, 'totp', code)) {
            await countName(own.account);
            throw wrongCode();
        }
        return c.json({ recoveryCodes: await newRecoveryCodes(own.account) });
    });
};
// @v05 }
