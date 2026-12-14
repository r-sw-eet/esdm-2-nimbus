// M4 errors: the 1003 envelope { error, message, details: { errorCode, ... } } and what each code means to a caller.

import { Exception, InvalidInputException } from '@nimbus-cqrs/core';

const conflict = (message: string, details: Record<string, unknown>): Exception =>
    new Exception('CONFLICT', message, details, 409);

/** 1002 section 4: a create on a subject that already has events. */
export const subjectNotPristine = (subject: string): Exception =>
    conflict(`Subject ${subject} already has events`, { errorCode: 'SUBJECT_NOT_PRISTINE' });

/** 1002 section 5: a mutate that lost every one of its attempts. */
export const concurrencyConflict = (command: string, attempts: number): Exception =>
    conflict(`${command} lost ${attempts} concurrent writes`, { errorCode: 'CONCURRENCY_CONFLICT', command });

/** 0007 section 6: a boundary write that lost every one of its attempts. */
export const concurrentWrite = (command: string, boundary: string, attempts: number): Exception =>
    conflict(`${command} lost ${attempts} concurrent writes on ${boundary}`, {
        errorCode: 'CONCURRENT_WRITE',
        command,
        boundary,
    });

/** 1002 section 8 and 0001: the command is not allowed in the state the subject is in. */
export const illegalTransition = (command: string, state: string | undefined): Exception =>
    conflict(`${command} is not allowed while "${state}"`, { errorCode: 'ILLEGAL_TRANSITION', command });

/** 0002: the command's guard does not hold. */
export const guardViolation = (command: string, requirement: string): Exception =>
    conflict(`${command} requires: ${requirement}`, { errorCode: 'GUARD_VIOLATION', command });

/** 0002 and 0007: the write would break an invariant, of a consistency boundary when one is named. */
export const invariantViolation = (command: string, invariant: string, boundary?: string): Exception =>
    conflict(`${command} breaks ${invariant}${boundary === undefined ? '' : ` of ${boundary}`}`, {
        errorCode: 'INVARIANT_VIOLATION',
        command,
        ...(boundary === undefined ? {} : { boundary }),
        invariant,
    });

/** A caller-assigned identity both stores cannot address. */
export const invalidId = (): Exception =>
    new InvalidInputException('The id may only hold ASCII letters, digits, underscore and hyphen', {
        errorCode: 'INVALID_ID',
    });

/** A caller-assigned identity beyond the limit; a longer one from an older release can still be addressed. */
export const idTooLong = (limit: number): Exception =>
    new InvalidInputException(`The id may have at most ${limit} characters`, { errorCode: 'INVALID_ID' });

/** A request the command or query cannot take. */
export const invalidInput = (message: string, details: Record<string, unknown> = {}): Exception =>
    new InvalidInputException(message, { errorCode: 'INVALID_INPUT', ...details });

/** A body beyond the limit; the rest of it is not read. */
export const bodyTooLarge = (limit: number): Exception =>
    new Exception('BODY_TOO_LARGE', `The request body has more than ${limit} bytes`, {
        errorCode: 'BODY_TOO_LARGE',
    }, 413);

/** An event beyond the limit the event store has for one. */
export const eventTooLarge = (): Exception =>
    new Exception('BODY_TOO_LARGE', 'An event of this command is larger than the event store accepts', {
        errorCode: 'BODY_TOO_LARGE',
    }, 413);

/** A path the app does not have; the answer does not repeat it. */
export const notFound = (): Exception =>
    new Exception('NOT_FOUND', 'There is nothing at this path', { errorCode: 'NOT_FOUND' }, 404);

/** 0010 section 4: a webhook call whose token does not fit. */
export const unauthorized = (): Exception =>
    new Exception('UNAUTHORIZED', 'bad or missing token', { errorCode: 'UNAUTHORIZED' }, 401);

/** A lost race: a later attempt can get past it (1002 sections 1 and 6). */
export const isTransient = (error: unknown): boolean =>
    error instanceof Exception &&
    ['CONCURRENCY_CONFLICT', 'CONCURRENT_WRITE'].includes(String(error.details?.errorCode));

const DOMAIN_REFUSALS = ['ILLEGAL_TRANSITION', 'GUARD_VIOLATION', 'INVARIANT_VIOLATION', 'SUBJECT_NOT_PRISTINE'];

/** A domain refusal: the answer to the command, final for a reaction after one send (1002 sections 6 and 14). */
export const isRefusal = (error: unknown): boolean =>
    error instanceof Exception && DOMAIN_REFUSALS.includes(String(error.details?.errorCode));

/** How many links of a cause chain are read. */
export const CAUSE_DEPTH = 32;

/** A store host name that does not resolve; a missing compose service answers EAI_AGAIN, not ENOTFOUND. */
export const doesNotResolve = (error: unknown): boolean => {
    const code = (error as { code?: unknown } | null)?.code;
    return code === 'ENOTFOUND' || code === 'EAI_AGAIN';
};

/** What a feed says whose cursor comes from another event store, or from this one before a restore. */
export const OTHER_STORE = 'the event store is not the one this read store has read';

/** A store set up wrong: credentials, database, host or schema. */
export class Misconfigured extends Error {
    readonly misconfigured = true;

    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'Misconfigured';
    }
}

/** A store set up wrong (credentials, database, host): never transient (1002 section 11). */
export const isMisconfigured = (error: unknown): boolean =>
    error instanceof Misconfigured || (error as { misconfigured?: unknown } | null)?.misconfigured === true;

/** The status and body an HTTP caller gets. */
export const toHttp = (error: unknown): { status: number; body: Record<string, unknown> } =>
    error instanceof Exception
        ? {
            status: error.statusCode ?? 500,
            body: { error: error.name, message: error.message, details: error.details ?? {} },
        }
        : {
            status: 500,
            body: {
                error: 'INTERNAL_SERVER_ERROR',
                message: 'Internal server error',
                details: { errorCode: 'INTERNAL_SERVER_ERROR' },
            },
        };

// 0.4 refusals (0004, 0012, 0017, flags); every lane builds on these, so they live in one place.
const refusal = (name: string, status: number, message: string, details: Record<string, unknown>): Exception =>
    new Exception(name, message, details, status);

export const tokenMissing = (): Exception =>
    refusal('UNAUTHORIZED', 401, 'This door needs a token', { errorCode: 'TOKEN_MISSING' });
export const tokenInvalid = (): Exception =>
    refusal('UNAUTHORIZED', 401, 'The token is not valid', { errorCode: 'TOKEN_INVALID' });
export const actingSessionClosed = (): Exception =>
    refusal('UNAUTHORIZED', 401, 'The acting session is closed', { errorCode: 'ACTING_SESSION_CLOSED' });
export const signInFailed = (): Exception =>
    refusal('UNAUTHORIZED', 401, 'The name or the password is wrong', { errorCode: 'SIGN_IN_FAILED' });
export const forbidden = (door: string, actors: string[]): Exception =>
    refusal('FORBIDDEN', 403, `${door} is not open to this caller`, { errorCode: 'FORBIDDEN', door, actors });
export const accessDenied = (door: string): Exception =>
    refusal('FORBIDDEN', 403, `The access rule of ${door} does not hold`, { errorCode: 'ACCESS_DENIED', door });
export const actingAsRefused = (door: string): Exception =>
    refusal('FORBIDDEN', 403, `${door} refuses an acting token`, { errorCode: 'ACTING_AS_REFUSED', door });
export const notConfirmed = (door: string): Exception =>
    refusal('FORBIDDEN', 403, `${door} needs a confirmed account`, { errorCode: 'NOT_CONFIRMED', door });
export const roleAboveGrantor = (doors: string[]): Exception =>
    refusal('FORBIDDEN', 403, 'The role opens doors its grantor may not open', {
        errorCode: 'ROLE_ABOVE_GRANTOR',
        doors,
    });
export const invalidParameter = (query: string, parameter: string): Exception =>
    new InvalidInputException(`${parameter} is not a custom field of ${query}`, {
        errorCode: 'INVALID_PARAMETER',
        query,
        parameter,
    });
export const nameTaken = (name: string): Exception =>
    conflict(`The name ${name} is taken`, { errorCode: 'NAME_TAKEN' });
export const limitReached = (limit: number): Exception =>
    conflict(`At most ${limit} are allowed`, { errorCode: 'LIMIT_REACHED', limit });
export const typeInUse = (type: string): Exception =>
    conflict(`The type ${type} is still in use`, { errorCode: 'TYPE_IN_USE', type });
export const fileTooLarge = (field: string, limit: number): Exception =>
    refusal('BODY_TOO_LARGE', 413, `The file in ${field} has more than ${limit} bytes`, {
        errorCode: 'FILE_TOO_LARGE',
        field,
        limit,
    });
export const fileKind = (field: string, found: string): Exception =>
    refusal('UNSUPPORTED_MEDIA_TYPE', 415, `The file in ${field} is of the wrong kind`, {
        errorCode: 'FILE_KIND',
        field,
        found,
    });
export const tooManyAttempts = (retryAfterSeconds: number): Exception =>
    refusal('TOO_MANY_REQUESTS', 429, 'Too many failed attempts', {
        errorCode: 'TOO_MANY_ATTEMPTS',
        retryAfter: retryAfterSeconds,
    });
export const flagOff = (door: string, needs: string): Exception =>
    refusal('NOT_IMPLEMENTED', 501, `${door} is switched off`, { errorCode: 'FLAG_OFF', door, needs });
export const roleNotApplied = (): Exception =>
    refusal('SERVICE_UNAVAILABLE', 503, 'The role change is not applied yet', { errorCode: 'STORE_UNAVAILABLE' });
