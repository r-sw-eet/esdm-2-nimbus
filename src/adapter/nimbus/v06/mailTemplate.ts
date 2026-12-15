// Mail content (0014, R17-16 to R17-22). An empty part until lane MAIL fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const mailTemplatePart: Part05 = {
    release: '0.6',
    moduleNames: ['mailTemplate'],
    used: (_model: Model): boolean => false,
};
