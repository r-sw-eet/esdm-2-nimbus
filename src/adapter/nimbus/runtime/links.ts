// The link check of 0017 section 4: every id of a `link` field names a record of its `to` aggregate. It reads the
// event store, so it runs after the field checks of fields.ts and joins their issues in one answer.

import { InvalidInputException } from '@nimbus-cqrs/core';
import { load } from '../eventstore/store.ts';
import type { FieldIssue, FieldSpec, TypedSpec } from './fields.ts';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether the aggregate `to` has a record with this id: at least one event under its subject. */
export const recordExists = async (to: string, id: unknown): Promise<boolean> => {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) return false;
    for await (const _event of load(`/${to}/${id}`)) return true;
    return false;
};

/** The issue of a link value whose ids are not all records of `to`, or null; other types pass. */
export const linkIssue = async (
    spec: TypedSpec,
    value: unknown,
    path: (string | number)[],
): Promise<FieldIssue | null> => {
    const to = spec.options['to'];
    if (spec.base !== 'link' || typeof to !== 'string' || value === undefined || value === null) return null;
    for (const id of Array.isArray(value) ? value : [value]) {
        if (!await recordExists(to, id)) return { path, rule: 'to', limit: to };
    }
    return null;
};

const issuesOf = (error: unknown): FieldIssue[] | null =>
    error instanceof InvalidInputException && Array.isArray(error.details?.issues) ? error.details.issues : null;

/**
 * The field checks, then the link check of each link field that passed them; one 400 holds the issues of both, in
 * the order of the fields (R15-39).
 */
export const checkLinked = async <D>(fields: readonly FieldSpec[], body: unknown, check: () => D): Promise<D> => {
    let data: D | null = null;
    let issues: FieldIssue[] = [];
    try {
        data = check();
    } catch (error) {
        const found = issuesOf(error);
        if (found === null) throw error;
        issues = found;
    }
    const source = (data ?? body ?? {}) as Record<string, unknown>;
    const failed = new Set(issues.map((issue) => String(issue.path[1])));
    const links: FieldIssue[] = [];
    for (const field of fields) {
        if (field.typed === null || failed.has(field.name)) continue;
        const issue = await linkIssue(field.typed, source[field.name], ['data', field.name]);
        if (issue !== null) links.push(issue);
    }
    if (links.length === 0) {
        if (issues.length > 0) {
            throw new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues });
        }
        return data as D;
    }
    const order = new Map(fields.map((field, i) => [field.name, i]));
    const at = (issue: FieldIssue) => order.get(String(issue.path[1])) ?? fields.length;
    const all = [...issues, ...links].sort((a, b) => at(a) - at(b));
    throw new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues: all });
};
