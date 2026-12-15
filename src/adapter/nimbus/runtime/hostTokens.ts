// Host platforms (0011 host platforms amendment): the source of a token chosen by its unverified `iss` (R17-141), each
// host's own key cache (R17-142), the host token checks (R17-143) and the caller a host token names (R17-144).

import { getLogger } from '@nimbus-cqrs/core';
import { ANONYMOUS, type Caller } from './caller.ts';
import { tokenInvalid } from './errors.ts';
import { tokenFactor } from './factor.ts';
import { delay, describe, sleep } from './failure.ts';
import { count } from './telemetry.ts';
import {
    AUTH_FILE_DEFAULT,
    claimAt,
    decodeJwt,
    type FactorRule,
    type HostSettings,
    importJwk,
    KEYS_CACHE_MS,
    KEYS_REFRESH_MIN_MS,
    readAuthSettings,
    TokenError,
    verifyJwt,
    type VerifyKey,
} from './token.ts';

/** A host platform of auth.yaml that issued a token. */
export interface HostSource {
    /** The `name` of the host in auth.yaml. */
    name: string;
    /** R17-142 to R17-144: the verified caller of a host token; refuses with the one 401 body (tokenInvalid). */
    caller(token: string): Promise<Caller>;
}

/** R17-151: the two read models of the links, as the gate asks them. */
export interface HostLinks {
    /** The app tenant linked to a host organisation, or null. */
    tenantOf(host: string, organisation: string): Promise<string | null>;
    /** The app subject linked to a host user, or null. */
    subjectOf(host: string, user: string): Promise<string | null>;
}

/** R16-47 for host callers, on the resolved subject (R17-144): the reason a token ended early, or null. */
export type HostNotBefore = (subject: string, actSubject: string | null, iat: unknown) => Promise<string | null>;

/** HOST_TENANT_SEGMENT of the blueprint constants: what `{tenant}` stands for in an issuer (R17-141). */
export const HOST_TENANT_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const SEGMENT = '([A-Za-z0-9._-]{1,128})';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

/** The issuer as a pattern: `{tenant}` matches one path segment, everything else itself. */
export const issuerPattern = (issuer: string): RegExp =>
    new RegExp(
        '^' + issuer.split('{tenant}').map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join(SEGMENT) + '$',
    );

// ---- the keys of one host ----------------------------------------------------------------

/** R17-142: one host's key cache under R15-6, R15-7 and R15-10, loaded from its discovery document. */
export class HostKeys {
    private keys: VerifyKey[] = [];
    private expiresAt = 0;
    private lastRefresh = 0;
    private refreshing: Promise<void> | null = null;
    loaded = false;
    /** A refresh failed while running; the old keys stay. */
    degraded = false;

    constructor(readonly host: HostSettings, private readonly fetcher: typeof fetch = fetch) {}

    /** Discovery and key set; with `{tenant}` the document's `issuer` is a pattern too and is not compared. */
    async load(): Promise<void> {
        const discovery = await this.fetcher(this.host.discovery);
        if (!discovery.ok) throw new Error(`the discovery document answered ${discovery.status}`);
        const doc = rec(await discovery.json());
        if (
            !this.host.issuer.includes('{tenant}') &&
            String(doc['issuer'] ?? '').replace(/\/+$/, '') !== this.host.issuer
        ) {
            throw new Error(`the discovery document names the issuer ${JSON.stringify(doc['issuer'])}`);
        }
        const uri = doc['jwks_uri'];
        if (typeof uri !== 'string') throw new Error('the discovery document has no jwks_uri');
        const answer = await this.fetcher(uri);
        if (!answer.ok) throw new Error(`the key set answered ${answer.status}`);
        const maxAge = /max-age=(\d+)/.exec(answer.headers.get('cache-control') ?? '');
        const set = rec(await answer.json());
        const keys = (await Promise.all((Array.isArray(set['keys']) ? set['keys'] : []).map((k) => importJwk(rec(k)))))
            .filter((k): k is VerifyKey => k !== null);
        if (keys.length === 0) throw new Error('the key set holds no key of an accepted type');
        this.keys = keys;
        this.lastRefresh = Date.now();
        this.expiresAt = this.lastRefresh + (maxAge === null ? KEYS_CACHE_MS : Number(maxAge[1]) * 1000);
        this.loaded = true;
        this.degraded = false;
    }

    private refresh(): Promise<void> {
        this.refreshing ??= this.load().catch((error) => {
            this.lastRefresh = Date.now();
            // A host that is away is asked again after the shortest pause, not on every request.
            this.expiresAt = this.lastRefresh + KEYS_REFRESH_MIN_MS;
            this.degraded = true;
            getLogger().warn({
                category: 'Auth',
                message: `host ${this.host.name}: the key set refresh failed, the old keys stay: ${describe(error)}`,
            });
        }).finally(() => {
            this.refreshing = null;
        });
        return this.refreshing;
    }

    /** The keys for a `kid`; an unknown one refreshes the set at most once per KEYS_REFRESH_MIN_MS. */
    async keysFor(kid: string | null): Promise<VerifyKey[]> {
        if (Date.now() >= this.expiresAt) await this.refresh();
        const known = () => this.keys.filter((k) => kid === null ? this.keys.length === 1 : k.kid === kid);
        if (known().length === 0 && Date.now() - this.lastRefresh >= KEYS_REFRESH_MIN_MS) await this.refresh();
        return known();
    }

    /** `status.hosts.<name>` of /health. */
    get health(): 'starting' | 'ok' | 'degraded' {
        return !this.loaded ? 'starting' : this.degraded ? 'degraded' : 'ok';
    }
}

// ---- the hosts of this isolate -----------------------------------------------------------

interface Host {
    settings: HostSettings;
    pattern: RegExp;
    keys: HostKeys;
}

const state: {
    hosts: Host[];
    /** From the start of `startHosts` until the config is read: the app is not ready meanwhile. */
    reading: boolean;
    actors: readonly string[];
    links: HostLinks | null;
    notBefore: HostNotBefore | null;
} = { hosts: [], reading: false, actors: [], links: null, notBefore: null };

let starting: Promise<void> | null = null;

/** The hosts of a config, each with an empty key cache; `startHosts` and the tests call it. */
export const useHosts = (
    hosts: readonly HostSettings[],
    actors: readonly string[],
    fetcher: typeof fetch = fetch,
): HostKeys[] => {
    state.hosts = hosts.map((settings) => ({
        settings,
        pattern: issuerPattern(settings.issuer),
        keys: new HostKeys(settings, fetcher),
    }));
    state.actors = actors;
    return state.hosts.map((host) => host.keys);
};

const loadKeys = async (keys: HostKeys): Promise<void> => {
    for (let attempt = 1;; attempt++) {
        try {
            await keys.load();
            return;
        } catch (error) {
            getLogger().warn({
                category: 'Auth',
                message: `host ${keys.host.name} gave no key set (${attempt}): ${describe(error)}`,
            });
            await sleep(delay(attempt));
        }
    }
};

/**
 * Every HTTP isolate reads the hosts of `auth.yaml` (or `AUTH_FILE`) and loads each host's keys until it answers. Boot
 * has checked the config already (R17-140, exit 78), so a failure here only logs.
 */
export const startHosts = (actors: readonly string[]): Promise<void> => {
    if (starting === null) state.reading = true;
    starting ??= (async () => {
        const text = await Deno.readTextFile(Deno.env.get('AUTH_FILE') ?? AUTH_FILE_DEFAULT);
        const keys = useHosts(readAuthSettings(text).hosts ?? [], actors);
        state.reading = false;
        await Promise.all(keys.map(loadKeys));
    })().catch((error) => {
        getLogger().error({ category: 'Auth', message: `the hosts cannot be read: ${describe(error)}` });
    });
    return starting;
};

export const setHostLinks = (links: HostLinks): void => void (state.links = links);
export const setHostNotBefore = (check: HostNotBefore): void => void (state.notBefore = check);

/** R17-142: whether every host's first key set is loaded (`/health/ready`); true without hosts. */
export const hostsReady = (): boolean => !state.reading && state.hosts.every((host) => host.keys.loaded);

/** R17-142: `status.hosts` of /health, one line per host. */
export const hostsHealth = (): Record<string, string> =>
    Object.fromEntries(state.hosts.map((host) => [host.settings.name, host.keys.health]));

/** R17-145: the factor rule of a host; null: a host token never shows a second factor. */
export const hostFactorRule = (name: string): FactorRule | null =>
    state.hosts.find((host) => host.settings.name === name)?.settings.factor ?? null;

/** The names of the hosts of this app. */
export const hostNames = (): string[] => state.hosts.map((host) => host.settings.name);

// ---- per request -------------------------------------------------------------------------

const text = (v: unknown): string | null =>
    typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null;

const refuse = (host: string, reason: string, kid: string | null = null): never => {
    // R15-3: the reason and the key id for the log, never the token.
    getLogger().info({ category: 'Auth', message: `token refused: host ${host}: ${reason}`, data: { kid } });
    count('esdm_token_refused_total', { reason: 'invalid' });
    throw tokenInvalid();
};

/** The actors a host token names (R15-8 over `claims.actors`) and the host's own, both known to the domain. */
const actorsOf = (payload: Rec, host: HostSettings, known: readonly string[]): string[] => {
    const roles = host.claims.actors === null ? undefined : claimAt(payload, host.claims.actors);
    const list = typeof roles === 'string'
        ? roles.split(/[\s,]+/).filter((r) => r !== '')
        : Array.isArray(roles) && roles.every((r) => typeof r === 'string')
        ? roles as string[]
        : [];
    return [...new Set([...list, ...host.actors].filter((actor) => known.includes(actor)))];
};

/** R17-142 to R17-144: the checks of a host token, then its caller with the linked subject and tenant. */
const hostCaller = async (host: Host, token: string): Promise<Caller> => {
    const settings = host.settings;
    const name = settings.name;
    if (!host.keys.loaded) return refuse(name, 'the keys are not loaded yet');
    let payload: Rec;
    try {
        payload = await verifyJwt(token, (kid) => host.keys.keysFor(kid), {
            audience: settings.audience,
            issuer: null,
            allowHmac: false,
        });
    } catch (error) {
        if (error instanceof TokenError) return refuse(name, error.reason, error.kid);
        throw error;
    }
    const organisation = settings.tenantClaim === null ? null : text(claimAt(payload, settings.tenantClaim));
    if (settings.issuer.includes('{tenant}')) {
        if (organisation === null) return refuse(name, 'the token has no tenant claim');
        const filled = settings.issuer.replace('{tenant}', organisation);
        if (!HOST_TENANT_SEGMENT.test(organisation) || payload['iss'] !== filled) {
            return refuse(name, 'the issuer names another organisation than the tenant claim');
        }
    } else if (payload['iss'] !== settings.issuer) {
        return refuse(name, 'the issuer differs');
    }
    if (settings.organisations !== null && (organisation === null || !settings.organisations.includes(organisation))) {
        return refuse(name, 'the organisation is not listed');
    }
    // Acting as another user uses the app's own tokens only.
    if (payload['act'] !== undefined) return refuse(name, 'a host token with act');
    const user = text(claimAt(payload, settings.claims.subject));
    if (user === null) return refuse(name, 'the token names no subject');
    const links = state.links;
    const subject = (await links?.subjectOf(name, user)) ?? `${name}:${user}`;
    const tenant = organisation === null ? null : (await links?.tenantOf(name, organisation)) ?? null;
    const ended = await state.notBefore?.(subject, null, payload['iat']);
    if (ended != null) return refuse(name, ended);
    return {
        ...ANONYMOUS,
        subject,
        tenant,
        actors: actorsOf(payload, settings, state.actors),
        confirmed: payload['email_verified'] === true,
        realSubject: null,
        ...(settings.factor === null ? {} : { factor: tokenFactor(payload) }),
        host: { name, organisation, user },
    };
};

/** R17-141: the host whose issuer the token's unverified `iss` matches; null for the own source. */
export const sourceOf = (token: string): HostSource | null => {
    if (state.hosts.length === 0) return null;
    let iss: unknown;
    try {
        iss = decodeJwt(token).payload['iss'];
    } catch {
        return null;
    }
    if (typeof iss !== 'string') return null;
    const host = state.hosts.find((each) => each.pattern.test(iss));
    return host === undefined ? null : { name: host.settings.name, caller: (t) => hostCaller(host, t) };
};
