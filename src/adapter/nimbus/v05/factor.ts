// The second factor and the account lock doors (R16-35 to R16-42, R16-45): the factor check of `needs-factor`
// doors in every app that has one, and TOTP with recovery codes in every app that signs its people in itself. The
// TOTP doors live in signIn.ts and the lock doors in accountLock.ts (systemEmitter.ts), behind the @v05 marks.

import type { Door, Model } from '../../../model/types.ts';
import { hasSignIn } from '../doorEmitter.ts';
import type { EnvEntry, Part05 } from '../parts.ts';
import { LOCAL_SECRETS_KEY, needsSecretsKey } from '../storeEmitter.ts';

const factorDoors = (model: Model): boolean =>
    model.doors().some((d) => (d.kind === 'command' ? d.command.door : d.query.door).needsFactor);

/** Whether the app uses the part: a `needs-factor` door, or own sign-in (TOTP is always there in issue mode). */
export const usesFactor = (model: Model): boolean => factorDoors(model) || hasSignIn(model);

/** TOTP secrets are `encrypt` secrets: own sign-in needs SECRETS_KEY even where the model keeps none. */
const ownKey = (model: Model): boolean => hasSignIn(model) && !needsSecretsKey(model);

const README = `## Second factor

Doors marked \`esdm-extensions.io/needs-factor\` answer \`401 FACTOR_REQUIRED\` (with the RFC 9470
\`WWW-Authenticate\` header) to a token that does not pass \`claims.factor\` of \`auth.yaml\`: \`{amr: [...]}\` or
\`{acr: [...]}\`. Apps that sign their people in default to \`{amr: [mfa]}\`.`;

const SIGN_IN_README = `

With own sign-in every person may turn on TOTP: \`POST /auth/factor/totp/start\` answers an \`otpauth://\` URI,
\`/auth/factor/totp/confirm {code}\` turns it on and answers ten recovery codes, \`/auth/factor/totp/remove {code}\`
turns it off, \`/auth/factor/recovery/renew {code}\` answers a new set. With TOTP on, \`/auth/sign-in\` answers
\`401 FACTOR_REQUIRED\` with a \`challenge\`, and \`/auth/sign-in/factor {challenge, code}\` (or \`recoveryCode\`)
finishes the sign-in. Access tokens carry \`amr\`. TOTP secrets are encrypted with \`SECRETS_KEY\`.`;

const LOCK_README = `

Role admins lock and unlock the accounts of their own tenant: \`POST /access/lock-account {account, reason}\` ends
every session of the account at once, \`POST /access/unlock-account {account, reason}\` lets it sign in again.`;

export const factorPart: Part05 = {
    moduleNames: ['factor'],
    used: usesFactor,
    runtime: () => [
        ['factorGate.ts', 'src/shared/factorGate.ts'],
    ],
    install: (model) =>
        factorDoors(model)
            ? {
                imports: [
                    "import { setFactorCheck } from './shared/doorChecks.ts';",
                    "import { factorCheck } from './shared/factorGate.ts';",
                    "import { keySource } from './shared/gate.ts';",
                ],
                lines: [
                    '// R16-35: a door with the factor mark needs a token that passes claims.factor.',
                    'setFactorCheck(factorCheck(() => keySource()?.settings.factor ?? null));',
                ],
            }
            : { imports: [], lines: [] },
    bootLines: (model) =>
        hasSignIn(model)
            ? {
                imports: ["import { checkSecretsKey } from './eventstore/secrets.ts';"],
                lines: [
                    '// R16-37: TOTP secrets are sealed with SECRETS_KEY (exit 78 without a key that decodes).',
                    "await atBoot('secretsKey', () => checkSecretsKey(true));",
                ],
            }
            : { imports: [], lines: [] },
    envNames: (model): EnvEntry[] =>
        ownKey(model)
            ? [{ name: 'SECRETS_KEY', value: '', comment: 'Encrypts the TOTP secrets: 32 bytes, base64 or hex' }]
            : [],
    composeEnv: (model) => (ownKey(model) ? ['SECRETS_KEY'] : []),
    composeLocal: (model) => (ownKey(model) ? [['SECRETS_KEY', LOCAL_SECRETS_KEY]] : []),
    doorMarks: (_model, door: Door) => (door.needsFactor ? ['factor: true'] : []),
    readme: (model) =>
        README + (hasSignIn(model) ? SIGN_IN_README : '') +
        (hasSignIn(model) && model.access.roleAdmins.length > 0 ? LOCK_README : ''),
};
