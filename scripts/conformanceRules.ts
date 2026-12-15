// The pure steps of the conformance runner (../esdm-extensions/conformance/README.md): capture, normalize, compare.

import { createHmac } from 'node:crypto';
import { withTimes } from './conformanceAuth.ts';
import { csvMisses, zipMisses } from './conformanceBodies.ts';
import { sameTrace } from './conformanceOtel.ts';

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
    // A step that waits for a row takes the field from that row (step-keys-0.5 section 19).
    const wanted = Object.entries(step.row_has ?? {});
    const matching = (row: Json) => wanted.every(([k, v]) => canonical(row[k] ?? null) === canonical(v));
    const free = sortRows(rowsOf(answer).filter((r) => r !== null && typeof r === 'object' && matching(r)))
        .map((row) => row[field])
        .find((value) => typeof value === 'string' && !taken.has(value));
    return free === undefined ? captures : { ...captures, [step.capture]: free };
};

/** Step 4: `$NAME` placeholders from captures; the longest name first, so `$refresh2` is never read as `$refresh`. */
export const resolvePlaceholders = (value: Json, captures: Captures): Json => {
    if (typeof value === 'string') {
        let v = value;
        const names = Object.keys(captures).sort((a, b) => b.length - a.length);
        for (const k of names) v = v.replaceAll(`$${k}`, captures[k]);
        return v;
    }
    if (Array.isArray(value)) return value.map((v) => resolvePlaceholders(v, captures));
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, captures)]));
    }
    return value;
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

// ---- the 0.4 step keys (as, tokens, tenant, bearer, multipart, dev, files, cases, runs) ----------------

const isObject = (value: Json): boolean => value !== null && typeof value === 'object' && !Array.isArray(value);

/** `2KB`, `6MB`: decimal units, as `upload-max` counts them. */
export const parseSize = (text: string | number): number => {
    if (typeof text === 'number') return text;
    const match = /^\s*(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?\s*$/i.exec(text);
    if (match === null) throw new Error(`not a size: ${text}`);
    const unit = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9 }[(match[2] ?? 'B').toUpperCase() as 'B'];
    return Math.round(Number(match[1]) * unit);
};

/** A file value of a scenario: `{ file, kind, size }`. */
export const isFileSpec = (value: Json): boolean =>
    isObject(value) && typeof value.file === 'string' && (value.size !== undefined || value.kind === 'eicar');

/** The 68 bytes of the EICAR test file (step-keys-0.5 section 11). */
export const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

const SIGNATURES: Record<string, { type: string; head: number[] }> = {
    png: { type: 'image/png', head: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
    jpeg: { type: 'image/jpeg', head: [0xff, 0xd8, 0xff, 0xe0] },
    gif: { type: 'image/gif', head: [...new TextEncoder().encode('GIF89a')] },
    pdf: { type: 'application/pdf', head: [...new TextEncoder().encode('%PDF-1.7\n')] },
    exe: { type: 'application/octet-stream', head: [0x4d, 0x5a, 0x90, 0x00] },
    text: { type: 'text/plain', head: [] },
};

/** The bytes of a file value: the signature of its kind, then filler up to its size. */
export const fileBytes = (spec: Json): { bytes: Uint8Array<ArrayBuffer>; type: string } => {
    if (spec.kind === 'eicar') return { bytes: new TextEncoder().encode(EICAR), type: 'text/plain' };
    const sig = SIGNATURES[String(spec.kind ?? 'text')];
    if (sig === undefined) throw new Error(`unknown file kind: ${spec.kind}`);
    const bytes = new Uint8Array(Math.max(parseSize(spec.size), sig.head.length));
    bytes.set(sig.head);
    // Text stays valid UTF-8, binary kinds get a byte that is no text.
    bytes.fill(spec.kind === 'text' || spec.kind === undefined ? 0x61 : 0x00, sig.head.length);
    return { bytes, type: sig.type };
};

/** `{ repeat, times }` is a long string written short; it may stand anywhere in a value. */
export const expandValue = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(expandValue);
    if (!isObject(value)) return value;
    const keys = Object.keys(value).sort().join(',');
    if (keys === 'repeat,times') return String(value.repeat).repeat(Number(value.times));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandValue(v)]));
};

export type Part = { name: string; text: string } | { name: string; filename: string; bytes: Uint8Array; type: string };

/** The parts of a `multipart:` map: a file value is a file part, anything else the JSON text of its field. */
export const multipartParts = (spec: Json): Part[] =>
    Object.entries<Json>(spec ?? {}).map(([name, value]) => {
        if (!isFileSpec(value)) return { name, text: JSON.stringify(expandValue(value)) };
        const { bytes, type } = fileBytes(value);
        return { name, filename: String(value.file), bytes, type };
    });

/** The claim names of the app's auth.yaml (0004 section 2), the scenario's defaults without one. */
export type ClaimNames = { subject: string; tenant: string; actors: string };
export const DEFAULT_CLAIMS: ClaimNames = { subject: 'sub', tenant: 'tenant', actors: 'roles' };
export const TOKEN_LIFETIME_S = 3600;
/** The tenant of custom-fields calls that name none (0003 section 8 needs a caller with a tenant). */
export const DEFAULT_TENANT = 't-1';

/**
 * The claims of a named scenario token; `aud` defaults to the app's audience. A given `iat` or `exp` is kept (a
 * relative one, `now-60s`, read at `nowS`; `null` leaves it out), an absent one added (step-keys-0.5 section 12).
 */
export const tokenClaims = (tokens: Json, name: string, audience: string, nowS: number): Json => {
    const base = tokens?.[name];
    if (!isObject(base)) throw new Error(`as: ${name} names no token of the scenario's tokens`);
    return withTimes({ aud: audience, ...structuredClone(base) }, nowS, TOKEN_LIFETIME_S);
};

/** The claims of `tenant: <t>`: an admin of that tenant, in the role-admins actors of the model. */
export const tenantClaims = (
    tenant: string,
    roleAdmins: string[],
    names: ClaimNames,
    audience: string,
    nowS: number,
): Json => ({
    aud: audience,
    iat: nowS,
    exp: nowS + TOKEN_LIFETIME_S,
    [names.subject]: `c4-admin-${tenant}`,
    [names.tenant]: tenant,
    [names.actors]: roleAdmins,
});

/** Which token a call carries: `bearer` (a raw token), `as` (a named one), `tenant`, the default tenant, or none. */
export type TokenChoice = { kind: 'bearer'; token: string } | { kind: 'as'; name: string } | {
    kind: 'tenant';
    tenant: string;
} | { kind: 'none' };

export const tokenChoice = (step: Json, defaultTenant: boolean): TokenChoice => {
    if (typeof step.bearer === 'string') return { kind: 'bearer', token: step.bearer };
    if (typeof step.as === 'string') return { kind: 'as', name: step.as };
    if (typeof step.tenant === 'string') return { kind: 'tenant', tenant: step.tenant };
    const path = String(step.post ?? step.get ?? '');
    if (defaultTenant || path.startsWith('custom-fields/')) return { kind: 'tenant', tenant: DEFAULT_TENANT };
    return { kind: 'none' };
};

const DEV_OWN_KEYS = new Set(['name', 'dev', 'expect', 'capture', 'absent', 'as', 'bearer', 'tenant']);

/** A `dev:` step: `POST _dev/<action>` with the step's other keys as the body; `logs` is read by the runner. */
export const devRequest = (step: Json): { action: string; path: string | null; body: Json } => {
    const action = String(step.dev);
    const body = Object.fromEntries(Object.entries<Json>(step).filter(([k]) => !DEV_OWN_KEYS.has(k)));
    return { action, path: action === 'logs' ? null : `_dev/${action}`, body };
};

const UPLOAD_TYPES = new Set(['file', 'image']);

/** The commands with an upload field: their route serves only multipart/form-data (0012 section 3). */
export const uploadDoors = (docs: Json[]): Set<string> =>
    new Set(
        docs.filter((d) =>
            d?.kind === 'command' && Object.values<Json>(d.data?.properties ?? {}).some((p) =>
                UPLOAD_TYPES.has(p?.['x-field-type']) ||
                p?.metadata?.annotations?.['esdm-extensions.io/upload'] !== undefined
            )
        ).map((d) => `${d.scope?.boundedContext}/${d.name}`),
    );

/** The flag values a step serves from now on (`flags: { name: bool }`), or null when it sets none. */
export const stepFlags = (step: Json): Record<string, boolean> | null =>
    isObject(step.flags) ? Object.fromEntries(Object.entries<Json>(step.flags).map(([k, v]) => [k, v === true])) : null;

/** A step that only sets flags or waits for their refresh makes no call of its own. */
export const isFlagsOnly = (step: Json): boolean =>
    step.post === undefined && step.get === undefined && step.dev === undefined && step.files === undefined &&
    (step.flags !== undefined || step.wait !== undefined);

/** The request-free keys of 0.5: each makes its own call (step-keys-0.5). */
export const ACTION_KEYS = [
    'boot',
    'ops',
    'snapshot',
    'restore',
    'service',
    'port-open',
    'store-open',
    'ops-service',
    'passkey',
    'logout-token',
] as const;

/** A step or checkpoint that writes or reads outside a plain GET runs once, in order. */
export const isSequential = (cp: Json): boolean =>
    cp.post !== undefined || cp.dev !== undefined || cp.files !== undefined ||
    ACTION_KEYS.some((k) => cp[k] !== undefined) || V06_ACTION_KEYS.some((k) => cp[k] !== undefined) ||
    cp.challenge !== undefined || cp.repeat !== undefined ||
    cp.within !== undefined;

const V05_STEP_KEYS = [
    ...ACTION_KEYS,
    'headers',
    'challenge',
    'capture-challenge',
    'x-challenge',
    'capture-passkey',
    'repeat',
    'within',
    'log-contains',
];
const V05_EXPECT_KEYS = [
    'headers',
    'no-headers',
    'body',
    'items',
    'claims',
    'same-as',
    'empty-body',
    'exit',
    'output-contains',
];

/**
 * Whether a scenario uses a key of step-keys-0.5. Such a scenario runs its checkpoints once, in order, as steps: a
 * GET is read once, and only `within` or `poll` reads again (a read may take a rate-limit token).
 */
export const usesV05Keys = (scenario: Json): boolean =>
    ['issuer', 'scanner', 'compose'].some((k) => scenario?.[k] !== undefined) ||
    [...(scenario?.steps ?? []), ...(scenario?.checkpoints ?? [])].some((c: Json) =>
        V05_STEP_KEYS.some((k) => c?.[k] !== undefined) ||
        (isObject(c?.expect) && V05_EXPECT_KEYS.some((k) => c.expect[k] !== undefined)) ||
        (isObject(c?.capture) && Object.values<Json>(c.capture).some((f) => String(f).includes('.'))) ||
        JSON.stringify(c ?? null).includes('$totp:')
    );

/** The scenario keys of 0.6 (runner keys of 0.6). */
export const V06_SCENARIO_KEYS = ['generator-options', 'receivers', 'collector', 'hosts', 'host-organisations'];

/** The step keys of 0.6 that make their own call. */
export const V06_ACTION_KEYS = [
    'put',
    'delete',
    'received',
    'receiver',
    'push-subscribe',
    'push-received',
    'stream',
    'telemetry',
    'mcp',
    'generate',
    'stub-file',
    'custom',
] as const;

const V06_STEP_KEYS = [...V06_ACTION_KEYS, 'text', 'content-type', 'bom', 'body-from', 'contexts'];
const V06_EXPECT_KEYS = [
    'some-items',
    'list-has',
    'distinct',
    'items-count',
    'pages-equal',
    'csv',
    'zip',
    'pdf-text',
    'header-contains',
    'signed',
    'same-trace',
];

/** Whether a scenario uses a key of 0.6; such a scenario runs its checkpoints once, in order, as with 0.5. */
export const usesV06Keys = (scenario: Json): boolean =>
    V06_SCENARIO_KEYS.some((k) => scenario?.[k] !== undefined) ||
    [...(scenario?.steps ?? []), ...(scenario?.checkpoints ?? [])].some((c: Json) =>
        V06_STEP_KEYS.some((k) => c?.[k] !== undefined) ||
        (isObject(c?.boot) && c.boot['not-ready'] !== undefined) ||
        (isObject(c?.expect) && V06_EXPECT_KEYS.some((k) => c.expect[k] !== undefined)) ||
        (c?.repeat !== undefined && /\$i(?![A-Za-z0-9_])/.test(JSON.stringify(c)))
    );

/** `$i` of a repeated step: the 1-based number of the repetition, in every string of the value. */
export const withRepetition = (value: Json, i: number): Json => {
    if (typeof value === 'string') return value.replace(/\$i(?![A-Za-z0-9_])/g, String(i));
    if (Array.isArray(value)) return value.map((v) => withRepetition(v, i));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRepetition(v, i)]));
    return value;
};

/** The raw body of `text:`: a list is joined, an entry `{ repeat, times }` is that string repeated. */
export const rawText = (value: Json): string =>
    Array.isArray(value) ? value.map((v) => String(expandValue(v))).join('') : String(expandValue(value));

/** `within: 30s` (also `ms`, `m`) in milliseconds. */
export const durationMs = (value: Json): number => {
    if (typeof value === 'number') return value * 1000;
    const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m)\s*$/.exec(String(value));
    if (match === null) throw new Error(`not a duration: ${value}`);
    return Number(match[1]) * ({ ms: 1, s: 1000, m: 60_000 } as Record<string, number>)[match[2]];
};

/** The case runs of a scenario: `runs:` or the model run alone. */
export const runsOf = (scenario: Json): string[] =>
    Array.isArray(scenario.runs) && scenario.runs.length > 0 ? scenario.runs.map(String) : ['model'];

/**
 * One row of `cases:` in one run: the first step's command and body, with a fresh id and the case's field set as a
 * model field (`model`) or inside `customFields` (`custom`). A file value makes it a multipart call.
 */
export const caseRequest = (
    scenario: Json,
    run: string,
    row: Json,
    index: number,
): { name: string; id: string; post: string; body?: Json; multipart?: Json; field: string; at: string[] } => {
    const base = (scenario.steps ?? []).find((s: Json) => s.post !== undefined);
    if (base === undefined) throw new Error('cases: need a POST step whose command and body they reuse');
    const id = `c4-${run}-${index + 1}`;
    const value = expandValue(row.value);
    const field = String(row.field);
    const at = run === 'custom' ? ['customFields', field] : [field];
    const name = `case-${run}-${index + 1}-${field}`;
    const body: Json = { ...structuredClone(base.body ?? {}), id };
    if (isFileSpec(value)) {
        const multipart: Json = { ...body, [at.join('.')]: value };
        return { name, id, post: base.post, multipart, field, at };
    }
    if (run === 'custom') body.customFields = { ...(body.customFields ?? {}), [field]: value };
    else body[field] = value;
    return { name, id, post: base.post, body, field, at };
};

// ---- expectations ------------------------------------------------------------

/**
 * An answer: HTTP status, parsed body and raw text, lower-case headers; `exit` and `output` of an ops verb. The 0.6
 * keys add the body's bytes, every page of `pages-equal` and the text of `pdf-text`, read by the runner beforehand.
 */
export type Answer = {
    status: number;
    body: Json;
    headers?: Record<string, string>;
    raw?: string;
    exit?: number;
    output?: string;
    bytes?: Uint8Array;
    pages?: Json[] | string;
    pdfText?: string;
};

/** The value at a dotted path (`details.challenge`, `recoveryCodes.0`; a number is a list index, `-1` the last). */
export const pathValue = (value: Json, path: string): Json =>
    String(path).split('.').reduce((v: Json, key) => {
        if (v === null || v === undefined) return undefined;
        if (Array.isArray(v) && /^-\d+$/.test(key)) return v[v.length + Number(key)];
        return v[key];
    }, value);

/** The payload of a JWT, decoded without any check; null when the text is no JWT. */
export const jwtPayload = (token: Json): Json => {
    if (typeof token !== 'string' || token.split('.').length !== 3) return null;
    try {
        const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const text = atob(part.padEnd(Math.ceil(part.length / 4) * 4, '='));
        return JSON.parse(new TextDecoder().decode(Uint8Array.from(text, (c) => c.charCodeAt(0))));
    } catch {
        return null;
    }
};

/** The path of a field issue (`['data', 'customFields', 'tier']`) as `customFields.tier`. */
export const issueField = (issue: Json): string => {
    const raw = Array.isArray(issue?.path)
        ? issue.path.map(String)
        : String(issue?.path ?? issue?.field ?? '').split(/[./]/).filter((s: string) => s !== '');
    return (raw[0] === 'data' ? raw.slice(1) : raw).join('.');
};

/** The field issues of a 400 answer (1003 `details.issues`). */
export const issuesOf = (body: Json): Json[] =>
    Array.isArray(body?.details?.issues) ? body.details.issues : Array.isArray(body?.issues) ? body.issues : [];

const subset = (want: Json, got: Json): boolean => {
    if (isObject(want)) return isObject(got) && Object.entries(want).every(([k, v]) => subset(v, got[k]));
    return canonical(want) === canonical(got ?? null);
};

/** The event name of a `_dev/events` row, as step 6 normalizes it. */
export const eventName = (row: Json): string =>
    (String(row?.event ?? '').split('.').pop() ?? '').replaceAll('_', '-').toLowerCase();

/** An id, not the content: a short token of id characters. */
export const looksLikeId = (value: Json): boolean =>
    typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

const RESERVED = new Set([
    'status',
    'code',
    'header',
    'field',
    'rule',
    'fields',
    'total',
    'ids',
    'rows',
    'headers',
    'no-headers',
    'body',
    'items',
    'claims',
    'same-as',
    'empty-body',
    'exit',
    'output-contains',
    'some-items',
    'list-has',
    'distinct',
    'items-count',
    'pages-equal',
    'csv',
    'zip',
    'pdf-text',
    'header-contains',
    'signed',
    'same-trace',
]);

/**
 * A `_dev/events` read that counts the events of a policy (`acknowledged: 3`): reactions of different keys run side by
 * side, so the order of its window is free (README, "Order of reactions") and its rows compare as a set.
 */
export const countsEvents = (step: Json): boolean =>
    String(step?.get ?? '').split('?')[0] === '_dev/events' && isObject(step?.expect) &&
    Object.entries(step.expect).some(([key, value]) => !RESERVED.has(key) && typeof value === 'number');

/** The record keys (`GET <path>#<name>`) of a scenario's reads whose rows compare as a set. */
export const orderFreeKeys = (scenario: Json): Set<string> =>
    new Set(
        [...(scenario?.steps ?? []), ...(scenario?.checkpoints ?? [])].filter(countsEvents)
            .map((s: Json) => `GET ${s.get}#${s.name}`),
    );

/** A record's body as compared: the rows of an order-free read sorted by their canonical JSON. */
export const comparedBody = (key: string, body: Json, orderFree: Set<string>): Json =>
    orderFree.has(key) && Array.isArray(body) ? sortRows(body) : body;

const asList = (value: Json): Json[] => (Array.isArray(value) ? value : [value]);

/** Each entry is a subset of a distinct element of `list`, in the listed order (a subsequence). */
export const hasSubsequence = (list: Json, entries: Json[]): boolean => {
    if (!Array.isArray(list)) return false;
    let at = 0;
    for (const entry of entries) {
        while (at < list.length && !subset(entry, list[at])) at++;
        if (at === list.length) return false;
        at++;
    }
    return true;
};

/** The lower-case hex HMAC-SHA256 of a text. */
export const hmacHex = (secret: string, raw: string): string => createHmac('sha256', secret).update(raw).digest('hex');

const answerBytes = (answer: Answer): Uint8Array => answer.bytes ?? new TextEncoder().encode(answer.raw ?? '');

/** The 0.6 expectation keys (runner keys of 0.6, "Expectations"); null for a key they do not know. */
const v06Misses = (key: string, value: Json, answer: Answer): string[] | null => {
    const { body } = answer;
    const items: Json[] = Array.isArray(body?.items) ? body.items : [];
    const miss = (ok: boolean, what: string) => (ok ? [] : [what]);
    switch (key) {
        case 'some-items':
            return asList(value).flatMap((v) =>
                miss(items.some((item) => subset(v, item)), `some-items: none is ${canonical(v).slice(0, 300)}`)
            );
        case 'list-has':
            return Object.entries<Json>(value ?? {}).flatMap(([path, entries]) =>
                miss(
                    hasSubsequence(pathValue(body, path), asList(entries)),
                    `list-has ${path}: ${canonical(pathValue(body, path) ?? null).slice(0, 600)}`,
                )
            );
        case 'distinct': {
            const seen = new Set(items.map((item) => canonical(pathValue(item, String(value?.at)) ?? null)));
            return miss(seen.size === Number(value?.count), `distinct ${value?.at}: ${seen.size}`);
        }
        case 'items-count':
            return miss(
                Array.isArray(body?.items) && body.items.length === Number(value),
                `items-count ${Array.isArray(body?.items) ? body.items.length : 'no items'}`,
            );
        case 'pages-equal':
            if (typeof answer.pages === 'string') return [`pages-equal: ${answer.pages}`];
            return miss(
                answer.pages !== undefined && canonical(answer.pages) === canonical(body?.items ?? null),
                `pages-equal: ${answer.pages === undefined ? 'not read' : `${answer.pages.length} paged rows differ`}`,
            );
        case 'csv':
            return csvMisses(answerBytes(answer), value ?? {});
        case 'zip':
            return zipMisses(answerBytes(answer), value ?? {});
        case 'pdf-text': {
            if (answer.pdfText === undefined) return ['pdf-text: no text extracted (not a PDF)'];
            return asList(value).flatMap((t) =>
                miss(answer.pdfText!.includes(String(t)), `pdf-text: no ${JSON.stringify(t)}`)
            );
        }
        case 'header-contains':
            return Object.entries<Json>(value ?? {}).flatMap(([name, text]) => {
                const got = answer.headers?.[name.toLowerCase()];
                return miss(
                    got !== undefined && got.includes(String(text)),
                    `header-contains ${name}: ${JSON.stringify(got ?? null)}`,
                );
            });
        case 'signed': {
            const header = String(value?.header ?? '').toLowerCase();
            const bad = items.filter((item) =>
                item?.headers?.[header] !== hmacHex(String(value?.secret ?? ''), String(item?.raw ?? ''))
            );
            return miss(bad.length === 0, `signed: ${bad.length} of ${items.length} items without the signature`);
        }
        case 'same-trace':
            return miss(sameTrace(items, asList(value).map(String)), `same-trace: no chain ${canonical(value)}`);
    }
    return null;
};

/** The raw body of an earlier step or checkpoint of this run, by name (`same-as`). */
export type Earlier = (name: string) => string | undefined;

/** Why an answer misses its checkpoint's expectation; empty when it meets it. */
export const expectationMisses = (
    cp: Json,
    answer: Answer,
    sorted = true,
    earlier: Earlier = () => undefined,
): string[] => {
    const misses: string[] = [];
    const { status, body } = answer;
    const want = (ok: boolean, what: string) => {
        if (!ok) misses.push(what);
    };
    if (cp.absent !== undefined) {
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        for (const s of cp.absent) want(!text.includes(String(s)), `absent: found ${JSON.stringify(s)}`);
    }
    if (cp['log-contains'] !== undefined) {
        // `dev: logs` (step-keys-0.5 section 20): each text occurs, case-insensitive.
        const text = (typeof body === 'string' ? body : JSON.stringify(body)).toLowerCase();
        const list = Array.isArray(cp['log-contains']) ? cp['log-contains'] : [cp['log-contains']];
        for (const s of list) want(text.includes(String(s).toLowerCase()), `log-contains: no ${JSON.stringify(s)}`);
    }
    if (cp.contains !== undefined) {
        const rows = Array.isArray(body) ? body : [];
        const hit = rows.find((r: Json) => eventName(r) === String(cp.contains));
        want(hit !== undefined || JSON.stringify(body).includes(String(cp.contains)), `contains: no ${cp.contains}`);
        if (cp['field-is-id'] !== undefined) {
            want(looksLikeId(hit?.payload?.[cp['field-is-id']]), `field-is-id: ${cp['field-is-id']} is no id`);
        }
    }
    if (cp.count !== undefined) want(Array.isArray(body) && body.length === cp.count, `count: not ${cp.count}`);
    const expect = cp.expect;
    if (expect === undefined) return misses;
    if (cp.files !== undefined) {
        want(canonical(body) === canonical(expect), `files: ${canonical(body)} instead of ${expect}`);
        return misses;
    }
    if (typeof expect === 'number') {
        want(status === expect, `status ${status} instead of ${expect}`);
        return misses;
    }
    if (expect === 'ok') {
        want(status >= 200 && status < 300 && body?.ok !== false, `not ok (${status})`);
        return misses;
    }
    if (typeof expect === 'boolean') {
        const value = isObject(body) && 'value' in body ? body.value : isObject(body) && 'ok' in body ? body.ok : body;
        want(value === expect, `answer ${canonical(body)} instead of ${expect}`);
        return misses;
    }
    if (!isObject(expect)) return [...misses, `unknown expectation ${canonical(expect)}`];
    const rows = rowsOf(body);
    const isEvents = String(cp.get ?? '').split('?')[0] === '_dev/events';
    for (const [key, value] of Object.entries<Json>(expect)) {
        if (key === 'status') want(status === value, `status ${status} instead of ${value}`);
        else if (key === 'code') {
            // An MCP tool result carries the door's envelope (runner keys of 0.6, "The MCP client").
            const code = body?.details?.errorCode ?? body?.envelope?.details?.errorCode;
            want(code === value, `code ${code}`);
        } else if (key === 'header') want(answer.headers?.[String(value).toLowerCase()] !== undefined, `no ${value}`);
        else if (key === 'headers') {
            for (const [name, v] of Object.entries<Json>(value ?? {})) {
                const got = answer.headers?.[name.toLowerCase()];
                want(
                    got === String(v),
                    `header ${name}: ${JSON.stringify(got ?? null)} instead of ${JSON.stringify(v)}`,
                );
            }
        } else if (key === 'no-headers') {
            for (const name of value ?? []) {
                const got = answer.headers?.[String(name).toLowerCase()];
                want(got === undefined, `header ${name} is there: ${JSON.stringify(got)}`);
            }
        } else if (key === 'body') want(subset(value, body), `body ${canonical(body ?? null).slice(0, 400)}`);
        else if (key === 'items') {
            const items = Array.isArray(body?.items) ? body.items : null;
            want(
                items !== null && items.length === value.length &&
                    value.every((v: Json, i: number) => subset(v, items[i])),
                `items ${canonical(items).slice(0, 600)}`,
            );
        } else if (key === 'claims') {
            for (const [field, claims] of Object.entries<Json>(value ?? {})) {
                const payload = jwtPayload(body?.[field]);
                for (const [claim, v] of Object.entries<Json>(claims ?? {})) {
                    want(
                        canonical(payload?.[claim] ?? null) === canonical(v),
                        `claims ${field}.${claim} ${canonical(payload?.[claim] ?? null)}`,
                    );
                }
            }
        } else if (key === 'same-as') {
            const other = earlier(String(value));
            want(other !== undefined && other === (answer.raw ?? ''), `same-as ${value}: the bodies differ`);
        } else if (key === 'empty-body') {
            want(((answer.raw ?? '') === '') === (value === true), `empty-body: ${JSON.stringify(answer.raw ?? '')}`);
        } else if (key === 'exit') want(answer.exit === value, `exit ${answer.exit} instead of ${value}`);
        else if (key === 'output-contains') {
            for (const text of asList(value)) {
                want((answer.output ?? '').includes(String(text)), `output-contains: no ${JSON.stringify(text)}`);
            }
        } else if (RESERVED.has(key) && v06Misses(key, value, answer) !== null) {
            for (const m of v06Misses(key, value, answer)!) want(false, m);
        } else if (key === 'field' || key === 'rule') {
            if (key === 'rule' && expect.field !== undefined) continue;
            const hit = issuesOf(body).some((i) =>
                (expect.field === undefined || issueField(i) === expect.field) &&
                (expect.rule === undefined || i.rule === expect.rule)
            );
            want(hit, `no issue ${expect.field ?? '*'}/${expect.rule ?? '*'}`);
        } else if (key === 'fields') {
            for (const f of value) {
                const [field, rule] = isObject(f) ? [f.field, f.rule] : [f, undefined];
                const hit = issuesOf(body).some((i) =>
                    issueField(i) === field && (rule === undefined || i.rule === rule)
                );
                want(hit, `no issue ${field}${rule === undefined ? '' : '/' + rule}`);
            }
        } else if (key === 'total') want(body?.total === value, `total ${body?.total} instead of ${value}`);
        else if (key === 'ids') {
            const got = rows.map((r) => r?.id);
            const [a, b] = sorted ? [got, value] : [[...got].sort(), [...value].sort()];
            want(canonical(a) === canonical(b), `ids ${canonical(got)} instead of ${canonical(value)}`);
        } else if (key === 'rows') {
            for (const row of value) {
                const mine = rows.find((r) => r?.id === row.id);
                want(subset(row, mine), `row ${row.id}: ${canonical(mine ?? null)}`);
            }
        } else if (key === 'events' && typeof value === 'number' && !isEvents) {
            const list = Array.isArray(body) ? body : Array.isArray(body?.events) ? body.events : null;
            want(
                list?.length === value,
                `events ${list?.length ?? canonical(body?.events ?? null)} instead of ${value}`,
            );
        } else if (key.startsWith('first-')) {
            const got = rows[0]?.[key.slice('first-'.length)];
            want(canonical(got ?? null) === canonical(value), `${key} ${canonical(got ?? null)}`);
        } else if (isEvents && !RESERVED.has(key)) {
            // Oldest first; each entry is a subset of the event's payload and metadata (0004 section 8).
            const seen = (Array.isArray(body) ? body : []).filter((r: Json) => eventName(r) === key).reverse();
            const views = seen.map((r: Json) => ({ ...(r.payload ?? {}), ...(r.metadata ?? {}) }));
            // A number is how many events of that name there are.
            want(
                typeof value === 'number'
                    ? views.length === value
                    : views.length === value.length && value.every((v: Json, i: number) => subset(v, views[i])),
                `events ${key}: ${canonical(views)}`,
            );
        } else want(canonical(body?.[key]) === canonical(value), `${key} ${canonical(body?.[key] ?? null)}`);
    }
    return misses;
};

/** A case's own expectation: the status, the issue of its field, or the stored value the query answers. */
export const caseMisses = (row: Json, at: string[], answer: Answer, stored: Json | undefined): string[] => {
    const misses: string[] = [];
    if (row.fail !== undefined) {
        const status = row.status ?? 400;
        if (answer.status !== status) misses.push(`status ${answer.status} instead of ${status}`);
        if (status === 400) {
            const issue = issuesOf(answer.body).find((i) => issueField(i) === at.join('.'));
            if (issue?.rule !== row.fail) misses.push(`rule ${issue?.rule} instead of ${row.fail}`);
            if (row.message !== undefined && issue?.message !== row.message) {
                misses.push(`message ${JSON.stringify(issue?.message)}`);
            }
        }
        return misses;
    }
    if (answer.status !== 200) return [`status ${answer.status} instead of 200`];
    const value = expandValue(row.stored ?? row.value);
    const ok = isFileSpec(value) ? looksLikeId(stored) : canonical(stored ?? null) === canonical(value);
    if (!ok) misses.push(`stored ${canonical(stored ?? null)} instead of ${canonical(value)}`);
    return misses;
};

/** What two runs of one case must agree on: the status, and the rule and message of a refusal or the stored value. */
export const caseOutcome = (at: string[], answer: Answer, stored: Json | undefined): string => {
    const issue = issuesOf(answer.body).find((i) => issueField(i) === at.join('.'));
    return canonical({
        status: answer.status,
        rule: issue?.rule ?? null,
        message: issue?.message ?? null,
        stored: looksLikeId(stored) && String(stored).startsWith('file_') ? 'file id' : stored ?? null,
    });
};

/** Step 4 for the map form `capture: { NAME: field }` of a POST answer. */
export const captureFields = (captures: Captures, step: Json, answer: Json): Captures => {
    if (!isObject(step.capture)) return captures;
    const out = { ...captures };
    for (const [name, field] of Object.entries<Json>(step.capture)) {
        const value = pathValue(answer, String(field));
        if (typeof value === 'string') out[name] = value;
    }
    return out;
};

/** A dev answer's one string (`last-token`): the answer itself, or its single string field. */
export const devCapture = (captures: Captures, step: Json, answer: Json): Captures => {
    if (typeof step.capture !== 'string') return captures;
    const strings = typeof answer === 'string'
        ? [answer]
        : isObject(answer)
        ? Object.values(answer).filter((v) => typeof v === 'string')
        : [];
    return strings.length === 1 ? { ...captures, [step.capture]: strings[0] as string } : captures;
};

/**
 * Where a workspace-relative path of a scenario lives: in the workspace, or, for a scenario of the extra folder, in
 * the folder above it without the path's first segment (the repo name).
 */
export const locate = (rel: string, ws: string, extraRoot: string | null, exists: (p: string) => boolean): string => {
    const inWs = `${ws}/${rel}`;
    if (exists(inWs) || extraRoot === null) return inWs;
    const rest = rel.split('/').slice(1).join('/');
    const inExtra = `${extraRoot}/${rest}`;
    return exists(inExtra) ? inExtra : inWs;
};
