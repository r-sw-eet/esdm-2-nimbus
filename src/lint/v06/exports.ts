// The lints of Background jobs, cells and the export door (0008 amendment); the codes and their owner are in ../v06Codes.ts. Empty until lane EXP fills it.

import type { V06Lint } from '../v06Rules.ts';

export const exportsLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
