// R17-26: the notification directory, one row per (subject, tenant), written after an authenticated answer, when a
// role grant is stored and when an own sign-in account is stored. An app with a notification installs the writer
// (src/eventstore/notifyFeed.ts); every other app keeps the no-op. A write that fails is logged and never fails the
// request.

/** Writes one directory row; it catches its own errors. */
export type DirectoryWriter = (subject: string, tenant: string | null, actors: readonly string[]) => void;

let writer: DirectoryWriter | null = null;

/** The notification part installs its writer in every isolate that serves HTTP. */
export const setDirectoryWriter = (given: DirectoryWriter | null): void => void (writer = given);

/** Notes that `subject` of `tenant` holds `actors` now; never awaited by the caller, never for an acting token. */
export const touchDirectory = (subject: string, tenant: string | null, actors: readonly string[]): void => {
    if (writer === null) return;
    try {
        writer(subject, tenant, actors);
    } catch {
        // The writer logs its own failures; a request never fails here.
    }
};
