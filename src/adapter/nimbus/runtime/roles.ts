// Custom roles of 0004 section 6: a tenant's own roles, each a name and the doors it opens, granted to its people.
// One subject per tenant; the read model `role-grants` answers the gate of every door (R15-16 to R15-18).

import type { Caller } from '../shared/caller.ts';
import { forbidden, nameTaken, notFound, roleAboveGrantor, subjectNotPristine } from '../shared/errors.ts';
import { touchDirectory } from '../shared/notifyHooks.ts'; // @v06
import { BodyCheck, decideAndWrite, readRow, type SystemContext, type SystemDoor } from './systemCore.ts';
import { SYSTEM } from './systemModel.ts';

export type Role = { id: string; name: string; doors: string[] };
export type Grant = { role: string; subject: string };
export type RoleState = { roles: Role[]; grants: Grant[] };

export const ROLES: SystemContext<RoleState> = {
    name: 'access',
    collection: 'role_grants',
    events: ['role-defined', 'role-changed', 'role-removed', 'role-granted', 'role-revoked'],
    initial: () => ({ roles: [], grants: [] }),
    evolve: (state, name, data) => {
        const id = String(data['roleId']);
        switch (name) {
            case 'role-defined':
                return {
                    ...state,
                    roles: [...state.roles, { id, name: String(data['name']), doors: data['doors'] as string[] }],
                };
            case 'role-changed':
                return {
                    ...state,
                    roles: state.roles.map((r) => (r.id === id ? { ...r, doors: data['doors'] as string[] } : r)),
                };
            case 'role-removed':
                // Removing a role revokes every grant of it.
                return {
                    roles: state.roles.filter((r) => r.id !== id),
                    grants: state.grants.filter((g) => g.role !== id),
                };
            case 'role-granted': {
                const grant = { role: id, subject: String(data['subject']) };
                const held = state.grants.some((g) => g.role === grant.role && g.subject === grant.subject);
                return held ? state : { ...state, grants: [...state.grants, grant] };
            }
            case 'role-revoked':
                return {
                    ...state,
                    grants: state.grants.filter((g) => !(g.role === id && g.subject === String(data['subject']))),
                };
            default:
                return state;
        }
    },
};

/** The roles of a tenant that one person holds, with their doors: what the gate asks (0004 section 6). */
export const rolesOf = (state: RoleState, subject: string): Role[] => {
    const held = new Set(state.grants.filter((g) => g.subject === subject).map((g) => g.role));
    return state.roles.filter((r) => held.has(r.id));
};

/** R15-16: a grant opens doors only for a caller of the role's tenant; the gate passes that tenant. */
export const roleLookup = async (subject: string, tenant: string): Promise<{ name: string; doors: string[] }[]> => {
    const state = await readRow(ROLES, tenant);
    return state === null ? [] : rolesOf(state, subject).map(({ name, doors }) => ({ name, doors }));
};

/** R15-17: the doors the grantor passes now, by the actors of the token and the roles held in the tenant. */
export const grantorDoors = (caller: Caller, state: RoleState): Set<string> => {
    const out = new Set<string>();
    for (const door of SYSTEM.doors) {
        if (door.actors === null || door.actors.some((a) => caller.actors.includes(a))) out.add(door.path);
    }
    for (const role of rolesOf(state, caller.subject ?? '')) role.doors.forEach((door) => out.add(door));
    return out;
};

// R15-82: a role names each door by its route, `<context>/<command or query>`, so equal names never mix.
const DOOR_PATHS = new Set(SYSTEM.doors.map((d) => d.path));
const GRANTABLE = new Set(SYSTEM.doors.filter((d) => d.grantable).map((d) => d.path));

/** A role may list only grantable doors the grantor can pass; the answer names the others. */
const withinGrantor = (doors: readonly string[], caller: Caller, state: RoleState): void => {
    const own = grantorDoors(caller, state);
    const above = doors.filter((door) => !GRANTABLE.has(door) || !own.has(door));
    if (above.length > 0) throw roleAboveGrantor(above);
};

const tenantOf = (door: string, caller: Caller): string => {
    // A role belongs to the caller's tenant; a caller without one has none to manage (R15-16).
    if (caller.tenant === null) throw forbidden(door, [...SYSTEM.roleAdmins]);
    return caller.tenant;
};

const doorList = (check: BodyCheck): string[] | undefined => {
    const doors = check.texts('doors');
    doors?.forEach((door, i) => {
        if (!DOOR_PATHS.has(door)) check.issues.push({ path: ['data', 'doors', i], rule: 'door' });
    });
    return doors;
};

/** R15-82: the client names a new role's id, by the id rule of every record. */
const ROLE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const roleId = (check: BodyCheck, name: string): string | undefined => {
    const id = check.text(name, true, 128);
    if (id !== undefined && !ROLE_ID.test(id)) check.issues.push({ path: ['data', name], rule: 'pattern' });
    return id;
};

const roleIn = (state: RoleState, id: string): Role => {
    const role = state.roles.find((r) => r.id === id);
    if (role === undefined) throw notFound();
    return role;
};

const door = (name: string, run: SystemDoor['run']): SystemDoor => ({ name, actors: SYSTEM.roleAdmins, run });

export const ROLE_DOORS: readonly SystemDoor[] = [
    door('define-role', (body, caller, correlation) => {
        const check = new BodyCheck(body);
        const id = roleId(check, 'id');
        const name = check.text('name');
        const doors = doorList(check);
        check.done();
        const tenant = tenantOf('define-role', caller);
        return decideAndWrite(ROLES, tenant, 'define-role', caller, correlation, (state) => {
            withinGrantor(doors!, caller, state);
            if (state.roles.some((r) => r.id === id)) throw subjectNotPristine(`role ${id}`);
            if (state.roles.some((r) => r.name === name)) throw nameTaken(name!);
            return {
                events: [{ name: 'role-defined', data: { tenant, roleId: id!, name: name!, doors: doors! } }],
                result: { id },
            };
        });
    }),
    door('change-role', (body, caller, correlation) => {
        const check = new BodyCheck(body);
        const id = check.text('id');
        const doors = doorList(check);
        check.done();
        const tenant = tenantOf('change-role', caller);
        return decideAndWrite(ROLES, tenant, 'change-role', caller, correlation, (state) => {
            roleIn(state, id!);
            withinGrantor(doors!, caller, state);
            return { events: [{ name: 'role-changed', data: { roleId: id!, doors: doors! } }], result: { id } };
        });
    }),
    door('remove-role', (body, caller, correlation) => {
        const check = new BodyCheck(body);
        const id = check.text('id');
        check.done();
        const tenant = tenantOf('remove-role', caller);
        return decideAndWrite(ROLES, tenant, 'remove-role', caller, correlation, (state) => {
            roleIn(state, id!);
            return { events: [{ name: 'role-removed', data: { roleId: id! } }], result: { id } };
        });
    }),
    door('grant-role', (body, caller, correlation) => {
        const check = new BodyCheck(body);
        const id = check.text('roleId');
        const subject = check.text('subject');
        check.done();
        const tenant = tenantOf('grant-role', caller);
        // @v05only {
        // return decideAndWrite(ROLES, tenant, 'grant-role', caller, correlation, (state) => {
        // @v05only }
        const granted = decideAndWrite(ROLES, tenant, 'grant-role', caller, correlation, (state) => { // @v06
            withinGrantor(roleIn(state, id!).doors, caller, state);
            return {
                events: [{ name: 'role-granted', data: { tenant, roleId: id!, subject: subject! } }],
                result: { id },
            };
        });
        // @v06 {
        // R17-26: a stored grant notes its subject in the notification directory.
        return granted.then((answer) => {
            touchDirectory(subject!, tenant, []);
            return answer;
        });
        // @v06 }
    }),
    door('revoke-role', (body, caller, correlation) => {
        const check = new BodyCheck(body);
        const id = check.text('roleId');
        const subject = check.text('subject');
        check.done();
        const tenant = tenantOf('revoke-role', caller);
        return decideAndWrite(ROLES, tenant, 'revoke-role', caller, correlation, (state) => {
            roleIn(state, id!);
            return {
                events: [{ name: 'role-revoked', data: { tenant, roleId: id!, subject: subject! } }],
                result: { id },
            };
        });
    }),
];
