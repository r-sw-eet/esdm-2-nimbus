// External systems (proposal 0010): the outbound request with its retry, the inbound token check.

export type Rec = Record<string, unknown>;

/** The capability has no call in the wiring files; nothing silently does nothing. */
export class NotWired extends Error {}

/** A call that did not pass; `transient` only when no attempt reached the system: an answer without 2xx counts. */
export class CallFailed extends Error {
    constructor(message: string, readonly transient: boolean) {
        super(message);
        this.name = 'CallFailed';
    }
}

/** A failed call is tried once more by its handler before the failure is logged. */
export const HANDLER_ROUNDS = 2;

export type Auth = {
    readonly kind: string;
    readonly env: string;
    readonly header: string;
};

const env = (name: string): string => Deno.env.get(name) ?? '';

const headers = (auth: Auth | null): Record<string, string> => {
    const out: Record<string, string> = { 'Content-Type': 'application/json' };
    if (auth === null) return out;
    const secret = env(auth.env);
    if (auth.kind === 'bearer') out['Authorization'] = `Bearer ${secret}`;
    else if (auth.kind === 'basic') out['Authorization'] = `Basic ${btoa(secret)}`;
    else out[auth.header] = secret;
    return out;
};

const log = (line: Rec) => console.log(JSON.stringify(line));

/** The HTTP request with the declared retry; every attempt is one structured log line. */
export const send = async (
    call: {
        system: string;
        capability: string;
        method: string;
        url: string;
        auth: Auth | null;
        times: number;
        backoffMs: number;
    },
    body: Rec,
    idempotencyKey?: string,
): Promise<number> => {
    let last = '';
    let answered = false;
    for (let attempt = 1; attempt <= call.times; attempt++) {
        let status = 0;
        try {
            const response = await fetch(call.url, {
                method: call.method,
                headers: idempotencyKey === undefined
                    ? headers(call.auth)
                    : { ...headers(call.auth), 'Idempotency-Key': idempotencyKey },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10_000),
            });
            status = response.status;
            answered = true;
            // Only an answer that arrived whole counts as delivered; a cut-off body is an unknown
            // outcome, and the same Idempotency-Key keeps the retry of this attempt safe.
            const answer = await response.text();
            log({ externalCall: `${call.system}.${call.capability}`, attempt, status, answer });
            if (status >= 200 && status < 300) return status;
            last = `HTTP ${status}`;
        } catch (error) {
            last = answered ? `HTTP ${status} did not answer completely: ${String(error)}` : String(error);
            log({ externalCall: `${call.system}.${call.capability}`, attempt, status, error: last });
        }
        if (attempt < call.times) await new Promise((r) => setTimeout(r, call.backoffMs * attempt));
    }
    throw new CallFailed(
        `${call.system}.${call.capability} failed after ${call.times} attempt(s): ${last}`,
        !answered,
    );
};

/** Body values typed as the wiring declares them; a missing value stays null. */
export const asInt = (v: unknown): number | null => (v == null ? null : Math.trunc(Number(v)));
export const asNumber = (v: unknown): number | null => (v == null ? null : Number(v));
export const asString = (v: unknown): string | null => (v == null ? null : String(v));
export const asBool = (v: unknown): boolean | null => (v == null ? null : Boolean(v));

/** The base URL: `<SYSTEM>_BASE_URL` (or the file's own `${ENV}`) wins over a literal one. */
export const baseUrl = (envName: string, literal: string): string => (env(envName) || literal).replace(/\/+$/, '');

/** Runs a handler's calls after the event is stored; a failure is retried, then thrown to the subscription. */
export const runEffects = async (handler: string, effects: (() => Promise<unknown>)[]): Promise<void> => {
    for (const effect of effects) {
        for (let round = 1; round <= HANDLER_ROUNDS; round++) {
            try {
                await effect();
                break;
            } catch (error) {
                if (error instanceof NotWired) {
                    log({ handler, error: error.message });
                    break;
                }
                log({ handler, round, of: HANDLER_ROUNDS, error: String(error) });
                if (round === HANDLER_ROUNDS) throw error;
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
    }
};

const hex = (bytes: ArrayBuffer): string =>
    [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

const sameText = (a: string, b: string): boolean => {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
};

/** hmac: hex SHA-256 of the raw body under the secret (`sha256=` prefix accepted); bearer: the secret itself. */
export const signatureOk = async (
    kind: string,
    envName: string,
    given: string | undefined,
    raw: Uint8Array<ArrayBuffer>,
): Promise<boolean> => {
    const secret = env(envName);
    if (secret === '' || given === undefined || given === '') return false;
    if (kind === 'bearer') return sameText(given.startsWith('Bearer ') ? given.slice(7) : '', secret);
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const expected = hex(await crypto.subtle.sign('HMAC', key, raw));
    const value = (given.startsWith('sha256=') ? given.slice(7) : given).trim().toLowerCase();
    return sameText(value, expected);
};

/** The identity of a webhook call for `idempotent: true`: its path and its raw body. */
export const fingerprint = async (path: string, raw: Uint8Array<ArrayBuffer>): Promise<string> => {
    const bytes = new Uint8Array([...new TextEncoder().encode(path + '\n'), ...raw]);
    return hex(await crypto.subtle.digest('SHA-256', bytes));
};
