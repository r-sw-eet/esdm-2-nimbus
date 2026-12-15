// The pdf format of the export (0008 amendment, R17-118). An empty part until lane PDF fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const exportPdfPart: Part05 = {
    release: '0.6',
    moduleNames: [],
    used: (_model: Model): boolean => false,
};
