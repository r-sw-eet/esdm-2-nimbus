// The limits of the doors (R16-5) and the settings file that changes them per deployment (R16-9). The generator
// writes each door's own marks and the domain default into src/limits.ts; the settings are read at boot.

import { parse as parseYaml } from '@std/yaml';
import { Misconfigured } from './errors.ts';

/** `rate-key` kinds (R16-7). */
export type RateKind = 'caller' | 'tenant' | 'address';

/** RATE_WINDOWS (R16-5): a window name to seconds. */
export const RATE_WINDOWS: Readonly<Record<string, number>> = { '1s': 1, '1m': 60, '1h': 3_600, '1d': 86_400 };

/** CHALLENGE_RATE (R16-16): the limit of `GET /challenge` unless the settings name the door `challenge`. */
export const CHALLENGE_RATE: RateMarks = { limit: { count: 30, windowS: 60 }, burst: 30, key: ['address'] };

/** The name of the challenge route as a door of the settings. */
export const CHALLENGE_DOOR = 'challenge';

/** The rate marks of one layer (a door's annotations, the domain, a settings entry); null where it says nothing. */
export interface RateMarks {
    limit: { count: number; windowS: number } | null;
    burst: number | null;
    key: readonly RateKind[] | null;
}

/** A door the app has, as the generator saw it. */
export interface LimitDoor {
    /** The door's own annotations; absent on a door the runtime defines. */
    rate?: RateMarks;
    /** `challenge: "true"` in the model (R16-15). */
    challenge?: boolean;
    /** A door without a token, which may take a challenge (R16-15). */
    open?: boolean;
    /** An inbound route (0010), keyed by address only (R16-10). */
    inbound?: boolean;
}

/** What the generator knows of the limits: the domain default, every door by its R16-5 name. */
export interface LimitsModel {
    domain: RateMarks;
    doors: Readonly<Record<string, LimitDoor>>;
    /** The paths of the generator's own doors (`access/<command>`, ...), whose R16-5 name is the path. */
    system: readonly string[];
}

/** A door's limit as it applies: `count` per `windowS` seconds, a bucket of `burst`, the key kinds. */
export interface Limit {
    count: number;
    windowS: number;
    burst: number;
    key: readonly RateKind[];
}

/** The parsed settings file (R16-9). */
export interface RateSettings {
    default: { count: number; windowS: number } | null;
    doors: ReadonlyMap<string, RateMarks | 'off'>;
    tenants: ReadonlyMap<string, number>;
    challengeDoors: readonly string[];
}

export const NO_SETTINGS: RateSettings = { default: null, doors: new Map(), tenants: new Map(), challengeDoors: [] };

/** Where the app reads its settings; `RATE_LIMITS_FILE` moves it. */
export const RATE_LIMITS_FILE_DEFAULT = 'rate-limits.yaml';

/** The doors other than model doors that may take a challenge (R16-15). */
export const OPEN_RUNTIME_DOORS: readonly string[] = [
    'auth/sign-in',
    'auth/sign-in/factor',
    'auth/reset-request',
    'auth/passkey/sign-in',
];

const parseLimit = (text: unknown): { count: number; windowS: number } | null => {
    const match = typeof text === 'string' ? /^(\d+)\/(1[smhd])$/.exec(text.trim()) : null;
    if (match === null || Number(match[1]) < 1 || !Number.isSafeInteger(Number(match[1]))) return null;
    return { count: Number(match[1]), windowS: RATE_WINDOWS[match[2]] };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const wholeAtLeastOne = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
        ? value
        : typeof value === 'string' && /^\d+$/.test(value.trim()) && Number(value) >= 1
        ? Number(value)
        : null;

const bad = (path: string, what: string): Misconfigured => new Misconfigured(`${path}: ${what}`);

const onlyKeys = (record: Record<string, unknown>, path: string, keys: readonly string[]): void => {
    const unknown = Object.keys(record).find((key) => !keys.includes(key));
    if (unknown !== undefined) throw bad(`${path}.${unknown}`, 'is no key of the rate limit settings');
};

const keyList = (value: unknown, path: string): RateKind[] => {
    const kinds = typeof value === 'string'
        ? value.split(',').map((k) => k.trim())
        : Array.isArray(value)
        ? value.map((k) => String(k).trim())
        : [];
    if (kinds.length === 0 || new Set(kinds).size !== kinds.length) {
        throw bad(path, 'is no list of caller, tenant, address');
    }
    if (!kinds.every((k) => k === 'caller' || k === 'tenant' || k === 'address')) {
        throw bad(path, 'is no list of caller, tenant, address');
    }
    return kinds as RateKind[];
};

const doorEntry = (value: unknown, path: string, door: LimitDoor): RateMarks | 'off' => {
    if (!isRecord(value)) throw bad(path, 'is no map of limit, burst and key');
    onlyKeys(value, path, ['limit', 'burst', 'key']);
    if (value.limit === 'off' || value.limit === false) {
        if (value.burst !== undefined || value.key !== undefined) throw bad(path, 'is off and has a burst or key');
        return 'off';
    }
    const limit = value.limit === undefined ? null : parseLimit(value.limit);
    if (value.limit !== undefined && limit === null) {
        throw bad(`${path}.limit`, 'is no <count>/<window> with a window of 1s, 1m, 1h, 1d');
    }
    const burst = value.burst === undefined ? null : wholeAtLeastOne(value.burst);
    if (value.burst !== undefined && burst === null) throw bad(`${path}.burst`, 'is no whole number of at least 1');
    const key = value.key === undefined ? null : keyList(value.key, `${path}.key`);
    if (door.inbound === true && key !== null && key.some((k) => k !== 'address')) {
        throw bad(`${path}.key`, 'an inbound route is keyed by address only');
    }
    return { limit, burst, key };
};

/**
 * The settings of a `rate-limits.yaml` text, checked against the doors of the app. A door it does not have, an
 * unknown key or a bad value throws Misconfigured with the path of the entry (exit 78).
 */
export const parseRateSettings = (text: string, model: LimitsModel): RateSettings => {
    let raw: unknown;
    try {
        raw = parseYaml(text);
    } catch (error) {
        throw new Misconfigured(`rate-limits.yaml is no YAML: ${(error as Error).message}`);
    }
    if (raw === null || raw === undefined) return NO_SETTINGS;
    if (!isRecord(raw)) throw bad('rate-limits', 'the file holds no map');
    onlyKeys(raw, '', ['rate-limits']);
    const root = raw['rate-limits'] ?? {};
    if (!isRecord(root)) throw bad('rate-limits', 'is no map');
    onlyKeys(root, 'rate-limits', ['default', 'doors', 'tenants', 'challenge']);

    const fallback = root.default === undefined ? null : parseLimit(root.default);
    if (root.default !== undefined && fallback === null) {
        throw bad('rate-limits.default', 'is no <count>/<window> with a window of 1s, 1m, 1h, 1d');
    }

    const doors = new Map<string, RateMarks | 'off'>();
    const doorMap = root.doors ?? {};
    if (!isRecord(doorMap)) throw bad('rate-limits.doors', 'is no map');
    for (const [name, value] of Object.entries(doorMap)) {
        const path = `rate-limits.doors.${name}`;
        if (name !== CHALLENGE_DOOR && !Object.hasOwn(model.doors, name)) throw bad(path, 'the app has no such door');
        doors.set(name, doorEntry(value, path, name === CHALLENGE_DOOR ? {} : model.doors[name]));
    }

    const tenants = new Map<string, number>();
    const tenantMap = root.tenants ?? {};
    if (!isRecord(tenantMap)) throw bad('rate-limits.tenants', 'is no map');
    for (const [tenant, value] of Object.entries(tenantMap)) {
        const path = `rate-limits.tenants.${tenant}`;
        if (!isRecord(value)) throw bad(path, 'is no map with a factor');
        onlyKeys(value, path, ['factor']);
        const factor = wholeAtLeastOne(value.factor);
        if (factor === null) throw bad(`${path}.factor`, 'is no whole number of at least 1');
        tenants.set(tenant, factor);
    }

    const challenge = root.challenge ?? {};
    if (!isRecord(challenge)) throw bad('rate-limits.challenge', 'is no map');
    onlyKeys(challenge, 'rate-limits.challenge', ['doors']);
    const list = challenge.doors ?? [];
    if (!Array.isArray(list)) throw bad('rate-limits.challenge.doors', 'is no list');
    const challengeDoors = list.map((name, i) => {
        const path = `rate-limits.challenge.doors.${i}`;
        if (typeof name !== 'string' || !Object.hasOwn(model.doors, name)) {
            throw bad(path, `the app has no door ${String(name)}`);
        }
        if (model.doors[name].open !== true) throw bad(path, `${name} needs a token and takes no challenge`);
        return name;
    });

    return { default: fallback, doors, tenants, challengeDoors };
};

/** Reads the settings file: RATE_LIMITS_FILE, or rate-limits.yaml in the app folder when it is there. */
export const readRateSettings = (model: LimitsModel, env = Deno.env.get('RATE_LIMITS_FILE')): RateSettings => {
    const path = env === undefined || env.trim() === '' ? RATE_LIMITS_FILE_DEFAULT : env.trim();
    let text: string;
    try {
        text = Deno.readTextFileSync(path);
    } catch (error) {
        if (error instanceof Deno.errors.NotFound && path === RATE_LIMITS_FILE_DEFAULT) return NO_SETTINGS;
        throw new Misconfigured(`RATE_LIMITS_FILE: ${path} cannot be read`);
    }
    return parseRateSettings(text, model);
};

/** R16-8: only memory buckets in 0.5. */
export const checkRateStore = (value = Deno.env.get('RATE_LIMIT_STORE')): void => {
    if (value !== undefined && value.trim() !== '' && value.trim() !== 'memory') {
        throw new Misconfigured(`RATE_LIMIT_STORE must be memory; "${value}" is not built (buckets live per process)`);
    }
};

/**
 * The limit of one door (R16-5, R16-9): a settings entry wins over the door's annotations, `rate-limits.default`
 * over the domain's. The burst belongs to the layer that gave the limit (or a higher one), else it is the count; the
 * key is the first one given, else `caller`. Null: the door is not limited.
 */
export const limitOf = (name: string, model: LimitsModel, settings: RateSettings): Limit | null => {
    const door = Object.hasOwn(model.doors, name) ? model.doors[name] : undefined;
    if (door === undefined && name !== CHALLENGE_DOOR) return null;
    const entry = settings.doors.get(name);
    if (entry === 'off') return null;
    const base: RateMarks = name === CHALLENGE_DOOR
        ? CHALLENGE_RATE
        : settings.default !== null
        ? { limit: settings.default, burst: null, key: model.domain.key }
        : model.domain;
    const layers: RateMarks[] = [entry, door?.rate, base].filter((l): l is RateMarks => l !== undefined);
    const at = layers.findIndex((layer) => layer.limit !== null);
    if (at < 0) return null;
    const limit = layers[at].limit!;
    const burst = layers.slice(0, at + 1).find((layer) => layer.burst !== null)?.burst ?? limit.count;
    const key = layers.find((layer) => layer.key !== null)?.key ?? ['caller'];
    return { count: limit.count, windowS: limit.windowS, burst, key };
};

/** Whether a door takes a challenge: its model mark or the settings list (R16-15). */
export const takesChallenge = (name: string, model: LimitsModel, settings: RateSettings): boolean =>
    Object.hasOwn(model.doors, name) && model.doors[name].challenge === true || settings.challengeDoors.includes(name);

/** Whether any door of the app takes a challenge; then CHALLENGE_HMAC_SECRET is needed (R16-19). */
export const anyChallenge = (model: LimitsModel, settings: RateSettings): boolean =>
    Object.values(model.doors).some((door) => door.challenge === true) || settings.challengeDoors.length > 0;
