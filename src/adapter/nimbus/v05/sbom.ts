// The SBOM and its audit (R16-53, R16-54).
// Empty until its rules are built: unused, so it adds nothing to any app.

import type { Part05 } from '../parts.ts';

export const sbomPart: Part05 = {
    moduleNames: ['sbom'],
    used: () => false,
};
