// The lints of Notifications: mail, push, chat and host feed channels (0020); the codes and their owner are in ../v06Codes.ts. Empty until lane N2 fills it.

import type { V06Lint } from '../v06Rules.ts';

export const notifyChannelsLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
