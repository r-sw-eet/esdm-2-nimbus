// Model versioning (0018, R17-90 to R17-107). An empty part until lane VER fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const versionsPart: Part05 = {
    release: '0.6',
    moduleNames: ['versions'],
    used: (_model: Model): boolean => false,
};
