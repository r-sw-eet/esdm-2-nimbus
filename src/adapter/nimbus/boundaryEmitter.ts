import type { FeelNode } from '../../feel/parser.ts';
import type { BoundaryPlan } from '../../model/boundaryPlan.ts';
import { literal } from './types.ts';
import { q } from './quote.ts';

/** Emission of dynamic consistency boundaries (proposal 0007) for the Nimbus targets. */

export const BOUNDARIES_PATH = 'src/write/boundaries.ts';
export const BOUNDARY_STORE_PATH = 'src/write/boundaryStore.ts';

const OPS: Record<string, string> = { '=': '===', '!=': '!==' };

/** An invariant rule as TypeScript over `events` (items `{ type, data }`) and `keys`. */
export const compileRule = (
    node: FeelNode,
    keys: string[],
    item: string | null = null,
    locals: string[] = [],
): string => {
    const c = (n: FeelNode) => compileRule(n, keys, item, locals);
    switch (node.t) {
        case 'or':
            return `(${c(node.l)} || ${c(node.r)})`;
        case 'and':
            return `(${c(node.l)} && ${c(node.r)})`;
        case 'not':
            return `!(${c(node.e)})`;
        case 'neg':
            return `-(${c(node.e)})`;
        case 'bin':
            return `(${c(node.l)} ${OPS[node.op] ?? node.op} ${c(node.r)})`;
        case 'id':
            if (locals.includes(node.name)) return node.name;
            if (item !== null && (node.name === 'type' || node.name === 'data')) return `${item}.${node.name}`;
            if (node.name === 'events') return 'events';
            if (keys.includes(node.name)) return `keys[${q(node.name)}]`;
            return 'undefined';
        case 'path':
            return `(${c(node.target)} as Record<string, unknown> ?? {})[${q(node.property)}]`;
        case 'filter': {
            const name = `i${locals.length}`;
            return `(${c(node.list)} as Item[]).filter((${name}) => ${
                compileRule(node.cond, keys, name, [...locals, name])
            })`;
        }
        case 'quant':
            return `(${c(node.collection)} as unknown[]).${node.every ? 'every' : 'some'}((${node.variable}) => ${
                compileRule(node.predicate, keys, item, [...locals, node.variable])
            })`;
        case 'in':
            return `[${node.list.map(c).join(', ')}].includes(${c(node.e)})`;
        case 'cond':
            return `(${c(node.c)} ? ${c(node.a)} : ${c(node.b)})`;
        case 'str':
            return q(node.v);
        case 'num':
            return literal(node.v);
        case 'bool':
            return node.v ? 'true' : 'false';
        case 'null':
            return 'null';
        case 'call':
            if (node.fn === 'count') return `(${c(node.args[0])} as unknown[] ?? []).length`;
            if (node.fn === 'sum') {
                return `(${c(node.args[0])} as unknown[] ?? []).reduce((t: number, v) => t + Number(v), 0)`;
            }
            if (node.fn === 'list contains') {
                return `(${c(node.args[0])} as unknown[] ?? []).includes(${c(node.args[1])})`;
            }
            throw new Error(`0007: function "${node.fn}" is not supported in an invariant`);
    }
};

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
            `            { name: ${q(i.name)}, holds: ${holds(compileRule(i.node, plan.keys))} },`
        );
        return [
            '    {',
            `        name: ${q(plan.name)},`,
            `        keys: ${JSON.stringify(plan.keys)},`,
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

// Dynamic consistency boundaries (proposal 0007): a rule across many aggregates, checked on every
// write that appends an event the boundary consults.

export type Item = { type: string; data: Record<string, unknown> };
type Comparison = { field: string; key: string | null; literal: unknown };
type Keys = Record<string, unknown>;

interface BoundaryDefinition {
    name: string;
    keys: string[];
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

const belongs = (instance: Instance, type: string, data: Record<string, unknown>): boolean =>
    instance.clauses.some((clause) =>
        clause.type === type &&
        Object.entries(clause.data).every(([field, value]) => data[field] === value)
    );

/** 0007 §3: every instance an appended event belongs to, once per boundary and keys. */
export const plan = (events: Event[]): Instance[] => {
    const out = new Map<string, Instance>();
    for (const boundary of BOUNDARIES) {
        for (const event of events) {
            const data = (event.data ?? {}) as Record<string, unknown>;
            for (const consult of boundary.consults.filter((c) => c.type === event.type)) {
                for (const conjunct of consult.conjuncts) {
                    if (conjunct.some((c) => c.key === null && data[c.field] !== c.literal)) {
                        continue;
                    }
                    const keys: Keys = {};
                    for (const c of conjunct) {
                        if (c.key !== null) {
                            keys[c.key] = data[c.field];
                        }
                    }
                    if (!boundary.keys.every((k) => keys[k] !== undefined && keys[k] !== null)) {
                        continue;
                    }
                    const id = boundary.name + JSON.stringify(boundary.keys.map((k) => keys[k]));
                    out.set(id, { boundary: boundary.name, keys, clauses: clausesOf(boundary, keys) });
                }
            }
        }
    }

    return [...out.values()];
};

/** The first invariant the instance breaks with the appended events, or null. */
export const check = (instance: Instance, stored: Item[], appended: Event[]): string | null => {
    const boundary = BOUNDARIES.find((b) => b.name === instance.boundary)!;
    const nameOf = (type: string) => boundary.consults.find((c) => c.type === type)?.name ?? type;
    const events: Item[] = [
        ...stored,
        ...appended
            .filter((e) => belongs(instance, e.type, (e.data ?? {}) as Record<string, unknown>))
            .map((e) => ({ type: e.type, data: (e.data ?? {}) as Record<string, unknown> })),
    ].map((e) => ({ type: nameOf(e.type), data: e.data }));
    for (const invariant of boundary.invariants) {
        if (!invariant.holds(events, instance.keys)) {
            return invariant.name;
        }
    }

    return null;
};

/** 0007 §6: the refusal never carries a key's value, which may be personal data. */
export const refuse = (command: string, boundary: string, invariant: string | null): Exception =>
    invariant === null
        ? new Exception(
            'CONFLICT',
            \`\${command} lost 3 concurrent writes on \${boundary}\`,
            { errorCode: 'CONCURRENT_WRITE', command, boundary },
            409,
        )
        : new Exception(
            'CONFLICT',
            \`\${command} breaks \${invariant} of \${boundary}\`,
            { errorCode: 'INVARIANT_VIOLATION', command, boundary, invariant },
            409,
        );
`;
};

/** EventSourcingDB: read position, EventQL read, and one bounded precondition per instance (0007 §5). */
export const esdbBoundaryStore = (): string =>
    `import { Event, InvalidInputException } from '@nimbus-cqrs/core';
import { head, isEventQlQueryTrue, query } from '../eventstore/store.ts';
import {
    ATTEMPTS,
    backoff,
    concurrencyConflict,
    explainLostRace,
    isReplayedCreate,
    lostRace,
    type Precondition,
    writeEvents,
} from './decide.ts';
import { check, Instance, Item, plan, refuse } from './boundaries.ts';

export interface Attempt<T> {
    events: Event[];
    preconditions: Precondition[];
    result: T;
}

// A value that cannot be quoted safely is refused, never spliced into a query.
const literal = (value: unknown): string => {
    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    if (typeof value === 'string' && ![...value].some((ch) => ch < ' ' || ch === '"' || ch === '\\\\')) {
        return JSON.stringify(value);
    }
    throw new InvalidInputException('A boundary key cannot be checked safely', {
        errorCode: 'UNSAFE_KEY',
    });
};

const selector = (instance: Instance): string =>
    instance.clauses.map((clause) =>
        '(' + [
            'e.type == ' + literal(clause.type),
            ...Object.entries(clause.data).map(([field, value]) =>
                'e.data.payload.' + field + ' == ' + literal(value)
            ),
        ].join(' AND ') + ')'
    ).join(' OR ');

/** The id of the newest event in the store, -1 for an empty one. */
const readPosition = async (): Promise<number> => (await head()) ?? -1;

const readInstance = async (instance: Instance): Promise<Item[]> => {
    const rows: { id: string; type: string; data: Record<string, unknown> }[] = [];
    const eventQl = \`FROM e IN events WHERE \${selector(instance)} PROJECT INTO e\`;
    for await (const row of query(eventQl)) {
        rows.push(row as { id: string; type: string; data: Record<string, unknown> });
    }
    rows.sort((a, b) => Number(a.id) - Number(b.id));

    // Nimbus stores the payload next to its metadata: data is { payload, nimbusMeta }.
    return rows.map((row) => ({
        type: row.type,
        data: (row.data?.payload ?? row.data) as Record<string, unknown>,
    }));
};

/** M15 guard: judges the instance as of a read position; the append holds only if no instance event came after it. */
export const guard = async (instance: Instance, judge: (stored: Item[]) => void): Promise<Precondition> => {
    const position = await readPosition();
    judge(await readInstance(instance));

    return isEventQlQueryTrue(
        \`FROM e IN events WHERE e.id AS INT > \${position} AND (\${selector(instance)}) PROJECT INTO COUNT() == 0\`,
    );
};

/** Decides, checks every touched boundary and appends in one write; at most 3 attempts (0007 §4). */
export const mutateChecked = async <T>(
    command: string,
    attempt: () => Promise<Attempt<T>>,
): Promise<T> => {
    let lastBoundary = '';
    for (let round = 0; round < ATTEMPTS; round++) {
        const { events, preconditions, result } = await attempt();
        if (events.length === 0) {
            return result;
        }
        const checks: Precondition[] = [];
        for (const instance of plan(events)) {
            checks.push(await guard(instance, (stored) => {
                const broken = check(instance, stored, events);
                if (broken !== null) throw refuse(command, instance.boundary, broken);
            }));
            lastBoundary = instance.boundary;
        }
        try {
            await writeEvents(events, [...preconditions, ...checks]);

            return result;
        } catch (error) {
            // A moved subject or a concurrent boundary write: re-decide on fresh reads.
            if (!lostRace(error)) {
                throw error;
            }
            const final = await explainLostRace(preconditions);
            if (final !== null) {
                if (await isReplayedCreate(final, events)) {
                    return result;
                }
                throw final;
            }
            if (round < ATTEMPTS - 1) {
                await backoff(round + 1);
            }
        }
    }

    throw lastBoundary === '' ? concurrencyConflict(command, ATTEMPTS) : refuse(command, lastBoundary, null);
};
`;

/** PostgreSQL: read without the append lock, then append in one statement on an unchanged instance (0007 §5). */
export const postgresBoundaryStore = (): string =>
    `import {
    head,
    isInstanceUnchangedSince,
    type Precondition,
    query,
} from '../eventstore/store.ts';
import { Event } from '@nimbus-cqrs/core';
import { check, Instance, Item, plan, refuse } from './boundaries.ts';
import { ATTEMPTS, backoff, concurrencyConflict, isReplayedCreate, lostRace, writeEvents } from './decide.ts';

export interface Attempt<T> {
    events: Event[];
    preconditions: Precondition[];
    result: T;
}

/** M15 guard: judges the instance as of a read position; the store checks under its append lock that nothing came after. */
export const guard = async (instance: Instance, judge: (stored: Item[]) => void): Promise<Precondition> => {
    const position = (await head()) ?? 0;
    judge(await query(instance.clauses));

    return isInstanceUnchangedSince(instance.clauses, position);
};

/** Decides and checks without the append lock; the append holds only if no instance event came in meanwhile. */
export const mutateChecked = async <T>(
    command: string,
    attempt: () => Promise<Attempt<T>>,
): Promise<T> => {
    let lastBoundary = '';
    for (let round = 1; round <= ATTEMPTS; round++) {
        const { events, preconditions, result } = await attempt();
        if (events.length === 0) {
            return result;
        }
        const checks: Precondition[] = [];
        for (const instance of plan(events)) {
            checks.push(await guard(instance, (stored) => {
                const broken = check(instance, stored, events);
                if (broken !== null) throw refuse(command, instance.boundary, broken);
            }));
            lastBoundary = instance.boundary;
        }
        try {
            await writeEvents(events, [...preconditions, ...checks]);

            return result;
        } catch (error) {
            if (await isReplayedCreate(error, events)) {
                return result;
            }
            if (!lostRace(error)) {
                throw error;
            }
            if (round < ATTEMPTS) {
                await backoff(round);
            }
        }
    }

    throw lastBoundary === '' ? concurrencyConflict(command, ATTEMPTS) : refuse(command, lastBoundary, null);
};
`;
