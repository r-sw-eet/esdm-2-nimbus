// The write side's decide-then-append contract (README "Concurrency and odd input"), emitted per store:
// append on the version the decision read, re-decide on a lost race, 409 CONCURRENCY_CONFLICT after MUTATE_ATTEMPTS.

export const DECIDE_PATH = 'src/write/decide.ts';
export const BODY_PATH = 'src/write/body.ts';
export const REACTION_PATH = 'src/shared/reaction.ts';

/** The emitted `src/shared/reaction.ts`: how a reaction names its commands and the identities it mints. */
export const reactionModule = (): string => Deno.readTextFileSync(new URL('./runtime/reaction.ts', import.meta.url));

export type DecideStore = 'eventsourcingdb' | 'postgres';

const HEADERS: Record<DecideStore, string> = {
    eventsourcingdb: `import { Event, Exception } from '@nimbus-cqrs/core';
import {
    append as appendEvents,
    causedBy,
    isSubjectOnEventId,
    isSubjectPopulated,
    isSubjectPristine,
    load as readEvents,
    type Precondition,
    type StoreEvent,
    StoreFailure,
} from '../eventstore/store.ts';
import { concurrencyConflict, idTooLong, invalidId, subjectNotPristine } from '../shared/errors.ts';
import { mintedId as mintedIdOf, newId } from '../shared/reaction.ts';
import { checkWritten } from '../events.ts';

export type { Precondition };

/** The version a decision read: the id of the subject's newest event, null for a subject without events. */
export type Version = string | null;

export const versionOf = (event: StoreEvent): Version => event.id;

export const onVersion = (subject: string, version: Version): Precondition =>
    version === null ? isSubjectPopulated(subject) : isSubjectOnEventId(subject, version);

// 1002 section 14: a failed precondition is a lost race; an event that breaks its schema is a refusal.
export const lostRace = (error: unknown): boolean => error instanceof StoreFailure && error.kind === 'conflict';

export const pristine = (subject: string): Precondition => isSubjectPristine(subject);

const hasEvents = async (subject: string): Promise<boolean> => {
    for await (const _event of readEvents(subject)) {
        return true;
    }
    return false;
};

/** Of the preconditions of a lost race, a pristine one whose subject now has events has failed. */
export const explainLostRace = async (preconditions: Precondition[]): Promise<Exception | null> => {
    for (const precondition of preconditions) {
        if (precondition.type === 'isSubjectPristine' && await hasEvents(precondition.payload.subject)) {
            return subjectNotPristine(precondition.payload.subject);
        }
    }
    return null;
};
`,
    postgres: `import { Event, Exception } from '@nimbus-cqrs/core';
import {
    append as appendEvents,
    causedBy,
    isSubjectOnPlayhead,
    isSubjectPopulated,
    isSubjectPristine,
    load as readEvents,
    type Precondition,
    type StoreEvent,
} from '../eventstore/store.ts';
import { concurrencyConflict, idTooLong, invalidId } from '../shared/errors.ts';
import { mintedId as mintedIdOf, newId } from '../shared/reaction.ts';
import { checkWritten } from '../events.ts';

export type { Precondition };

/** The version a decision read: the subject's playhead, null for a subject without events. */
export type Version = number | null;

export const versionOf = (event: StoreEvent): Version => event.playhead;

export const onVersion = (subject: string, version: Version): Precondition =>
    version === null ? isSubjectPopulated(subject) : isSubjectOnPlayhead(subject, version);

export const lostRace = (error: unknown): boolean =>
    error instanceof Exception && error.details?.errorCode === 'CONCURRENCY_CONFLICT';

export const pristine = (subject: string): Precondition => isSubjectPristine(subject);

// The append names the failed precondition itself (SUBJECT_NOT_PRISTINE), so nothing is left to explain.
export const explainLostRace = (_preconditions: Precondition[]): Promise<Exception | null> => Promise.resolve(null);
`,
};

/** The emitted \`src/write/decide.ts\` of one store. */
export const decideModule = (store: DecideStore): string =>
    HEADERS[store] + `
export { concurrencyConflict, isTransient, subjectNotPristine } from '../shared/errors.ts';

export interface Decision<T> {
    events: Event[];
    preconditions: Precondition[];
    result: T;
}

export const MUTATE_ATTEMPTS = 3;

/** Every write of the app: a payload its event schema refuses is bad input, never stored (1002 section 15). */
export const writeEvents = (events: Event[], preconditions: Precondition[]): Promise<void> => {
    checkWritten(events);
    return appendEvents(events, preconditions);
};

// The subject segment alphabet EventSourcingDB accepts; PostgreSQL takes the same set, so both stores agree.
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export const isSafeId = (id: unknown): id is string => typeof id === 'string' && SAFE_ID.test(id);

/** Below what every store takes in a subject and an index. */
export const MAX_ID_LENGTH = 200;

/** A caller-assigned identity of a create must be addressable later; only absence mints one. */
export function assertSafeId(id: unknown, command: object): asserts id is string | undefined {
    // A present null is a value of the wrong kind, like a number: never the mint path.
    if (id !== undefined && !isSafeId(id)) {
        throw invalidId();
    }
    // A reaction may pass on the id of an aggregate from before the limit; only a command from outside is asked.
    if ((id?.length ?? 0) > MAX_ID_LENGTH && (command as { door?: unknown }).door === true) {
        throw idTooLong(MAX_ID_LENGTH);
    }
}

/** The id a mutate reads its subject by: an unsafe one has no events, so it reads as an unknown subject. */
export const subjectId = (id: unknown): string => isSafeId(id) ? id : '';

async function* none(): AsyncGenerator<never, void, void> {}

/** The events of one subject; an id the store cannot address has none, so it reads as unknown. */
export const subjectEvents = (root: string, id: unknown) =>
    isSafeId(id) ? readEvents(\`\${root}/\${id}\`) : none();

/** The reaction (policy or process manager) that sent a command or caused an event; null for a caller's own. */
export const causationOf = (message: object): string | null => {
    const causation = (message as { causationid?: unknown }).causationid;

    return typeof causation === 'string' ? causation : null;
};

/** A new identity: a reaction's command mints the same one every time it is sent. */
export const mintedId = (causation: string | null): string => causation === null ? newId() : mintedIdOf(causation);

/** The events of a reaction's command carry its id, so a replay of the reaction finds them. */
export const caused = <E extends Event>(events: E[], causation: string | null): E[] =>
    causation === null ? events : events.map((event) => ({ ...event, causationid: causation }));

/** True for a stored event the same reaction's command appended before: the reaction is being replayed. */
export const replayed = (event: StoreEvent, causation: string | null): boolean =>
    causation !== null && causedBy(event) === causation;

/** A decision that appends nothing: the reaction's command already took effect on the subject. */
export const alreadyDone = <T>(result: T): Decision<T> => ({ events: [], preconditions: [], result });

/** True when the create of the same reaction already made the subject. */
export const alreadyCreated = async (subject: string, causation: string | null): Promise<boolean> => {
    if (causation === null) return false;
    for await (const event of readEvents(subject)) {
        if (replayed(event, causation)) return true;
    }
    return false;
};

/** True when a create was refused only because the same reaction made the subject before. */
export const isReplayedCreate = async (refusal: unknown, events: Event[]): Promise<boolean> => {
    const causation = causationOf(events[0]);
    return refusal instanceof Exception && refusal.details?.errorCode === 'SUBJECT_NOT_PRISTINE' &&
        await alreadyCreated(events[0].subject, causation);
};

/** A create appends only to a subject without events; the replay of a reaction finds its own and is done. */
export const create = async (events: Event[]): Promise<void> => {
    const preconditions = [pristine(events[0].subject)];
    try {
        await writeEvents(events, preconditions);
    } catch (error) {
        const refusal = lostRace(error) ? (await explainLostRace(preconditions)) ?? error : error;
        if (!(await isReplayedCreate(refusal, events))) {
            throw refusal;
        }
    }
};

/** Jittered pause before a re-decision, so racing writers do not collide again in lockstep. */
export const backoff = (attempt: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, attempt * 5 + Math.floor(Math.random() * 10)));

/** Decides on the version it read and appends on that version; a lost race re-reads and re-decides. */
export const mutate = async <T>(
    command: string,
    decide: () => Promise<Decision<T>>,
): Promise<T> => {
    for (let attempt = 1; attempt <= MUTATE_ATTEMPTS; attempt++) {
        const { events, preconditions, result } = await decide();
        if (events.length === 0) {
            return result;
        }
        try {
            await writeEvents(events, preconditions);
            return result;
        } catch (error) {
            if (!lostRace(error)) {
                throw error;
            }
            if (attempt < MUTATE_ATTEMPTS) {
                await backoff(attempt);
            }
        }
    }
    throw concurrencyConflict(command, MUTATE_ATTEMPTS);
};
`;

/** The emitted \`src/write/body.ts\`: a command body that is not JSON is the caller's error (400). */
export const bodyModule = (): string =>
    `import { InvalidInputException } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import { bodyTooLarge } from '../shared/errors.ts';

// The router validates the data against the command schema, as it did for c.req.json().
// deno-lint-ignore no-explicit-any
export const commandBody = async (c: Context): Promise<any> => {
    return parseBody(await rawBody(c));
};

/** The largest body of a request: an event made of it fits into every store and every page of a feed. */
export const MAX_BODY_BYTES = 1_048_576;

/** The body as it came, counted while it arrives: what Content-Length says changes nothing. */
export const rawBody = async (c: Context): Promise<Uint8Array<ArrayBuffer>> => {
    // Never unpacked: a small body could become a large one.
    if (!['', 'identity'].includes((c.req.raw.headers.get('content-encoding') ?? '').trim().toLowerCase())) throw invalidBody();
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of c.req.raw.body ?? []) {
        size += part.byteLength;
        if (size > MAX_BODY_BYTES) throw bodyTooLarge(MAX_BODY_BYTES);
        parts.push(part);
    }
    const body = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
        body.set(part, at);
        at += part.byteLength;
    }
    return body;
};

const invalidBody = () =>
    new InvalidInputException('The request body is not valid JSON', { errorCode: 'INVALID_BODY' });

/** Objects and lists of a body inside each other: below what every JSON parser and store takes. */
export const MAX_BODY_DEPTH = 100;

/** What no command may hold, at any depth: a list of open values instead of recursion, so no body ends the stack. */
const unfit = (body: unknown): string | null => {
    const open: [unknown, number][] = [[body, 1]];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
        const [value, depth] = next;
        if (typeof value === 'string') {
            if (value.includes('\\0')) return 'A text of the request body holds a NUL character';
            if (!value.isWellFormed()) return 'A text of the request body holds half a character (a lone surrogate)';
        }
        if (value === null || typeof value !== 'object') continue;
        if (depth > MAX_BODY_DEPTH) return 'The request body is nested deeper than ' + MAX_BODY_DEPTH + ' levels';
        for (const [key, child] of Object.entries(value)) open.push([key, depth + 1], [child, depth + 1]);
    }
    return null;
};

/** A body that is no UTF-8 or no JSON, or starts with a byte order mark, is refused, and so is a text that a store would refuse or change. */
// deno-lint-ignore no-explicit-any
export const parseBody = (raw: Uint8Array<ArrayBuffer>): any => {
    let body: unknown;
    try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw));
    } catch (_error) {
        throw invalidBody();
    }
    const problem = unfit(body);
    if (problem !== null) throw new InvalidInputException(problem, { errorCode: 'INVALID_INPUT' });
    return body;
};
`;
