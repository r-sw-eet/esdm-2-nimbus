import { parseMapping } from './documentLoader.ts';
import { authFindings } from './nameGate.ts';
import type { AuthConfig, AuthFile, Findings, RateLimitsFile } from './types.ts';

// `auth.yaml` (0004 section 2, 0011, 0004 section 10): where it is found, what it holds, and the lint of
// 0004 E5 and 0011 E1, E2.

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

export const AUTH_FILE = 'auth.yaml';
export const DEFAULT_CLAIMS = { subject: 'sub', tenant: 'tenant', actors: 'roles' };
export const ACCESS_MINUTES_DEFAULT = 15;
export const REFRESH_DAYS_DEFAULT = 30;
const ENV_REF = /^\$\{[A-Z][A-Z0-9_]*\}$/;
const MODES = ['key', 'issuer', 'issue'] as const;
const ISSUE_KEYS = ['privateKey', 'accessMinutes', 'refreshDays', 'passkeys'];

/** The env var a `${NAME}` value reads, or null for a literal. */
export const envName = (value: string | null): string | null => {
    const match = /^\$\{([A-Z][A-Z0-9_]*)\}$/.exec(value ?? '');
    return match === null ? null : match[1];
};

/**
 * Finds `auth.yaml` beside the model: `<model>/../auth.yaml` or `<model>/../wiring/auth.yaml`, or the file the
 * config names. Two candidates at once are an error, so the app never reads another file than the author meant.
 * The lint reads the findings of the content again with {@linkcode readAuth}.
 */
export const loadAuth = async (modelDir: string, explicit: string | null): Promise<AuthFile> => {
    const none: AuthFile = { path: null, raw: null, config: null };
    const exists = (path: string) => Deno.stat(path).then((i) => i.isFile, () => false);
    let path: string;
    if (explicit !== null) {
        if (!(await exists(explicit))) throw new Error(`the auth file "${explicit}" does not exist`);
        path = explicit;
    } else {
        const found = [];
        for (const candidate of [`${modelDir}/../${AUTH_FILE}`, `${modelDir}/../wiring/${AUTH_FILE}`]) {
            if (await exists(candidate)) found.push(candidate);
        }
        if (found.length === 0) return none;
        if (found.length > 1) throw new Error(`two auth files, ${found.join(' and ')}; keep one`);
        path = found[0];
    }
    const raw = parseMapping(await Deno.readTextFile(path), AUTH_FILE);
    // R15-68: env names and claim paths reach the app's config and keys; this runs with or without the lint.
    const refused = authFindings(raw, AUTH_FILE);
    if (refused.length > 0) throw new Error(refused.join('\n'));

    return { path, raw, config: readAuth(raw).config };
};

/** RATE_LIMITS_FILE (R16-9): the rate settings beside the model, found as `auth.yaml` is. */
export const RATE_LIMITS_FILE = 'rate-limits.yaml';

/**
 * Finds `rate-limits.yaml` beside the model: `<model>/../rate-limits.yaml` or `<model>/../wiring/rate-limits.yaml`,
 * or the file the CLI names. Two candidates at once are an error. Only read here; the 0.5 lint checks the content.
 */
export const loadRateLimits = async (modelDir: string, explicit: string | null): Promise<RateLimitsFile> => {
    const exists = (path: string) => Deno.stat(path).then((i) => i.isFile, () => false);
    let path: string;
    if (explicit !== null) {
        if (!(await exists(explicit))) throw new Error(`the rate limits file "${explicit}" does not exist`);
        path = explicit;
    } else {
        const found = [];
        for (const candidate of [`${modelDir}/../${RATE_LIMITS_FILE}`, `${modelDir}/../wiring/${RATE_LIMITS_FILE}`]) {
            if (await exists(candidate)) found.push(candidate);
        }
        if (found.length === 0) return { path: null, raw: null };
        if (found.length > 1) throw new Error(`two rate limits files, ${found.join(' and ')}; keep one`);
        path = found[0];
    }
    return { path, raw: parseMapping(await Deno.readTextFile(path), RATE_LIMITS_FILE) };
};

/** The config of a parsed `auth.yaml`, null when it breaks 0004 E5 or 0011 E1, E2; the findings say why. */
export const readAuth = (raw: Rec): Findings & { config: AuthConfig | null } => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const auth = rec(raw['auth']);
    const at = (code: string, message: string) => errors.push(`${code}: ${AUTH_FILE}: ${message}`);
    for (const key of Object.keys(raw).filter((k) => k !== 'auth')) at('0004-E5', `the key "${key}" is not auth`);
    // `hosts`: the host platforms of the 0011 amendment (R17-1); its lint is 0011-E3 to E7 of src/lint/v06/hostAuth.ts.
    for (
        const key of Object.keys(auth).filter((k) => ![...MODES, 'audience', 'claims', 'logout', 'hosts'].includes(k))
    ) {
        at('0004-E5', `auth has the unknown key "${key}"`);
    }
    const modes = MODES.filter((m) => auth[m] != null);
    if (modes.length !== 1) {
        at('0004-E5', `auth holds ${modes.length === 0 ? 'none' : modes.join(' and ')} of key, issuer, issue; one`);
    }
    const audience = auth['audience'];
    if (typeof audience !== 'string' || audience.trim() === '') at('0004-E5', 'auth has no audience');

    const issuer = auth['issuer'];
    if (issuer != null && !(typeof issuer === 'string' && (ENV_REF.test(issuer) || isHttpsUrl(issuer)))) {
        at('0011-E1', `the issuer "${issuer}" is not an absolute HTTPS URL or a \${ENV_NAME} reference`);
    }
    const key = auth['key'];
    if (key != null && (typeof key !== 'string' || key.trim() === '')) at('0004-E5', 'the key is not a text');
    const issue = rec(auth['issue']);
    if (auth['issue'] != null) {
        for (const k of Object.keys(issue).filter((k) => !ISSUE_KEYS.includes(k))) {
            at('0004-E5', `issue has the unknown key "${k}"`);
        }
        if (typeof issue['privateKey'] !== 'string' || issue['privateKey'] === '') {
            at('0004-E5', 'issue has no privateKey');
        }
        for (const k of ['accessMinutes', 'refreshDays']) {
            if (issue[k] != null && !(Number.isInteger(issue[k]) && Number(issue[k]) > 0)) {
                at('0004-E5', `issue.${k} is not a whole number above 0`);
            }
        }
    }
    const claims = { ...DEFAULT_CLAIMS };
    for (const [name, value] of Object.entries(rec(auth['claims']))) {
        // R16-36: the factor rule is no claim path; the 0.5 lint checks it.
        if (name === 'factor') continue;
        if (!(name in DEFAULT_CLAIMS)) {
            at('0004-E5', `claims has the unknown key "${name}" (subject, tenant, actors)`);
            continue;
        }
        const path = String(value ?? '');
        if (path === '' || path.split('.').some((segment) => segment.trim() === '')) {
            at('0011-E2', `the claim path of ${name} "${path}" is empty or has an empty segment`);
            continue;
        }
        if (path === 'act' || path.startsWith('act.')) {
            at('0004-E5', `the claim of ${name} is "act", the delegation claim of RFC 8693`);
            continue;
        }
        claims[name as keyof typeof claims] = path;
    }

    if (errors.length > 0) return { errors, warnings, config: null };
    const mode = modes[0];
    return {
        errors,
        warnings,
        config: {
            mode,
            key: mode === 'key' ? String(key) : null,
            issuer: mode === 'issuer' ? String(issuer) : null,
            issue: mode === 'issue'
                ? {
                    privateKey: String(issue['privateKey']),
                    accessMinutes: Number(issue['accessMinutes'] ?? ACCESS_MINUTES_DEFAULT),
                    refreshDays: Number(issue['refreshDays'] ?? REFRESH_DAYS_DEFAULT),
                }
                : null,
            audience: String(audience),
            claims,
            // The keys of 0.5 only where the file has them, so a 0.4 file reads as before.
            ...present('factor', rec(auth['claims'])['factor']),
            ...present('passkeys', mode === 'issue' ? issue['passkeys'] : undefined),
            ...present('logout', auth['logout']),
            ...(auth['hosts'] == null ? {} : { hosts: Array.isArray(auth['hosts']) ? auth['hosts'].map(rec) : [] }),
        },
    };
};

/** A 0.5 key as written, for the lint and the parts; nothing when absent. */
const present = (name: string, value: unknown): Record<string, Rec> => (value == null ? {} : { [name]: rec(value) });

const isHttpsUrl = (text: string): boolean => {
    try {
        return new URL(text).protocol === 'https:';
    } catch {
        return false;
    }
};
