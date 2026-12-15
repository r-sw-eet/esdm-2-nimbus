// Host platforms (0011 amendment, R17-140 to R17-155): `hosts` in auth.yaml. The part loads each host's keys in every
// HTTP isolate, writes the hosts' `admin` rules, mounts the six link doors of the `access` context (systemEmitter),
// keeps the link codes in PostgreSQL and adds the health lines, the forget step and the client contract.

import { readFeel } from '../../../feel/feel.ts';
import type { Model, RateMarks } from '../../../model/types.ts';
import { compilePredicate } from '../feelTs.ts';
import type { EnvEntry, OpenapiParts, Part05 } from '../parts.ts';
import { q } from '../quote.ts';
import { hasHosts } from '../systemEmitter.ts';
import { usesTokenEnd } from '../v05/tokenEnd.ts';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

/** The hosts of auth.yaml as written. */
const hostsOf = (model: Model): Rec[] => model.auth.config?.hosts ?? [];
const names = (model: Model): string[] => hostsOf(model).map((host) => String(host['name'] ?? ''));

export const HOST_RULES_PATH = 'src/hostRules.ts';

/** The six link doors (R17-146), all under `access/`. */
export const HOST_LINK_DOORS = [
    'start-host-link',
    'complete-host-link',
    'start-account-link',
    'complete-account-link',
    'unlink-host-tenant',
    'unlink-host-account',
] as const;

/** HOST_LINK_RATE of the blueprint constants (R17-148): `10/1h`, burst 10, key `caller`. */
export const HOST_LINK_RATE: RateMarks = { limit: '10/1h', burst: '10', key: 'caller' };
const COMPLETE_DOORS = ['access/complete-host-link', 'access/complete-account-link'];

/** R17-148: the `admin` rule of a host compiled over `claims`; a rule that cannot be read never holds (0011-E6). */
export const adminPredicate = (admin: unknown): string => {
    const { node, errors } = readFeel(String(admin ?? ''), { claims: { is: 'object', of: null } }, 'predicate');
    return node === null || errors.length > 0
        ? 'false'
        : compilePredicate(node, (name) => (name === 'claims' ? 'claims' : undefined));
};

const hostRulesTs = (model: Model): string => {
    const entries = hostsOf(model).map((host) => {
        const body = adminPredicate(host['admin']);
        return `    ${q(String(host['name']))}: (${body.includes('claims') ? 'claims' : '_claims'}) => ${body},`;
    });
    const feel = entries.some((entry) => entry.includes('feel.'));
    return `// The \`admin\` rule of each host of auth.yaml (R17-148): 0002 FEEL over the verified token claims; generated.

${
        feel
            ? "import * as feel from './shared/feel.ts';\n\n"
            : ''
    }export const HOST_ADMIN: Record<string, (claims: Record<string, unknown>) => boolean> = {
${entries.join('\n')}
};
`;
};

/** The `${NAME}` variables of the hosts' issuer, discovery, audience and organisations. */
const hostVariables = (model: Model): string[] => {
    const out = new Set<string>();
    for (const host of hostsOf(model)) {
        for (const key of ['issuer', 'discovery', 'audience', 'organisations']) {
            const match = /^\$\{([A-Z][A-Z0-9_]*)\}$/.exec(String(host[key] ?? ''));
            if (match !== null) out.add(match[1]);
        }
    }
    return [...out].sort();
};

const discoveryOf = (host: Rec): string =>
    host['discovery'] == null
        ? `${String(host['issuer'] ?? '').replace(/\/+$/, '')}/.well-known/openid-configuration`
        : String(host['discovery']);

const ERROR = { content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };

const answer = (description: string, fields: string[]) => ({
    description,
    content: {
        'application/json': {
            schema: {
                type: 'object',
                properties: Object.fromEntries(fields.map((field) => [field, { type: ['string', 'null'] }])),
                required: fields,
            },
        },
    },
});

/** R17-146, R17-155: the link doors with their bodies and answers. */
const linkPaths = (model: Model, security: Rec[]): Record<string, Rec> => {
    const hosts = names(model);
    const body = (fields: Record<string, Rec>) => ({
        required: true,
        content: {
            'application/json': {
                schema: {
                    type: 'object',
                    properties: fields,
                    required: Object.keys(fields),
                    additionalProperties: false,
                },
            },
        },
    });
    const hostField = { host: { type: 'string', enum: hosts } };
    const refusals = (codes: string[]) =>
        Object.fromEntries(codes.map((code) => [code, { description: REFUSALS[code], ...ERROR }]));
    const door = (name: string, fields: Record<string, Rec>, answerFields: string[], codes: string[]) => ({
        post: {
            operationId: name,
            tags: ['access'],
            security,
            requestBody: body(fields),
            responses: {
                '200': answer('the link step is stored and its read model applied', answerFields),
                ...refusals(codes),
            },
        },
    });
    const start = ['id', 'code', 'expiresAt'];
    return {
        '/access/start-host-link': door('start-host-link', hostField, start, ['400', '401', '403', '503']),
        '/access/start-account-link': door('start-account-link', hostField, start, ['400', '401', '403', '503']),
        '/access/complete-host-link': door(
            'complete-host-link',
            { code: { type: 'string' } },
            ['id', 'tenant'],
            ['400', '401', '403', '409', '429', '503'],
        ),
        '/access/complete-account-link': door(
            'complete-account-link',
            { code: { type: 'string' } },
            ['id', 'subject'],
            ['400', '401', '403', '429', '503'],
        ),
        '/access/unlink-host-tenant': door(
            'unlink-host-tenant',
            { ...hostField, organisation: { type: 'string' } },
            ['id'],
            ['400', '401', '403', '503'],
        ),
        '/access/unlink-host-account': door(
            'unlink-host-account',
            { ...hostField, user: { type: 'string' } },
            ['id'],
            ['400', '401', '403', '503'],
        ),
    };
};

const REFUSALS: Record<string, string> = {
    '400': 'invalid input, or a host that auth.yaml does not name',
    '401': 'no token, a token that fails a check, or a wrong, used or expired link code',
    '403': 'the caller may not take this link step',
    '409': 'the host organisation is linked to a tenant already (HOST_TENANT_LINKED)',
    '429': 'too many completions by this caller (HOST_LINK_RATE)',
    '503': 'the link is stored, its read model not yet, or the app is starting',
};

/** R17-155: one `openIdConnect` scheme per host beside the own, and every gated operation accepts either. */
const openapi = (model: Model, doc: OpenapiParts): void => {
    const schemes = names(model).map((name) => ({ [`hostAuth_${name}`]: [] }));
    for (const item of Object.values(doc.paths)) {
        for (const operation of Object.values(rec(item))) {
            const security = rec(operation)['security'];
            if (Array.isArray(security) && security.some((entry) => Object.hasOwn(rec(entry), 'bearerAuth'))) {
                security.push(...schemes);
            }
        }
    }
    Object.assign(doc.paths, linkPaths(model, [{ bearerAuth: [] }, ...schemes]));
    for (const host of hostsOf(model)) {
        doc.securitySchemes[`hostAuth_${host['name']}`] = {
            type: 'openIdConnect',
            openIdConnectUrl: discoveryOf(host),
        };
    }
};

const README = `## Host platforms

\`auth.yaml\` names host platforms under \`hosts\` (a team chat, an office suite) beside the app's own token
source. A token whose \`iss\` matches a host's issuer is checked with that host's keys; every other token as
before. A host user is \`<host>:<user>\` with no tenant until an app admin links the host organisation:

- \`POST /access/start-host-link {host}\` (an own token of a role admin) answers a code \`XXXX-XXXX\`, good for ten
  minutes and once; a host admin sends it to \`POST /access/complete-host-link {code}\` from inside the host.
- \`POST /access/start-account-link {host}\` and \`POST /access/complete-account-link {code}\` link one person's
  host account to the app account the same way; \`unlink-host-tenant\` and \`unlink-host-account\` undo them.
- The codes live hashed in the PostgreSQL table \`host_link_codes\`; set \`PG_URL\` also on EventSourcingDB.
- \`/health\` shows \`hosts.<name>\` and \`framing\`: set \`FRAME_ANCESTORS\` to the host's origins, or the host
  cannot show the app in its frame.
`;

export const hostAuthPart: Part05 = {
    release: '0.6',
    moduleNames: ['hostAuth'],
    used: (model) => hasHosts(model),
    needsPostgres: (model) => hasHosts(model),
    files: (model) => [[HOST_RULES_PATH, hostRulesTs(model)]],
    // On EventSourcingDB without other PostgreSQL tables the codes bring the PostgreSQL module themselves.
    runtime: () => [['pgDb.ts', 'src/eventstore/db.ts']],
    install: (model) => ({
        imports: [
            "import { AUTH_MODEL } from './auth.ts';",
            "import { startHosts } from './shared/hostTokens.ts';",
            ...(usesTokenEnd(model)
                ? [
                    "import { setHostNotBefore } from './shared/hostTokens.ts';",
                    "import { notBeforeCheck } from './eventstore/tokenEnd.ts';",
                ]
                : []),
        ],
        lines: [
            "// R17-142: each host's keys load in every HTTP isolate; the app is not ready before they are.",
            'void startHosts(AUTH_MODEL.actors);',
            ...(usesTokenEnd(model) ? ['setHostNotBefore(notBeforeCheck);'] : []),
        ],
    }),
    bootLines: () => ({
        imports: ["import { prepareHostLinks } from './system/hostLinks.ts';"],
        lines: ["await atBoot('host links', prepareHostLinks);"],
    }),
    healthLines: () => ({
        imports: [
            "import { hostsHealth } from './shared/hostTokens.ts';",
            "import { apiCsp } from './shared/framing.ts';",
        ],
        status: [
            'hosts: hostsHealth(),',
            `framing: apiCsp().includes("frame-ancestors 'none'") ? 'denied' : 'allowed',`,
        ],
    }),
    readyChecks: () => ({
        imports: ["import { hostsReady } from './shared/hostTokens.ts';"],
        lines: ['() => Promise.resolve(hostsReady())'],
    }),
    forgetLines: () => ({
        imports: ["import { forgetHostAccounts } from '../system/hostLinks.ts';"],
        lines: [
            '    // R17-153: the forgotten subject is no host account any more.',
            '    await forgetHostAccounts(subject);',
        ],
    }),
    systemDoors: () => HOST_LINK_DOORS.map((door) => `access/${door}`),
    // R17-148: both complete doors take HOST_LINK_RATE, which `rate-limits.yaml` may change.
    systemRates: () => Object.fromEntries(COMPLETE_DOORS.map((door) => [door, HOST_LINK_RATE])),
    envNames: (model): EnvEntry[] =>
        hostVariables(model).map((name, i) => ({
            name,
            value: '',
            ...(i === 0
                ? { comment: 'The host platforms of auth.yaml (issuer, discovery, audience, organisations).' }
                : {}),
        })),
    composeEnv: (model) => hostVariables(model),
    openapi,
    catalog: (model) => ({
        hosts: hostsOf(model).map((host) => ({ name: String(host['name']), audience: String(host['audience']) })),
    }),
    devRoutes: () => ({
        imports: ["import { hostLinkRows } from '../system/hostLinks.ts';"],
        lines: [
            '// R17-155: the two read models of the host links and the health of each host.',
            "httpDevRouter.get('/_dev/host-links', async (c: Context) => c.json(await hostLinkRows()));",
        ],
    }),
    moduleFiles: () => ({
        hostAuth: [
            'src/shared/hostTokens.ts',
            'src/system/hostLinks.ts',
            HOST_RULES_PATH,
            'src/shared/token.ts',
            'src/shared/caller.ts',
        ],
    }),
    readme: () => README,
};
