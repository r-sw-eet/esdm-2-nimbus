// Host platforms (0011 amendment, R17-140 to R17-155, R17-157). An empty part until lane HOST fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const hostAuthPart: Part05 = {
    release: '0.6',
    moduleNames: ['hostAuth'],
    used: (_model: Model): boolean => false,
};
