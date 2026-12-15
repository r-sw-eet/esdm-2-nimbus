// Rate limits, framing and proof of work (R16-5 to R16-19).
// Empty until its rules are built: unused, so it adds nothing to any app.

import type { Part05 } from '../parts.ts';

export const limitsPart: Part05 = {
    moduleNames: ['rateLimit', 'framing', 'challenge'],
    used: () => false,
};
