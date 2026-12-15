// The lints of Outbound webhooks (0015); the codes and their owner are in ../v06Codes.ts. Empty until lane WH fills it.

import type { V06Lint } from '../v06Rules.ts';

export const webhooksLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
