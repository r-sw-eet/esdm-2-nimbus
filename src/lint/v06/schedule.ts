// The lints of Recurring jobs (0013); the codes and their owner are in ../v06Codes.ts. Empty until lane SCH fills it.

import type { V06Lint } from '../v06Rules.ts';

export const scheduleLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
