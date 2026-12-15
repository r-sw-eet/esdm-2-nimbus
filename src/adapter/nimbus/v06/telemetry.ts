// Runtime telemetry (option `telemetry: signals`) (1006, R17-78 to R17-89). An empty part until lane TEL fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const telemetryPart: Part05 = {
    release: '0.6',
    moduleNames: ['telemetry'],
    used: (_model: Model): boolean => false,
};
