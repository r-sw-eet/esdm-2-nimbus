// Notifications: mail, push, chat and host feed channels (0020, R17-30, R17-31, R17-38 to R17-44, R17-156). An empty part until lane N2 fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const notifyChannelsPart: Part05 = {
    release: '0.6',
    moduleNames: ['webPush', 'chatTargets'],
    used: (_model: Model): boolean => false,
};
