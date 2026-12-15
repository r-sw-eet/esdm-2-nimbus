// The lints of Runtime telemetry (option `telemetry: signals`) (1006); the codes and their owner are in ../v06Codes.ts. Empty until lane TEL fills it.

import type { V06Lint } from '../v06Rules.ts';

export const telemetryLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
