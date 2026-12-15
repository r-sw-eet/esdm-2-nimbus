// The write side's decide-then-append contract (README "Concurrency and odd input"), emitted per store:
// append on the version the decision read, re-decide on a lost race, 409 CONCURRENCY_CONFLICT after MUTATE_ATTEMPTS.

import { knowsCallers } from '../../model/callers.ts';
import type { Command, Model } from '../../model/types.ts';
import { hooked, partList, v05On, v06On } from './parts.ts';
import { relImport } from './queryEmitter.ts';

export const DECIDE_PATH = 'src/write/decide.ts';
export const REACTION_PATH = 'src/shared/reaction.ts';
/** The access rule, the caller on events and the caller of reactions (0004); see `runtime/access.ts`. */
export const ACCESS_PATH = 'src/shared/access.ts';

/** Whether the app knows callers (0004); the model layer owns the answer. */
export const callerAware = (model: Model | null | undefined): boolean => knowsCallers(model);

export { BODY_PATH, bodyModule } from './bodyEmitter.ts';

/** The emitted `src/shared/reaction.ts`: how a reaction names its commands and the identities it mints. */
export const reactionModule = (): string =>
    hooked(Deno.readTextFileSync(new URL('./runtime/reaction.ts', import.meta.url)), v05On(), v06On());

const APP_IMPORT = /^import (.+) from '([^.'][^']*)';$/;

/**
 * Lines of the parts with their imports apart: an import line of a part names an app path from the app root
 * (`src/...`), which becomes relative to `file`.
 */
export const partCode = (lines: readonly string[], file: string): { imports: string[]; lines: string[] } => {
    const imports: string[] = [];
    const code: string[] = [];
    for (const line of lines) {
        const found = APP_IMPORT.exec(line);
        if (found === null) code.push(line);
        else imports.push(`import ${found[1]} from '${relImport(file, found[2])}';`);
    }
    return { imports, lines: code };
};

/** 1005: what the decide of a command runs after its access rule and before its guards, for the module `file`. */
export const decideStepsOf = (
    model: Model | null,
    command: Command,
    file: string,
    indent: string,
): { imports: string[]; lines: string[] } => {
    if (model === null) return { imports: [], lines: [] };
    const steps = partCode(partList((part) => part.decideSteps?.(model, command)), file);
    return { imports: steps.imports, lines: steps.lines.map((line) => indent + line) };
};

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

/** R17-183: a command an MCP tool call sends with `_idempotencyKey` carries the causation of the call. */
const MCP_IMPORT = "import { mcpCall } from '../shared/mcpScope.ts';\n";
const OWN_CAUSATION = "    return typeof causation === 'string' ? causation : null;\n";
const MCP_CAUSATION = "    return typeof causation === 'string' ? causation : mcpCall()?.causation ?? null;\n";

/** The emitted \`src/write/decide.ts\` of one store. */
export const decideModule = (store: DecideStore): string =>
    v06On()
        ? decideBody(store).replace(OWN_CAUSATION, MCP_CAUSATION).replace(
            /\n\nexport type \{ Precondition \};/,
            `\n${MCP_IMPORT}\nexport type { Precondition };`,
        )
        : decideBody(store);

const decideBody = (store: DecideStore): string =>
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
