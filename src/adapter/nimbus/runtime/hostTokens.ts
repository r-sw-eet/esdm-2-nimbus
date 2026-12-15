// R17-141: the source of a token, chosen by its unverified `iss` before the token check (0011 host platforms
// amendment). The no-op answers the own source for every token; lane HOST fills it with the host key caches.

import type { Caller } from './caller.ts';

/** A host platform of auth.yaml that issued a token. */
export interface HostSource {
    /** The `name` of the host in auth.yaml. */
    name: string;
    /** R17-142 to R17-144: the verified caller of a host token; refuses with the one 401 body (tokenInvalid). */
    caller(token: string): Promise<Caller>;
}

/** The host whose issuer the token names; null for the own source, which the gate checks as in 0.5. */
export const sourceOf = (_token: string): HostSource | null => null;

/** R17-142: whether every host's first key set is loaded (`/health/ready`); true without hosts. */
export const hostsReady = (): boolean => true;
