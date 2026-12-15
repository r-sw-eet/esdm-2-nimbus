// Live app events (0016, R17-67 to R17-77). An empty part until lane STR fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const streamPart: Part05 = {
    release: '0.6',
    moduleNames: ['stream'],
    used: (_model: Model): boolean => false,
};
