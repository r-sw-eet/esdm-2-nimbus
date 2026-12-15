// The lints of Runtime telemetry (1006): none. Telemetry is the generator option `telemetry: signals` (R17-78), which
// the configuration check of esdmgen.yaml reads; the model has nothing of 1006 to check.

import type { V06Lint } from '../v06Rules.ts';

export const telemetryLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
