// Early token end (R16-47 to R16-49): in key and issuer mode, with PostgreSQL, a not-before row per subject ends the
// tokens of a forgotten or signed-out subject before their `exp`. Written by forget, `ops token-end` and, with
// `logout.backChannel`, by the provider's logout token.

import type { Model } from '../../../model/types.ts';
import type { OpsVerb, Part05 } from '../parts.ts';
import { needsPersonalStore } from '../storeEmitter.ts';

const tokenMode = (model: Model): boolean => model.auth.config?.mode === 'key' || model.auth.config?.mode === 'issuer';

/** `logout.backChannel: true` in issuer mode (0011-E8 refuses it in any other). */
export const backChannel = (model: Model): boolean =>
    model.auth.config?.mode === 'issuer' && model.auth.config.logout?.['backChannel'] === true;

/** The app has PostgreSQL beside its event store by a rule of its own: personal data or the audit index (R16-3). */
const keepsPostgres = (model: Model): boolean =>
    needsPersonalStore(model) || model.auditCallers !== null ||
    model.aggregates().some((aggregate) => aggregate.audit !== null);

/** R16-47: a key or issuer app with PostgreSQL, or with the back-channel door, which brings PostgreSQL (R16-3). */
export const usesTokenEnd = (model: Model): boolean => tokenMode(model) && (backChannel(model) || keepsPostgres(model));

const README = `## Ending tokens early

- The table \`token_not_before\` holds one time per subject: every token of the subject whose \`iat\` is before it (or
  that has no \`iat\`) answers 401, on the next request. Forget writes the row, and so does
  \`ops token-end <subject>\` (for a person the provider locked or signed out). Rows are never deleted.
- Keep the provider's access token lifetime at 5 to 10 minutes: the row ends what the app knows about, a short
  lifetime bounds the rest.`;

const BACK_CHANNEL_README = `
- \`POST /auth/backchannel-logout\` takes the provider's logout tokens (OIDC Back-Channel Logout 1.0) for the client id
  \`logout.clientId\` of auth.yaml and writes the row of their \`sub\`. Register it as the client's back-channel logout
  URI.`;

export const tokenEndPart: Part05 = {
    moduleNames: ['tokenEnd'],
    used: usesTokenEnd,
    needsPostgres: usesTokenEnd,
    runtime: (model) => [
        ['tokenEnd.ts', 'src/eventstore/tokenEnd.ts'],
        ['opsTokenEnd.ts', 'src/eventstore/opsTokenEnd.ts'],
        // On EventSourcingDB without personal data the rows bring the PostgreSQL module themselves.
        ...(needsPersonalStore(model) ? [] : [['pgDb.ts', 'src/eventstore/db.ts'] as [string, string]]),
    ],
    install: () => ({
        imports: [
            "import { setNotBeforeCheck } from './shared/gate.ts';",
            "import { notBeforeCheck } from './eventstore/tokenEnd.ts';",
        ],
        lines: [
            "// R16-47: a token issued before its subject's not-before row is 401.",
            'setNotBeforeCheck(notBeforeCheck);',
        ],
    }),
    routes: (model) =>
        backChannel(model)
            ? {
                imports: ["import { backChannelLogout } from './eventstore/tokenEnd.ts';"],
                beforeReady: ["app.post('/auth/backchannel-logout', backChannelLogout);"],
                afterReady: [],
            }
            : { imports: [], beforeReady: [], afterReady: [] },
    bootLines: (model) => ({
        imports: ["import { prepareTokenEnd } from './eventstore/tokenEnd.ts';"],
        lines: [`await atBoot('token end', () => prepareTokenEnd(${backChannel(model)}));`],
    }),
    forgetLines: () => ({
        imports: ["import { endTokens } from './tokenEnd.ts';"],
        lines: [
            '    // R16-48: every token of the subject issued before the forget ends.',
            '    await endTokens(subject);',
        ],
    }),
    opsVerbs: (): OpsVerb[] => [{
        name: 'token-end',
        usage: 'token-end <subject>',
        imports: ["import { opsTokenEnd } from './eventstore/opsTokenEnd.ts';"],
        run: 'opsTokenEnd',
    }],
    readme: (model) => README + (backChannel(model) ? BACK_CHANNEL_README : ''),
};
