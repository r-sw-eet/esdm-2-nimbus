// `ops token-end <subject>` (R16-48): ends every token of a subject issued before now, by hand.

import process from 'node:process';
import { endTokens, hasTokenTable, NO_TOKEN_TABLE } from './tokenEnd.ts';
import { connect } from './store.ts';

type Answer = { code: number; body: unknown };

/**
 * The app clock: in dev mode the running api may be ahead of the system clock (advance-clock), and its tokens are
 * signed on that clock, so the verb asks it; an api that does not answer leaves the system clock.
 */
const appClock = async (): Promise<number> => {
    if (process.env.DEV_CONSOLE !== 'true') return Date.now();
    try {
        const port = process.env.HTTP_PORT || '3100';
        const answer = await fetch(`http://127.0.0.1:${port}/_dev/advance-clock`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ minutes: 0 }),
            signal: AbortSignal.timeout(2_000),
        });
        const at = Date.parse(String((await answer.json() as { now?: unknown }).now));
        return answer.ok && Number.isFinite(at) ? Math.max(at, Date.now()) : Date.now();
    } catch {
        return Date.now();
    }
};

export const opsTokenEnd = async (rest: string[]): Promise<Answer | null> => {
    if (rest.length !== 1 || rest[0].trim() === '') return null;
    connect();
    if (!await hasTokenTable()) {
        return {
            code: 2,
            body: { error: NO_TOKEN_TABLE, message: 'token_not_before does not exist yet: start the app once' },
        };
    }
    const subject = rest[0];
    return { code: 0, body: { ended: subject, notBefore: await endTokens(subject, await appClock()) } };
};
