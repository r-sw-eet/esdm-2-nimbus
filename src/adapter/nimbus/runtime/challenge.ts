// A proof of work on doors without a token (R16-15 to R16-19): an ALTCHA challenge from `GET /challenge`, solved by
// the client and sent back in `X-Challenge`. Used ids are kept per API process in its main isolate.

import { Exception, InvalidInputException } from '@nimbus-cqrs/core';
import { Buffer } from 'node:buffer';
import type { Context } from 'hono';
import { ANONYMOUS, type Caller } from './caller.ts';
import { clockNow } from './clock.ts';
import { type DoorMarks, namedDoor } from './doorChecks.ts';
import { Misconfigured } from './errors.ts';
import { askMain, handleMain } from './mainIsolate.ts';
import { doorName, limitsModel, rateSettings } from './rateLimit.ts';
import { anyChallenge, CHALLENGE_DOOR, takesChallenge } from './rateSettings.ts';
import { count } from './telemetry.ts'; // @v06

/** CHALLENGE_COST: the largest secret number of a challenge; CHALLENGE_COST_MIN below it only in dev mode. */
export const CHALLENGE_COST = 50_000;
export const CHALLENGE_COST_MIN = 1_000;
export const CHALLENGE_COST_MAX = 1_000_000;
/** CHALLENGE_MS: how long a challenge is good for. */
export const CHALLENGE_MS = 300_000;
/** USED_CHALLENGES_MAX: used ids one API process keeps until they expire. */
export const USED_CHALLENGES_MAX = 100_000;
/** The secret needs this many bytes after decoding. */
export const CHALLENGE_SECRET_BYTES = 32;

const SALT_BYTES = 12;
const encoder = new TextEncoder();

/** The ALTCHA challenge `GET /challenge` answers. */
export interface Challenge {
    algorithm: 'SHA-256';
    challenge: string;
    maxnumber: number;
    salt: string;
    signature: string;
}

/** What a client sends back in `X-Challenge` (base64 of this JSON). */
export interface Solution {
    algorithm: string;
    challenge: string;
    number: number;
    salt: string;
    signature: string;
}

const hex = (bytes: ArrayBuffer | Uint8Array): string => Buffer.from(new Uint8Array(bytes)).toString('hex');

export const sha256Hex = async (text: string): Promise<string> =>
    hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));

const hmacKey = (secret: Uint8Array<ArrayBuffer>): Promise<CryptoKey> =>
    crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

export const hmacHex = async (secret: Uint8Array<ArrayBuffer>, text: string): Promise<string> =>
    hex(await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(text)));

/** The bytes of CHALLENGE_HMAC_SECRET: hex when it is all hex digits, else base64, as SECRETS_KEY is read. */
export const secretBytes = (text: string | undefined): Uint8Array<ArrayBuffer> => {
    const value = (text ?? '').trim();
    if (value === '') throw new Misconfigured('CHALLENGE_HMAC_SECRET must be set: a door takes a challenge');
    const isHex = /^(?:[0-9a-fA-F]{2})+$/.test(value) && value.length >= CHALLENGE_SECRET_BYTES * 2;
    const isBase64 = /^[A-Za-z0-9+/_-]+={0,2}$/.test(value);
    const bytes = isHex ? Buffer.from(value, 'hex') : isBase64 ? Buffer.from(value, 'base64') : Buffer.alloc(0);
    if (bytes.length < CHALLENGE_SECRET_BYTES) {
        throw new Misconfigured(
            `CHALLENGE_HMAC_SECRET must hold at least ${CHALLENGE_SECRET_BYTES} bytes, as base64 or hex`,
        );
    }
    return new Uint8Array(bytes);
};

/** CHALLENGE_COST from the environment: 1 to 1 000 000, below CHALLENGE_COST_MIN only in dev mode (R16-19). */
export const challengeCost = (text: string | undefined, devConsole: boolean): number => {
    if (text === undefined || text.trim() === '') return CHALLENGE_COST;
    const value = text.trim();
    const cost = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(cost) || cost < 1 || cost > CHALLENGE_COST_MAX) {
        throw new Misconfigured(`CHALLENGE_COST must be a whole number from 1 to ${CHALLENGE_COST_MAX}`);
    }
    if (cost < CHALLENGE_COST_MIN && !devConsole) {
        throw new Misconfigured(`CHALLENGE_COST below ${CHALLENGE_COST_MIN} needs DEV_CONSOLE=true`);
    }
    return cost;
};

/** The challenge of a fixed salt and number (R16-16); the route draws both. */
export const makeChallenge = async (
    salt: string,
    number: number,
    maxnumber: number,
    secret: Uint8Array<ArrayBuffer>,
): Promise<Challenge> => {
    const challenge = await sha256Hex(salt + String(number));
    return { algorithm: 'SHA-256', challenge, maxnumber, salt, signature: await hmacHex(secret, challenge) };
};

/** The salt of R16-16: 12 random bytes as hex, then the door and the expiry in unix seconds. */
export const saltFor = (door: string, expiresS: number, random = crypto.getRandomValues(new Uint8Array(SALT_BYTES))) =>
    `${hex(random)}?door=${door}&expires=${expiresS}`;

/** A uniform whole number in [0, max]. */
const secretNumber = (max: number): number => {
    const range = max + 1;
    const limit = Math.floor(0x1_0000_0000 / range) * range;
    const word = new Uint32Array(1);
    do crypto.getRandomValues(word); while (word[0] >= limit);
    return word[0] % range;
};

/** `X-Challenge` as a solution; null when it is missing or does not decode (428). */
export const decodeSolution = (header: string | undefined): Solution | null => {
    if (header === undefined || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(header.trim())) return null;
    let value: unknown;
    try {
        value = JSON.parse(Buffer.from(header.trim(), 'base64').toString('utf8'));
    } catch {
        return null;
    }
    const s = value as Record<string, unknown> | null;
    if (s === null || typeof s !== 'object' || Array.isArray(s)) return null;
    const texts = ['algorithm', 'challenge', 'salt', 'signature'].every((k) => typeof s[k] === 'string');
    if (!texts || typeof s.number !== 'number') return null;
    return s as unknown as Solution;
};

const sameText = (a: string, b: string): boolean => {
    const x = encoder.encode(a);
    const y = encoder.encode(b);
    let diff = x.length ^ y.length;
    for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
    return diff === 0;
};

/**
 * Whether a solution passes for a door (R16-17): the signature is the HMAC of `challenge` (compared in constant
 * time), `challenge` the SHA-256 of salt and number, the number at most the cost, the salt names this door and has
 * not expired. Answers the expiry in ms when it passes, else null. Replay is checked apart.
 */
export const checkSolution = async (
    solution: Solution,
    door: string,
    now: number,
    cost: number,
    secret: Uint8Array<ArrayBuffer>,
): Promise<number | null> => {
    if (solution.algorithm !== 'SHA-256') return null;
    if (!sameText(await hmacHex(secret, solution.challenge), solution.signature.toLowerCase())) return null;
    if (!Number.isSafeInteger(solution.number) || solution.number < 0 || solution.number > cost) return null;
    if (await sha256Hex(solution.salt + String(solution.number)) !== solution.challenge) return null;
    const at = solution.salt.indexOf('?');
    if (at < 0) return null;
    const params = new URLSearchParams(solution.salt.slice(at + 1));
    const expires = params.get('expires') ?? '';
    if (params.get('door') !== door || !/^\d+$/.test(expires)) return null;
    const expiresMs = Number(expires) * 1000;
    return expiresMs > now ? expiresMs : null;
};

/** The used ids of one process (R16-18): kept until they expire, never evicted early; full means BUSY. */
export class UsedChallenges {
    private readonly used = new Map<string, number>();

    constructor(private readonly max = USED_CHALLENGES_MAX) {}

    get size(): number {
        return this.used.size;
    }

    /** `used` when the id was used, `full` when no room is left (the id stays unused), else `ok`. */
    use(id: string, expiresMs: number, now: number): 'ok' | 'used' | 'full' {
        const until = this.used.get(id);
        if (until !== undefined && until > now) return 'used';
        if (until === undefined && this.used.size >= this.max) {
            for (const [key, at] of this.used) if (at <= now) this.used.delete(key);
            if (this.used.size >= this.max) return 'full';
        }
        this.used.set(id, expiresMs);
        return 'ok';
    }
}

const usedChallenges = new UsedChallenges();

handleMain('challenge', (body) => {
    const { id, expiresMs } = body as { id: string; expiresMs: number };
    return usedChallenges.use(id, expiresMs, clockNow());
});

// ---- the answers --------------------------------------------------------

export const challengeRequired = (door: string): Exception =>
    new Exception('PRECONDITION_REQUIRED', `${door} needs a solved challenge in X-Challenge`, {
        errorCode: 'CHALLENGE_REQUIRED',
        door,
    }, 428);

export const challengeFailed = (door: string): Exception =>
    new Exception('FORBIDDEN', `The challenge for ${door} did not pass`, { errorCode: 'CHALLENGE_FAILED', door }, 403);

export const challengesBusy = (): Exception =>
    new Exception('SERVICE_UNAVAILABLE', 'Too many challenges are in use; try again', { errorCode: 'BUSY' }, 503);

const devConsole = (): boolean => Deno.env.get('DEV_CONSOLE') === 'true';

let secret: Uint8Array<ArrayBuffer> | null = null;
const theSecret = (): Uint8Array<ArrayBuffer> => (secret ??= secretBytes(Deno.env.get('CHALLENGE_HMAC_SECRET')));
const cost = (): number => challengeCost(Deno.env.get('CHALLENGE_COST'), devConsole());

/** At boot: a challenge door needs CHALLENGE_HMAC_SECRET, and CHALLENGE_COST must be allowed (R16-19). */
export const checkChallengeSettings = (): void => {
    cost();
    if (anyChallenge(limitsModel(), rateSettings())) theSecret();
};

/** R16-17: the challenge slot of R16-1. */
export const challengeCheck = async (c: Context, door: DoorMarks, _caller: Caller): Promise<void> => {
    const name = doorName(door);
    if (!takesChallenge(name, limitsModel(), rateSettings())) return;
    const solution = decodeSolution(c.req.header('x-challenge'));
    // @v06 {
    // R17-84: one count per answer the challenge decides.
    const counted = (outcome: string): void => count('esdm_challenge_total', { door: name, outcome });
    if (solution === null) counted('required');
    // @v06 }
    if (solution === null) throw challengeRequired(name);
    const expiresMs = await checkSolution(solution, name, clockNow(), cost(), theSecret());
    if (expiresMs === null) counted('failed'); // @v06
    if (expiresMs === null) throw challengeFailed(name);
    const id = await sha256Hex(solution.challenge);
    const outcome = await askMain<'ok' | 'used' | 'full'>('challenge', { id, expiresMs });
    if (outcome === 'used') counted('failed'); // @v06
    if (outcome === 'used') throw challengeFailed(name);
    if (outcome === 'full') {
        c.header('Retry-After', '1');
        throw challengesBusy();
    }
    counted('passed'); // @v06
};

/** `GET /challenge?door=<name>` (R16-16): rate limited by address as the door `challenge`. */
export const challengeRoute = async (c: Context): Promise<Response> => {
    await namedDoor(c, CHALLENGE_DOOR, ANONYMOUS);
    const door = c.req.query('door') ?? '';
    if (!takesChallenge(door, limitsModel(), rateSettings())) {
        throw new InvalidInputException(`${door === '' ? 'The door' : door} takes no challenge`, {
            errorCode: 'INVALID_PARAMETER',
            parameter: 'door',
        });
    }
    const expiresS = Math.floor((clockNow() + CHALLENGE_MS) / 1000);
    const max = cost();
    const challenge = await makeChallenge(saltFor(door, expiresS), secretNumber(max), max, theSecret());
    c.header('Cache-Control', 'no-store');
    return c.json(challenge);
};
