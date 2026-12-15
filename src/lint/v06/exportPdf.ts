// The lints of The pdf format of the export (0008 amendment); the codes and their owner are in ../v06Codes.ts. Empty until lane PDF fills it.

import type { V06Lint } from '../v06Rules.ts';

export const exportPdfLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
