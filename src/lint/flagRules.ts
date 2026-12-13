// The lint of the 0002 flags amendment (`flags` on the domain, `when` on doors and reactions); E4 sits in the model
// factory, which sees `when` on every kind of document.

import { commonScope, type FeelScope, type FeelType, readFeel, scopeOf } from '../feel/feel.ts';
import { ANNOTATION } from '../model/marks.ts';
import type { EventRef, Findings, Model } from '../model/types.ts';
import { namesOf, objectOf, readsOf } from './accessRules.ts';

type Gate = { at: string; when: string; scope: FeelScope; query?: boolean; command?: boolean };

export const FLAG_NAME = /^[a-z][A-Za-z0-9]*$/;

/** `flags` as FEEL sees it: one boolean per declared flag. */
export const flagsType = (model: Model): FeelType => ({
    is: 'object',
    of: Object.fromEntries(model.flags.names.map((name) => [name, { is: 'boolean' } as FeelType])),
});

export const flagFindings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const fail = (code: string, at: string, message: string) => errors.push(`0002-flags-${code}: ${at}: ${message}`);
    const raw = model.annotations[ANNOTATION.flags];
    if (raw !== undefined && raw.includes('=')) {
        fail(
            'E3',
            `domain "${model.domain}"`,
            `flags holds "${raw}"; it names flags, their values come from the runtime`,
        );
    }
    for (const name of model.flags.names.filter((n) => !n.includes('=') && !FLAG_NAME.test(n))) {
        fail(
            'E6',
            `domain "${model.domain}"`,
            `"${name}" is no FEEL name (a lower-case letter, then letters and digits)`,
        );
    }

    const flags = flagsType(model);
    const events = (refs: EventRef[]): FeelType => {
        const scopes = refs.flatMap((ref) => model.event(ref) ?? []).map((e) => scopeOf(e.data));
        return { is: 'object', of: commonScope(scopes) };
    };
    const gates: Gate[] = [
        ...model.doors().flatMap((door): Gate[] =>
            door.kind === 'command'
                ? door.command.door.when === null ? [] : [{
                    at: `command "${door.command.name}"`,
                    when: door.command.door.when,
                    scope: { flags, data: objectOf(door.command.data) },
                    command: true,
                }]
                : door.query.door.when === null
                ? []
                : [{ at: `query "${door.query.name}"`, when: door.query.door.when, scope: { flags }, query: true }]
        ),
        ...model.policies.flatMap((p): Gate[] =>
            p.when === null
                ? []
                : [{ at: `policy "${p.name}"`, when: p.when, scope: { flags, event: events(p.handles) } }]
        ),
        ...model.eventHandlers.flatMap((h): Gate[] =>
            h.when === null
                ? []
                : [{ at: `event handler "${h.name}"`, when: h.when, scope: { flags, event: events(h.handles) } }]
        ),
        ...model.processManagers.flatMap((pm): Gate[] =>
            pm.when === null
                ? []
                : [{ at: `process manager "${pm.name}"`, when: pm.when, scope: { flags, state: objectOf(pm.state) } }]
        ),
    ];

    const read = new Set<string>();
    for (const gate of gates) {
        const { node, errors: problems } = readFeel(gate.when, gate.scope, 'predicate');
        const names = node === null ? [] : namesOf(node);
        if (gate.query && names.includes('data')) {
            fail('E5', gate.at, `when "${gate.when}" reads data, and a query has no body`);
        } else {
            for (const problem of problems) {
                fail(
                    problem.startsWith('unknown field') ? 'E1' : 'E2',
                    gate.at,
                    `when "${gate.when}": ${problem}${
                        problem.startsWith('unknown field')
                            ? ` (it may read ${Object.keys(gate.scope).join(', ')})`
                            : ''
                    }`,
                );
            }
        }
        if (node !== null) readsOf(node, 'flags').forEach((name) => read.add(name));
        if (gate.command && names.includes('data')) {
            warnings.push(`0002-flags-W2: ${gate.at}: the gate reads data, so the door depends on the request's shape`);
        }
    }
    for (const name of model.flags.names.filter((n) => !read.has(n))) {
        warnings.push(`0002-flags-W1: domain "${model.domain}": no when reads the flag "${name}"`);
    }

    return { errors, warnings };
};
