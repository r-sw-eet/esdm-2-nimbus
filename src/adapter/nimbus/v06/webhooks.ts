// Outbound webhooks (0015, R17-49 to R17-66, R17-186). An empty part until lane WH fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const webhooksPart: Part05 = {
    release: '0.6',
    moduleNames: ['webhooks'],
    used: (_model: Model): boolean => false,
};
