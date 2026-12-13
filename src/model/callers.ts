// Who sends a request, as the model sees it (0004): whether the app knows callers, and `caller` as FEEL reads it.

import type { FeelType } from '../feel/feel.ts';
import type { Model } from './types.ts';

/** `caller` as FEEL sees it (0004 section 2, R15-13). */
export const CALLER: FeelType = {
    is: 'object',
    of: { subject: { is: 'string' }, tenant: { is: 'string' }, actors: { is: 'list', item: { is: 'string' } } },
};

/**
 * Whether the app knows callers (0004): a token config, an actor, or a door with a rule. A model without any of them
 * generates the app it generated before 0.4.
 */
export const knowsCallers = (model: Model | null | undefined): boolean =>
    model != null && (model.auth.config !== null || model.actors.length > 0 ||
        model.doors().some((door) => {
            const { actors, access, rows } = door.kind === 'command' ? door.command.door : door.query.door;
            return actors !== null || access !== null || rows !== null;
        }));
