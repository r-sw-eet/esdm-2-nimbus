import type { FeelNode } from '../../feel/parser.ts';
import type { BoundaryPlan } from '../../model/boundaryPlan.ts';
import { compilePredicate } from './feelTs.ts';
import { q } from './quote.ts';

/** Emission of dynamic consistency boundaries (proposal 0007) for the Nimbus targets. */

export const BOUNDARIES_PATH = 'src/write/boundaries.ts';
export const BOUNDARY_STORE_PATH = 'src/write/boundaryStore.ts';

/** An invariant over `events` (items `{ type, data }`) and the keys of the boundary, as TypeScript. */
export const compileRule = (node: FeelNode, keys: string[]): string =>
    compilePredicate(
        node,
        (name) => name === 'events' ? name : keys.includes(name) ? `keys[${q(name)}]` : undefined,
    );

// An invariant that does not read the boundary keys names that parameter unused.
const holds = (body: string): string => `(events, ${/\bkeys\b/.test(body) ? 'keys' : '_keys'}) => ${body}`;

/** The store-neutral half: which instances a write touches and whether their invariants hold. */
export const boundariesModule = (plans: BoundaryPlan[]): string => {
    const defs = plans.map((plan) => {
        const consults = plan.consults.map((c) =>
            `            { type: ${q(c.event.type)}, name: ${q(c.event.name)}, conjuncts: ${
                JSON.stringify(c.conjuncts)
            } },`
        );
        const invariants = plan.invariants.map((i) =>
            `            { name: ${q(i.name)}, holds: ${holds(compileRule(i.node, plan.keys.map((k) => k.name)))} },`
        );
        return [
            '    {',
            `        name: ${q(plan.name)},`,
            `        keys: ${JSON.stringify(plan.keys.map((k) => k.name))},`,
            `        fixed: ${
                JSON.stringify(Object.fromEntries(
                    plan.keys.filter((k) => k.source === 'static').map((k) => [k.name, k.value]),
                ))
            },`,
            '        consults: [',
            ...consults,
            '        ],',
            '        invariants: [',
            ...invariants,
            '        ],',
            '    },',
        ].join('\n');
    });

    return `import { Event, Exception } from '@nimbus-cqrs/core';
import { concurrentWrite, invariantViolation } from '../shared/errors.ts';
import * as feel from '../shared/feel.ts';

// Dynamic consistency boundaries (proposal 0007): a rule across many aggregates, checked on every
// write that appends an event the boundary consults.

export type Item = { type: string; data: Record<string, unknown> };
type Comparison = { field: string; key: string | null; literal: unknown };
type Keys = Record<string, unknown>;

interface BoundaryDefinition {
    name: string;
    keys: string[];
    /** The keys with a static value, the same in every instance. */
    fixed: Keys;
    consults: { type: string; name: string; conjuncts: Comparison[][] }[];
    invariants: { name: string; holds: (events: Item[], keys: Keys) => boolean }[];
}

/** One event type plus the data values an event of the instance carries. */
export type Clause = { type: string; data: Record<string, unknown> };

export interface Instance {
    boundary: string;
    keys: Keys;
    clauses: Clause[];
}

const BOUNDARIES: BoundaryDefinition[] = [
${defs.join('\n')}
];

const clausesOf = (boundary: BoundaryDefinition, keys: Keys): Clause[] =>
    boundary.consults.flatMap((consult) =>
        consult.conjuncts.map((conjunct) => ({
            type: consult.type,
            data: Object.fromEntries(
                conjunct.map((c) => [c.field, c.key === null ? c.literal : keys[c.key]]),
            ),
        }))
    );

const belongs = (instance: Instance, { type, data }: Item): boolean =>
    instance.clauses.some((clause) =>
        clause.type === type &&
        Object.entries(clause.data).every(([field, value]) => data[field] === value)
    );

/** The instance a command is bound to (0007 section 8), checked whatever its events are. */
export type Bound = { boundary: string; keys: Keys };

/** 0007 §3: every instance an appended event belongs to and the bound one, once per boundary and keys. */
export const plan = (events: Event[], bound?: Bound): Instance[] => {
    const out = new Map<string, Instance>();
    const add = (boundary: BoundaryDefinition, keys: Keys) =>
        out.set(boundary.name + JSON.stringify(boundary.keys.map((k) => keys[k])), {
            boundary: boundary.name,
            keys,
            clauses: clausesOf(boundary, keys),
        });
    if (bound !== undefined) add(BOUNDARIES.find((b) => b.name === bound.boundary)!, bound.keys);
    for (const boundary of BOUNDARIES) {
        for (const event of events) {
            const data = (event.data ?? {}) as Record<string, unknown>;
            for (const consult of boundary.consults.filter((c) => c.type === event.type)) {
                for (const conjunct of consult.conjuncts) {
                    const wanted = (c: Comparison) => c.key === null ? c.literal : boundary.fixed[c.key];
                    if (conjunct.some((c) => wanted(c) !== undefined && data[c.field] !== wanted(c))) {
                        continue;
                    }
                    const keys: Keys = { ...boundary.fixed };
                    for (const c of conjunct) {
                        if (c.key !== null) {
                            keys[c.key] = data[c.field];
                        }
                    }
                    if (!boundary.keys.every((k) => keys[k] !== undefined && keys[k] !== null)) {
                        continue;
                    }
                    add(boundary, keys);
                }
            }
        }
    }

    return [...out.values()];
};

/** The first invariant the instance breaks with the appended events, or null; an allowed one only if it held before. */
export const check = (
    instance: Instance,
    stored: Item[],
    appended: Event[],
    allowed: readonly string[] = [],
): string | null => {
    const boundary = BOUNDARIES.find((b) => b.name === instance.boundary)!;
    const nameOf = (type: string) => boundary.consults.find((c) => c.type === type)?.name ?? type;
    const named = (items: { type: string; data?: unknown }[]): Item[] =>
        items.map((e) => ({ type: e.type, data: (e.data ?? {}) as Record<string, unknown> }))
            .filter((e) => belongs(instance, e))
            .map((e) => ({ type: nameOf(e.type), data: e.data }));
    const before = named(stored);
    const after = [...before, ...named(appended)];
    const broken = boundary.invariants.find(({ name, holds }) =>
        !holds(after, instance.keys) && !(allowed.includes(name) && !holds(before, instance.keys))
    );

    return broken?.name ?? null;
};

/** The refusal of a broken invariant, or of a write that lost every race on the boundary when none is named. */
export const refuse = (command: string, boundary: string, invariant: string | null, attempts = 0): Exception =>
    invariant === null
        ? concurrentWrite(command, boundary, attempts)
        : invariantViolation(command, invariant, boundary);
`;
};

/** Both stores: one read and one precondition for every instance of a write, and how long a lost race is tried. */
const CHECKED = `
/** How often a write that lost a race on a boundary is decided; the losers of a busy one get their turn. */
export const BOUNDARY_ATTEMPTS = 16;
const PAUSE_MS = 25;
const MAX_PAUSE_MS = 1000;

/** A random part of a window that doubles with every attempt, so many writers of one instance spread out. */
const pause = (attempt: number): Promise<void> =>
    new Promise((resolve) =>
        setTimeout(resolve, Math.random() * Math.min(MAX_PAUSE_MS, PAUSE_MS * 2 ** (attempt - 1)))
    );

export interface Rules {
    bound?: Bound;
    /** Per boundary the invariants that do not stop the command while they are broken already. */
    allowed?: Record<string, string[]>;
}

/** Decides, checks every touched boundary and appends in one write (0007 section 4). */
export const mutateChecked = async <T>(
    command: string,
    attempt: () => Promise<Decision<T>>,
    { bound, allowed = {} }: Rules = {},
): Promise<T> => {
    const end = performance.now() + WRITE_DEADLINE_MS;
    for (let round = 1;; round++) {
        const { events, preconditions, result } = await attempt();
        if (events.length === 0) {
            return result;
        }
        const instances = plan(events, bound);
        const checks = instances.length === 0 ? [] : [
            await guard(instances, (stored) => {
                for (const instance of instances) {
                    const broken = check(instance, stored, events, allowed[instance.boundary]);
                    if (broken !== null) throw refuse(command, instance.boundary, broken);
                }
            }),
        ];
        try {
            await writeEvents(events, [...preconditions, ...checks]);

            return result;
        } catch (error) {
            const refusal = lostRace(error) ? (await explainLostRace(preconditions)) ?? error : error;
            if (await isReplayedCreate(refusal, events)) {
                return result;
            }
            if (!lostRace(refusal)) {
                throw refusal;
            }
            if (round >= (instances.length === 0 ? MUTATE_ATTEMPTS : BOUNDARY_ATTEMPTS) || performance.now() > end) {
                throw instances.length === 0
                    ? concurrencyConflict(command, round)
                    : refuse(command, instances[instances.length - 1].boundary, null, round);
            }
            await pause(round);
        }
    }
};
`;

const CHECKED_IMPORTS = `import { concurrencyConflict } from '../shared/errors.ts';
import { type Bound, check, type Instance, type Item, plan, refuse } from './boundaries.ts';
import {
    type Decision,
    explainLostRace,
    isReplayedCreate,
    lostRace,
    MUTATE_ATTEMPTS,
    type Precondition,
    writeEvents,
} from './decide.ts';
`;

/** EventSourcingDB: read position, EventQL read, and one bounded precondition (0007 section 5). */
export const esdbBoundaryStore = (): string =>
    `import { InvalidInputException } from '@nimbus-cqrs/core';
import { head, isEventQlQueryTrue, query } from '../eventstore/store.ts';
${CHECKED_IMPORTS}
/** The time after which a lost race is not tried again; the PostgreSQL store has the same for its append. */
export const WRITE_DEADLINE_MS = 20_000;

/** EventQL knows the escapes of these four characters alone and takes every other one as it is, so this is not JSON. */
const literal = (value: unknown): string => {
    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    if (typeof value === 'string') {
        return '"' + value.replace(/["\\\\\\n\\r]/g, (ch) => JSON.stringify(ch).slice(1, -1)) + '"';
    }
    throw new InvalidInputException('A boundary key is a text, a number or a boolean', { errorCode: 'UNSAFE_KEY' });
};

const selector = (instances: Instance[]): string =>
    [
        ...new Set(
            instances.flatMap((instance) => instance.clauses).map((clause) =>
                '(' + [
                    'e.type == ' + literal(clause.type),
                    ...Object.entries(clause.data).map(([field, value]) =>
                        'e.data.payload.' + field + ' == ' + literal(value)
                    ),
                ].join(' AND ') + ')'
            ),
        ),
    ].join(' OR ');

const read = async (selected: string): Promise<Item[]> => {
    const rows: { id: string; type: string; data: Record<string, unknown> }[] = [];
    for await (const row of query(\`FROM e IN events WHERE \${selected} PROJECT INTO e\`)) {
        rows.push(row as { id: string; type: string; data: Record<string, unknown> });
    }
    rows.sort((a, b) => Number(a.id) - Number(b.id));

    // Nimbus stores the payload next to its metadata: data is { payload, nimbusMeta }.
    return rows.map((row) => ({
        type: row.type,
        data: (row.data?.payload ?? row.data) as Record<string, unknown>,
    }));
};

/** M15 guard: judges the instances as of a read position; the append holds only if no event of them came after it. */
export const guard = async (instances: Instance[], judge: (stored: Item[]) => void): Promise<Precondition> => {
    const selected = selector(instances);
    const position = (await head()) ?? -1;
    judge(await read(selected));

    return isEventQlQueryTrue(
        \`FROM e IN events WHERE e.id AS INT > \${position} AND (\${selected}) PROJECT INTO COUNT() == 0\`,
    );
};
${CHECKED}`;

/** PostgreSQL: read without the append lock, then append in one statement on unchanged instances (0007 section 5). */
export const postgresBoundaryStore = (): string =>
    `import { head, isInstanceUnchangedSince, query, WRITE_DEADLINE_MS } from '../eventstore/store.ts';
${CHECKED_IMPORTS}
/** M15 guard: judges the instances as of a read position; the store checks under its append lock that nothing came after. */
export const guard = async (instances: Instance[], judge: (stored: Item[]) => void): Promise<Precondition> => {
    const clauses = [
        ...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values(),
    ];
    const position = (await head()) ?? 0;
    judge(await query(clauses));

    return isInstanceUnchangedSince(clauses, position);
};
${CHECKED}`;
