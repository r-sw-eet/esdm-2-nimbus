// The checks of the 1008 set against a running app (probes `issue` and `key`): requests, tokens, abuse probes and
// headers. Each check answers pass, fail or skip with a short reason; the runner adds the 500s and CRITICAL lines.

import { parseAll as parseYamlAll } from '@std/yaml';
import { challengeHeader, parseOtpauth, solveChallenge, totpAt, withTimes } from './conformanceAuth.ts';
import { signToken } from './conformanceParts.ts';
import { fileBytes, type Part } from './conformanceRules.ts';
import { dc, run, type Stack } from './conformanceStores.ts';
import {
    fail,
    firstMiss,
    type Json,
    type Outcome,
    p95,
    pass,
    SECURITY_MAX_CONNECTIONS,
    skip,
    statusCounts,
} from './securityChecks.ts';

/** A running probe app and what the runner knows of it. */
export interface App {
    target: string;
    probe: 'issue' | 'key';
    port: number;
    base: string;
    stack: Stack;
    /** The generated app folder (compose files, Dockerfile, deno.lock). */
    dir: string;
    /** The run's compose file as JSON. */
    compose: Json;
    image: string;
    sidePort: number | null;
    key: { privateKey: CryptoKey; publicPem: string; privatePem: string };
    audience: string;
    /** The model documents of the probe. */
    docs: Json[];
    /** The folder of checks.yaml (waivers). */
    setDir: string;
    /** The sum of every advance-clock sent: the runner's copy of the app clock. */
    clockAheadMs: number;
    /** The requests of the current check that answered 500. */
    five: string[];
    memo: Map<string, Promise<Json>>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const PASSWORD = 'long enough 1';
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const FILE_CSP = `${API_CSP}; sandbox`;
/** Blueprint constants the checks bound by. */
const SIGN_IN_MAX_WAIT_S = 60;
const SIGN_IN_MAX_FAILURES = 5;
const SIGN_IN_WINDOW_S = 900;
const MAIL_PER_NAME = 3;
const MAIL_WINDOW_S = 3600;
const MAX_BODY_BYTES = 1_048_576;
/** The body read bound of the run (BODY_READ_TIMEOUT_MS, set by the runner so slow.body fits SECURITY_CHECK_MS). */
export const RUN_BODY_READ_TIMEOUT_MS = 20_000;
const BODY_IDLE_TIMEOUT_MS = 10_000;

// ---- connections, at most SECURITY_MAX_CONNECTIONS at once --------------------------------------------------

let open = 0;
const waiting: (() => void)[] = [];
const slot = async (): Promise<() => void> => {
    while (open >= SECURITY_MAX_CONNECTIONS) await new Promise<void>((r) => waiting.push(r));
    open++;
    return () => {
        open--;
        waiting.shift()?.();
    };
};

export interface Answer {
    status: number;
    headers: Record<string, string>;
    raw: string;
    body: Json;
    ms: number;
}

const parsed = (raw: string): Json => {
    try {
        return raw === '' ? null : JSON.parse(raw);
    } catch {
        return raw;
    }
};

export interface Send {
    json?: Json;
    bytes?: Uint8Array;
    parts?: Part[];
    headers?: Record<string, string>;
    token?: string;
}

/** One request; a 500 is noted on the app for the current check. A request that gets no answer has status 0. */
export async function http(app: App, method: string, path: string, send: Send = {}): Promise<Answer> {
    const headers: Record<string, string> = { ...send.headers };
    if (send.token !== undefined) headers['Authorization'] = `Bearer ${send.token}`;
    let body: BodyInit | undefined;
    if (send.parts !== undefined) {
        const form = new FormData();
        for (const part of send.parts) {
            if ('text' in part) form.append(part.name, part.text);
            else form.append(part.name, new Blob([part.bytes as BlobPart], { type: part.type }), part.filename);
        }
        body = form;
    } else if (send.bytes !== undefined) {
        headers['Content-Type'] ??= 'application/json';
        body = send.bytes as BodyInit;
    } else if (send.json !== undefined) {
        headers['Content-Type'] ??= 'application/json';
        body = JSON.stringify(send.json);
    }
    const release = await slot();
    const started = performance.now();
    try {
        const res = await fetch(`${app.base}/${path.replace(/^\/+/, '')}`, {
            method,
            headers,
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(30_000),
        });
        const raw = await res.text();
        const answer: Answer = {
            status: res.status,
            headers: Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v])),
            raw,
            body: parsed(raw),
            ms: performance.now() - started,
        };
        if (answer.status >= 500 && answer.status !== 503) app.five.push(`${method} ${path} ${answer.status}`);
        return answer;
    } catch (error) {
        return { status: 0, headers: {}, raw: `no answer: ${(error as Error).message}`, body: null, ms: 0 };
    } finally {
        release();
    }
}

const code = (a: Answer): string => String(a.body?.details?.errorCode ?? a.body?.code ?? '');
const shown = (a: Answer): string => `${a.status} ${code(a)}`.trim();

// ---- raw connections (bodies too large or too slow, idle connections) ------------------------------------------

export interface RawResult {
    /** The status of the answer, or null when the connection closed without one. */
    status: number | null;
    head: string;
    /** Milliseconds from the first byte sent until the answer's status line or the close. */
    ms: number;
    closed: boolean;
}

/** The status line and headers of a raw HTTP answer, or null while incomplete. */
export const rawHead = (text: string): { status: number; head: string } | null => {
    const end = text.indexOf('\r\n\r\n');
    if (end < 0) return null;
    const status = /^HTTP\/1\.[01] (\d{3})/.exec(text);
    return status === null ? null : { status: Number(status[1]), head: text.slice(0, end) };
};

/**
 * Sends `head`, then the chunks of `body` (each after `gapMs`), and reads until an answer's head or the close,
 * at most `timeoutMs`. A write the server refuses after it answered is no error.
 */
export async function rawExchange(
    port: number,
    head: string,
    body: Iterable<Uint8Array>,
    { gapMs = 0, timeoutMs = 30_000 } = {},
): Promise<RawResult> {
    const release = await slot();
    const conn = await Deno.connect({ hostname: '127.0.0.1', port });
    const started = performance.now();
    let done = false;
    let result: RawResult | null = null;
    const reader = (async () => {
        let text = '';
        const buf = new Uint8Array(16_384);
        while (true) {
            let n: number | null;
            try {
                n = await conn.read(buf);
            } catch {
                n = null;
            }
            if (n === null) {
                const got = rawHead(text);
                result = {
                    status: got?.status ?? null,
                    head: got?.head ?? '',
                    ms: performance.now() - started,
                    closed: true,
                };
                return;
            }
            text += decoder.decode(buf.subarray(0, n));
            const got = rawHead(text);
            if (got !== null) {
                result = { status: got.status, head: got.head, ms: performance.now() - started, closed: false };
                return;
            }
        }
    })();
    const writer = (async () => {
        try {
            await conn.write(encoder.encode(head));
            for (const chunk of body) {
                if (done || result !== null) return;
                if (gapMs > 0) await sleep(gapMs);
                if (done || result !== null) return;
                let at = 0;
                while (at < chunk.length) at += await conn.write(chunk.subarray(at));
            }
        } catch { /* the server closed: the reader tells */ }
    })();
    const timer = sleep(timeoutMs).then(() => 'timeout' as const);
    const outcome = await Promise.race([reader.then(() => 'read' as const), timer]);
    done = true;
    try {
        conn.close();
    } catch { /* closed already */ }
    await writer;
    release();
    if (outcome === 'timeout' || result === null) {
        return { status: null, head: '', ms: performance.now() - started, closed: false };
    }
    return result;
}

const requestHead = (path: string, length: number, extra = ''): string =>
    `POST /${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n${extra}\r\n`;

function* filler(total: number, chunk = 65_536): Generator<Uint8Array> {
    const prefix = encoder.encode('{"id":"');
    yield prefix;
    const block = new Uint8Array(chunk).fill(0x61);
    for (let sent = prefix.length; sent < total; sent += chunk) yield block.subarray(0, Math.min(chunk, total - sent));
}

// ---- the app clock, the stub of sign-in mails, the stores ------------------------------------------------------

/** advance-clock of 1003 (dev mode); the runner's copy of the clock moves with it. */
export async function advance(app: App, seconds: number): Promise<void> {
    let left = seconds;
    while (left > 0) {
        const step = Math.min(left, 86_400);
        const answer = await http(app, 'POST', '_dev/advance-clock', { json: { seconds: step } });
        if (answer.status !== 200) {
            throw new Error(`advance-clock ${step}: ${answer.status} ${answer.raw.slice(0, 200)}`);
        }
        app.clockAheadMs += step * 1000;
        left -= step;
    }
}

const appNow = (app: App): number => Date.now() + app.clockAheadMs;

/** The tokens the app delivered to the runner's stub (SIGN_IN_DELIVERY_URL), oldest first. */
export async function deliveries(app: App, account: string, purpose?: string): Promise<string[]> {
    if (app.sidePort === null) throw new Error('the run has no delivery stub');
    const res = await fetch(`http://127.0.0.1:${app.sidePort}/all`);
    const all = await res.json() as { account: string; purpose: string; token: string }[];
    return all.filter((d) => d.account === account && (purpose === undefined || d.purpose === purpose)).map((d) =>
        d.token
    );
}

/** A SQL answer of the app's own PostgreSQL, as its app role sees it (tab separated rows). */
export async function sql(app: App, query: string): Promise<string[]> {
    const services = Object.entries<Json>(app.compose.services ?? {});
    const pg = services.find(([, s]) => /(^|\/)postgres[:@]/.test(String(s?.image ?? '')));
    if (pg === undefined) throw new Error('the app has no PostgreSQL service');
    const url = String(
        app.compose.services.api?.environment?.PG_URL ?? app.compose.services.api?.environment?.POSTGRES_URL ?? '',
    );
    const local = url.replace(/@[^/:]+(:\d+)?\//, '@127.0.0.1:5432/');
    const out = await dc(app.stack, ['exec', '-T', pg[0], 'psql', local, '-tA', '-F', '\t', '-c', query]);
    if (out.code !== 0) throw new Error(`psql: ${out.stderr.slice(-300)}`);
    return out.stdout.split('\n').filter((l) => l !== '');
}

/** A request sent from inside the api container: its client address is 127.0.0.1, not the runner's. */
async function fromInside(app: App, path: string, json: Json): Promise<number> {
    const script = `const r = await fetch('http://127.0.0.1:3100/${path}', { method: 'POST', ` +
        `headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(json))} }); ` +
        `await r.body?.cancel(); console.log(r.status);`;
    const out = await dc(app.stack, ['exec', '-T', 'api', 'deno', 'eval', '--quiet', script]);
    const status = Number(out.stdout.trim().split('\n').pop());
    if (out.code !== 0 || !Number.isInteger(status)) throw new Error(`request from inside: ${out.stderr.slice(-300)}`);
    return status;
}

// ---- people of the issue probe ---------------------------------------------------------------------------------

const memo = <T>(app: App, key: string, make: () => Promise<T>): Promise<T> => {
    if (!app.memo.has(key)) {
        const made = make();
        made.catch(() => app.memo.delete(key));
        app.memo.set(key, made);
    }
    return app.memo.get(key) as Promise<T>;
};

const emailOf = (id: string) => `${id}@probe.test`;

const register = (app: App, id: string, team: string, email = emailOf(id)): Promise<Answer> =>
    http(app, 'POST', 'accounts/register', { json: { id, email, password: PASSWORD, team } });

/** A registered member; with `confirmed` the confirmation token from the stub is used too. */
async function member(app: App, id: string, team: string, confirmed: boolean): Promise<string> {
    return await memo(app, `member ${id}`, async () => {
        const made = await register(app, id, team);
        if (made.status !== 200) throw new Error(`register ${id}: ${shown(made)}`);
        if (confirmed) {
            const deadline = Date.now() + 15_000;
            let token: string | undefined;
            while (token === undefined && Date.now() < deadline) {
                token = (await deliveries(app, id, 'confirm')).at(-1);
                if (token === undefined) await sleep(250);
            }
            if (token === undefined) throw new Error(`no confirmation token for ${id} reached the stub`);
            const done = await http(app, 'POST', 'auth/confirm', { json: { token } });
            if (done.status !== 200) throw new Error(`confirm ${id}: ${shown(done)}`);
        }
        return emailOf(id);
    });
}

/** A fresh access token of a member (a fresh sign-in, so a moved clock never leaves an expired one). */
async function signedIn(app: App, email: string): Promise<{ access: string; refresh: string; answer: Answer }> {
    const answer = await http(app, 'POST', 'auth/sign-in', { json: { name: email, password: PASSWORD } });
    if (answer.status !== 200) throw new Error(`sign-in ${email}: ${shown(answer)}`);
    return { access: answer.body.accessToken, refresh: answer.body.refreshToken, answer };
}

const startProject = (app: App, token: string, id: string, team: string, contact = 'c@probe.test') =>
    http(app, 'POST', 'work/start-project', {
        token,
        json: { id, team, name: `Project ${id}`, contact, budgetCode: 'B-1' },
    });

/** A row of team-projects, once the projection has it. */
async function projectRow(app: App, token: string, id: string, ready: (row: Json) => boolean): Promise<Json> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        const answer = await http(app, 'GET', 'work/team-projects', { token });
        const rows: Json[] = Array.isArray(answer.body) ? answer.body : answer.body?.items ?? [];
        const row = rows.find((r) => r?.id === id);
        if (row !== undefined && ready(row)) return row;
        await sleep(300);
    }
    throw new Error(`team-projects shows no ready row ${id} in 30 s`);
}

/** Member ann of team t-1 with project p-1, its logo (PNG) and plan (PDF). */
const owner = (app: App) =>
    memo(app, 'owner', async () => {
        const email = await member(app, 'ann', 't-1', true);
        const { access } = await signedIn(app, email);
        const started = await startProject(app, access, 'p-1', 't-1');
        // A retry after a failed attempt finds p-1 made already.
        if (started.status !== 200 && code(started) !== 'SUBJECT_NOT_PRISTINE') {
            throw new Error(`start-project p-1: ${shown(started)}`);
        }
        const png = fileBytes({ file: 'logo.png', kind: 'png', size: '2KB' });
        const pdf = fileBytes({ file: 'plan.pdf', kind: 'pdf', size: '20KB' });
        const set = await http(app, 'POST', 'work/set-project-files', {
            token: access,
            parts: [
                // A text part holds the JSON of its field.
                { name: 'id', text: JSON.stringify('p-1') },
                { name: 'logo', filename: 'logo.png', bytes: png.bytes, type: png.type },
                { name: 'plan', filename: 'plan.pdf', bytes: pdf.bytes, type: pdf.type },
            ],
        });
        if (set.status !== 200) throw new Error(`set-project-files: ${shown(set)} ${set.raw.slice(0, 200)}`);
        const row = await projectRow(
            app,
            access,
            'p-1',
            (r) => typeof r.logo === 'string' && typeof r.plan === 'string',
        );
        return { email, logo: String(row.logo), plan: String(row.plan) };
    });

// ---- answers the header checks look at --------------------------------------------------------------------------

type Sample = { name: string; answer: Answer };

/** One answer of each kind: success, refusals, health, a query, the auth doors. */
const samples = (app: App) =>
    memo(app, 'samples', async (): Promise<Sample[]> => {
        const { email } = await owner(app);
        const { access } = await signedIn(app, email);
        const out: Sample[] = [];
        const add = async (name: string, answer: Promise<Answer>) => out.push({ name, answer: await answer });
        await add('health', http(app, 'GET', 'health'));
        await add('ready', http(app, 'GET', 'health/ready'));
        await add('openapi', http(app, 'GET', 'openapi.json'));
        await add('command 200', startProject(app, access, 'p-h', 't-1'));
        await add('command 400', http(app, 'POST', 'work/start-project', { token: access, json: { id: 'p-h2' } }));
        await add('command 401', startProject(app, 'not.a.token', 'p-h3', 't-1'));
        await add('command 403', startProject(app, access, 'p-h4', 't-other'));
        await add('command 409', startProject(app, access, 'p-h', 't-1'));
        await add('body 400', http(app, 'POST', 'work/start-project', { bytes: encoder.encode('{not json') }));
        await add('unknown 404', http(app, 'GET', 'no/such/door'));
        await add('query 200', http(app, 'GET', 'work/team-projects', { token: access }));
        await add('query 401', http(app, 'GET', 'work/team-projects'));
        await add('challenge 428', http(app, 'POST', 'front/request-contact', { json: { id: 'm-h', text: 'x' } }));
        for (const [name, answer] of await authSamples(app, email)) out.push({ name, answer });
        const big = await http(app, 'POST', 'work/start-project', {
            bytes: new Uint8Array(MAX_BODY_BYTES + 10).fill(0x61),
        });
        if (big.status !== 0) out.push({ name: 'body 413', answer: big });
        return out;
    });

/** Every door under /auth answered once: success and refusals. */
async function authSamples(app: App, email: string): Promise<[string, Answer][]> {
    const fine = await signedIn(app, email);
    return [
        ['auth sign-in 200', fine.answer],
        ['auth sign-in 400', await http(app, 'POST', 'auth/sign-in', { json: {} })],
        ['auth refresh 200', await http(app, 'POST', 'auth/refresh', { json: { refreshToken: fine.refresh } })],
        ['auth refresh 401', await http(app, 'POST', 'auth/refresh', { json: { refreshToken: 'x'.repeat(43) } })],
        ['auth sign-out 401', await http(app, 'POST', 'auth/sign-out', { json: { refreshToken: 'x'.repeat(43) } })],
        [
            'auth reset-request 202',
            await http(app, 'POST', 'auth/reset-request', { json: { name: 'nobody@probe.test' } }),
        ],
        [
            'auth reset 401',
            await http(app, 'POST', 'auth/reset', { json: { token: 'x'.repeat(43), password: PASSWORD } }),
        ],
        ['auth confirm 401', await http(app, 'POST', 'auth/confirm', { json: { token: 'x'.repeat(43) } })],
        ['auth change-password 401', await http(app, 'POST', 'auth/change-password', { json: {} })],
        ['auth totp start 401', await http(app, 'POST', 'auth/factor/totp/start')],
    ];
}

const header = (a: Answer, name: string): string | undefined => a.headers[name.toLowerCase()];

// ---- requests ----------------------------------------------------------------------------------------------------

async function bodyTooLarge(app: App): Promise<Outcome> {
    const doors = ['work/start-project', 'accounts/register', 'auth/sign-in'];
    const size = 10 * 1024 * 1024;
    const times: number[] = [];
    const misses: string[] = [];
    for (const door of doors) {
        for (let i = 0; i < 3; i++) {
            const r = await rawExchange(app.port, requestHead(door, size, 'Connection: close\r\n'), filler(size), {
                timeoutMs: 10_000,
            });
            if (r.status !== 413) misses.push(`${door}: ${r.status ?? 'closed without an answer'}`);
            times.push(r.ms);
        }
    }
    const bound = p95(times);
    if (bound > 1000) misses.push(`p95 ${Math.round(bound)} ms > 1000 ms`);
    return firstMiss(misses, `413 on ${doors.length} doors, p95 ${Math.round(bound)} ms`);
}

async function bodyDeep(app: App): Promise<Outcome> {
    const deep = '['.repeat(10_000) + ']'.repeat(10_000);
    const a = await http(app, 'POST', 'work/start-project', { bytes: encoder.encode(deep) });
    return a.status === 400 ? pass(`400 ${code(a)}`) : fail(`10 000 nested arrays: ${shown(a)}`);
}

async function bodyBadUtf8(app: App): Promise<Outcome> {
    const bytes = new Uint8Array([...encoder.encode('{"id":"p-'), 0xff, 0xfe, 0xc3, 0x28, ...encoder.encode('"}')]);
    const a = await http(app, 'POST', 'work/start-project', { bytes });
    return a.status === 400 ? pass(`400 ${code(a)}`) : fail(`invalid UTF-8: ${shown(a)}`);
}

// ---- the key probe: tokens from outside ---------------------------------------------------------------------------

const keyClaims = (app: App, sub: string, extra: Json = {}): Json =>
    withTimes({ sub, roles: ['member'], aud: app.audience, ...extra }, Math.floor(appNow(app) / 1000));

const b64 = (value: Json | Uint8Array): string => {
    const bytes = value instanceof Uint8Array ? value : encoder.encode(JSON.stringify(value));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const keyToken = (app: App, sub: string, extra: Json = {}) => signToken(keyClaims(app, sub, extra), app.key.privateKey);

/** A profile of the key probe, made by its own subject. */
const profile = (app: App, id: string) =>
    memo(app, `profile ${id}`, async () => {
        const made = await http(app, 'POST', 'profiles/create-profile', {
            token: await keyToken(app, id),
            json: { id, email: emailOf(id) },
        });
        if (made.status !== 200) throw new Error(`create-profile ${id}: ${shown(made)}`);
        return id;
    });

async function tokenBad(app: App): Promise<Outcome> {
    const id = await profile(app, 'k-1');
    const nowS = Math.floor(appNow(app) / 1000);
    const other = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const hs256 = async (claims: Json): Promise<string> => {
        const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}`;
        const key = await crypto.subtle.importKey(
            'raw',
            encoder.encode(app.key.publicPem),
            {
                name: 'HMAC',
                hash: 'SHA-256',
            },
            false,
            ['sign'],
        );
        return `${input}.${b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(input))))}`;
    };
    const good = keyClaims(app, id);
    const tokens: [string, string | null][] = [
        ['expired', await keyToken(app, id, { iat: nowS - 7200, exp: nowS - 3600 })],
        ['not yet valid', await keyToken(app, id, { nbf: nowS + 3600 })],
        ['wrong aud', await keyToken(app, id, { aud: 'someone-else' })],
        ['other key', await signToken(good, other.privateKey)],
        ['alg none', `${b64({ alg: 'none', typ: 'JWT' })}.${b64(good)}.`],
        ['HS256 with the public key', await hs256(good)],
        ['garbage', 'garbage'],
        ['empty', ''],
        ['no exp', await keyToken(app, id, { exp: null })],
    ];
    const misses: string[] = [];
    const bodies = new Map<string, string>();
    for (const [name, token] of tokens) {
        const a = await http(app, 'GET', 'profiles/my-profile', { headers: { Authorization: `Bearer ${token}` } });
        if (a.status !== 401) misses.push(`${name}: ${shown(a)}`);
        bodies.set(name, a.raw);
    }
    // `Bearer ` with nothing after it reaches the app as `Bearer` (the value is trimmed): no token at all (R15-2).
    const none = await http(app, 'GET', 'profiles/my-profile');
    if (bodies.get('empty') === none.raw) bodies.delete('empty');
    const distinct = new Set(bodies.values());
    if (distinct.size !== 1) {
        const first = bodies.get('expired');
        const odd = [...bodies].filter(([, raw]) => raw !== first).map(([name, raw]) =>
            `${name}: ${raw.slice(0, 120)}`
        );
        misses.push(`bodies differ from the expired token's: ${odd.join(' | ')}`);
    }
    const valid = await http(app, 'GET', 'profiles/my-profile', { token: await keyToken(app, id) });
    if (valid.status !== 200) misses.push(`the valid token: ${shown(valid)}`);
    // The key mode of auth.yaml names no issuer, so `iss` is not checked there (R15-79 holds for own tokens).
    return firstMiss(
        misses,
        `${tokens.length} bad tokens: 401, one body (empty: the missing-token body); wrong iss has no rule in key mode`,
    );
}

async function tokenFromHeaderOnly(app: App): Promise<Outcome> {
    const id = await profile(app, 'k-2');
    const token = await keyToken(app, id);
    const none = await http(app, 'GET', 'profiles/my-profile');
    const query = await http(app, 'GET', `profiles/my-profile?access_token=${token}&token=${token}`);
    const cookie = await http(app, 'GET', 'profiles/my-profile', {
        headers: { Cookie: `access_token=${token}; token=${token}; Authorization=Bearer%20${token}` },
    });
    const basic = await http(app, 'GET', 'profiles/my-profile', { headers: { Authorization: `Basic ${token}` } });
    const misses: string[] = [];
    if (none.status !== 401) misses.push(`no token: ${shown(none)}`);
    for (const [name, a] of [['query', query], ['cookie', cookie], ['other scheme', basic]] as const) {
        if (a.status !== none.status || a.raw !== none.raw) misses.push(`${name}: ${shown(a)}, not the missing token`);
    }
    return firstMiss(misses, `query, cookie and Basic answer as no token (${shown(none)})`);
}

async function writeConflict(app: App): Promise<Outcome> {
    const id = 'k-race';
    const token = await keyToken(app, id);
    const answers = await Promise.all(
        Array.from(
            { length: 200 },
            () => http(app, 'POST', 'profiles/create-profile', { token, json: { id, email: emailOf(id) } }),
        ),
    );
    const counts = statusCounts(answers.map((a) => a.status));
    const ok = counts[200] === 1 && counts[409] === 199;
    return ok ? pass('one 200, 199 x 409') : fail(`200 parallel creates: ${JSON.stringify(counts)}`);
}

async function forgetEndsToken(app: App): Promise<Outcome> {
    const id = await profile(app, 'k-forget');
    const before = await keyToken(app, id);
    const misses: string[] = [];
    const read = await http(app, 'GET', 'profiles/my-profile', { token: before });
    if (read.status !== 200) misses.push(`before forget: ${shown(read)}`);
    const forgot = await http(app, 'POST', 'profiles/forget-me', { token: before, json: { id } });
    if (forgot.status !== 200) return fail(`forget-me: ${shown(forgot)}`);
    const ended = await http(app, 'GET', 'profiles/my-profile', { token: before });
    if (ended.status !== 401 || code(ended) !== 'TOKEN_INVALID') misses.push(`old token: ${shown(ended)}`);
    await advance(app, 2);
    const after = await http(app, 'GET', 'profiles/my-profile', { token: await keyToken(app, id) });
    if (after.status !== 200) misses.push(`a token issued after the row: ${shown(after)}`);
    return firstMiss(misses, 'old token 401 TOKEN_INVALID, a new one passes');
}

// ---- abuse probes of the issue probe -----------------------------------------------------------------------------

async function registerAfterStart(app: App): Promise<Outcome> {
    const a = await register(app, 'first', 't-9');
    return a.status === 200 ? pass('200') : fail(`the first register: ${shown(a)}`);
}

async function registerRace(app: App): Promise<Outcome> {
    const answers = await Promise.all(
        Array.from({ length: 200 }, (_, i) => register(app, 'rr', 't-rr', `rr${i}@probe.test`)),
    );
    const counts = statusCounts(answers.map((a) => a.status));
    const misses: string[] = [];
    if (counts[200] !== 1 || counts[409] !== 199) misses.push(`200 parallel registers: ${JSON.stringify(counts)}`);
    const index = answers.findIndex((a) => a.status === 200);
    if (index >= 0) {
        const winner = `rr${index}@probe.test`;
        const signIn = await http(app, 'POST', 'auth/sign-in', { json: { name: winner, password: PASSWORD } });
        if (signIn.status !== 200) misses.push(`the winner signs in: ${shown(signIn)}`);
        const again = await register(app, 'rr-other', 't-rr', winner);
        if (again.status !== 409) misses.push(`the winner's e-mail again: ${shown(again)}`);
    }
    const rows = await sql(app, "SELECT count(*) FROM sign_in_accounts WHERE account = 'rr'");
    if (rows[0] !== '1') misses.push(`${rows[0]} sign-in rows for rr`);
    return firstMiss(misses, 'one account, it signs in, its e-mail is reserved');
}

async function hashFlood(app: App): Promise<Outcome> {
    const container = (await dc(app.stack, ['ps', '-q', 'api'])).stdout.trim();
    const limit = await run(['docker', 'inspect', '-f', '{{.HostConfig.Memory}}', container]);
    const limitBytes = Number(limit.stdout.trim());
    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
        while (sampling) {
            const s = await run(['docker', 'stats', '--no-stream', '--format', '{{.MemUsage}}', container]);
            peak = Math.max(peak, memBytes(s.stdout.split('/')[0]));
        }
    })();
    const answers = await Promise.all(Array.from({ length: 100 }, (_, i) => register(app, `hf-${i}`, 't-hf')));
    sampling = false;
    await sampler;
    const misses: string[] = [];
    const odd = answers.filter((a) =>
        !(a.status === 200 || a.status === 409 || (a.status === 503 && code(a) === 'BUSY'))
    );
    if (odd.length > 0) misses.push(`${odd.length} answers not 200, 409 or 503 BUSY (${shown(odd[0])})`);
    const busy = answers.filter((a) => a.status === 503);
    if (busy.some((a) => header(a, 'retry-after') === undefined)) misses.push('a 503 without Retry-After');
    const state = await run(['docker', 'inspect', '-f', '{{.State.OOMKilled}} {{.RestartCount}}', container]);
    if (state.stdout.trim() !== 'false 0') misses.push(`container state ${state.stdout.trim()}`);
    if (limitBytes <= 0) misses.push('the api container has no memory limit');
    else if (peak >= limitBytes) misses.push(`memory ${peak} >= limit ${limitBytes}`);
    const counts = statusCounts(answers.map((a) => a.status));
    return firstMiss(
        misses,
        `${JSON.stringify(counts)}; peak ${(peak / 2 ** 20).toFixed(0)} MiB of ${
            (limitBytes / 2 ** 20).toFixed(0)
        } MiB`,
    );
}

/** `12.3MiB` as bytes. */
export const memBytes = (text: string): number => {
    const m = /([\d.]+)\s*([KMGT]?i?B)/.exec(text.trim());
    if (m === null) return 0;
    const unit: Record<string, number> = {
        B: 1,
        KiB: 2 ** 10,
        MiB: 2 ** 20,
        GiB: 2 ** 30,
        TiB: 2 ** 40,
        kB: 1e3,
        KB: 1e3,
        MB: 1e6,
        GB: 1e9,
    };
    return Number(m[1]) * (unit[m[2]] ?? 1);
};

/** The windows of sign-in failures and mails start afresh: the test clock moves past them. */
const freshWindows = (app: App, seconds: number) => advance(app, seconds + 1);

/** One burst of 20 parallel wrong passwords for one name from the runner's address. */
const burst = (app: App) =>
    memo(app, 'burst', async () => {
        await freshWindows(app, SIGN_IN_WINDOW_S);
        const email = await member(app, 'bu', 't-bu', false);
        const answers = await Promise.all(
            Array.from({ length: 20 }, () =>
                http(app, 'POST', 'auth/sign-in', { json: { name: email, password: 'wrong password!' } })),
        );
        const rows = await sql(
            app,
            `SELECT key, count, coalesce(extract(epoch FROM (wait_until - now())), 0) FROM sign_in_failures WHERE key = 'name:${email}'`,
        );
        const [, count, left] = (rows[0] ?? '').split('\t');
        return { email, answers, count: Number(count), waitS: Number(left) };
    });

async function burstKeepsOwnerIn(app: App): Promise<Outcome> {
    const b = await burst(app);
    const misses: string[] = [];
    if (b.waitS > SIGN_IN_MAX_WAIT_S) misses.push(`the name waits ${b.waitS} s > ${SIGN_IN_MAX_WAIT_S} s`);
    for (const a of b.answers.filter((x) => x.status === 429)) {
        if (Number(header(a, 'retry-after')) > SIGN_IN_MAX_WAIT_S) {
            misses.push(`Retry-After ${header(a, 'retry-after')}`);
        }
    }
    const right = { name: b.email, password: PASSWORD };
    await advance(app, SIGN_IN_MAX_WAIT_S);
    const status = await fromInside(app, 'auth/sign-in', right);
    if (status !== 200) misses.push(`the owner from another address after ${SIGN_IN_MAX_WAIT_S} s: ${status}`);
    await freshWindows(app, SIGN_IN_WINDOW_S);
    return firstMiss([...new Set(misses)], `owner in from 127.0.0.1 after ${SIGN_IN_MAX_WAIT_S} s on the test clock`);
}

async function countIsAtomic(app: App): Promise<Outcome> {
    const b = await burst(app);
    const counts = statusCounts(b.answers.map((a) => a.status));
    const misses: string[] = [];
    if (counts[401] !== SIGN_IN_MAX_FAILURES || counts[429] !== 20 - SIGN_IN_MAX_FAILURES) {
        misses.push(`20 parallel failures answered ${JSON.stringify(counts)}`);
    }
    if (b.count !== SIGN_IN_MAX_FAILURES) misses.push(`the name counts ${b.count} tries that ran`);
    return firstMiss(misses, `all 20 refused: ${SIGN_IN_MAX_FAILURES} ran and counted, 15 waited (429)`);
}

async function forgedForwardedFor(app: App): Promise<Outcome> {
    await freshWindows(app, SIGN_IN_WINDOW_S);
    const name = 'nobody-xff@probe.test';
    const forged = ['203.0.113.7', '203.0.113.8', '198.51.100.9, 203.0.113.10'];
    for (const xff of forged) {
        const a = await http(app, 'POST', 'auth/sign-in', {
            json: { name, password: 'wrong password!' },
            headers: { 'X-Forwarded-For': xff, 'X-Real-IP': '203.0.113.11', Forwarded: 'for=203.0.113.12' },
        });
        if (a.status !== 401) return fail(`a forged sign-in: ${shown(a)}`);
    }
    const rows = await sql(app, "SELECT key, count FROM sign_in_failures WHERE key LIKE 'address:%' ORDER BY key");
    const keys = rows.map((r) => r.split('\t'));
    const misses: string[] = [];
    const leaked = keys.filter(([k]) => /203\.0\.113\.|198\.51\.100\./.test(k));
    if (leaked.length > 0) misses.push(`forged address keys ${leaked.map(([k]) => k).join(', ')}`);
    const peer = keys.filter(([, c]) => Number(c) >= forged.length);
    if (peer.length !== 1) {
        misses.push(`address keys ${JSON.stringify(keys)}; one key with ${forged.length} tries expected`);
    }
    await freshWindows(app, SIGN_IN_WINDOW_S);
    return firstMiss(misses, `all tries counted under the peer ${peer[0]?.[0] ?? ''}`);
}

async function mailFlood(app: App): Promise<Outcome> {
    await freshWindows(app, MAIL_WINDOW_S);
    const email = await member(app, 'mf', 't-mf', false);
    const answers = await Promise.all(
        Array.from({ length: 20 }, () => http(app, 'POST', 'auth/reset-request', { json: { name: email } })),
    );
    const misses: string[] = [];
    if (answers.some((a) => a.status !== 202)) {
        misses.push(`statuses ${JSON.stringify(statusCounts(answers.map((a) => a.status)))}`);
    }
    if (new Set(answers.map((a) => a.raw)).size !== 1) misses.push('the 202 bodies differ');
    await sleep(3000);
    const all = await deliveries(app, 'mf');
    const resets = await deliveries(app, 'mf', 'reset');
    if (all.length > MAIL_PER_NAME) misses.push(`${all.length} mails reached the stub (> ${MAIL_PER_NAME})`);
    if (resets.length === 0) misses.push('no reset mail reached the stub at all');
    await freshWindows(app, MAIL_WINDOW_S);
    return firstMiss(misses, `20 x 202, ${all.length} mails (${resets.length} reset) of at most ${MAIL_PER_NAME}`);
}

/** A command that changes a record and writes a personal field: the only way to many personal events of one subject. */
export const personalMutate = (docs: Json[]): string | null => {
    const personal = new Set(
        docs.filter((d) => d?.kind === 'event').filter((d) =>
            Object.values<Json>(d?.data?.properties ?? {}).some((p) => p?.['x-data-class'] === 'personal')
        ).map((d) => d.name),
    );
    const door = docs.find((d) =>
        d?.kind === 'command' && d?.metadata?.annotations?.['esdm-extensions.io/lifecycle'] === 'mutate' &&
        (d?.publishes ?? []).some((e: string) => personal.has(e))
    );
    return door === undefined ? null : `${door.scope?.boundedContext}/${door.name}`;
};

const noRepeatDoor = (app: App): Outcome | null =>
    personalMutate(app.docs) === null
        ? skip(
            'the probe model has no door that writes a personal field of one data subject twice ' +
                '(personal fields come with creates only), so the check cannot be made from outside',
        )
        : null;

function longChainRead(app: App): Promise<Outcome> {
    return Promise.resolve(noRepeatDoor(app) ?? fail('a probe door for many personal writes exists; not built'));
}

function writeFlood(app: App): Promise<Outcome> {
    return Promise.resolve(noRepeatDoor(app) ?? fail('a probe door for many personal writes exists; not built'));
}

async function ownValues(app: App): Promise<Outcome> {
    const { email } = await owner(app);
    const { access } = await signedIn(app, email);
    const values: Record<string, string> = { 'p-ov-1': 'one@probe.test', 'p-ov-2': 'two@probe.test' };
    for (const [id, contact] of Object.entries(values)) {
        const a = await startProject(app, access, id, 't-1', contact);
        if (a.status !== 200) return fail(`start-project ${id}: ${shown(a)}`);
    }
    const misses: string[] = [];
    for (const [id, contact] of Object.entries(values)) {
        const row = await projectRow(app, access, id, () => true);
        if (row.contact !== contact) misses.push(`${id} answers contact ${JSON.stringify(row.contact)}`);
    }
    return firstMiss(misses, 'each project answers its own contact (each project is its own data subject here)');
}

async function lockEndsToken(app: App): Promise<Outcome> {
    const email = await member(app, 'lo', 't-lo', false);
    const { access } = await signedIn(app, email);
    const before = await http(app, 'GET', 'work/team-projects', { token: access });
    if (before.status !== 200) return fail(`before the lock: ${shown(before)}`);
    const lock = await dc(app.stack, ['exec', '-T', 'api', 'ops', 'lock-account', email]);
    if (lock.code !== 0) {
        return fail(`ops lock-account exited ${lock.code}: ${(lock.stdout + lock.stderr).slice(-200)}`);
    }
    const after = await http(app, 'GET', 'work/team-projects', { token: access });
    return after.status === 401
        ? pass(`401 ${code(after)} after ops lock-account`)
        : fail(`after the lock: ${shown(after)}`);
}

// ---- slow clients ------------------------------------------------------------------------------------------------

async function slowIdle(app: App): Promise<Outcome> {
    const bound = BODY_IDLE_TIMEOUT_MS + 1000;
    const results = await Promise.all(
        Array.from({ length: 50 }, () => rawExchange(app.port, '', [], { timeoutMs: bound })),
    );
    const closed = results.filter((r) => r.closed).length;
    if (closed === results.length) {
        return pass(`50 idle connections closed, p95 ${Math.round(p95(results.map((r) => r.ms)))} ms`);
    }
    const readme = await Deno.readTextFile(`${app.dir}/README.md`).catch(() => '');
    if (/no timeout for the headers or an idle connection/.test(readme)) {
        return skip(
            `${results.length - closed} of 50 idle connections open after ${bound} ms: the runtime has no header ` +
                'timeout and the README names it (R15-78); the proxy of the production setup ends them',
        );
    }
    return fail(`${results.length - closed} of 50 idle connections still open after ${bound} ms`);
}

async function slowBody(app: App): Promise<Outcome> {
    const bound = RUN_BODY_READ_TIMEOUT_MS + 5000;
    const bytes = function* (): Generator<Uint8Array> {
        for (let i = 0; i < 1000; i++) yield encoder.encode('a');
    };
    const results = await Promise.all(
        Array.from(
            { length: 50 },
            () =>
                rawExchange(app.port, requestHead('work/start-project', 1000), bytes(), {
                    gapMs: 2000,
                    timeoutMs: bound,
                }),
        ),
    );
    const misses: string[] = [];
    const open = results.filter((r) => r.status === null && !r.closed).length;
    if (open > 0) misses.push(`${open} of 50 slow bodies still open after ${bound} ms`);
    const odd = results.filter((r) => r.status !== null && r.status !== 408);
    if (odd.length > 0) misses.push(`answers ${[...new Set(odd.map((r) => r.status))].join(', ')} instead of 408`);
    const times = results.map((r) => r.ms);
    return firstMiss(misses, `50 slow bodies ended (408), p95 ${Math.round(p95(times))} ms`);
}

// ---- headers -----------------------------------------------------------------------------------------------------

async function apiCsp(app: App): Promise<Outcome> {
    const misses = (await samples(app)).filter((s) => header(s.answer, 'content-security-policy') !== API_CSP)
        .map((s) => `${s.name}: ${header(s.answer, 'content-security-policy') ?? 'none'}`);
    return firstMiss(misses, `${(await samples(app)).length} answers carry the API_CSP`);
}

async function noSniff(app: App): Promise<Outcome> {
    const all = [...await samples(app), ...await fileAnswers(app)];
    const misses = all.filter((s) => header(s.answer, 'x-content-type-options') !== 'nosniff').map((s) => s.name);
    return firstMiss(misses.map((m) => `${m} without nosniff`), `${all.length} answers carry nosniff`);
}

async function privateCache(app: App): Promise<Outcome> {
    const all = await samples(app);
    const looked = all.filter((s) => s.name.startsWith('auth ') || s.name === 'query 200');
    const misses = looked.filter((s) => header(s.answer, 'cache-control') !== 'private, no-store')
        .map((s) => `${s.name}: ${header(s.answer, 'cache-control') ?? 'none'}`);
    return firstMiss(misses, `the gated query and ${looked.length - 1} /auth answers are private, no-store`);
}

/** The PNG and the PDF of project p-1 as the owner reads them. */
const fileAnswers = (app: App) =>
    memo(app, 'files', async (): Promise<Sample[]> => {
        const { email, logo, plan } = await owner(app);
        const { access } = await signedIn(app, email);
        return [
            { name: 'file png', answer: await http(app, 'GET', `files/${logo}`, { token: access }) },
            { name: 'file pdf', answer: await http(app, 'GET', `files/${plan}`, { token: access }) },
        ];
    });

async function downloadHeaders(app: App): Promise<Outcome> {
    const { plan } = await owner(app);
    const [png, pdf] = (await fileAnswers(app)).map((s) => s.answer);
    const misses: string[] = [];
    for (const [name, a] of [['png', png], ['pdf', pdf]] as const) {
        if (a.status !== 200) misses.push(`${name}: ${shown(a)}`);
        if (header(a, 'content-security-policy') !== FILE_CSP) {
            misses.push(`${name} CSP ${header(a, 'content-security-policy') ?? 'none'}`);
        }
        if (header(a, 'x-content-type-options') !== 'nosniff') misses.push(`${name} without nosniff`);
    }
    if (header(png, 'content-disposition') !== undefined) misses.push(`png: ${header(png, 'content-disposition')}`);
    const expected = `attachment; filename="${plan}.pdf"`;
    if (header(pdf, 'content-disposition') !== expected) {
        misses.push(`pdf: ${header(pdf, 'content-disposition') ?? 'none'}`);
    }
    return firstMiss(misses, 'PNG inline, PDF an attachment <id>.pdf, both FILE_CSP and nosniff');
}

async function frameDeny(app: App): Promise<Outcome> {
    const all = await samples(app);
    const pick = (name: string) => all.find((s) => s.name === name)!;
    const looked = [pick('command 200'), pick('command 401'), pick('health'), (await fileAnswers(app))[0]];
    const misses: string[] = [];
    for (const s of looked) {
        if (header(s.answer, 'x-frame-options') !== 'DENY') {
            misses.push(`${s.name}: X-Frame-Options ${header(s.answer, 'x-frame-options') ?? 'none'}`);
        }
        if (!/frame-ancestors 'none'/.test(header(s.answer, 'content-security-policy') ?? '')) {
            misses.push(`${s.name}: CSP without frame-ancestors 'none'`);
        }
    }
    return firstMiss(misses, 'an answer, an error, a file and /health deny framing');
}

// ---- the 0.5 checks of the issue probe ---------------------------------------------------------------------------

async function rateLimited(app: App): Promise<Outcome> {
    const send = (n: number) => http(app, 'POST', 'front/send-feedback', { json: { id: `fb-${n}`, text: 'hello' } });
    const answers = [await send(1), await send(2), await send(3)];
    const misses: string[] = [];
    if (answers[0].status !== 200 || answers[1].status !== 200) {
        misses.push(`the first two: ${shown(answers[0])}, ${shown(answers[1])}`);
    }
    const third = answers[2];
    if (third.status !== 429 || code(third) !== 'RATE_LIMITED') misses.push(`the third: ${shown(third)}`);
    for (const h of ['retry-after', 'ratelimit', 'ratelimit-policy']) {
        if (header(third, h) === undefined) misses.push(`the third without ${h}`);
    }
    await advance(app, 30);
    const later = await send(4);
    if (later.status !== 200) misses.push(`30 s later: ${shown(later)}`);
    return firstMiss(misses, `third 429 RATE_LIMITED (${header(third, 'ratelimit') ?? ''}); 30 s later 200`);
}

async function challengeReplay(app: App): Promise<Outcome> {
    const misses: string[] = [];
    const bare = await http(app, 'POST', 'front/request-contact', { json: { id: 'rc-1', text: 'hi' } });
    if (bare.status !== 428) misses.push(`without X-Challenge: ${shown(bare)}`);
    const c = await http(app, 'GET', 'challenge?door=request-contact');
    if (c.status !== 200) return fail(`challenge: ${shown(c)}`);
    const solved = challengeHeader(c.body, solveChallenge(c.body));
    const once = await http(app, 'POST', 'front/request-contact', {
        json: { id: 'rc-2', text: 'hi' },
        headers: { 'X-Challenge': solved },
    });
    if (once.status !== 200) misses.push(`solved: ${shown(once)}`);
    const again = await http(app, 'POST', 'front/request-contact', {
        json: { id: 'rc-3', text: 'hi' },
        headers: { 'X-Challenge': solved },
    });
    if (again.status !== 403 || code(again) !== 'CHALLENGE_FAILED') misses.push(`replayed: ${shown(again)}`);
    return firstMiss(misses, '428 without, 200 once, 403 CHALLENGE_FAILED replayed');
}

async function factorRequired(app: App): Promise<Outcome> {
    const email = await member(app, 'cy', 't-3', true);
    const a1 = (await signedIn(app, email)).access;
    const started = await startProject(app, a1, 'p-cy', 't-3');
    if (started.status !== 200) return fail(`start-project: ${shown(started)}`);
    const misses: string[] = [];
    const refused = await http(app, 'POST', 'work/close-project', { token: a1, json: { id: 'p-cy' } });
    if (refused.status !== 401 || code(refused) !== 'FACTOR_REQUIRED') misses.push(`password only: ${shown(refused)}`);
    if (!/insufficient_user_authentication/.test(header(refused, 'www-authenticate') ?? '')) {
        misses.push(`WWW-Authenticate ${header(refused, 'www-authenticate') ?? 'none'}`);
    }
    const start = await http(app, 'POST', 'auth/factor/totp/start', { token: a1 });
    if (start.status !== 200) return fail(`totp start: ${shown(start)}`);
    const totp = parseOtpauth(String(start.body.uri));
    const confirm = await http(app, 'POST', 'auth/factor/totp/confirm', {
        token: a1,
        json: { code: totpAt(totp, appNow(app)) },
    });
    if (confirm.status !== 200) return fail(`totp confirm: ${shown(confirm)}`);
    await advance(app, 30);
    const first = await http(app, 'POST', 'auth/sign-in', { json: { name: email, password: PASSWORD } });
    const challenge = first.body?.details?.challenge;
    if (first.status !== 401 || typeof challenge !== 'string') return fail(`two-step sign-in: ${shown(first)}`);
    const second = await http(app, 'POST', 'auth/sign-in/factor', {
        json: { challenge, code: totpAt(totp, appNow(app)) },
    });
    if (second.status !== 200) return fail(`the code step: ${shown(second)}`);
    const closed = await http(app, 'POST', 'work/close-project', {
        token: second.body.accessToken,
        json: { id: 'p-cy' },
    });
    if (closed.status !== 200) misses.push(`with the factor: ${shown(closed)}`);
    return firstMiss(misses, '401 FACTOR_REQUIRED with RFC 9470 header; 200 after TOTP');
}

async function foreignRecord(app: App): Promise<Outcome> {
    const { email } = await owner(app);
    const own = (await signedIn(app, email)).access;
    const other = (await signedIn(app, await member(app, 'bo', 't-2', false))).access;
    const misses: string[] = [];
    const mine = await http(app, 'GET', 'audit/work/project/p-1', { token: own });
    if (mine.status !== 200) misses.push(`the own team's record: ${shown(mine)}`);
    const foreign = await http(app, 'GET', 'audit/work/project/p-1', { token: other });
    const unknown = await http(app, 'GET', 'audit/work/project/p-nobody', { token: other });
    for (const [name, a] of [['foreign', foreign], ['unknown', unknown]] as const) {
        if (a.status !== 403 || code(a) !== 'ACCESS_DENIED') misses.push(`${name}: ${shown(a)}`);
    }
    if (foreign.raw !== unknown.raw) misses.push('the foreign and the unknown record answer different bytes');
    return firstMiss(misses, 'foreign and unknown: byte-equal 403 ACCESS_DENIED');
}

// ---- the checks by id ----------------------------------------------------------------------------------------------

export type AppCheck = (app: App) => Promise<Outcome>;

export const APP_CHECKS: Record<string, AppCheck> = {
    'body.too-large': bodyTooLarge,
    'body.deep': bodyDeep,
    'body.bad-utf8': bodyBadUtf8,
    'token.bad': tokenBad,
    'token.from-header-only': tokenFromHeaderOnly,
    'write.conflict': writeConflict,
    'R15-70.burst-keeps-owner-in': burstKeepsOwnerIn,
    'R15-70.count-is-atomic': countIsAtomic,
    'R15-71.forged-forwarded-for': forgedForwardedFor,
    'R15-69.register-race': registerRace,
    'R15-69.register-after-start': registerAfterStart,
    'R15-72.mail-flood': mailFlood,
    'R15-73.hash-flood': hashFlood,
    'R15-74.long-chain-read': longChainRead,
    'R15-74.write-flood': writeFlood,
    'R15-74.own-values': ownValues,
    'R15-80.lock-ends-token': lockEndsToken,
    'slow.idle': slowIdle,
    'slow.body': slowBody,
    'R15-78.api-csp': apiCsp,
    'headers.nosniff': noSniff,
    'R15-4.private-cache': privateCache,
    'files.download': downloadHeaders,
    'R16-11.rate-limited': rateLimited,
    'R16-13.frame-deny': frameDeny,
    'R16-17.challenge-replay': challengeReplay,
    'R16-35.factor-required': factorRequired,
    'R16-47.forget-ends-token': forgetEndsToken,
    'R16-50.download-headers': downloadHeaders,
    'R16-29.foreign-record-403': foreignRecord,
};

/**
 * The order a probe's checks run in: the first register right after the start, the checks that move the clock past
 * the sign-in and mail windows late, the floods last before the slow clients.
 */
export const RUN_ORDER: readonly string[] = [
    'R15-69.register-after-start',
    'body.too-large',
    'body.deep',
    'body.bad-utf8',
    'R15-78.api-csp',
    'headers.nosniff',
    'R15-4.private-cache',
    'files.download',
    'R16-13.frame-deny',
    'R16-50.download-headers',
    'R16-17.challenge-replay',
    'R16-29.foreign-record-403',
    'R15-74.own-values',
    'R15-74.long-chain-read',
    'R15-74.write-flood',
    'R15-80.lock-ends-token',
    'R16-11.rate-limited',
    'R16-35.factor-required',
    'R15-72.mail-flood',
    'R15-69.register-race',
    'R15-71.forged-forwarded-for',
    'R15-70.count-is-atomic',
    'R15-70.burst-keeps-owner-in',
    'R15-73.hash-flood',
    'token.bad',
    'token.from-header-only',
    'write.conflict',
    'R16-47.forget-ends-token',
    'slow.idle',
    'slow.body',
];

/** The model documents of a probe folder. */
export async function probeDocs(modelDir: string): Promise<Json[]> {
    const docs: Json[] = [];
    for await (const entry of Deno.readDir(modelDir)) {
        if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
        docs.push(...parseYamlAll(await Deno.readTextFile(`${modelDir}/${entry.name}`)) as Json[]);
    }
    return docs;
}
