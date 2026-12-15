// External systems (proposal 0010): the outbound request with its retry, the inbound token check.
// @v06 {

import { type Attributes, count, span } from '../shared/telemetry.ts';
// @v06 }

export type Rec = Record<string, unknown>;

/** The capability has no call in the wiring files; nothing silently does nothing. */
export class NotWired extends Error {}

/** A call that did not pass; `transient` only when no attempt got an answer that counts. */
export class CallFailed extends Error {
    constructor(message: string, readonly transient: boolean) {
        super(message);
        this.name = 'CallFailed';
    }
}

/** A failed call is tried once more by its handler before the failure is logged. */
export const HANDLER_ROUNDS = 2;
export const HANDLER_ROUND_PAUSE_MS = 1000;
/** The whole call, its answer read to the end. */
export const OUTBOUND_TIMEOUT_MS = 10_000;

/** The system is overloaded or being deployed: a later attempt gets past it, like one without an answer. */
export const TRANSIENT_STATUSES: readonly number[] = [429, 502, 503, 504];

/** How much of an answer a log line holds when the wiring asks for it. */
export const LOGGED_ANSWER_CHARS = 2000;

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

const WORDS: [string, RegExp][] = [
    ['timeout', /timed? ?out/i],
    ['dns', /dns|lookup|resolve|invalid url/i],
    ['tls', /tls|ssl|certificate|handshake/i],
    ['refused', /refused|unreachable/i],
];

/** One word for an attempt without a whole answer. The text of the client holds the filled URL, so it is never told. */
const wordFor = (error: unknown, status: number): string => {
    if (status > 0) return 'broken-answer';
    const texts: string[] = [];
    for (let e = error as Error | undefined; e !== undefined && texts.length < 8; e = e.cause as Error | undefined) {
        // Without the URL: a host such as tls.example.org is no reason.
        texts.push(`${e.name} ${e.message}`.replace(/\S+:\/\/\S+/g, ''));
    }
    return WORDS.find(([, pattern]) => texts.some((text) => pattern.test(text)))?.[0] ?? 'reset';
};

// @v06 {
/** R17-81, R17-83: one span and one count per attempt; never a path, a body, a header value or a credential. */
const attemptSpan =
    (call: { system: string; capability: string; method: string }, attempt: number) =>
    (url: string, init: RequestInit): Promise<Response> => {
        const host = URL.canParse(url) ? new URL(url).hostname : '';
        const base: Attributes = {
            'http.request.method': call.method,
            'server.address': host,
            'esdm.attempt': attempt,
        };
        const labels = { system: call.system, capability: call.capability };
        return span(`outbound ${call.system}.${call.capability}`, 'client', base, async (open) => {
            try {
                const response = await fetch(url, init);
                const outcome = response.status >= 200 && response.status < 300 ? 'sent' : 'failed';
                open.set({ 'http.response.status_code': response.status, 'esdm.outcome': outcome });
                count('esdm_outbound_total', { ...labels, outcome });
                return response;
            } catch (error) {
                open.set({ 'esdm.outcome': 'failed' });
                count('esdm_outbound_total', { ...labels, outcome: 'failed' });
                throw error;
            }
        });
    };

// @v06 }
/** The HTTP request with the declared retry; every attempt is one structured log line. */
export const send = async (
    call: {
        system: string;
        capability: string;
        method: string;
        /** The path as the wiring file has it, with its holes: what errors and logs may name. */
        path: string;
        url: string;
        /** The variable of the base URL; without one the URL is the path alone. */
        baseEnv: string;
        auth: Auth | null;
        times: number;
        backoffMs: number;
        logResponse: boolean;
    },
    body: Rec | null,
    idempotencyKey?: string,
): Promise<number> => {
    const name = `${call.system}.${call.capability} ${call.method} ${call.path}`;
    const missing = call.auth !== null && env(call.auth.env) === ''
        ? call.auth.env
        : call.url.startsWith('/')
        ? call.baseEnv
        : null;
    // A call that can only be refused, or that has no address, never leaves the app.
    if (missing !== null) {
        throw new CallFailed(`${name}: ${missing} is not set`, false);
    }
    let last = '';
    let counts = false;
    for (let attempt = 1; attempt <= call.times; attempt++) {
        let status = 0;
        try {
            // @v05only {
            // const response = await fetch(call.url, {
            // @v05only }
            const response = await attemptSpan(call, attempt)(call.url, { // @v06
                method: call.method,
                headers: idempotencyKey === undefined
                    ? headers(call.auth)
                    : { ...headers(call.auth), 'Idempotency-Key': idempotencyKey },
                ...(body === null ? {} : { body: JSON.stringify(body) }),
                // Another address never gets the body, the credential or the key of this one.
                redirect: 'manual',
                signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
            });
            status = response.status;
            if (!TRANSIENT_STATUSES.includes(status)) counts = true;
            // Only an answer that arrived whole counts as delivered; a cut-off body is an unknown
            // outcome, and the same Idempotency-Key keeps the retry of this attempt safe.
            const answer = await response.text();
            log({
                externalCall: `${call.system}.${call.capability}`,
                attempt,
                status,
                ...(call.logResponse
                    ? { answer: [...answer.slice(0, 2 * LOGGED_ANSWER_CHARS)].slice(0, LOGGED_ANSWER_CHARS).join('') }
                    : {}),
            });
            if (status >= 200 && status < 300) return status;
            last = `HTTP ${status}`;
        } catch (error) {
            last = wordFor(error, status);
            log({ externalCall: `${call.system}.${call.capability}`, attempt, status, error: last });
        }
        if (attempt < call.times) await new Promise((r) => setTimeout(r, call.backoffMs * attempt));
    }
    throw new CallFailed(`${name}: ${last}`, !counts);
};

/** Body values typed as the wiring declares them; a missing value stays null. */
export const asInt = (v: unknown): number | null => (v == null ? null : Math.trunc(Number(v)));
export const asNumber = (v: unknown): number | null => (v == null ? null : Number(v));
export const asString = (v: unknown): string | null => (v == null ? null : String(v));
export const asBool = (v: unknown): boolean | null => (v == null ? null : Boolean(v));

/** A value in the path of a call: one that would lead to another path is refused before anything is sent. */
export const segment = (name: string, value: unknown): string => {
    const text = value == null ? '' : String(value);
    if (['', '.', '..'].includes(text)) {
        throw new CallFailed(`the path value ${name} is ${JSON.stringify(text)}`, false);
    }
    return encodeURIComponent(text);
};

/** The base URL: `<SYSTEM>_BASE_URL` (or the file's own `${ENV}`) wins over a literal one. */
export const baseUrl = (envName: string, literal: string): string => (env(envName) || literal).replace(/\/+$/, '');

/** A handler whose constraint does not hold makes no call; the event is done. */
export const skipped = (handler: string, event: string, constraint: string): void =>
    log({ handler, event, skipped: constraint });

/** Runs a handler's calls after the event is stored; a failure is retried, then thrown to the subscription. */
export const runEffects = async (handler: string, effects: (() => Promise<unknown>)[]): Promise<void> => {
    for (const effect of effects) {
        for (let round = 1; round <= HANDLER_ROUNDS; round++) {
            try {
                await effect();
                break;
            } catch (error) {
                log({ handler, round, of: HANDLER_ROUNDS, error: String(error) });
                if (error instanceof NotWired || round === HANDLER_ROUNDS) throw error;
                await new Promise((r) => setTimeout(r, HANDLER_ROUND_PAUSE_MS));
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

/** Names the command of a webhook call like one of a reaction, so the event store knows a repeat of it. */
export const inboundCausation = (fingerprint: string): string => `inbound:${fingerprint}`;

/** The identity of a webhook call for `idempotent: true`: its path and its raw body. */
export const fingerprint = async (path: string, raw: Uint8Array<ArrayBuffer>): Promise<string> => {
    const bytes = new Uint8Array([...new TextEncoder().encode(path + '\n'), ...raw]);
    return hex(await crypto.subtle.digest('SHA-256', bytes));
};
