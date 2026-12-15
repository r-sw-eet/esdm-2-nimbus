// Who sent a request (0004): set by the gate of a door, read by the decide step, the query layer and the event
// metadata. A command or query carries it in its `caller` attribute; a reaction builds its own with the system name.

// @v05 {
import type { TokenFactor } from './factor.ts';

// @v05 }
export interface Caller {
    /** Null on a public door without a token. */
    subject: string | null;
    tenant: string | null;
    actors: string[];
    /** Custom roles (0004 section 6). */
    roles: string[];
    confirmed: boolean;
    /** The real person when acting for another user (R15-12). */
    realSubject: string | null;
    /** The policy or process manager document name in a reaction (R15-9). */
    system: string | null;
    // @v05 {
    /** R16-35: the `amr` and `acr` of the token; absent without a token. Never stored with an event. */
    factor?: TokenFactor;
    // @v05 }
    // @v06 {
    /** R17-144: the host platform a host token came from, ids only; absent for every other caller. */
    host?: HostCaller;
    // @v06 }
}
// @v06 {

/** R17-144: `caller.host`, `{name, organisation, user}`; stored with the events written through a host token. */
export interface HostCaller {
    name: string;
    organisation: string | null;
    user: string;
}
// @v06 }

/** The event metadata of R15-12: ids only, `realSubject` and `system` only when set. */
export interface CallerMeta {
    subject: string | null;
    tenant: string | null;
    realSubject?: string;
    system?: string;
    host?: HostCaller; // @v06
}

export const ANONYMOUS: Caller = Object.freeze({
    subject: null,
    tenant: null,
    actors: [],
    roles: [],
    confirmed: false,
    realSubject: null,
    system: null,
}) as Caller;

/** The caller a gated door put on a command or query; anonymous when there is none (a public door, an old app). */
export const callerOf = (message: unknown): Caller => {
    const caller = (message as { caller?: unknown } | null)?.caller;
    return caller !== null && typeof caller === 'object' ? caller as Caller : ANONYMOUS;
};

/** The metadata an event written for this caller carries. */
export const callerMeta = (caller: Caller): CallerMeta => ({
    subject: caller.subject,
    tenant: caller.tenant,
    ...(caller.realSubject === null ? {} : { realSubject: caller.realSubject }),
    ...(caller.system === null ? {} : { system: caller.system }),
    ...(caller.host === undefined ? {} : { host: caller.host }), // @v06
});

/** The caller of a command a policy or process manager sends: the system, plus who caused the trigger (R15-9). */
export const reactionCaller = (system: string, cause: CallerMeta | null | undefined): Caller => ({
    ...ANONYMOUS,
    subject: cause?.subject ?? null,
    tenant: cause?.tenant ?? null,
    realSubject: cause?.realSubject ?? null,
    system,
});
