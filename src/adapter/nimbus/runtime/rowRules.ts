// Row rules of 0004 section 5: a fixed conjunct of the store filter, built per request from the caller.

import type { Constraint, Doc } from './query.ts';

/** The part of the caller a query reads; the full caller of the door has the same shape (R15-13). */
export interface RowCaller {
    subject: string | null;
    tenant: string | null;
    actors: string[];
    roles: string[];
}

/** A filter no row passes. */
export const NO_ROWS: Doc = { _id: { $exists: false } };

/** A part of the rule over the caller: no row for an anonymous caller (subject null), whatever the part says. */
export const rowKnown = (caller: RowCaller, filter: Doc): Doc => caller.subject === null ? NO_ROWS : filter;

/** A FEEL value used as a condition over every row: all rows when it is `truth`, none otherwise. */
export const rowsWhen = (value: unknown, truth: boolean): Doc => value === truth ? {} : NO_ROWS;

const NEGATED: Record<string, string> = { '=': '!=', '!=': '=', '<': '>=', '<=': '>', '>': '<=', '>=': '<' };
const MONGO: Record<string, string> = { '=': '$eq', '!=': '$ne', '<': '$lt', '<=': '$lte', '>': '$gt', '>=': '$gte' };

/** `row.<field> <op> value`: the rows where it is `truth`; a row where FEEL answers null is in neither. */
export const rowCompare = (field: string, op: string, value: unknown, truth: boolean): Doc => {
    const actual = truth ? op : NEGATED[op];
    const ordered = actual !== '=' && actual !== '!=';
    // FEEL orders numbers and texts alone; MongoDB would order null and booleans too.
    if (ordered && (value === null || value === undefined || typeof value === 'boolean')) return NO_ROWS;
    return { [field]: { [MONGO[actual]]: value ?? null } };
};

const flat = (items: unknown[]): unknown[] => items.flatMap((item) => Array.isArray(item) ? item : [item]);

/** `row.<field> in [items]`, an item that is a list (`caller.actors`) counting with its elements. */
export const rowAmong = (field: string, items: unknown[], truth: boolean): Doc => ({
    [field]: { [truth ? '$in' : '$nin']: flat(items).map((item) => item ?? null) },
});

/** `list contains(row.<field>, value)`. */
export const rowHolds = (field: string, value: unknown, truth: boolean): Doc =>
    truth ? { [field]: value ?? null } : { [field]: { $type: 'array', $ne: value ?? null } };

/** The row rule as a constraint that no parameter switches off and no facet leaves out. */
export const rowConstraint = (filter: Doc): Constraint => ({
    name: 'rows',
    params: [],
    fields: [],
    filter: () => filter,
});
