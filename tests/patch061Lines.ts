// The bytes the fixes of 0.6.1 change in an app of an earlier release. Their own tests are v061Fixes and v061FixesLive.

/** Modules the fixes rewrote in more than single lines; their bytes are not compared. */
const REWRITTEN = /(^|\/)(acting|signIn|files)\.ts$/;

/** A line or a part of one since 0.6.1, with what stood there before. */
const LINES: [string, string][] = [
    // Own sign-in issues an acting token (0004 section 10).
    [
        '/** What a person who acts for another user gets: the tenant of that user and the token answer. */\n' +
        'export type ActingTokenIssuer = (\n    realToken: string | null,\n    subject: string,\n' +
        ') => Promise<{ tenant: string | null; answer: Record<string, unknown> }>;\n',
        '',
    ],
    ['    actingToken: ActingTokenIssuer | null;\n', ''],
    ['    actingToken: null,\n', ''],
    [
        'export const setActingTokenIssuer = (issuer: ActingTokenIssuer): void => void (hooks.actingToken = issuer);\n' +
        '/** Issues the acting tokens of own sign-in (0004 section 10); null where another issuer signs the tokens. */\n' +
        'export const actingTokenIssuer = (): ActingTokenIssuer | null => hooks.actingToken;\n',
        '',
    ],
    ["import { bearer, gate } from '../shared/gate.ts';", "import { gate } from '../shared/gate.ts';"],
    ['    /** `token` is the bearer token of the request. */\n', ''],
    [
        'correlationId: string, token: string | null) => Promise<unknown>;',
        'correlationId: string) => Promise<unknown>;',
    ],
    ['door.run(body, caller, getCorrelationId(c), bearer(c))', 'door.run(body, caller, getCorrelationId(c))'],
    // A file read looks its id up by an index; these are the file columns of the examples.
    ['        { key: { logo: 1 } },\n', ''],
    ['        { key: { brochure: 1 } },\n', ''],
    ['        { key: { receipt: 1 } },\n', ''],
    // The timers of a process manager follow the app clock.
    ["import { clockNow } from '../shared/clock.ts';\nimport { OTHER_STORE }", 'import { OTHER_STORE }'],
    ['const at = new Date(clockNow()).toISOString();', 'const at = new Date().toISOString();'],
    ['Date.parse(earliest.nextDue!) - clockNow();', 'Date.parse(earliest.nextDue!) - Date.now();'],
];

/** The text with the fixes of 0.6.1 undone. */
export const beforePatch061 = (path: string, text: string): string =>
    REWRITTEN.test(path) ? '' : LINES.reduce((out, [now, before]) => out.replace(now, before), text);

/** The warnings the gates have since 0.6.1. */
export const SINCE_061 =
    /never applies; give the command|so the column never changes; a projection|only when both share one id$/;
