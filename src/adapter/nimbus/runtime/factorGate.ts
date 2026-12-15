// The factor check of R16-35 and its refusal; the TOTP and passkey doors of own sign-in answer the same 401.

import { Exception } from '@nimbus-cqrs/core';
import type { Context } from 'hono';
import { factorHeader, factorPasses, type FactorPolicy, type TokenFactor } from './factor.ts';
import { hostFactorRule } from './hostTokens.ts'; // @v06

/** 401 FACTOR_REQUIRED of a door (R16-35, R16-42). */
export const factorRequired = (door: string): Exception =>
    new Exception('UNAUTHORIZED', 'A second factor is required', { errorCode: 'FACTOR_REQUIRED', door }, 401);
// @v06 {

/** The caller fields the check reads; a host caller is checked by its host's rule (R17-145). */
type FactorCaller = { factor?: TokenFactor; host?: { name: string } };
// @v06 }

/** The check of R16-35 for doorChecks.ts: a door with the factor mark needs a token that passes the rule. */
// @v05only {
// export const factorCheck =
//     (rule: () => FactorPolicy | null) =>
//     (c: Context, door: { name: string; factor?: boolean }, caller: { factor?: TokenFactor }): Promise<void> => {
//         if (door.factor !== true || factorPasses(rule(), caller.factor)) return Promise.resolve();
//         c.header('WWW-Authenticate', factorHeader(rule()));
//         return Promise.reject(factorRequired(door.name));
//     };
// @v05only }
// @v06 {
export const factorCheck =
    (rule: () => FactorPolicy | null) =>
    (c: Context, door: { name: string; factor?: boolean }, caller: FactorCaller): Promise<void> => {
        const policy = caller.host === undefined ? rule() : hostFactorRule(caller.host.name);
        if (door.factor !== true || factorPasses(policy, caller.factor)) return Promise.resolve();
        c.header('WWW-Authenticate', factorHeader(policy));
        return Promise.reject(factorRequired(door.name));
    };
// @v06 }
