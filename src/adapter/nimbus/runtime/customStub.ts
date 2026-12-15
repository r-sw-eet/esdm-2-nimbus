// Custom code stubs (1005): the generated caller hands a stub frozen plain values and reads its answer. A stub never
// gets a store, a client or the request, so the generated caller stays the only writer of events (R17-166 to R17-169).

import { Exception, getLogger } from '@nimbus-cqrs/core';
import { clockNow } from './clock.ts';

/** R17-166: how long a stub may take before its seat fails. */
export const CUSTOM_STUB_MS = 5_000;

/** R17-166: the longest message of a refusal; a longer one is cut. */
export const CUSTOM_MESSAGE_MAX = 500;

/** What a fresh body throws: the stub is not written yet (R17-161, R17-167). */
export class StubEmpty extends Error {
    constructor(readonly stub: string) {
        super(`the custom stub ${stub} is not written yet`);
        this.name = 'StubEmpty';
    }
}

/** The one call of a fresh body. */
export const notImplemented = (stub: string): never => {
    throw new StubEmpty(stub);
};

/** The caller as a stub sees it: plain values only. */
export interface StubCaller {
    readonly subject: string | null;
    readonly tenant: string | null;
    readonly actors: readonly string[];
    readonly roles: readonly string[];
    readonly system: string | null;
}

interface CallerLike {
    subject: string | null;
    tenant: string | null;
    actors: readonly string[];
    roles?: readonly string[];
    system?: string | null;
}

/** A stub's body as the generated caller holds it: any input type, called with frozen plain values. */
// deno-lint-ignore no-explicit-any
export type StubBody = (input: any) => Promise<unknown>;

const freeze = <T>(value: T): T => {
    if (value !== null && typeof value === 'object') {
        for (const inner of Object.values(value)) freeze(inner);
        Object.freeze(value);
    }
    return value;
};

/** R17-169: a deep copy no stub can change, of plain data only. */
export const frozen = <T>(value: T): T => freeze(structuredClone(value));

const stubCaller = (caller: CallerLike | null): StubCaller | null =>
    caller === null ? null : {
        subject: caller.subject,
        tenant: caller.tenant,
        actors: [...caller.actors],
        roles: [...(caller.roles ?? [])],
        system: caller.system ?? null,
    };

/** A stub that threw, answered something it may not, or took too long: a 500, or a failure of the reaction. */
class StubFault extends Error {
    constructor(stub: string, why: string, options?: { cause?: unknown }) {
        super(`the custom stub ${stub} ${why}`, options);
        this.name = 'StubFault';
    }
}

const fault = (stub: string, why: string, cause?: unknown): StubFault => {
    const error = new StubFault(stub, why, { cause });
    getLogger().error({ category: 'CustomStub', message: error.message, error: cause as Error | undefined });
    return error;
};

const TIMED_OUT = Symbol('timed out');

/** Runs the body with frozen input on the app clock; answers its answer or TIMED_OUT after CUSTOM_STUB_MS. */
const answerOf = async (body: StubBody, input: Record<string, unknown>): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), CUSTOM_STUB_MS);
    });
    try {
        return await Promise.race([body(frozen({ ...input, now: new Date(clockNow()).toISOString() })), late]);
    } finally {
        clearTimeout(timer);
    }
};

/** R17-167: a fresh command body. */
export const stubEmpty = (stub: string): Exception =>
    new Exception(
        'NOT_IMPLEMENTED',
        `The custom stub ${stub} is not written yet`,
        { errorCode: 'STUB_EMPTY', stub },
        501,
    );

/** R17-166: a declared refusal of a command stub. */
export const customRefusal = (stub: string, code: string, message: string): Exception =>
    new Exception('CUSTOM_REFUSAL', message.slice(0, CUSTOM_MESSAGE_MAX), { errorCode: code, stub }, 409);

/**
 * R17-166: the command seat, after the access rule and before guards, invariants and boundaries. `'ok'` goes on, a
 * declared refusal is 409 CUSTOM_REFUSAL, a fresh body 501 STUB_EMPTY, anything else a 500; none of them writes.
 */
export const callCommandStub = async (
    stub: string,
    body: StubBody,
    errors: readonly string[],
    input: { data: unknown; state: unknown; caller: CallerLike | null },
): Promise<void> => {
    let answer: unknown;
    try {
        answer = await answerOf(body, { data: input.data, state: input.state, caller: stubCaller(input.caller) });
    } catch (error) {
        if (error instanceof StubEmpty) throw stubEmpty(stub);
        throw fault(stub, 'threw', error);
    }
    if (answer === 'ok') return;
    if (answer === TIMED_OUT) throw fault(stub, `gave no answer within ${CUSTOM_STUB_MS} ms`);
    const refusal = answer as { code?: unknown; message?: unknown } | null;
    if (
        refusal !== null && typeof refusal === 'object' && typeof refusal.code === 'string' &&
        typeof refusal.message === 'string' && errors.includes(refusal.code)
    ) {
        throw customRefusal(stub, refusal.code, refusal.message);
    }
    throw fault(stub, 'answered neither ok nor a declared refusal');
};

/** The check of the emitted command's data, as the command's own input schema gives it. */
export interface DataCheck {
    safeParse(value: unknown): { success: boolean };
}

/**
 * R17-168: the policy seat, in place of the 0005 mapping after the policy's `when`. Answers the command data or
 * `'skip'`; a fresh body, a throw, data the command refuses and no answer in time are failures of the reaction.
 */
export const callPolicyStub = async (
    stub: string,
    body: StubBody,
    check: DataCheck,
    input: { event: unknown; caller: CallerLike | null },
): Promise<Record<string, unknown> | 'skip'> => {
    let answer: unknown;
    try {
        answer = await answerOf(body, { event: input.event, caller: stubCaller(input.caller) });
    } catch (error) {
        throw fault(stub, error instanceof StubEmpty ? 'is not written yet' : 'threw', error);
    }
    if (answer === 'skip') return 'skip';
    if (answer === TIMED_OUT) throw fault(stub, `gave no answer within ${CUSTOM_STUB_MS} ms`);
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer) || !check.safeParse(answer).success) {
        throw fault(stub, 'answered data its command does not take');
    }
    return structuredClone(answer) as Record<string, unknown>;
};
