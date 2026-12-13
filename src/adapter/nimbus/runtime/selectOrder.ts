// R15-44: a select sorts by its option order, and a row without a value (or with one no option names) sorts last in
// both directions. Each row keeps two places per select field, one for each direction, so the store orders a page.

import type { Doc } from './rows.ts';

/** The stored place of a field for an ascending order. */
export const upField = (field: string): string => '_rankUp_' + field;
/** The stored place of a field for a descending order. */
export const downField = (field: string): string => '_rankDown_' + field;

/** The places of a row for each select field: its option's index; past the last option up, and -1 down, without one. */
export const selectRanks = (doc: Doc, selects: Record<string, readonly string[]>): Doc => {
    const out: Doc = {};
    for (const [field, options] of Object.entries(selects)) {
        const at = options.indexOf(doc[field]);
        out[upField(field)] = at < 0 ? options.length : at;
        out[downField(field)] = at < 0 ? -1 : at;
    }
    return out;
};
