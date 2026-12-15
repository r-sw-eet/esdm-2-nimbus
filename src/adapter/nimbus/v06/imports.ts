// Bulk import (1004 amendment, R17-130, R17-132 to R17-138). An empty part until lane IMP fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const importsPart: Part05 = {
    release: '0.6',
    moduleNames: ['imports'],
    used: (_model: Model): boolean => false,
};
