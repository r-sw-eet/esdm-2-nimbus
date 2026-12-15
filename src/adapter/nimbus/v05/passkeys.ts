// Passkeys (R16-43, R16-44).
// Empty until its rules are built: unused, so it adds nothing to any app.

import type { Part05 } from '../parts.ts';

export const passkeysPart: Part05 = {
    moduleNames: ['passkeys'],
    used: () => false,
};
