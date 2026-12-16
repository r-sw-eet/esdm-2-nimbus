// Acting as another user (0004 section 7): a session per real person and acted-for user, opened and ended by events.
// The gate lets an acting token pass only while its session is open and younger than ACTING_MAX_MS (R15-19).

import type { Caller } from '../shared/caller.ts';
import { illegalTransition, invalidInput } from '../shared/errors.ts';
import { actingTokenIssuer } from '../shared/gate.ts';
import { BodyCheck, decideAndWrite, readRow, type SystemContext, type SystemDoor } from './systemCore.ts';
import { SYSTEM } from './systemModel.ts';

/** ACTING_MAX_MS of the blueprint constants: after 8 hours a session is over without an `acting-ended`. */
export const ACTING_MAX_MS = 28_800_000;

export type Session = { subject: string; tenant: string | null; reason: string; startedAt: string };
export type ActingState = { sessions: Session[] };

export const ACTING: SystemContext<ActingState> = {
    name: 'acting',
    collection: 'acting_sessions',
    events: ['acting-started', 'acting-ended'],
    initial: () => ({ sessions: [] }),
    evolve: (state, name, data, time) => {
        const subject = String(data['subject']);
        const others = state.sessions.filter((s) => s.subject !== subject);
        if (name === 'acting-ended') return { sessions: others };
        if (name !== 'acting-started') return state;
        const tenant = data['tenant'] == null ? null : String(data['tenant']);
        return { sessions: [...others, { subject, tenant, reason: String(data['reason']), startedAt: time }] };
    },
};

const open = (state: ActingState | null, subject: string, now: number): Session | undefined =>
    state?.sessions.find((s) => s.subject === subject && now - Date.parse(s.startedAt) < ACTING_MAX_MS);

/** R15-19: the acting-started of the pair has no later acting-ended and is younger than ACTING_MAX_MS. */
export const actingOpen = async (realSubject: string, subject: string, now: number = Date.now()): Promise<boolean> =>
    open(await readRow(ACTING, realSubject), subject, now) !== undefined;

const realOf = (caller: Caller): string => caller.subject!;

export const ACTING_DOORS: readonly SystemDoor[] = [
    {
        name: 'start-acting',
        actors: SYSTEM.actingAs,
        run: async (body, caller, correlation, token) => {
            const check = new BodyCheck(body);
            const subject = check.text('subject');
            const tenant = check.text('tenant', false);
            const reason = check.text('reason', true, 1000);
            check.done();
            const real = realOf(caller);
            // With own sign-in the app issues the acting token; it passes only once the session below is open.
            const issued = await actingTokenIssuer()?.(token, subject!);
            if (issued !== undefined && tenant !== undefined && tenant !== issued.tenant) {
                throw invalidInput('The provided input is invalid', {
                    issues: [{ path: ['tenant'], rule: 'account' }],
                });
            }
            return await decideAndWrite(ACTING, real, 'start-acting', caller, correlation, () => ({
                events: [{
                    name: 'acting-started',
                    data: {
                        realSubject: real,
                        subject: subject!,
                        tenant: tenant ?? issued?.tenant ?? null,
                        reason: reason!,
                    },
                }],
                result: { subject, ...issued?.answer },
            }));
        },
    },
    {
        name: 'end-acting',
        actors: SYSTEM.actingAs,
        run: (body, caller, correlation) => {
            const check = new BodyCheck(body);
            const subject = check.text('subject');
            check.done();
            const real = realOf(caller);
            return decideAndWrite(ACTING, real, 'end-acting', caller, correlation, (state) => {
                if (!state.sessions.some((s) => s.subject === subject)) {
                    throw illegalTransition('end-acting', 'no acting session');
                }
                return {
                    events: [{ name: 'acting-ended', data: { realSubject: real, subject: subject! } }],
                    result: {},
                };
            });
        },
    },
];
