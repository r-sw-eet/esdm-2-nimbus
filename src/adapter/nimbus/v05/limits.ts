// Rate limits, framing and proof of work (R16-5 to R16-19): the door table of src/limits.ts, the settings file, the
// checks installed in every HTTP isolate, the challenge route and the boot checks.

import { parseRateBurst, parseRateKey, parseRateLimit } from '../../../model/marks.ts';
import type { Door, Model, RateMarks } from '../../../model/types.ts';
import { planWiring } from '../../../model/wiring.ts';
import { hasSignIn, hasUploads } from '../doorEmitter.ts';
import { type Part05, partList, PARTS } from '../parts.ts';
import { q } from '../quote.ts';
import { hasLockDoors, systemParts } from '../systemEmitter.ts';

/** Where the generated door table lands. */
export const LIMITS_PATH = 'src/limits.ts';
/** The settings file in the app folder (RATE_LIMITS_FILE). */
export const RATE_LIMITS_PATH = 'rate-limits.yaml';

/** The doors of own sign-in (R16-5 `auth/<verb>`), each with whether it takes no token (R16-15). */
export const AUTH_DOORS: readonly [string, boolean][] = [
    ['auth/sign-in', true],
    ['auth/refresh', false],
    ['auth/sign-out', false],
    ['auth/change-password', false],
    ['auth/reset-request', true],
    ['auth/reset', false],
    ['auth/confirm', false],
    ['auth/sign-in/factor', true],
    ['auth/factor/totp/start', false],
    ['auth/factor/totp/confirm', false],
    ['auth/factor/totp/remove', false],
    ['auth/factor/recovery/renew', false],
    ['auth/passkey/register-options', false],
    ['auth/passkey/register', false],
    ['auth/passkey/sign-in-options', false],
    ['auth/passkey/sign-in', true],
    ['auth/backchannel-logout', false],
];

/** The generator's own doors (runtime roles.ts, acting.ts, customFieldDefs.ts), all under `access/` or `custom-fields/`. */
export const SYSTEM_DOORS = {
    roles: ['define-role', 'change-role', 'remove-role', 'grant-role', 'revoke-role'],
    acting: ['start-acting', 'end-acting'],
    lock: ['lock-account', 'unlock-account'],
    fields: [
        'define-field',
        'change-field',
        'remove-field',
        'erase-custom-field',
        'define-type',
        'change-type',
        'remove-type',
    ],
} as const;

const hasMarks = (rate: RateMarks): boolean => rate.limit !== null || rate.burst !== null || rate.key !== null;

const modelDoors = (model: Model): [string, Door][] =>
    model.doors().map((d) => d.kind === 'command' ? [d.command.name, d.command.door] : [d.query.name, d.query.door]);

/** The default rates of the doors of the parts the model uses (R17-148), by door name. */
const systemRates = (model: Model): Record<string, RateMarks> =>
    Object.assign(
        {},
        ...PARTS.filter((part) => part.systemRates !== undefined && part.used(model)).map((p) => p.systemRates!(model)),
    );

/** Whether the model, a settings file or a part's door asks for a limit or a challenge (R16-5, R16-9, R16-15). */
export const usesLimits = (model: Model): boolean =>
    hasMarks(model.rate) || model.rateLimits.raw !== null ||
    modelDoors(model).some(([, door]) => hasMarks(door.rate) || door.challenge) ||
    Object.keys(systemRates(model)).length > 0;

/** The rate marks of a door or the domain as the runtime reads them (rateSettings.ts RateMarks). */
const marksLiteral = (rate: RateMarks): string => {
    const limit = parseRateLimit(rate.limit);
    const key = parseRateKey(rate.key);
    return '{ limit: ' + (limit === null ? 'null' : `{ count: ${limit.count}, windowS: ${limit.windowS} }`) +
        ', burst: ' + (parseRateBurst(rate.burst) ?? 'null') + ', key: ' +
        (key === null ? 'null' : '[' + key.map(q).join(', ') + ']') + ' }';
};

/** Whether the settings file names any challenge door. */
const settingsChallenge = (model: Model): boolean => {
    const root = model.rateLimits.raw?.['rate-limits'] as Record<string, unknown> | undefined;
    const doors = (root?.challenge as Record<string, unknown> | undefined)?.doors;
    return Array.isArray(doors) && doors.length > 0;
};

const anyChallenge = (model: Model): boolean =>
    settingsChallenge(model) || modelDoors(model).some(([, door]) => door.challenge);

/** The generated `src/limits.ts`: the domain default and every door of the app under its R16-5 name. */
export const limitsTs = (model: Model): string => {
    const doors: string[] = [];
    const add = (name: string, fields: string[]) =>
        doors.push(`        ${q(name)}: {${fields.length === 0 ? '' : ` ${fields.join(', ')} `}},`);
    for (const [name, door] of modelDoors(model)) {
        add(name, [
            `rate: ${marksLiteral(door.rate)}`,
            ...(door.challenge ? ['challenge: true'] : []),
            ...(door.actors === null ? ['open: true'] : []),
        ]);
    }
    if (hasSignIn(model)) {
        for (const [name, open] of AUTH_DOORS) add(name, open ? ['open: true'] : []);
    }
    if (hasUploads(model)) add('files', []);
    if (model.aggregates().some((aggregate) => aggregate.audit !== null)) add('audit', []);
    if (model.auditCallers !== null) add('audit-callers', []);
    const parts = systemParts(model);
    const system = [
        ...(parts.roles ? SYSTEM_DOORS.roles.map((name) => `access/${name}`) : []),
        ...(parts.acting ? SYSTEM_DOORS.acting.map((name) => `access/${name}`) : []),
        ...(hasLockDoors(model) ? SYSTEM_DOORS.lock.map((name) => `access/${name}`) : []),
        ...(parts.fields ? SYSTEM_DOORS.fields.map((name) => `custom-fields/${name}`) : []),
        // 0.6: the doors of the parts the rate settings accept (`webhooks/register`, `exports/start`, ...).
        ...partList((part) => part.systemDoors?.(model)),
    ];
    const rates = systemRates(model);
    for (const path of system) add(path, Object.hasOwn(rates, path) ? [`rate: ${marksLiteral(rates[path])}`] : []);
    for (const route of planWiring(model).plan?.routes ?? []) add(`inbound/${route.name}`, ['inbound: true']);
    return `// The rate limits and challenges of the doors as the model sets them (R16-5, R16-15); the settings file
// ${RATE_LIMITS_PATH} changes them per deployment (R16-9).

import type { LimitsModel } from './shared/rateSettings.ts';

export const LIMITS: LimitsModel = {
    domain: ${marksLiteral(model.rate)},
    doors: {
${doors.join('\n')}
    },
    system: [${system.map(q).join(', ')}],
};
`;
};

const README = `## Rate limits, framing and proof of work

Doors with \`esdm-extensions.io/rate-limit\` (or the domain default) answer \`429 RATE_LIMITED\` with
\`Retry-After\` once their token bucket is empty, and every answer of a limited door carries \`RateLimit\`
and \`RateLimit-Policy\`. Buckets live in the memory of each API process: the real limit is the count
times the number of API processes, and a restart refills them. \`RATE_LIMIT_STORE\` accepts \`memory\` only.

\`${RATE_LIMITS_PATH}\` (or \`RATE_LIMITS_FILE\`) changes limits per deployment: \`rate-limits.default\`,
\`rate-limits.doors.<door>\` (\`{limit, burst, key}\` or \`limit: off\`), \`rate-limits.tenants.<tenant>.factor\`
and \`rate-limits.challenge.doors\`. A door the app does not have or a bad value stops the boot (exit 78).

Doors with a challenge need a proof of work: \`GET /challenge?door=<door>\` answers an ALTCHA challenge,
and the solution goes back in the \`X-Challenge\` header. Set \`CHALLENGE_HMAC_SECRET\` (32 bytes or more,
base64 or hex); \`CHALLENGE_COST\` below 1000 works only with \`DEV_CONSOLE=true\`.

Every answer denies framing (\`X-Frame-Options: DENY\`, \`frame-ancestors 'none'\`) unless
\`FRAME_ANCESTORS\` lists the origins that may frame the app (\`https://host\`, \`https://*.host\`, \`'self'\`).
`;

/** A throwaway secret for local work only (compose.override.yaml). */
const DEV_CHALLENGE_SECRET = 'ZGV2LWluc2VjdXJlLWNoYWxsZW5nZS1rZXktZG8tbm90LXVzZS1pbi1wcm9kdWN0aW9u';

export const limitsPart: Part05 = {
    moduleNames: ['rateLimit', 'framing', 'challenge'],
    used: usesLimits,
    files: (model) => [
        [LIMITS_PATH, limitsTs(model)],
        ...(model.rateLimits.path === null
            ? []
            : [[RATE_LIMITS_PATH, Deno.readTextFileSync(model.rateLimits.path)] as [string, string]]),
    ],
    runtime: () => [
        ['rateLimit.ts', 'src/shared/rateLimit.ts'],
        ['rateSettings.ts', 'src/shared/rateSettings.ts'],
        ['challenge.ts', 'src/shared/challenge.ts'],
    ],
    install: () => ({
        imports: ["import { LIMITS } from './limits.ts';", "import { installLimits } from './shared/rateLimit.ts';"],
        lines: ['installLimits(LIMITS);'],
    }),
    routes: () => ({
        imports: ["import { challengeRoute } from './shared/challenge.ts';"],
        beforeReady: ["app.get('/challenge', challengeRoute);"],
        afterReady: [],
    }),
    bootLines: () => ({
        imports: ["import { checkLimits } from './shared/rateLimit.ts';"],
        lines: [
            '// R16-8, R16-9, R16-19: the bucket store, the settings file and the challenge secret (exit 78).',
            "await atBoot('rate limits', checkLimits);",
        ],
    }),
    envNames: (model) => [
        {
            name: 'RATE_LIMITS_FILE',
            value: '',
            comment: 'Rate limit settings; default rate-limits.yaml in the app folder',
        },
        { name: 'RATE_LIMIT_STORE', value: 'memory', comment: 'Rate buckets: memory only, per API process' },
        ...(anyChallenge(model)
            ? [
                {
                    name: 'CHALLENGE_HMAC_SECRET',
                    value: '',
                    comment: 'Signs the proof of work challenges: 32 bytes or more, base64 or hex',
                },
                { name: 'CHALLENGE_COST', value: '', comment: 'Largest secret number of a challenge; default 50000' },
            ]
            : []),
    ],
    composeEnv: (model) => [
        'RATE_LIMITS_FILE',
        'RATE_LIMIT_STORE',
        ...(anyChallenge(model) ? ['CHALLENGE_HMAC_SECRET', 'CHALLENGE_COST'] : []),
    ],
    composeLocal: (model) => (anyChallenge(model) ? [['CHALLENGE_HMAC_SECRET', DEV_CHALLENGE_SECRET]] : []),
    dockerCopies: (model) => (model.rateLimits.path === null ? [] : [RATE_LIMITS_PATH]),
    readme: () => README,
    doorChecked: () => true,
};
