// The lock doors of own sign-in (R16-45): a role admin locks and unlocks the accounts of the own tenant. Each door
// writes its event on the tenant's stream of the `access` context, then changes the sign-in account.

import type { Caller } from '../shared/caller.ts';
import { accessDenied } from '../shared/errors.ts';
import * as store from '../shared/signInStore.ts';
import { ROLES } from './roles.ts';
import { BodyCheck, decideAndWrite, type SystemDoor } from './systemCore.ts';
import { SYSTEM } from './systemModel.ts';

/** The longest `reason` of a lock or an unlock. */
export const LOCK_REASON_MAX = 500;

const bodyOf = (raw: unknown): { account: string; reason: string } => {
    const check = new BodyCheck(raw);
    const account = check.text('account');
    const given = check.body['reason'];
    const reason = given === '' ? undefined : check.text('reason', true, LOCK_REASON_MAX);
    if (given === '') check.issues.push({ path: ['data', 'reason'], rule: 'minLength', limit: 1 });
    check.done();
    return { account: account!, reason: reason! };
};

/** The account must be one of the caller's tenant; an unknown and a foreign account answer the same 403. */
const ownTenant = async (door: string, caller: Caller, account: string): Promise<string> => {
    await store.prepareSignInStore();
    const found = await store.accountById(account);
    if (caller.tenant === null || found === null || found.tenant !== caller.tenant) throw accessDenied(door);
    return caller.tenant;
};

const lockDoor = (name: 'lock-account' | 'unlock-account'): SystemDoor => ({
    name,
    actors: SYSTEM.roleAdmins,
    run: async (body, caller, correlation) => {
        const { account, reason } = bodyOf(body);
        const tenant = await ownTenant(name, caller, account);
        const event = name === 'lock-account' ? 'account-locked' : 'account-unlocked';
        await decideAndWrite(ROLES, tenant, name, caller, correlation, () => ({
            events: [{ name: event, data: { account, reason } }],
            result: null,
        }));
        if (name === 'lock-account') await store.lockAccount(account);
        else await store.unlockAccount(account);
        return { account };
    },
});

export const LOCK_DOORS: readonly SystemDoor[] = [lockDoor('lock-account'), lockDoor('unlock-account')];
