// R17-26: the notification directory, one row per (subject, tenant), written after an authenticated answer, when a
// role grant is stored and when an own sign-in account is stored. The no-op of an app without notifications; lane N1
// fills it. A write that fails is logged inside and never fails the request.

/** Notes that `subject` of `tenant` holds `actors` now; never awaited by the caller, never for an acting token. */
export const touchDirectory = (_subject: string, _tenant: string | null, _actors: readonly string[]): void => {};
