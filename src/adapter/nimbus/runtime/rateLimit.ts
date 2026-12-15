// Rate limits (R16-6 to R16-12): a token bucket per door and key, held by the main isolate of the API process so
// that its HTTP isolates count as one. Buckets live in memory only and are lost on a restart.

import { Exception, getLogger } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import type { Caller } from './caller.ts';
import { clockNow } from './clock.ts';
import { type DoorMarks, setChallengeCheck, setRateCheck } from './doorChecks.ts';
import { clientAddress } from './gate.ts';
import { askMain, handleMain } from './mainIsolate.ts';
import { count } from './telemetry.ts'; // @v06
import { challengeCheck, checkChallengeSettings } from './challenge.ts';
import {
    anyChallenge,
    CHALLENGE_DOOR,
    checkRateStore,
    type Limit,
    limitOf,
    type LimitsModel,
    NO_SETTINGS,
    RATE_WINDOWS,
    type RateKind,
    type RateSettings,
    readRateSettings,
    takesChallenge,
} from './rateSettings.ts';

/** One bucket a request needs a token from: its key and its size, the tenant factor applied. */
export interface BucketSpec {
    key: string;
    count: number;
    windowS: number;
    burst: number;
}

/** The answer of one take: passed or not, and the headers of R16-11 for the bucket with the fewest tokens. */
export interface TakeAnswer {
    passed: boolean;
    /** Whole seconds until one token is back in every empty bucket, at least 1; 0 when passed. */
    retryAfter: number;
    count: number;
    windowS: number;
    /** Whole tokens left after this request. */
    remaining: number;
    /** Seconds until the next token, 0 when the bucket is full. */
    reset: number;
}

const EPSILON = 1e-9;

interface Bucket {
    tokens: number;
    at: number;
    spec: BucketSpec;
}

const secondsFor = (tokens: number, spec: BucketSpec): number =>
    Math.max(0, Math.ceil(tokens * spec.windowS / spec.count - EPSILON));

/**
 * The buckets of one process (R16-6, R16-7). A bucket starts full, refills `count` tokens per window evenly and
 * continuously, and a request takes one token from each of its buckets only when every one has a token.
 */
export class Buckets {
    private readonly buckets = new Map<string, Bucket>();
    private swept = 0;

    /** How many buckets are held; a bucket full for one window is dropped (R16-8). */
    get size(): number {
        return this.buckets.size;
    }

    take(specs: readonly BucketSpec[], now: number): TakeAnswer {
        this.sweep(now);
        const looked = specs.map((spec) => {
            const old = this.buckets.get(spec.key);
            const tokens = old === undefined
                ? spec.burst
                : Math.min(spec.burst, old.tokens + (now - old.at) * spec.count / (spec.windowS * 1000));
            return { spec, tokens };
        });
        const passed = looked.every(({ tokens }) => tokens >= 1 - EPSILON);
        let retryAfter = 0;
        for (const entry of looked) {
            if (passed) entry.tokens = Math.max(0, entry.tokens - 1);
            else if (entry.tokens < 1 - EPSILON) {
                retryAfter = Math.max(retryAfter, secondsFor(1 - entry.tokens, entry.spec));
            }
            this.buckets.set(entry.spec.key, { tokens: entry.tokens, at: now, spec: entry.spec });
        }
        const least = looked.reduce((a, b) => (b.tokens < a.tokens ? b : a));
        const whole = Math.floor(least.tokens + EPSILON);
        const full = least.tokens >= least.spec.burst - EPSILON;
        return {
            passed,
            retryAfter: passed ? 0 : Math.max(1, retryAfter),
            count: least.spec.count,
            windowS: least.spec.windowS,
            remaining: whole,
            reset: full ? 0 : Math.max(1, secondsFor(whole + 1 - least.tokens, least.spec)),
        };
    }

    /** Drops every bucket that has been full for one window, at most once a second. */
    private sweep(now: number): void {
        if (now - this.swept < 1000) return;
        this.swept = now;
        for (const [key, { tokens, at, spec }] of this.buckets) {
            const windowMs = spec.windowS * 1000;
            const fullAt = at + Math.max(0, spec.burst - tokens) * windowMs / spec.count;
            if (now - fullAt >= windowMs) this.buckets.delete(key);
        }
    }
}

const buckets = new Buckets();

/** In the main isolate: one take over the buckets of the process. */
export const takeTokens = (specs: readonly BucketSpec[], now = clockNow()): TakeAnswer => buckets.take(specs, now);

handleMain('rate', (body) => takeTokens((body as { buckets: BucketSpec[] }).buckets));

/** The buckets of one request (R16-7): `<door>|<kind>|<value>`, sized by the tenant factor where one applies. */
export const bucketSpecs = (
    door: string,
    limit: Limit,
    caller: Caller,
    address: string,
    settings: RateSettings,
): BucketSpec[] => {
    const seen = new Set<string>();
    const specs: BucketSpec[] = [];
    const add = (kind: RateKind, value: string, tenant: string | null) => {
        const key = `${door}|${kind}|${value}`;
        if (seen.has(key)) return;
        seen.add(key);
        const factor = tenant === null ? 1 : settings.tenants.get(tenant) ?? 1;
        specs.push({ key, count: limit.count * factor, windowS: limit.windowS, burst: limit.burst * factor });
    };
    const byCaller = () =>
        caller.subject === null ? add('caller', address, null) : add('caller', caller.subject, caller.tenant);
    for (const kind of limit.key) {
        if (kind === 'address') add('address', address, null);
        else if (kind === 'caller' || caller.tenant === null) byCaller();
        else add('tenant', caller.tenant, caller.tenant);
    }
    return specs;
};

/** R16-11: an empty bucket. */
export const rateLimited = (door: string, retryAfter: number): Exception =>
    new Exception('TOO_MANY_REQUESTS', `${door}: too many requests, retry in ${retryAfter} s`, {
        errorCode: 'RATE_LIMITED',
        door,
        retryAfter,
    }, 429);

// ---- the check in every HTTP isolate -----------------------------------

let limits: LimitsModel = { domain: { limit: null, burst: null, key: null }, doors: {}, system: [] };
let settings: RateSettings = NO_SETTINGS;
let settingsError: unknown = null;

/** The settings in force in this isolate. */
export const rateSettings = (): RateSettings => settings;

/** The limits model of the app. */
export const limitsModel = (): LimitsModel => limits;

/** The R16-5 name of a door: the path for the generator's own doors, else its name. */
export const doorName = (door: DoorMarks): string => (limits.system.includes(door.path) ? door.path : door.name);

/** R16-10, R16-11: the rate check of one request, after its token. */
export const rateCheck = async (c: Context, door: DoorMarks, caller: Caller): Promise<void> => {
    if (caller.system !== null) return;
    const name = doorName(door);
    const limit = limitOf(name, limits, settings);
    if (limit === null) return;
    const specs = bucketSpecs(name, limit, caller, clientAddress(c), settings);
    const answer = await askMain<TakeAnswer>('rate', { buckets: specs });
    c.header('RateLimit-Policy', `"${name}";q=${answer.count};w=${answer.windowS}`);
    c.header('RateLimit', `"${name}";r=${answer.remaining};t=${answer.reset}`);
    if (answer.passed) return;
    // R16-12: the door and the key kinds, never a key value.
    getLogger().info({ category: 'RateLimit', message: `${name}: rate limited, key ${limit.key.join(', ')}` });
    c.header('Retry-After', String(answer.retryAfter));
    count('esdm_rate_limited_total', { door: name, code: 'RATE_LIMITED' }); // @v06
    throw rateLimited(name, answer.retryAfter);
};

/** One door of the 1003 catalog: its limit and key as they apply, and whether it takes a challenge. */
export interface CatalogDoor {
    door: string;
    limit: { count: number; window: string; burst: number; key: readonly RateKind[]; store: 'per process' } | null;
    challenge: { replay: 'per process' } | null;
}

/** The `limits` of the 1003 catalog (R16-8, R16-18): every door of the app with the settings in force. */
export const limitsCatalog = (): CatalogDoor[] =>
    [...Object.keys(limits.doors), ...(anyChallenge(limits, settings) ? [CHALLENGE_DOOR] : [])].sort().map((door) => {
        const limit = limitOf(door, limits, settings);
        const window = Object.entries(RATE_WINDOWS).find(([, s]) => s === limit?.windowS)?.[0] ?? `${limit?.windowS}s`;
        return {
            door,
            limit: limit === null
                ? null
                : { count: limit.count, window, burst: limit.burst, key: limit.key, store: 'per process' },
            challenge: takesChallenge(door, limits, settings) ? { replay: 'per process' } : null,
        };
    });

/** In src/hooks.ts: the limits of the app, the settings file, and the checks of R16-1. */
export const installLimits = (model: LimitsModel): void => {
    limits = model;
    try {
        settings = readRateSettings(model);
    } catch (error) {
        settingsError = error;
    }
    setRateCheck(rateCheck);
    setChallengeCheck(challengeCheck);
};

/** At boot (main.ts): a bad setting ends the process with exit 78 (R16-8, R16-9, R16-19). */
export const checkLimits = (): void => {
    checkRateStore();
    if (settingsError !== null) throw settingsError;
    checkChallengeSettings();
};
