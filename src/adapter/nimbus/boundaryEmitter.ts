import type { FeelNode } from '../../feel/parser.ts';
import type { BoundaryPlan } from '../../model/boundaryPlan.ts';
import { compilePredicate } from './feelTs.ts';
import { q } from './quote.ts';
import { v05On, v06On } from './parts.ts';
import { lookupKind } from './storeEmitter.ts';

/** Emission of dynamic consistency boundaries (proposal 0007) for the Nimbus targets. */

export const BOUNDARIES_PATH = 'src/write/boundaries.ts';
export const BOUNDARY_STORE_PATH = 'src/write/boundaryStore.ts';

/** An invariant over `events` (items `{ type, data }`) and the keys of the boundary, as TypeScript. */
export const compileRule = (node: FeelNode, keys: string[]): string =>
    compilePredicate(
        node,
        (name) => name === 'events' ? name : keys.includes(name) ? `keys[${q(name)}]` : undefined,
    );

/** Whether a boundary compares a personal field: its values are then found by keyed hash (R15-59). */
export const comparesPersonal = (plans: BoundaryPlan[]): boolean =>
    plans.some((plan) =>
        plan.consults.some((c) => c.conjuncts.flat().some((x) => c.event.data.field(x.field)?.dataClass === 'personal'))
    );

// An invariant that does not read the boundary keys names that parameter unused.
const holds = (body: string): string => `(events, ${/\bkeys\b/.test(body) ? 'keys' : '_keys'}) => ${body}`;

/** The store-neutral half: which instances a write touches and whether their invariants hold. */
export const boundariesModule = (plans: BoundaryPlan[]): string => {
    const personal = comparesPersonal(plans);
    const defs = plans.map((plan) => {
        const consults = plan.consults.map((c) => {
            const conjuncts = c.conjuncts.map((conjunct) =>
                conjunct.map((x) => {
                    const field = c.event.data.field(x.field);
                    return field?.dataClass === 'personal' ? { ...x, personal: lookupKind(field) } : x;
                })
            );
            return `            { type: ${q(c.event.type)}, name: ${q(c.event.name)}, conjuncts: ${
                JSON.stringify(conjuncts)
            } },`;
        });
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

    const head = `import { Event, Exception } from '@nimbus-cqrs/core';
${personal ? "import { type LookupKind, lookupValue } from '../eventstore/personalStore.ts';\n" : ''}\
import { concurrentWrite, invariantViolation } from '../shared/errors.ts';
import * as feel from '../shared/feel.ts';

// Dynamic consistency boundaries (proposal 0007): a rule across many aggregates, checked on every
// write that appends an event the boundary consults.

export type Item = { type: string; data: Record<string, unknown> };
${
        personal
            ? `/** A personal field is compared by its normalised value, the one its keyed hash covers (R15-59). */
type Comparison = { field: string; key: string | null; literal: unknown; personal?: LookupKind };`
            : 'type Comparison = { field: string; key: string | null; literal: unknown };'
    }
type Keys = Record<string, unknown>;
`;
    return `${head}
interface BoundaryDefinition {
    name: string;
    keys: string[];
    /** The keys with a static value, the same in every instance. */
    fixed: Keys;
    consults: { type: string; name: string; conjuncts: Comparison[][] }[];
    invariants: { name: string; holds: (events: Item[], keys: Keys) => boolean }[];
}

${
        personal
            ? `/** One event type plus the data values an event of the instance carries; a personal one with its kind. */
export type Clause = {
    type: string;
    data: Record<string, unknown>;
    personal?: Record<string, { value: unknown; kind: LookupKind }>;
};`
            : `/** One event type plus the data values an event of the instance carries. */
export type Clause = { type: string; data: Record<string, unknown> };`
    }

export interface Instance {
    boundary: string;
    keys: Keys;
    clauses: Clause[];
}

const BOUNDARIES: BoundaryDefinition[] = [
${defs.join('\n')}
];

${personal ? PERSONAL_CLAUSES.trimStart() : PLAIN_CLAUSES}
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
                    if (conjunct.some((c) => wanted(c) !== undefined && ${
        personal ? '!same(c, data[c.field], wanted(c))' : 'data[c.field] !== wanted(c)'
    })) {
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

const PLAIN_CLAUSES = `const clausesOf = (boundary: BoundaryDefinition, keys: Keys): Clause[] =>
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
`;

const PERSONAL_CLAUSES = `
const valueOf = (c: Comparison, keys: Keys): unknown => c.key === null ? c.literal : keys[c.key];

const same = (c: { personal?: LookupKind }, a: unknown, b: unknown): boolean =>
    c.personal === undefined
        ? a === b
        : a != null && b != null && lookupValue(a, c.personal) === lookupValue(b, c.personal);

const clausesOf = (boundary: BoundaryDefinition, keys: Keys): Clause[] =>
    boundary.consults.flatMap((consult) =>
        consult.conjuncts.map((conjunct) => {
            const personal = conjunct.filter((c) => c.personal !== undefined);
            return {
                type: consult.type,
                data: Object.fromEntries(
                    conjunct.filter((c) => c.personal === undefined).map((c) => [c.field, valueOf(c, keys)]),
                ),
                ...(personal.length === 0 ? {} : {
                    personal: Object.fromEntries(
                        personal.map((c) => [c.field, { value: valueOf(c, keys), kind: c.personal! }]),
                    ),
                }),
            };
        })
    );

const belongs = (instance: Instance, { type, data }: Item): boolean =>
    instance.clauses.some((clause) =>
        clause.type === type &&
        Object.entries(clause.data).every(([field, value]) => data[field] === value) &&
        Object.entries(clause.personal ?? {}).every(([field, { value, kind }]) =>
            same({ personal: kind }, data[field], value)
        )
    );
`;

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
        try {
            const checks = instances.length === 0 ? [] : await guard(instances, (stored) => {
                for (const instance of instances) {
                    const broken = check(instance, stored, events, allowed[instance.boundary]);
                    if (broken !== null) throw refuse(command, instance.boundary, broken);
                }
            });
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
const esdbStore = (personal: boolean): string =>
    `import { InvalidInputException } from '@nimbus-cqrs/core';
${
        personal
            ? `import { joinData, lookedUp, ${
                v05On() ? 'lookupHashes' : 'lookupHash'
            }, lookupScope, rowsOfEvents } from '../eventstore/personalStore.ts';
import {
    head,
    isEventQlQueryTrue,
    isLookupUnchanged,
    type LookupCheck,
    query,
    StoreFailure,
} from '../eventstore/store.ts';
import type { Clause } from './boundaries.ts';`
            : "import { head, isEventQlQueryTrue, query } from '../eventstore/store.ts';"
    }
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
${personal ? (v05On() ? esdbPersonalRing() : ESDB_PERSONAL) : ESDB_PLAIN}${CHECKED}`;

/** EventSourcingDB with 0018: the earlier type names asked for, and every stored event read upcast. */
export const esdbBoundaryStore = (personal = false): string => {
    const text = esdbStore(personal);
    return v06On() ? versioned(text, [ESDB_VERSION, ...(personal ? ESDB_PERSONAL_EDITS : ESDB_PLAIN_EDITS)]) : text;
};

const ESDB_PLAIN = `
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
export const guard = async (instances: Instance[], judge: (stored: Item[]) => void): Promise<Precondition[]> => {
    const selected = selector(instances);
    const position = (await head()) ?? -1;
    judge(await read(selected));

    return [
        isEventQlQueryTrue(
            \`FROM e IN events WHERE e.id AS INT > \${position} AND (\${selected}) PROJECT INTO COUNT() == 0\`,
        ),
    ];
};
`;

const ESDB_PERSONAL = `
/** A clause with its personal values resolved to the outbox ids \`personal_lookup\` holds for their hashes (R15-59). */
type Resolved = { type: string; data: Record<string, unknown>; outbox: string[] | null };
type Read = Item & { outbox: string | null };

const resolve = async (clauses: Clause[]): Promise<{ resolved: Resolved[]; checks: LookupCheck[] }> => {
    const hashes = await Promise.all(clauses.map((clause) =>
        Promise.all(
            Object.entries(clause.personal ?? {}).map(async ([field, { value, kind }]) => ({
                scope: lookupScope(clause.type, field),
                hash: await lookupHash(value, kind),
            })),
        )
    ));
    const found = await lookedUp(hashes.flat());
    const seen = (h: { scope: string; hash: string }) => found.get(h.scope + ' ' + h.hash) ?? [];
    const checks = [...new Map(hashes.flat().map((h) => [h.scope + ' ' + h.hash, { ...h, seen: seen(h) }])).values()];
    const resolved = clauses.map((clause, i) => ({
        type: clause.type,
        data: clause.data,
        outbox: hashes[i].length === 0 ? null : hashes[i].map(seen).reduce((a, b) => a.filter((id) => b.includes(id))),
    }));

    // A personal clause no stored value matches selects nothing; the outbox check covers a value written later.
    return { resolved: resolved.filter((r) => r.outbox === null || r.outbox.length > 0), checks };
};

const byOutbox = (id: string): string => 'e.data.nimbusMeta.outbox == ' + literal(id);

const selector = (resolved: Resolved[]): string =>
    [
        ...new Set(
            resolved.map((clause) =>
                '(' + [
                    'e.type == ' + literal(clause.type),
                    ...Object.entries(clause.data).map(([field, value]) =>
                        'e.data.payload.' + field + ' == ' + literal(value)
                    ),
                    ...(clause.outbox === null ? [] : ['(' + clause.outbox.map(byOutbox).join(' OR ') + ')']),
                ].join(' AND ') + ')'
            ),
        ),
    ].join(' OR ');

const read = async (selected: string): Promise<Read[]> => {
    const rows: { id: string; type: string; data: Record<string, unknown> }[] = [];
    for await (const row of query(\`FROM e IN events WHERE \${selected} PROJECT INTO e\`)) {
        rows.push(row as { id: string; type: string; data: Record<string, unknown> });
    }
    rows.sort((a, b) => Number(a.id) - Number(b.id));

    // Nimbus stores the payload next to its metadata: data is { payload, nimbusMeta }.
    return rows.map((row) => {
        const outbox = (row.data?.nimbusMeta as { outbox?: unknown } | undefined)?.outbox;
        return {
            type: row.type,
            data: (row.data?.payload ?? row.data) as Record<string, unknown>,
            outbox: typeof outbox === 'string' ? outbox : null,
        };
    });
};

/** A looked-up value whose event EventSourcingDB does not hold yet is a write still open: decided again later. */
const settled = async (resolved: Resolved[], items: Read[]): Promise<void> => {
    const missing = [...new Set(resolved.flatMap((r) => r.outbox ?? []))]
        .filter((id) => !items.some((item) => item.outbox === id));
    if (missing.length === 0) return;
    const present = await read(missing.map(byOutbox).join(' OR '));
    if (missing.some((id) => !present.some((item) => item.outbox === id))) {
        throw new StoreFailure('conflict', 'a write of the same personal value is still open');
    }
};

/** The stored events with their personal values in place, so the clauses and invariants see the real values. */
const joined = async (items: Read[]): Promise<Item[]> => {
    const rows = await rowsOfEvents(items.flatMap((item) => item.outbox ?? []));
    return items.map((item) => ({
        type: item.type,
        data: item.outbox === null
            ? item.data
            : joinData(item.data, rows.get(item.outbox) ?? []) as Record<string, unknown>,
    }));
};

/** M15 guard: judges the instances as of a read position; the append holds only if no event of them came after it. */
export const guard = async (instances: Instance[], judge: (stored: Item[]) => void): Promise<Precondition[]> => {
    const clauses = [
        ...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values(),
    ];
    const { resolved, checks } = await resolve(clauses);
    const selected = selector(resolved);
    const position = (await head()) ?? -1;
    const items = selected === '' ? [] : await read(selected);
    await settled(resolved, items);
    judge(await joined(items));

    return [
        ...(selected === '' ? [] : [
            isEventQlQueryTrue(
                \`FROM e IN events WHERE e.id AS INT > \${position} AND (\${selected}) PROJECT INTO COUNT() == 0\`,
            ),
        ]),
        // Written with the outbox row under the lock of each hash: no other row may hold one meanwhile.
        ...(checks.length === 0 ? [] : [isLookupUnchanged(checks)]),
    ];
};
`;

// The resolve step of 0.5: a value is looked up under every hash the key ring gives (R16-23).
const ESDB_RESOLVE =
    `const resolve = async (clauses: Clause[]): Promise<{ resolved: Resolved[]; checks: LookupCheck[] }> => {
    const hashes = await Promise.all(clauses.map((clause) =>
        Promise.all(
            Object.entries(clause.personal ?? {}).map(async ([field, { value, kind }]) => ({
                scope: lookupScope(clause.type, field),
                hash: await lookupHash(value, kind),
            })),
        )
    ));
    const found = await lookedUp(hashes.flat());
    const seen = (h: { scope: string; hash: string }) => found.get(h.scope + ' ' + h.hash) ?? [];
    const checks = [...new Map(hashes.flat().map((h) => [h.scope + ' ' + h.hash, { ...h, seen: seen(h) }])).values()];
    const resolved = clauses.map((clause, i) => ({
        type: clause.type,
        data: clause.data,
        outbox: hashes[i].length === 0 ? null : hashes[i].map(seen).reduce((a, b) => a.filter((id) => b.includes(id))),
    }));`;

const ESDB_RESOLVE_RING =
    `const resolve = async (clauses: Clause[]): Promise<{ resolved: Resolved[]; checks: LookupCheck[] }> => {
    // Per clause and personal field, every (scope, hash) pair the key ring gives for the value.
    const hashes = await Promise.all(clauses.map((clause) =>
        Promise.all(
            Object.entries(clause.personal ?? {}).map(async ([field, { value, kind }]) =>
                (await lookupHashes(value, kind)).map((hash) => ({ scope: lookupScope(clause.type, field), hash }))
            ),
        )
    ));
    const pairs = hashes.flat(2);
    const found = await lookedUp(pairs);
    const seen = (h: { scope: string; hash: string }) => found.get(h.scope + ' ' + h.hash) ?? [];
    const seenAny = (field: { scope: string; hash: string }[]) => [...new Set(field.flatMap(seen))];
    const checks = [...new Map(pairs.map((h) => [h.scope + ' ' + h.hash, { ...h, seen: seen(h) }])).values()];
    const resolved = clauses.map((clause, i) => ({
        type: clause.type,
        data: clause.data,
        outbox: hashes[i].length === 0
            ? null
            : hashes[i].map(seenAny).reduce((a, b) => a.filter((id) => b.includes(id))),
    }));`;

const esdbPersonalRing = (): string => {
    if (!ESDB_PERSONAL.includes(ESDB_RESOLVE)) {
        throw new Error('the EventSourcingDB boundary store has no resolve step');
    }
    return ESDB_PERSONAL.replace(ESDB_RESOLVE, ESDB_RESOLVE_RING);
};

// PostgreSQL in 0.5: a personal clause becomes one clause per combination of the hashes the key ring gives (R16-23).
const PG_HASHED = `/** A personal value goes to the store as its keyed hash in \`personal_lookup\` (R15-59). */
const hashed = async (clause: Clause): Promise<StoreClause> => {
    const personal = Object.entries(clause.personal ?? {});
    if (personal.length === 0) return { type: clause.type, data: clause.data };
    const hashes = await Promise.all(
        personal.map(async ([field, { value, kind }]) => [field, await lookupHash(value, kind)] as const),
    );
    return { type: clause.type, data: clause.data, personal: Object.fromEntries(hashes) };
};`;

const PG_HASHED_RING =
    `/** A personal value matches a row under any hash the key ring gives (R15-59, R16-23): one clause per choice. */
const hashed = async (clause: Clause): Promise<StoreClause[]> => {
    const personal = Object.entries(clause.personal ?? {});
    if (personal.length === 0) return [{ type: clause.type, data: clause.data }];
    const options = await Promise.all(
        personal.map(async ([field, { value, kind }]) =>
            (await lookupHashes(value, kind)).map((hash) => [field, hash] as const)
        ),
    );
    const choices = options.reduce<(readonly [string, string])[][]>(
        (all, pairs) => all.flatMap((picked) => pairs.map((pair) => [...picked, pair])),
        [[]],
    );
    return choices.map((picked) => ({ type: clause.type, data: clause.data, personal: Object.fromEntries(picked) }));
};`;

const PG_GUARD = `    const clauses = await Promise.all(
        [...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values()]
            .map(hashed),
    );`;

const PG_GUARD_RING = `    const clauses = (await Promise.all(
        [...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values()]
            .map(hashed),
    )).flat();`;

const postgresPersonalRing = (): string => {
    const text = postgresStore(true);
    for (const part of [PG_HASHED, PG_GUARD, 'import { joinData, lookupHash, rowsOfEvents }']) {
        if (!text.includes(part)) throw new Error('the PostgreSQL boundary store has changed: ' + part.slice(0, 40));
    }
    return text.replace(PG_HASHED, PG_HASHED_RING).replace(PG_GUARD, PG_GUARD_RING)
        .replace('import { joinData, lookupHash, rowsOfEvents }', 'import { joinData, lookupHashes, rowsOfEvents }');
};

/** PostgreSQL: read without the append lock, then append in one statement on unchanged instances (0007 section 5). */
export const postgresBoundaryStore = (personal = false): string => {
    const text = personal && v05On() ? postgresPersonalRing() : postgresStore(personal);
    return v06On() ? versioned(text, personal ? PG_PERSONAL_EDITS : PG_PLAIN_EDITS) : text;
};

const postgresStore = (personal: boolean): string =>
    personal
        ? `import { joinData, lookupHash, rowsOfEvents } from '../eventstore/personalStore.ts';
import {
    type Clause as StoreClause,
    head,
    isInstanceUnchangedSince,
    query,
    WRITE_DEADLINE_MS,
} from '../eventstore/store.ts';
import type { Clause } from './boundaries.ts';
${CHECKED_IMPORTS}
/** A personal value goes to the store as its keyed hash in \`personal_lookup\` (R15-59). */
const hashed = async (clause: Clause): Promise<StoreClause> => {
    const personal = Object.entries(clause.personal ?? {});
    if (personal.length === 0) return { type: clause.type, data: clause.data };
    const hashes = await Promise.all(
        personal.map(async ([field, { value, kind }]) => [field, await lookupHash(value, kind)] as const),
    );
    return { type: clause.type, data: clause.data, personal: Object.fromEntries(hashes) };
};

/** The stored events with their personal values in place, so the clauses and invariants see the real values. */
const joined = async (items: { id: string; type: string; data: Record<string, unknown> }[]): Promise<Item[]> => {
    const rows = await rowsOfEvents(items.map((item) => item.id));
    return items.map((item) => ({
        type: item.type,
        data: joinData(item.data, rows.get(item.id) ?? []) as Record<string, unknown>,
    }));
};

/** M15 guard: judges the instances as of a read position; the store checks under its append lock that nothing came after. */
export const guard = async (instances: Instance[], judge: (stored: Item[]) => void): Promise<Precondition[]> => {
    const clauses = await Promise.all(
        [...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values()]
            .map(hashed),
    );
    const position = (await head()) ?? 0;
    judge(await joined(await query(clauses)));

    return [isInstanceUnchangedSince(clauses, position)];
};
${CHECKED}`
        : `import { head, isInstanceUnchangedSince, query, WRITE_DEADLINE_MS } from '../eventstore/store.ts';
${CHECKED_IMPORTS}
/** M15 guard: judges the instances as of a read position; the store checks under its append lock that nothing came after. */
export const guard = async (instances: Instance[], judge: (stored: Item[]) => void): Promise<Precondition[]> => {
    const clauses = [
        ...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values(),
    ];
    const position = (await head()) ?? 0;
    judge(await query(clauses));

    return [isInstanceUnchangedSince(clauses, position)];
};
${CHECKED}`;

// ---- 0018 (R17-93, R17-96): a boundary asks for every stored name of its types and reads the current shape ----

type TextEdit = readonly [string, string];

const IMPORTS_END = "    writeEvents,\n} from './decide.ts';\n";

const VERSIONED_HELPERS = `import { typesOf, upcast } from '../shared/upcast.ts';

/** R17-96: one clause per stored name of its type, the current one and every \`was\` name. */
const stored = <C extends { type: string }>(clauses: C[]): C[] =>
    clauses.flatMap((clause) => typesOf(clause.type).map((type) => ({ ...clause, type })));

/** R17-93: a stored event as the invariants read it, in its current type and shape. */
const current = (id: string, type: string, version: number, data: Record<string, unknown>): Item => {
    const shape = upcast(type, version, data, id);
    return { type: shape.type, data: shape.data };
};
`;

const ESDB_VERSION: TextEdit = [
    IMPORTS_END,
    IMPORTS_END + VERSIONED_HELPERS + `
/** R17-92: the version an event was stored at; one without a version part is version 1. */
const versionOf = (data: unknown): number => {
    const version = (data as { nimbusMeta?: { version?: unknown } } | null)?.nimbusMeta?.version;
    return typeof version === 'number' && Number.isInteger(version) && version > 1 ? version : 1;
};
`,
];

const ESDB_PLAIN_EDITS: TextEdit[] = [
    [
        'instances.flatMap((instance) => instance.clauses).map((clause) =>',
        'stored(instances.flatMap((instance) => instance.clauses)).map((clause) =>',
    ],
    [
        `    return rows.map((row) => ({
        type: row.type,
        data: (row.data?.payload ?? row.data) as Record<string, unknown>,
    }));`,
        `    return rows.map((row) =>
        current(row.id, row.type, versionOf(row.data), (row.data?.payload ?? row.data) as Record<string, unknown>)
    );`,
    ],
];

const ESDB_PERSONAL_EDITS: TextEdit[] = [
    ['await resolve(clauses);', 'await resolve(stored(clauses));'],
    [
        'type Read = Item & { outbox: string | null };',
        'type Read = Item & { outbox: string | null; id: string; version: number };',
    ],
    [
        `            outbox: typeof outbox === 'string' ? outbox : null,
        };`,
        `            outbox: typeof outbox === 'string' ? outbox : null,
            id: row.id,
            version: versionOf(row.data),
        };`,
    ],
    [
        `    return items.map((item) => ({
        type: item.type,
        data: item.outbox === null
            ? item.data
            : joinData(item.data, rows.get(item.outbox) ?? []) as Record<string, unknown>,
    }));`,
        `    return items.map((item) =>
        current(
            item.id,
            item.type,
            item.version,
            item.outbox === null ? item.data : joinData(item.data, rows.get(item.outbox) ?? []) as Record<string, unknown>,
        )
    );`,
    ],
];

// The store's query answers each row's stored version beside the fields its type names.
const PG_VERSION: TextEdit = [
    IMPORTS_END,
    IMPORTS_END + VERSIONED_HELPERS + `
/** R17-92: the version a row was stored at; the store's query answers it beside the type, id and data. */
const storedVersion = (row: object): number => (row as { version?: number }).version ?? 1;
`,
];

const PG_PLAIN_EDITS: TextEdit[] = [
    PG_VERSION,
    [
        `    const clauses = [
        ...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values(),
    ];
    const position = (await head()) ?? 0;
    judge(await query(clauses));`,
        `    const clauses = stored([
        ...new Map(instances.flatMap((i) => i.clauses).map((clause) => [JSON.stringify(clause), clause])).values(),
    ]);
    const position = (await head()) ?? 0;
    judge((await query(clauses)).map((row) => current(row.id, row.type, storedVersion(row), row.data)));`,
    ],
];

const PG_PERSONAL_EDITS: TextEdit[] = [
    PG_VERSION,
    [
        `    const position = (await head()) ?? 0;
    judge(await joined(await query(clauses)));

    return [isInstanceUnchangedSince(clauses, position)];`,
        `    const read = stored(clauses);
    const position = (await head()) ?? 0;
    judge(await joined(await query(read)));

    return [isInstanceUnchangedSince(read, position)];`,
    ],
    [
        `const joined = async (items: { id: string; type: string; data: Record<string, unknown> }[]): Promise<Item[]> => {
    const rows = await rowsOfEvents(items.map((item) => item.id));
    return items.map((item) => ({
        type: item.type,
        data: joinData(item.data, rows.get(item.id) ?? []) as Record<string, unknown>,
    }));
};`,
        `const joined = async (items: { id: string; type: string; data: Record<string, unknown> }[]): Promise<Item[]> => {
    const rows = await rowsOfEvents(items.map((item) => item.id));
    return items.map((item) =>
        current(item.id, item.type, storedVersion(item), joinData(item.data, rows.get(item.id) ?? []) as Record<string, unknown>)
    );
};`,
    ],
];

/** Applies each edit once; a store text that has changed under an edit is a generator bug, never a silent skip. */
const versioned = (text: string, edits: readonly TextEdit[]): string =>
    edits.reduce((out, [from, to]) => {
        if (out.split(from).length !== 2) throw new Error('the boundary store has changed: ' + from.slice(0, 60));
        return out.replace(from, () => to);
    }, text);
