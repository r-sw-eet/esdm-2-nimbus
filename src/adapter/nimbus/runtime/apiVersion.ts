// R17-99, R17-100, R17-103: the API version of a request (0018 section 7). Without an `api` document no header is
// read or sent. The app runs `apiVersionStep` as a middleware before every door (not /health*, /_dev/*,
// /.well-known/*, /openapi.json); `requestedVersion` tells a door's request and row mapping which version answers.

import { Exception, InvalidInputException } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import { VERSIONS } from '../versions.ts';
import { clockNow } from './clock.ts';

/** The version each request is answered in, after the step. */
const answered = new WeakMap<Request, number>();

const today = (): string => new Date(clockNow()).toISOString().slice(0, 10);

/** R17-99: whether an older version is past its sunset (UTC date of the app clock). */
const retired = (sunset: string | null): boolean => sunset !== null && today() >= sunset;

/** The versions served now: the older ones before their sunset and the current one, ascending. */
export const supportedVersions = (): number[] => {
    const api = VERSIONS.api;
    if (api === null) return [];
    const older = Object.entries(api.versions).filter(([, dates]) => !retired(dates.sunset)).map(([v]) => Number(v));
    return [...new Set([...older, api.current])].sort((a, b) => a - b);
};

/** The number a header or parameter asks for, or null when it is not a whole number. */
const whole = (text: string): number | null => /^\s*\d+\s*$/.test(text) ? Number(text) : null;

/** The 410 or 400 of a version that is not served, or null when `n` is served. */
const refusal = (asked: string, n: number | null): Exception | null => {
    const api = VERSIONS.api!;
    if (n === api.current) return null;
    const dates = n === null ? undefined : api.versions[n];
    if (dates === undefined) {
        return new InvalidInputException(`API version ${asked} is not served`, {
            errorCode: 'API_VERSION_UNKNOWN',
            supported: supportedVersions(),
        });
    }
    if (retired(dates.sunset)) {
        return new Exception('GONE', `API version ${n} is retired since ${dates.sunset}`, {
            errorCode: 'API_VERSION_RETIRED',
            sunset: dates.sunset,
        }, 410);
    }
    return null;
};

/** RFC 9745 and RFC 8594: the dates of an older version as headers, with the successor's contract. */
const versionHeaders = (n: number): Record<string, string> => {
    const api = VERSIONS.api!;
    const headers: Record<string, string> = { 'Api-Version': String(n) };
    if (n === api.current) return headers;
    const dates = api.versions[n];
    if (dates?.deprecated) headers['Deprecation'] = '@' + Date.parse(dates.deprecated + 'T00:00:00Z') / 1000;
    if (dates?.sunset) headers['Sunset'] = new Date(dates.sunset + 'T00:00:00Z').toUTCString();
    headers['Link'] = `</openapi.json?version=${api.current}>; rel="successor-version"`;
    return headers;
};

const setHeaders = (c: Context, headers: Record<string, string>): void => {
    for (const [name, value] of Object.entries(headers)) c.header(name, value);
};

/** Checks `Api-Version` and keeps the answered version for the door; refuses by throwing the answer of section A. */
export const apiVersionStep = (c: Context): void => {
    const api = VERSIONS.api;
    if (api === null) return;
    const asked = c.req.header('Api-Version');
    const n = asked === undefined ? api.current : whole(asked);
    // A refusal carries the version asked for when it is a number, else the current one.
    setHeaders(c, { 'Api-Version': String(n ?? api.current) });
    const refused = asked === undefined ? null : refusal(asked, n);
    if (refused !== null) throw refused;
    answered.set(c.req.raw, n!);
    setHeaders(c, versionHeaders(n!));
};

/** The version the request asked for, after the step; null: the current one. */
export const requestedVersion = (c: Context): number | null => {
    const n = answered.get(c.req.raw);
    return n === undefined || n === VERSIONS.api?.current ? null : n;
};

/** After the door answered: the headers of R17-99 and R17-100 (`Api-Version`, `Deprecation`, `Sunset`, `Link`). */
export const apiVersionHeaders = (c: Context): void => {
    const n = answered.get(c.req.raw);
    if (n !== undefined && VERSIONS.api !== null) setHeaders(c, versionHeaders(n));
};

/** R17-103: the client contract `/openapi.json?version=<n>` asks for; a retired one is 410, an unknown one 400. */
export const openapiOf = (c: Context, current: string): string => {
    const api = VERSIONS.api;
    const asked = c.req.query('version');
    if (api === null || asked === undefined) return current;
    const n = whole(asked);
    const refused = refusal(asked, n);
    if (refused !== null) throw refused;
    return n === api.current ? current : api.openapi[n!] ?? current;
};
