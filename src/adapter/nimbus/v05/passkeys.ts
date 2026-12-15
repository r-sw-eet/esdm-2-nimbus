// Passkeys (R16-42 to R16-44): in every app that signs its people in itself and sets `issue.passkeys` in auth.yaml.
// The doors and rows live in runtime/passkeys.ts, the ceremony checks in runtime/webauthn.ts; the table and its
// erasure on forget sit in signInStore.ts behind the @v05 marks.

import type { Model } from '../../../model/types.ts';
import { hasSignIn } from '../doorEmitter.ts';
import type { Part05 } from '../parts.ts';

/** Whether the app uses the part: own sign-in with `issue.passkeys`. */
export const usesPasskeys = (model: Model): boolean => hasSignIn(model) && model.auth.config?.passkeys !== undefined;

const README = `## Passkeys

People who are signed in add a passkey with \`POST /auth/passkey/register-options\` (no body; it answers the
WebAuthn creation options) and \`POST /auth/passkey/register\` (the credential's JSON as the body). Anyone signs in
with \`POST /auth/passkey/sign-in-options\` and \`POST /auth/passkey/sign-in\`; the token pair then carries
\`amr: ["swk", "mfa"]\`. The relying party id and the allowed origins are \`issue.passkeys\` of \`auth.yaml\`; an origin
other than \`https://...\` boots only as \`http://localhost\` with \`DEV_CONSOLE=true\`. A passkey is a row of
\`sign_in_passkeys\`, never an event, and goes when its account is forgotten.`;

export const passkeysPart: Part05 = {
    moduleNames: ['passkeys'],
    used: usesPasskeys,
    runtime: () => [
        ['webauthn.ts', 'src/shared/webauthn.ts'],
        ['passkeys.ts', 'src/shared/passkeys.ts'],
    ],
    install: () => ({
        // The passkey check of R16-42 is set when the module loads, in every isolate that serves HTTP.
        imports: ["import './shared/passkeys.ts';"],
        lines: [],
    }),
    routes: () => ({
        imports: ["import { passkeyRouter } from './shared/passkeys.ts';"],
        beforeReady: ['// R16-43: the passkey doors of own sign-in.', "app.route('/', passkeyRouter());"],
        afterReady: [],
    }),
    bootLines: () => ({
        imports: ["import { checkPasskeyOrigins } from './shared/passkeys.ts';"],
        lines: [
            '// 0004-E17: passkey origins are https, http://localhost only in dev mode (exit 78).',
            "if (appRole !== 'worker') await atBoot('passkeys', () => checkPasskeyOrigins());",
        ],
    }),
    readme: () => README,
};
