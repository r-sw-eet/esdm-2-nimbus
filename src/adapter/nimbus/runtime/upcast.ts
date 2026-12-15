// The read and write hooks of model versioning (0018): every reader of the event store asks `upcast`, every type
// filter `typesOf`, every write `currentVersion`. The no-op of an app without `versions` documents; lane VER fills it.

/** One event in its current shape: the current type, the version it was stored at, the payload after every step. */
export interface Upcast {
    type: string;
    version: number;
    data: Record<string, unknown>;
}

/** R17-93: the current shape of a stored event (a `was` name mapped, the steps after `version` run). */
export const upcast = (type: string, version: number, data: Record<string, unknown>): Upcast => ({
    type,
    version,
    data,
});

/** R17-96: the stored types that read as `type`: itself and every `was` name of it. */
export const typesOf = (type: string): string[] => [type];

/** R17-97: the version a command writes an event of `type` at; 1 without a `versions` document. */
export const currentVersion = (_type: string): number => 1;
