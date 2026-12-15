// Personal data export (0019, R17-121 to R17-129). An empty part until lane PDE fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const personalExportPart: Part05 = {
    release: '0.6',
    moduleNames: ['personalExport'],
    used: (_model: Model): boolean => false,
};
