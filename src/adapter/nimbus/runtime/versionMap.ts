// R17-101, R17-102: a request of an older API version mapped to the current door, and the door's answer mapped back.
// R17-98: `ops versions`, the stored events counted per type and version.

import { InvalidInputException } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import { VERSIONS } from '../versions.ts';
import { connect, versionCounts } from '../eventstore/store.ts';
import { requestedVersion } from './apiVersion.ts';
import { applySteps, currentVersion, eventName, StepFailure, undoSteps, upcast, type VersionStep } from './upcast.ts';

type Doc = Record<string, unknown>;

const isDoc = (value: unknown): value is Doc => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The steps of a door from the version after `asked` up to the current one, oldest first, per version. */
const stepsAfter = (door: string, asked: number): [number, readonly VersionStep[]][] => {
    const api = VERSIONS.api!;
    const out: [number, readonly VersionStep[]][] = [];
    for (let version = asked + 1; version <= api.current; version++) {
        const steps = api.doors[door]?.[version];
        if (steps !== undefined && steps.length > 0) out.push([version, steps]);
    }
    return out;
};

/**
 * R17-101: a body of an older version through the steps of every later version, before the flag gate and the field
 * checks. A `convert` that cannot turn a value is the client's: 400 with the issue `{path, rule: type}`.
 */
export const mapRequest = (c: Context, door: string, body: Doc, required: readonly string[] = []): Doc => {
    const asked = requestedVersion(c);
    if (asked === null || VERSIONS.api === null || !isDoc(body)) return body;
    let shape = body;
    for (const [version, steps] of stepsAfter(door, asked)) {
        try {
            shape = applySteps(shape, steps, version);
        } catch (error) {
            if (!(error instanceof StepFailure)) throw error;
            throw invalid([{ path: error.field, rule: 'type' }]);
        }
    }
    // A field the mapped body still lacks is named as the current door names it.
    const missing = required.filter((field) => shape[field] === undefined);
    if (missing.length > 0) throw invalid(missing.map((field) => ({ path: field, rule: 'required' })));
    return shape;
};

const invalid = (issues: { path: string; rule: string }[]) =>
    new InvalidInputException('The provided input is invalid', { errorCode: 'INVALID_INPUT', issues });

const rowBack = (row: unknown, steps: [number, readonly VersionStep[]][]): unknown =>
    isDoc(row) ? steps.reduceRight((shape, [, list]) => undoSteps(shape, list), row) : row;

/** R17-102: each answered row (every item of a list, or the one row) back to the asked version; paging stays. */
export const mapAnswer = (c: Context, door: string, answer: unknown): unknown => {
    const asked = requestedVersion(c);
    if (asked === null || VERSIONS.api === null) return answer;
    const steps = stepsAfter(door, asked);
    if (steps.length === 0) return answer;
    if (Array.isArray(answer)) return answer.map((row) => rowBack(row, steps));
    if (isDoc(answer) && Array.isArray(answer.items)) {
        return { ...answer, items: answer.items.map((row) => rowBack(row, steps)) };
    }
    return rowBack(answer, steps);
};

/** R17-98: `ops versions` prints `{"versions": {"<stored type>": {"<version>": <count>}}}`; a scan of the store. */
export const opsVersions = async (rest: string[]): Promise<{ code: number; body: unknown } | null> => {
    if (rest.length !== 0) return null;
    connect();
    return { code: 0, body: { versions: await versionCounts() } };
};

/**
 * R17-98: a row of `/_dev/events` with the stored `version` and the `current` shape beside the stored one, both in
 * its metadata; an event no reader can decode shows why instead of its shape.
 */
export const devEventShape = (row: Record<string, unknown>): Record<string, unknown> => {
    const meta = isDoc(row.metadata) ? row.metadata : {};
    const version = typeof meta.version === 'number' ? meta.version : 1;
    let current: Record<string, unknown>;
    try {
        const shape = upcast(String(row.event), version, isDoc(row.payload) ? row.payload : {});
        current = { type: eventName(shape.type), version: currentVersion(shape.type), data: shape.data };
    } catch (error) {
        current = { error: (error as Error).message };
    }
    return { ...row, metadata: { ...meta, version, current } };
};
