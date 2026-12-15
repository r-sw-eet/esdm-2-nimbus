// Notifications: inbox, preferences, directory (0020, R17-23 to R17-29, R17-32 to R17-37, R17-45 to R17-48). An empty part until lane N1 fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const notificationsPart: Part05 = {
    release: '0.6',
    moduleNames: ['notifications'],
    used: (_model: Model): boolean => false,
};
