// The key ring and forget after a restore (R16-20 to R16-27).
// Empty until its rules are built: unused, so it adds nothing to any app.

import type { Part05 } from '../parts.ts';

export const keyRingPart: Part05 = {
    moduleNames: ['keyRing'],
    used: () => false,
};
