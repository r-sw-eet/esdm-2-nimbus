// The 0.6 lints only the raw document shows; the model factory calls it for every document, beside the 0.5 ones.

import { loadAuth } from '../model/auth.ts';
import { loadDirectory, type RawDocument } from '../model/documentLoader.ts';
import { V06_LINTS } from './v06Rules.ts';

export const placementFindings06 = (
    kind: string,
    at: string,
    annotations: Record<string, string>,
    document: RawDocument,
): string[] => V06_LINTS.flatMap((lint) => lint.placement(kind, at, annotations, document));

/** R17-104: the lock file of 0018 in the model folder. */
export const VERSIONS_LOCK_FILE = 'versions.lock.json';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

/**
 * R17-1: the external systems core lint calls orphans although a 0.6 part calls them: the system of a notification's
 * mail channel and of a host's `feed` in auth.yaml. A model or auth file that cannot be read exempts nothing.
 */
export const orphanExempt = async (modelDir: string, authPath: string | null): Promise<Set<string>> => {
    const named = new Set<string>();
    try {
        for (const document of await loadDirectory(modelDir)) {
            if (document['kind'] !== 'notification') continue;
            const call = rec(rec(document['channels'])['mail'])['call'];
            if (typeof call === 'string' && call.includes('.')) named.add(call.split('.')[0]);
        }
    } catch { /* the generator reports a broken model itself */ }
    try {
        for (const host of (await loadAuth(modelDir, authPath)).config?.hosts ?? []) {
            const system = rec(host['feed'])['system'];
            if (typeof system === 'string') named.add(system);
        }
    } catch { /* the generator reports a broken auth file itself */ }
    return named;
};
