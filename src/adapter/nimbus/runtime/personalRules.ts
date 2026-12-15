// The rules of the personal data export (0019) that need no store: the Accept rule, the subject bucket, the masking of
// an event and the source of a value. Without imports, so the generator's tests run them as the app does.

/** PERSONAL_EXPORT_RATE: 3 exports per hour, burst 3, per subject and caller (R17-129). */
export const PERSONAL_EXPORT_RATE = { count: 3, windowS: 3_600, burst: 3 };
/** PERSONAL_EXPORT_SYNC_MAX_ROWS: chain rows plus index rows above which the export is a job. */
export const PERSONAL_EXPORT_SYNC_MAX_ROWS = 5_000;
/** PERSONAL_EXPORT_SYNC_MAX_BYTES: file bytes of a ZIP above which the export is a job. */
export const PERSONAL_EXPORT_SYNC_MAX_BYTES = 50_000_000;
/** PERSONAL_EXPORT_MAX_MS: a synchronous document stops here, without `"complete": true`. */
export const PERSONAL_EXPORT_MAX_MS = 300_000;

export type ExportFormat = 'json' | 'zip';

/** The class of one data field (0003), as the audit model lists it. */
export type FieldClass = 'none' | 'personal' | 'secret' | 'custom';

/** A stored event as the audit reads it (runtime audit.ts). */
export interface StoredEvent {
    id: string;
    time: string;
    type: string;
    subject: string;
    data: Record<string, unknown>;
    caller: Record<string, unknown> | null;
    key: string | null;
}

/** One event type of the model with its data fields in schema order. */
export interface EventFields {
    name: string;
    fields: readonly (readonly [string, FieldClass])[];
}

/** One row of `personal_events` written with an event. */
export interface ChainValue {
    subject: string;
    data: Record<string, unknown>;
}

/** The id a store subject names: its last part. */
export const recordId = (subject: string): string => subject.slice(subject.lastIndexOf('/') + 1);

/** R17-122: `application/json` (also absent, `*\/*`, `application/*`) or `application/zip`; null for any other. */
export const formatOf = (accept: string | null): ExportFormat | null => {
    if (accept === null || accept.trim() === '') return 'json';
    const ranked = accept.split(',').map((entry, at) => {
        const [type, ...params] = entry.trim().split(';');
        const q = params.map((p) => /^\s*q=([0-9.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
        return { type: type.trim().toLowerCase(), q: q === undefined ? 1 : Number(q), at };
    }).filter((e) => e.type !== '' && e.q > 0).sort((a, b) => b.q - a.q || a.at - b.at);
    for (const { type } of ranked) {
        if (type === 'application/zip') return 'zip';
        if (type === 'application/json' || type === 'application/*' || type === '*/*') return 'json';
    }
    return null;
};

// ---- the subject bucket (R17-129), held by the main isolate --------------------------------------------------------

type Bucket = { tokens: number; at: number };
const buckets = new Map<string, Bucket>();
const EPSILON = 1e-9;

/** One take from the bucket `personal-data|subject|<subject>|<caller>`: 0 when passed, else the seconds to wait. */
export const takeSubjectToken = (key: string, now: number, rate = PERSONAL_EXPORT_RATE): number => {
    const perMs = rate.count / (rate.windowS * 1000);
    for (const [k, b] of buckets) {
        if (Math.min(rate.burst, b.tokens + (now - b.at) * perMs) >= rate.burst && now - b.at >= rate.windowS * 1000) {
            buckets.delete(k);
        }
    }
    const old = buckets.get(key);
    const tokens = old === undefined ? rate.burst : Math.min(rate.burst, old.tokens + (now - old.at) * perMs);
    if (tokens >= 1 - EPSILON) {
        buckets.set(key, { tokens: tokens - 1, at: now });
        return 0;
    }
    buckets.set(key, { tokens, at: now });
    return Math.max(1, Math.ceil((1 - tokens) / perMs / 1000 - EPSILON));
};

const MASKED = { masked: true };
const ERASED = { erased: true };
const SECRET = { secret: true };

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

/** `self`, `system` or `other`: who wrote a value (R17-124). */
export const sourceOf = (caller: Record<string, unknown> | null, subject: string): 'self' | 'system' | 'other' =>
    typeof caller?.system === 'string' ? 'system' : caller?.subject === subject ? 'self' : 'other';

/**
 * The data of one event as the export shows it (R17-126): `none` as stored, the subject's own personal and custom
 * values joined (erased when gone), every other person's value masked, a secret `{"secret": true}`; the same for
 * every reader.
 */
export const eventData = (
    event: StoredEvent,
    type: EventFields,
    rows: readonly ChainValue[],
    subject: string,
): Record<string, unknown> => {
    const data: Record<string, unknown> = {};
    const own = recordId(event.subject) === subject;
    for (const [field, cls] of type.fields) {
        if (!(field in event.data)) continue;
        const stored = event.data[field];
        if (cls === 'none') data[field] = stored;
        else if (cls === 'secret') data[field] = SECRET;
        else if (cls === 'personal') {
            const ref = isObject(stored) && typeof stored['$personal'] === 'string' ? stored['$personal'] : null;
            if (ref !== subject) data[field] = MASKED;
            else {
                const row = rows.find((r) => r.subject === subject && field in r.data);
                data[field] = row === undefined ? ERASED : row.data[field];
            }
        } else {
            const prefix = recordId(event.subject) + '/';
            const values: Record<string, unknown> = {};
            for (const row of rows.filter((r) => r.subject.startsWith(prefix))) {
                values[row.subject.slice(prefix.length)] = own ? row.data.value : MASKED;
            }
            data[field] = values;
        }
    }
    return data;
};

/** The subject segment of the export record: base64url, which every store takes in a subject. */
export const recordSegment = (text: string): string =>
    btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, '-').replace(/\//g, '_')
        .replace(/=+$/, '');
