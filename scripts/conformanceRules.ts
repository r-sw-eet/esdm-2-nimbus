// The pure steps of the conformance runner (../esdm-extensions/conformance/README.md): capture, normalize, compare.

// deno-lint-ignore no-explicit-any
export type Json = any;
export type Captures = Record<string, string>;

/** Canonical JSON: lexicographically sorted object keys (the comparison base). */
export const canonical = (value: Json): string => {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value !== null && typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    }
    return JSON.stringify(value) ?? 'null';
};

const order = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

export const sortRows = (rows: Json[]): Json[] =>
    rows.map((row) => ({ row, key: canonical(row) })).sort((a, b) => order(a.key, b.key)).map(({ row }) => row);

/** The rows of a query answer: the 0008 envelope's `items`, or a bare list. */
export const rowsOf = (answer: Json): Json[] =>
    Array.isArray(answer) ? answer : Array.isArray(answer?.items) ? answer.items : [];

/** Step 4: whether a polled GET has what its step waits for. */
export const hasRows = (step: Json, answer: Json): boolean => {
    const rows = rowsOf(answer);
    const wanted = Object.entries(step.row_has ?? {});
    return rows.length >= (step.min_rows ?? 1) &&
        (wanted.length === 0 ||
            rows.some((row) => wanted.every(([k, v]) => canonical(row[k] ?? null) === canonical(v))));
};

/** Step 4: the captures after a step. A POST without `capture` keeps its id under the step's own name. */
export const capture = (captures: Captures, step: Json, answer: Json): Captures => {
    const taken = new Set(Object.values(captures));
    if (step.get === undefined) {
        const id = answer !== null && typeof answer === 'object' ? answer.id : undefined;
        if (typeof id !== 'string' || (step.capture === undefined && taken.has(id))) return captures;
        return { ...captures, [step.capture ?? step.name]: id };
    }
    if (step.capture === undefined) return captures;
    const field = step.capture_field ?? 'id';
    const free = sortRows(rowsOf(answer).filter((r) => r !== null && typeof r === 'object'))
        .map((row) => row[field])
        .find((value) => typeof value === 'string' && !taken.has(value));
    return free === undefined ? captures : { ...captures, [step.capture]: free };
};

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

const mask = (value: Json, names: Map<string, string>): Json => {
    if (typeof value === 'string') return names.get(value) ?? value;
    if (Array.isArray(value)) return value.map((v) => mask(v, names));
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [camel(k), mask(v, names)]));
    }
    return value;
};

/** Step 6: the body as the golden file holds it; `sorted` says whether its query declares a sort (0008). */
export const normalize = (endpoint: string, sorted: boolean, captures: Captures, body: Json): Json => {
    const names = new Map(Object.entries(captures).map(([name, value]) => [value, `«${name}»`]));
    if (endpoint === 'GET _dev/events') {
        return (Array.isArray(body) ? body : []).map((row: Json) => ({
            aggregate: String(row.aggregate ?? '').toLowerCase(),
            aggregateId: names.get(row.aggregate_id) ?? row.aggregate_id ?? null,
            event: (String(row.event ?? '').split('.').pop() ?? '').replaceAll('_', '-').toLowerCase(),
            playhead: row.playhead ?? null,
            payload: mask(row.payload ?? null, names),
        }));
    }
    const masked = mask(body, names);
    if (Array.isArray(masked)) return sortRows(masked);
    if (!sorted && Array.isArray(masked?.items)) return { ...masked, items: sortRows(masked.items) };
    return masked;
};

const flatten = (prefix: string, value: Json, out: Map<string, string>): Map<string, string> => {
    if (Array.isArray(value) && value.length > 0) {
        value.forEach((v, i) => flatten(`${prefix}[${i}]`, v, out));
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
        for (const k of Object.keys(value)) flatten(prefix === '' ? k : `${prefix}.${k}`, value[k], out);
    } else {
        out.set(prefix, canonical(value));
    }
    return out;
};

const matches = (pattern: string, text: string): boolean =>
    new RegExp(
        '^' + pattern.replace(/[.+^${}()|\\[\]]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.') + '$',
        's',
    ).test(text);

export type Observation = { kind: 'step' | 'checkpoint'; key: string; status: Json; body: Json };
export type Divergence = { record: string; field: string; golden: string; got: string; masked: boolean };

/** Step 7: every field that differs, matched by kind and key; a missing or extra record is never masked. */
export const compare = (
    golden: Observation[],
    got: Observation[],
    registry: Json[],
    target: string,
): { passed: boolean; divergences: Divergence[] } => {
    const same = (a: Observation) => (b: Observation) => a.kind === b.kind && a.key === b.key;
    const divergences: Divergence[] = [];
    for (const expected of golden) {
        const answer = got.find(same(expected));
        if (answer === undefined) {
            divergences.push({
                record: expected.key,
                field: 'record',
                golden: 'present',
                got: 'absent',
                masked: false,
            });
            continue;
        }
        const mine = flatten('', { status: answer.status, body: answer.body }, new Map());
        const theirs = flatten('', { status: expected.status, body: expected.body }, new Map());
        for (const field of new Set([...theirs.keys(), ...mine.keys()])) {
            const [a, b] = [theirs.get(field) ?? 'absent', mine.get(field) ?? 'absent'];
            if (a === b) continue;
            const masked = registry.some((r) =>
                (r.targets === undefined || r.targets.includes(target)) && matches(r.endpoint, expected.key) &&
                matches(r.field, field)
            );
            divergences.push({ record: expected.key, field, golden: a, got: b, masked });
        }
    }
    for (const extra of got.filter((g) => !golden.some(same(g)))) {
        divergences.push({ record: extra.key, field: 'record', golden: 'absent', got: 'present', masked: false });
    }
    // Stable, so a missing record stands before an extra one of the same key.
    divergences.sort((a, b) => order(a.record, b.record) || order(a.field, b.field));
    return { passed: divergences.every((d) => d.masked), divergences };
};
