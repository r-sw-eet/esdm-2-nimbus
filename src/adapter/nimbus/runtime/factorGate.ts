// The factor check of R16-35 and its refusal; the TOTP and passkey doors of own sign-in answer the same 401.

import { Exception } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import { factorHeader, factorPasses, type FactorPolicy, type TokenFactor } from './factor.ts';

/** 401 FACTOR_REQUIRED of a door (R16-35, R16-42). */
export const factorRequired = (door: string): Exception =>
    new Exception('UNAUTHORIZED', 'A second factor is required', { errorCode: 'FACTOR_REQUIRED', door }, 401);

/** The check of R16-35 for doorChecks.ts: a door with the factor mark needs a token that passes the rule. */
export const factorCheck =
    (rule: () => FactorPolicy | null) =>
    (c: Context, door: { name: string; factor?: boolean }, caller: { factor?: TokenFactor }): Promise<void> => {
        if (door.factor !== true || factorPasses(rule(), caller.factor)) return Promise.resolve();
        c.header('WWW-Authenticate', factorHeader(rule()));
        return Promise.reject(factorRequired(door.name));
    };
