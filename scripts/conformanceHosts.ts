// Host issuers in the runner (`hosts: runner`, `host-organisations:`, `via:`, `iss-org:`; runner keys of 0.6): one
// small container per `hosts` entry of auth.yaml, each with its own ES256 key, and the tokens it signs.

import { type IssuerKey, issuerKey, signEs256, withTimes } from './conformanceAuth.ts';
import type { Json } from './conformanceRules.ts';

/** The host issuers' image (deno 2.9.2, pinned by digest). */
export const HOST_IMAGE = 'denoland/deno@sha256:69a9f3033e3f381770452648b1cbf4ae96ea409f7ef24f30afeff3d380705f62';
export const HOST_INTERNAL = 9003;

/** One `hosts` entry of auth.yaml as the runner needs it. */
export interface HostSpec {
    name: string;
    issuerVar: string | null;
    discoveryVar: string | null;
    audience: string;
    tenantClaim: string;
    organisationsVar: string | null;
}

const varOf = (value: Json): string | null => /^\$\{([A-Za-z0-9_]+)\}$/.exec(String(value ?? ''))?.[1] ?? null;

/** The hosts of an auth.yaml (`auth.hosts`); an `audience` of `${NAME}` gets `c4-<name>-audience`. */
export const hostsOf = (auth: Json): HostSpec[] =>
    (Array.isArray(auth?.hosts) ? auth.hosts : []).map((h: Json) => ({
        name: String(h.name),
        issuerVar: varOf(h.issuer),
        discoveryVar: varOf(h.discovery),
        audience: varOf(h.audience) === null ? String(h.audience) : `c4-${h.name}-audience`,
        tenantClaim: String(h['tenant-claim'] ?? 'tid'),
        organisationsVar: varOf(h.organisations),
    }));

const origin = (name: string): string => `http://c4host-${name}:${HOST_INTERNAL}`;

/** The issuer pattern of a host container; `{tenant}` stands for the organisation. */
export const hostIssuer = (name: string): string => `${origin(name)}/{tenant}/v2.0`;
export const hostDiscovery = (name: string): string => `${origin(name)}/common/v2.0/.well-known/openid-configuration`;

/** A host container: discovery (`issuer` with `{tenantid}`, `jwks_uri`) and the key set. Args: JSON, port. */
export const HOST_SOURCE = `const { origin, jwks } = JSON.parse(Deno.args[0]);
Deno.serve({ hostname: '0.0.0.0', port: Number(Deno.args[1]) }, (req) => {
    const path = new URL(req.url).pathname.replace(/\\/+$/, '');
    if (path === '/common/v2.0/.well-known/openid-configuration') {
        return Response.json({ issuer: origin + '/{tenantid}/v2.0', jwks_uri: origin + '/keys' });
    }
    if (path === '/keys') return Response.json(jwks, { headers: { 'cache-control': 'max-age=300' } });
    return Response.json({}, { status: 404 });
});
`;

/** A fresh key per host. */
export const hostKeys = async (hosts: HostSpec[]): Promise<Map<string, IssuerKey>> =>
    new Map(await Promise.all(hosts.map(async (h) => [h.name, await issuerKey()] as const)));

/**
 * The run's compose file with one `c4host-<name>` service per host (published on a free host port, so parallel
 * runs never meet) and the host variables in both roles; plain HTTP issuers need `AUTH_ISSUER_INSECURE`.
 */
export const withHosts = (
    compose: Json,
    file: string,
    hosts: HostSpec[],
    keys: Map<string, IssuerKey>,
    organisations: Record<string, string>,
): Json => {
    const out = structuredClone(compose);
    const env: Record<string, string> = { AUTH_ISSUER_INSECURE: 'true' };
    for (const host of hosts) {
        out.services[`c4host-${host.name}`] = {
            image: HOST_IMAGE,
            command: [
                'run',
                '-A',
                '/c4/c4host.ts',
                JSON.stringify({ origin: origin(host.name), jwks: keys.get(host.name)!.jwks }),
                String(HOST_INTERNAL),
            ],
            volumes: [`${file}:/c4/c4host.ts:ro`],
            ports: [`127.0.0.1::${HOST_INTERNAL}`],
        };
        if (host.issuerVar !== null) env[host.issuerVar] = hostIssuer(host.name);
        if (host.discoveryVar !== null) env[host.discoveryVar] = hostDiscovery(host.name);
        if (host.organisationsVar !== null && organisations[host.name] !== undefined) {
            env[host.organisationsVar] = String(organisations[host.name]);
        }
    }
    for (const role of ['api', 'worker'].filter((r) => out.services?.[r] !== undefined)) {
        const service = out.services[role];
        const environment = { ...service.environment, ...env };
        // Without `host-organisations` the variable is unset, so the host has no list.
        for (const host of hosts) {
            if (host.organisationsVar !== null && organisations[host.name] === undefined) {
                delete environment[host.organisationsVar];
            }
        }
        service.environment = environment;
        const after = Array.isArray(service.depends_on)
            ? Object.fromEntries(service.depends_on.map((s: string) => [s, { condition: 'service_started' }]))
            : { ...(service.depends_on ?? {}) };
        for (const host of hosts) after[`c4host-${host.name}`] = { condition: 'service_started' };
        service.depends_on = after;
    }
    return out;
};

/**
 * The claims of a `via:` token: the token's claims without `via` and `iss-org`, `iss` the host pattern filled with
 * the tenant claim (or `iss-org`), `aud` the host's audience unless the token names one, `iat` and `exp` as 0.5.
 */
export const hostClaims = (token: Json, host: HostSpec, nowS: number): Json => {
    const { via: _via, 'iss-org': issOrg, ...claims } = structuredClone(token);
    const org = issOrg ?? claims[host.tenantClaim] ?? '';
    return withTimes(
        { aud: host.audience, ...claims, iss: hostIssuer(host.name).replace('{tenant}', String(org)) },
        nowS,
    );
};

/** A `via:` token signed by its host's key (with `kid`). */
export async function hostToken(
    token: Json,
    hosts: HostSpec[],
    keys: Map<string, IssuerKey>,
    nowS: number,
): Promise<string> {
    const host = hosts.find((h) => h.name === token.via);
    const key = keys.get(String(token.via));
    if (host === undefined || key === undefined) throw new Error(`via: ${token.via} is no host of the run`);
    return await signEs256(hostClaims(token, host, nowS), key);
}
