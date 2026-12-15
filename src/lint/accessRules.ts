// The lint of 0004 (actors, access and row rules, custom roles, acting as, own sign-in) and of `auth.yaml`
// (0004 E5, 0011 E1, E2) over a resolved model.

import { type FeelNode, type FeelScope, type FeelType, readFeel, scopeOf } from '../feel/feel.ts';
import { CALLER, knowsCallers } from '../model/callers.ts';
import { readAuth } from '../model/auth.ts';
import { ANNOTATION, flag, SIGN_IN_MARKS } from '../model/marks.ts';
import { planQuery } from '../model/queryPlan.ts';
import type { Command, Field, Findings, Model } from '../model/types.ts';
import { planWiring } from '../model/wiring.ts';

export { CALLER } from '../model/callers.ts';

export const objectOf = (fields: Iterable<Field>): FeelType => ({ is: 'object', of: scopeOf(fields) });

/** The properties an expression reads under one root name, such as the fields of `row`. */
export const readsOf = (node: FeelNode, root: string): string[] => {
    const out = new Set<string>();
    const walk = (n: unknown): void => {
        if (n === null || typeof n !== 'object') return;
        if (Array.isArray(n)) return n.forEach(walk);
        const part = n as Record<string, unknown>;
        const target = part['target'] as Record<string, unknown> | undefined;
        if (part['t'] === 'path' && target?.['t'] === 'id' && target['name'] === root) {
            out.add(String(part['property']));
        }
        Object.values(part).forEach(walk);
    };
    walk(node);
    return [...out];
};

/** Every top-level name an expression reads. */
export const namesOf = (node: FeelNode): string[] => {
    const out = new Set<string>();
    const walk = (n: unknown, bound: string[]): void => {
        if (n === null || typeof n !== 'object') return;
        if (Array.isArray(n)) return n.forEach((x) => walk(x, bound));
        const part = n as Record<string, unknown>;
        if (part['t'] === 'id' && !bound.includes(String(part['name']))) out.add(String(part['name']));
        if (part['t'] === 'filter') {
            walk(part['list'], bound);
            walk(part['cond'], [...bound, 'item', ...((part['names'] as string[] | undefined) ?? [])]);
            return;
        }
        if (part['t'] === 'quant') {
            walk(part['collection'], bound);
            walk(part['predicate'], [...bound, String(part['variable'])]);
            return;
        }
        Object.values(part).forEach((x) => walk(x, bound));
    };
    walk(node, []);
    return [...out];
};

export const accessFindings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const fail = (code: string, at: string, message: string) => errors.push(`0004-${code}: ${at}: ${message}`);
    const actorNames = model.actors.map((a) => a.name);
    const routes = planWiring(model).plan?.routes ?? [];
    const auth = model.auth.raw === null ? null : readAuth(model.auth.raw);
    if (auth !== null) {
        errors.push(...auth.errors);
        warnings.push(...auth.warnings);
    }

    for (const name of new Set(actorNames.filter((n, i) => actorNames.indexOf(n) !== i))) {
        fail('E4', `actor "${name}"`, 'two actors of the domain have this name');
    }
    for (
        const [what, list] of [['role-admins', model.access.roleAdmins], ['acting-as', model.access.actingAs]] as const
    ) {
        for (const name of list.filter((n) => !actorNames.includes(n))) {
            fail('E8', `domain "${model.domain}"`, `${what} names "${name}", which is no actor of the domain`);
        }
    }

    let gated = false;
    const open: string[] = [];
    for (const door of model.doors()) {
        const annotations = door.kind === 'command' ? door.command.annotations : door.query.annotations;
        const name = door.kind === 'command' ? door.command.name : door.query.name;
        const at = `${door.kind} "${name}"`;
        const { actors, access, rows } = door.kind === 'command' ? door.command.door : door.query.door;
        if (actors === null) {
            open.push(`0004-W1: ${at}: it has no actors annotation, so it is public by intent`);
        } else {
            gated = true;
            const raw = annotations[ANNOTATION.actors].trim();
            if (raw === '' || raw === '*' || actors.length === 0 || actors.includes('*')) {
                fail('E2', at, `the actors annotation is "${raw}"; name the actors`);
            }
            for (const actor of actors.filter((a) => a !== '*' && !actorNames.includes(a))) {
                fail('E1', at, `"${actor}" is no actor of the domain`);
            }
            const called = door.kind === 'command' &&
                routes.some((r) => r.command === door.command && r.actor !== null && actors.includes(r.actor));
            // R17-1: a scheduled actor calls its `runs` command and its `runs-over` query itself (0013).
            const scheduledFor = (actor: string): boolean => {
                const marks = model.actor(actor)?.annotations ?? {};
                return marks[ANNOTATION.schedule] !== undefined &&
                    (marks[door.kind === 'command' ? ANNOTATION.runs : ANNOTATION.runsOver] ?? '').trim() === name;
            };
            for (
                const actor of actors.filter((a) => model.actor(a)?.type === 'system' && !called && !scheduledFor(a))
            ) {
                fail('E1', at, `"${actor}" is a system actor and no inbound route calls this door as it`);
            }
        }

        const actingAs = annotations[ANNOTATION.actingAs];
        if (actingAs !== undefined && actingAs !== 'refuse') {
            fail('E9', at, `acting-as on a door takes only "refuse", not "${actingAs}"`);
        } else if (actingAs === 'refuse' && model.access.actingAs.length === 0) {
            fail('E9', at, 'acting-as: refuse, while the domain names no acting-as actors');
        }
        for (const key of [ANNOTATION.grantable, ANNOTATION.needsConfirmed]) {
            if (annotations[key] !== undefined && flag(annotations[key]) === null) {
                errors.push(`core: ${at}: ${key} is "${annotations[key]}", not "true" or "false"`);
            }
        }

        if (door.kind === 'command' && access !== null) {
            const aggregate = door.aggregate;
            rule(at, 'access', access, {
                caller: CALLER,
                data: objectOf(door.command.data),
                state: objectOf(aggregate.state),
            }, fail);
        }
        if (door.kind === 'query') {
            const readModel = model.boundedContexts.find((c) => c.name === door.query.boundedContext)
                ?.readModel(door.query.readModel) ?? null;
            if (rows !== null && readModel !== null) {
                const node = rule(at, 'rows', rows, { row: objectOf(readModel.columns), caller: CALLER }, fail);
                const unfit = node === null ? null : unfitForStore(node);
                if (unfit !== null) fail('E7', at, `rows "${rows}": ${unfit} cannot run as a store filter`);
                const read = node === null ? [] : readsOf(node, 'row');
                const plan = planQuery(door.query, readModel, readModel.key).plan;
                for (const constraint of plan?.constraints ?? []) {
                    const shared = constraint.fields.filter((f) => read.includes(f));
                    if (constraint.params.length > 0 && shared.length > 0) {
                        fail(
                            'E6',
                            at,
                            `the parameter ${constraint.params.join(', ')} filters "${shared.join(', ')}", ` +
                                'which the row rule reads; the owner never comes from the client',
                        );
                    }
                }
            }
            if (actors !== null && rows === null && auth?.config != null) {
                warnings.push(`0004-W2: ${at}: a gated query without a row rule answers the rows of every tenant`);
            }
        }
        if (door.kind === 'command') signInFindings(model, door.command, at, fail);
    }
    // Only a model that uses 0004 has doors that may be public by mistake; an older model lints as before, also strict.
    if (gated || actorNames.length > 0) warnings.push(...open);

    const registers = model.aggregates().flatMap((a) => a.commands.filter((c) => c.signIn !== null));
    if (registers.length > 1) {
        fail(
            'E10',
            `domain "${model.domain}"`,
            `${registers.map((c) => `"${c.name}"`).join(', ')} are register commands; one`,
        );
    }
    // Read from the raw file, so a broken auth.yaml (E5) does not also raise this.
    const issues = (model.auth.raw?.['auth'] as Record<string, unknown> | undefined)?.['issue'] != null;
    if (registers.length > 0 && model.auth.raw !== null && !issues) {
        fail(
            'E12',
            `domain "${model.domain}"`,
            `${registers[0].name} is a register command, and auth.yaml does not issue the tokens (issue)`,
        );
    }
    if (issues && registers.length === 0) {
        warnings.push(
            `0004-W3: domain "${model.domain}": auth.yaml issues the tokens (issue), and no command is marked ` +
                'sign-in: register, so no account can be made',
        );
    }
    if ((gated || registers.length > 0) && model.auth.raw === null) {
        errors.push(`0004-E5: domain "${model.domain}": doors are gated and there is no auth.yaml beside the model`);
    }

    // The app's own contexts write under /access and /acting with event types <domain>.access.* and <domain>.acting.*.
    const own = [
        ...(model.access.roleAdmins.length > 0 ? ['access'] : []),
        ...(model.access.actingAs.length > 0 ? ['acting'] : []),
    ];
    for (const aggregate of model.aggregates().filter((a) => own.includes(a.name))) {
        fail(
            'E13',
            `aggregate "${aggregate.name}"`,
            `the name is taken by the app's own context ${aggregate.name} (custom roles, acting as); rename it`,
        );
    }

    // Guards and invariants read the state fields and `caller` side by side (0004 section 4).
    if (knowsCallers(model)) {
        for (const aggregate of model.aggregates().filter((a) => a.state.fields.some((f) => f.name === 'caller'))) {
            fail(
                'E14',
                `aggregate "${aggregate.name}"`,
                'a state field is named "caller", a name FEEL reserves; rename it',
            );
        }
    }

    for (const route of routes) {
        const at = `inbound/${route.system}.yaml ${route.name}`;
        const gate = route.command.door.actors;
        if (route.actor !== null && model.actor(route.actor) === null) {
            fail('E3', at, `the actor "${route.actor}" does not exist`);
        } else if (route.actor !== null && gate !== null && !gate.includes(route.actor)) {
            fail('E3', at, `"${route.command.name}" does not list the actor "${route.actor}"`);
        } else if (route.actor === null && gate !== null) {
            fail('E3', at, `"${route.command.name}" is gated, and the route names no actor`);
        }
    }

    return { errors, warnings };
};

const readsRow = (node: unknown): boolean =>
    node !== null && typeof node === 'object' &&
    (Array.isArray(node)
        ? node.some(readsRow)
        : (node as FeelNode).t === 'id' && (node as { name?: string }).name === 'row' ||
            Object.values(node).some(readsRow));

const rowField = (node: FeelNode): boolean => node.t === 'path' && node.target.t === 'id' && node.target.name === 'row';

const COMPARED = ['=', '!=', '<', '<=', '>', '>='];

/**
 * E7: the first part of a row rule the query layer cannot turn into a store filter, or null. A part that reads no
 * `row` is a condition over every row; one that reads it must name one column against values of the caller.
 */
export const unfitForStore = (node: FeelNode): string | null => {
    if (!readsRow(node)) return null;
    switch (node.t) {
        case 'and':
        case 'or':
            return unfitForStore(node.l) ?? unfitForStore(node.r);
        case 'not':
            return unfitForStore(node.e);
        case 'bin':
            if (!COMPARED.includes(node.op)) return `the operator "${node.op}" over row`;
            return rowField(node.l) && !readsRow(node.r) || rowField(node.r) && !readsRow(node.l)
                ? null
                : 'a comparison that is not one row field against values without row';
        case 'in':
            if (rowField(node.e) && !node.list.some(readsRow)) return null;
            return node.list.length === 1 && rowField(node.list[0]) && !readsRow(node.e)
                ? null
                : 'an "in" that is not one row field against values without row';
        case 'call': {
            const [list, item] = node.args;
            if (node.fn !== 'list contains' || node.args.length !== 2) return `the call "${node.fn}" over row`;
            return rowField(list) && !readsRow(item) || rowField(item) && !readsRow(list)
                ? null
                : 'a "list contains" that is not one row field against values without row';
        }
        default:
            return `a "${node.t}" expression over row`;
    }
};

/** E7: one boolean 0002 expression over the names the place allows. */
const rule = (
    at: string,
    what: string,
    text: string,
    scope: FeelScope,
    fail: (code: string, at: string, message: string) => void,
): FeelNode | null => {
    const { node, errors } = readFeel(text, scope, 'predicate');
    for (const error of errors) {
        fail(
            'E7',
            at,
            `${what} "${text}": ${error}${
                error.startsWith('unknown field') ? ` (it may read ${Object.keys(scope).join(', ')})` : ''
            }`,
        );
    }
    return node;
};

/** E10, E11 and the sign-in-actors of one command. */
const signInFindings = (
    model: Model,
    command: Command,
    at: string,
    fail: (code: string, at: string, message: string) => void,
): void => {
    const value = command.annotations[ANNOTATION.signIn];
    if (value !== undefined && value !== 'register') fail('E10', at, `sign-in is "${value}", only "register" is known`);
    const marked = command.data.fields.filter((f) => Object.hasOwn(f.schema, 'x-sign-in'));
    for (const field of marked.filter((f) => f.signIn === null)) {
        fail(
            'E10',
            at,
            `"${field.name}": x-sign-in "${field.schema['x-sign-in']}" is none of ${SIGN_IN_MARKS.join(', ')}`,
        );
    }
    if (command.signIn === null) {
        if (marked.length > 0) fail('E10', at, 'x-sign-in marks a field of a command that is not the register command');
        if (command.annotations[ANNOTATION.signInActors] !== undefined) {
            fail('E10', at, 'sign-in-actors sits on a command that is not the register command');
        }
        return;
    }
    for (const mark of ['name', 'password'] as const) {
        const count = command.data.fields.filter((f) => f.signIn === mark).length;
        if (count !== 1) fail('E10', at, `the register command has ${count} fields marked x-sign-in: ${mark}; one`);
    }
    for (const field of command.data.fields) {
        if (field.signIn === 'password' && !(field.dataClass === 'secret' && field.secretKind === 'hash')) {
            fail('E11', at, `"${field.name}" is the password and is not secret with x-secret: hash`);
        }
        if (field.signIn === 'name' && field.dataClass !== 'personal') {
            fail('E11', at, `"${field.name}" is the sign-in name and is not personal`);
        }
    }
    for (const actor of command.signIn.actors.filter((a) => model.actor(a) === null)) {
        fail('E1', at, `sign-in-actors names "${actor}", which is no actor of the domain`);
    }
};
