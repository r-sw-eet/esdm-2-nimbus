// Recurring jobs (0013, R17-4 to R17-15). An empty part until lane SCH fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const schedulePart: Part05 = {
    release: '0.6',
    moduleNames: ['schedule'],
    used: (_model: Model): boolean => false,
};
