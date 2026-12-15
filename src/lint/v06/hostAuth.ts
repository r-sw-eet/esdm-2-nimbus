// The lints of Host platforms (0011 amendment); the codes and their owner are in ../v06Codes.ts. Empty until lane HOST fills it.

import type { V06Lint } from '../v06Rules.ts';

export const hostAuthLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
