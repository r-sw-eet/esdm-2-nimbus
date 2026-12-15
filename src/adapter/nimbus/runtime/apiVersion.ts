// R17-99, R17-100: the API version of a request (0018 section 7). The no-op of an app without an `api` document; lane
// VER fills it. The app runs `apiVersionStep` as a middleware before every door (not /health*, /_dev/*,
// /.well-known/*, /openapi.json); `requestedVersion` tells a door's request and row mapping which version answers.

import type { Context } from 'hono';

/** Checks `Api-Version` and keeps the answered version for the door; refuses by throwing the answer of section A. */
export const apiVersionStep = (_c: Context): void => {};

/** The version the request asked for, after the step; null: the current one. */
export const requestedVersion = (_c: Context): number | null => null;

/** After the door answered: the headers of R17-99 and R17-100 (`Api-Version`, `Deprecation`, `Sunset`, `Link`). */
export const apiVersionHeaders = (_c: Context): void => {};
