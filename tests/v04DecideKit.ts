// Helpers of the decide lane tests (0004): callers as a door would set them, and an actor that makes an app know them.

import type { Edit } from './family.ts';
import { STORE_CALLS } from './live.ts';

/** The shape of `src/shared/caller.ts` in the app. */
export interface Caller {
    subject: string | null;
    tenant: string | null;
    actors: string[];
    roles: string[];
    confirmed: boolean;
    realSubject: string | null;
    system: string | null;
}

const NOBODY: Caller = {
    subject: null,
    tenant: null,
    actors: [],
    roles: [],
    confirmed: false,
    realSubject: null,
    system: null,
};

export const caller = (over: Partial<Caller>): Caller => ({ ...NOBODY, ...over });

/** One actor makes an example an app that knows callers. */
export const withActor = (domain: string, context: string): Edit => ({
    file: 'model/zz-actor.esdm.yaml',
    from: null,
    to: [
        'apiVersion: schema.esdm.io/core/v1',
        'kind: actor',
        'name: clerk',
        `scope: { domain: ${domain}, boundedContext: ${context} }`,
        'type: human',
        '',
    ].join('\n'),
});

/** The store calls the tests watch; the caller comes back from the store and the engine as generated. */
export const decideFiles = (files: Map<string, string>): void => STORE_CALLS(files);
