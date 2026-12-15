// The field marks and document annotations of 0003, 0004, 0012, 0017 and the 0002 flags amendment, read from raw
// YAML. This module imports nothing of the model, so types.ts can use it.

export const NS = 'esdm-extensions.io/';

export const ANNOTATION = {
    actors: `${NS}actors`,
    access: `${NS}access`,
    rows: `${NS}rows`,
    actingAs: `${NS}acting-as`,
    roleAdmins: `${NS}role-admins`,
    grantable: `${NS}grantable`,
    needsConfirmed: `${NS}needs-confirmed`,
    signIn: `${NS}sign-in`,
    signInActors: `${NS}sign-in-actors`,
    forget: `${NS}forget`,
    upload: `${NS}upload`,
    uploadMax: `${NS}upload-max`,
    uploadStore: `${NS}upload-store`,
    file: `${NS}file`,
    flags: `${NS}flags`,
    when: `${NS}when`,
    rateLimit: `${NS}rate-limit`,
    rateBurst: `${NS}rate-burst`,
    rateKey: `${NS}rate-key`,
    challenge: `${NS}challenge`,
    needsFactor: `${NS}needs-factor`,
    audit: `${NS}audit`,
    auditAccess: `${NS}audit-access`,
    auditPersonal: `${NS}audit-personal`,
    auditCallers: `${NS}audit-callers`,
    auditCallersAccess: `${NS}audit-callers-access`,
    // 0.6 drafts: parsed by the model, read by their parts (R17-1, R17-139).
    schedule: `${NS}schedule`,
    runs: `${NS}runs`,
    runsOver: `${NS}runs-over`,
    mapping: `${NS}mapping`,
    delivers: `${NS}delivers`,
    webhookActors: `${NS}webhook-actors`,
    streamActors: `${NS}stream-actors`,
    streamAccess: `${NS}stream-access`,
    export: `${NS}export`,
    exportPdf: `${NS}export-pdf`,
    exportMax: `${NS}export-max`,
    column: `${NS}column`,
    import: `${NS}import`,
    importKey: `${NS}import-key`,
    personalExport: `${NS}personal-export`,
    personalExportAccess: `${NS}personal-export-access`,
    custom: `${NS}custom`,
    customErrors: `${NS}custom-errors`,
} as const;

/** The actor of `actors: [anonymous]`: it matches every caller, with or without a token (0004 amendment of 0.5). */
export const ANONYMOUS_ACTOR = 'anonymous';

/** RATE_WINDOWS (R16-5): the window of a rate limit in seconds. */
export const RATE_WINDOWS: Record<string, number> = { '1s': 1, '1m': 60, '1h': 3_600, '1d': 86_400 };

/** `rate-key` kinds (R16-7). */
export const RATE_KEYS = ['caller', 'tenant', 'address'] as const;
export type RateKeyKind = typeof RATE_KEYS[number];

/** `<count>/<window>` as count and window seconds; null when it is no limit (a count of at least 1, a known window). */
export const parseRateLimit = (text: string | null): { count: number; windowS: number } | null => {
    const match = /^\s*(\d+)\s*\/\s*(\w+)\s*$/.exec(text ?? '');
    if (match === null || Number(match[1]) < 1 || !Object.hasOwn(RATE_WINDOWS, match[2])) return null;
    return { count: Number(match[1]), windowS: RATE_WINDOWS[match[2]] };
};

/** `rate-burst`: a whole number of at least 1; null otherwise. */
export const parseRateBurst = (text: string | null): number | null =>
    /^\s*\d+\s*$/.test(text ?? '') && Number(text) >= 1 ? Number(text) : null;

/** `rate-key`: a comma list of caller, tenant, address without repeats; null when an entry is none of them. */
export const parseRateKey = (text: string | null): RateKeyKind[] | null => {
    const kinds = names(text);
    if (kinds.length === 0 || new Set(kinds).size !== kinds.length) return null;
    return kinds.every((k) => (RATE_KEYS as readonly string[]).includes(k)) ? kinds as RateKeyKind[] : null;
};

export type DataClass = 'none' | 'personal' | 'secret';
export const DATA_CLASSES: DataClass[] = ['none', 'personal', 'secret'];
export type SecretKind = 'hash' | 'encrypt';
export const SECRET_KINDS: SecretKind[] = ['hash', 'encrypt'];
export type SignInMark = 'name' | 'password' | 'tenant' | 'actors';
export const SIGN_IN_MARKS: SignInMark[] = ['name', 'password', 'tenant', 'actors'];
export type UploadKind = 'image' | 'document' | 'any';
export const UPLOAD_KINDS: UploadKind[] = ['image', 'document', 'any'];
export type UploadStore = 'local' | 'minio' | 's3';
export const UPLOAD_STORES: UploadStore[] = ['local', 'minio', 's3'];

/** MB = 1 000 000 bytes (0012 §1). */
export const UPLOAD_MAX_DEFAULT = 10_000_000;
export const UPLOAD_MAX_LIMIT = 100_000_000;

const UNITS: Record<string, number> = { B: 1, KB: 1_000, MB: 1_000_000, GB: 1_000_000_000 };

/** `500KB`, `5MB` in bytes; null when the text is no size with a unit. */
export const parseSize = (text: unknown): number | null => {
    const match = /^\s*(\d+)\s*(B|KB|MB|GB)\s*$/.exec(String(text ?? ''));
    return match === null ? null : Number(match[1]) * UNITS[match[2]];
};

/** A comma list of names; empty items are dropped. */
export const names = (value: string | null | undefined): string[] =>
    value == null ? [] : value.split(',').map((n) => n.trim()).filter((n) => n !== '');

/** `"true"` or `"false"` as a boolean, else null. */
export const flag = (value: string | null | undefined): boolean | null =>
    value === 'true' ? true : value === 'false' ? false : null;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

/** The annotations a property carries under its own `metadata.annotations` (0012). */
export const propertyAnnotations = (schema: Rec): Record<string, string> =>
    Object.fromEntries(
        Object.entries(rec(rec(schema['metadata'])['annotations'])).map(([k, v]) => [k, String(v)]),
    );

/** 0012: a read model column marked `esdm-extensions.io/file: "true"` holds file ids (R15-65). */
export const holdsFile = (schema: Rec): boolean => propertyAnnotations(schema)[ANNOTATION.file] === 'true';

/** One mark of a property as text, or null. */
export const markOf = (schema: Rec, key: string): string | null => {
    const value = schema[key];
    return value == null ? null : String(value);
};

/** The 0003 `x-custom-fields` value: `{ endEvents: [...] }`; null when the property has none. */
export interface CustomFieldsSpec {
    endEvents: string[];
}

export const customFieldsOf = (schema: Rec): CustomFieldsSpec | null => {
    if (!Object.hasOwn(schema, 'x-custom-fields')) return null;
    const ends = rec(schema['x-custom-fields'])['endEvents'];
    return { endEvents: Array.isArray(ends) ? ends.map(String) : [] };
};

/** An upload field of a command: from the 0012 annotation, or a 0017 `file` / `image` type. */
export interface UploadSpec {
    kind: UploadKind;
    /** The limit in bytes; UPLOAD_MAX_DEFAULT when none is declared. */
    maxBytes: number;
    /** Whether the model gave the limit (0012 W1 warns when not). */
    declaredMax: boolean;
}

export const uploadOf = (schema: Rec): UploadSpec | null => {
    const annotations = propertyAnnotations(schema);
    const kind = annotations[ANNOTATION.upload];
    const fieldType = schema['x-field-type'];
    if (kind !== undefined) {
        const max = annotations[ANNOTATION.uploadMax];
        return {
            kind: (UPLOAD_KINDS as string[]).includes(kind) ? kind as UploadKind : 'any',
            maxBytes: parseSize(max) ?? UPLOAD_MAX_DEFAULT,
            declaredMax: max !== undefined,
        };
    }
    if (fieldType === 'file' || fieldType === 'image') {
        const max = schema['x-upload-max'];
        const declared = fieldType === 'image' ? 'image' : String(schema['x-kind'] ?? 'any');
        return {
            kind: (UPLOAD_KINDS as string[]).includes(declared) ? declared as UploadKind : 'any',
            maxBytes: parseSize(max) ?? UPLOAD_MAX_DEFAULT,
            declaredMax: max !== undefined,
        };
    }
    return null;
};
