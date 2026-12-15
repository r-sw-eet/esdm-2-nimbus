// The lints of Notifications: inbox, preferences, directory (0020); the codes and their owner are in ../v06Codes.ts. Empty until lane N1 fills it.

import type { V06Lint } from '../v06Rules.ts';

export const notificationsLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
