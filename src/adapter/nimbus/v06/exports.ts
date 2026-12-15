// Background jobs, cells and the export door (0008 amendment, R17-108 to R17-117, R17-119, R17-120, R17-131). An empty part until lane EXP fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const exportsPart: Part05 = {
    release: '0.6',
    moduleNames: ['jobs', 'cells', 'exports'],
    used: (_model: Model): boolean => false,
};
