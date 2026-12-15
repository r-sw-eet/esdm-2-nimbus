// The webhook doors of 0015 (R17-50 to R17-56): register, list, delete and resume a subscription, gated by the
// domain's `webhook-actors` and scoped to the caller's tenant. A registration writes no event.

import { Buffer } from 'node:buffer';
import process from 'node:process';
import type { Context, Hono } from 'hono';
import { doorMarks } from './doorChecks.ts';
import { accessDenied, invalidInput, limitReached } from './errors.ts';
import { type DoorSpec, gate } from './gate.ts';
import { urlProblem } from './urlCheck.ts';
import {
    createWebhook,
    deleteWebhook,
    deliverable,
    listWebhooks,
    resumeWebhook,
    WEBHOOK_ATTEMPTS,
    WEBHOOK_ATTEMPTS_MAX,
    WEBHOOK_MAX_PER_TENANT,
    WEBHOOK_SECRET_BYTES,
    WEBHOOK_SECRET_ENV_PREFIX,
    WEBHOOK_SIGNATURE_HEADER,
    WEBHOOK_TYPES_MAX,
    type WebhookView,
} from '../eventstore/webhookQueue.ts';

/** The door name of rate limits (R16-5) and custom roles. */
export const WEBHOOK_DOOR = 'webhooks';
/** A registration is a few hundred bytes; a body above this is refused unread. */
export const WEBHOOK_BODY_MAX_BYTES = 16_384;
export const WEBHOOK_SECRET_MIN = 32;
export const WEBHOOK_SECRET_MAX = 256;

const KEYS = new Set(['url', 'types', 'secret', 'secretEnv', 'signatureHeader', 'attempts']);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** Headers the app sets on every attempt itself (R17-60); a signature header may not take their place. */
const OWN_HEADERS = new Set([
    'content-type',
    'content-length',
    'host',
    'connection',
    'transfer-encoding',
    'idempotency-key',
    'webhook-attempt',
]);

type Issue = { path: string[]; rule: string; message: string };

const spec = (actors: readonly string[]): DoorSpec => ({
    name: WEBHOOK_DOOR,
    path: WEBHOOK_DOOR,
    actors,
    refusesActingAs: false,
    needsConfirmed: false,
    ...doorMarks(WEBHOOK_DOOR),
});

const answer = (c: Context, body: unknown) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(body, 200);
};

const bodyOf = async (c: Context): Promise<unknown> => {
    const text = await c.req.text();
    if (new TextEncoder().encode(text).length > WEBHOOK_BODY_MAX_BYTES) {
        throw invalidInput('the body is too large', {
            issues: [{ path: [], rule: 'size', message: `at most ${WEBHOOK_BODY_MAX_BYTES} bytes` }],
        });
    }
    try {
        return JSON.parse(text);
    } catch {
        throw invalidInput('the body is no JSON', { issues: [{ path: [], rule: 'json', message: 'is no JSON' }] });
    }
};

/** What a valid registration body holds (R17-52). */
export interface Registration {
    url: string;
    types: string[];
    secret: string | null;
    secretEnv: string | null;
    signatureHeader: string;
    attempts: number;
}

/** R17-52, R17-53: the checked body, or the issues by path with their rule. */
export const checkRegistration = (body: unknown): { ok: Registration } | { issues: Issue[] } => {
    const issues: Issue[] = [];
    const issue = (path: string, rule: string, message: string) => issues.push({ path: [path], rule, message });
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { issues: [{ path: [], rule: 'object', message: 'is no JSON object' }] };
    }
    const given = body as Record<string, unknown>;
    for (const key of Object.keys(given)) if (!KEYS.has(key)) issue(key, 'unknown', 'is no field of a registration');

    const url = given.url;
    if (typeof url !== 'string') issue('url', 'url', 'is required as a text');
    else {
        const problem = urlProblem(url);
        if (problem !== null) issue('url', 'url', problem);
    }

    const types = given.types;
    if (!Array.isArray(types) || types.length < 1 || types.length > WEBHOOK_TYPES_MAX) {
        issue('types', 'types', `is a list of 1 to ${WEBHOOK_TYPES_MAX} types`);
    } else if (new Set(types).size !== types.length) issue('types', 'types', 'lists a type twice');
    else {
        for (const type of types) {
            if (typeof type !== 'string' || !deliverable(type)) {
                issue('types', 'types', `${JSON.stringify(type)} is no deliverable type`);
                break;
            }
        }
    }

    const secret = given.secret;
    const secretEnv = given.secretEnv;
    if (secret !== undefined && secretEnv !== undefined) issue('secret', 'secret', 'secret and secretEnv exclude');
    else if (secret !== undefined) {
        if (typeof secret !== 'string' || secret.length < WEBHOOK_SECRET_MIN || secret.length > WEBHOOK_SECRET_MAX) {
            issue('secret', 'secret', `is a text of ${WEBHOOK_SECRET_MIN} to ${WEBHOOK_SECRET_MAX} characters`);
        }
    } else if (secretEnv !== undefined) {
        if (
            typeof secretEnv !== 'string' || !secretEnv.startsWith(WEBHOOK_SECRET_ENV_PREFIX) ||
            !/^[A-Z0-9_]+$/.test(secretEnv) || (process.env[secretEnv] ?? '') === ''
        ) {
            issue('secret', 'secret', `secretEnv names a set variable that starts with ${WEBHOOK_SECRET_ENV_PREFIX}`);
        }
    }

    const header = given.signatureHeader ?? WEBHOOK_SIGNATURE_HEADER;
    if (typeof header !== 'string' || !TOKEN.test(header) || OWN_HEADERS.has(header.toLowerCase())) {
        issue(
            'signatureHeader',
            'signatureHeader',
            'is a header name of at most 64 token characters the app does not set',
        );
    }

    const attempts = given.attempts ?? WEBHOOK_ATTEMPTS;
    if (
        typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 1 || attempts > WEBHOOK_ATTEMPTS_MAX
    ) {
        issue('attempts', 'attempts', `is a whole number from 1 to ${WEBHOOK_ATTEMPTS_MAX}`);
    }

    if (issues.length > 0) return { issues };
    return {
        ok: {
            url: url as string,
            types: types as string[],
            secret: (secret as string | undefined) ?? null,
            secretEnv: (secretEnv as string | undefined) ?? null,
            signatureHeader: header as string,
            attempts: attempts as number,
        },
    };
};

const mintSecret = (): string =>
    Buffer.from(crypto.getRandomValues(new Uint8Array(WEBHOOK_SECRET_BYTES))).toString('base64url');

/** R17-55: what a customer sees of a subscription; no secret, no variable name, no tenant. */
export const customerView = (view: WebhookView) => ({
    id: view.id,
    url: view.url,
    types: view.types,
    signatureHeader: view.signatureHeader,
    attempts: view.attempts,
    state: view.state,
    position: view.position,
    lastError: view.lastError,
    since: view.since,
    createdAt: view.createdAt,
});

/** `POST /webhooks` (R17-52 to R17-54). */
const register = (actors: readonly string[]) => async (c: Context) => {
    const caller = await gate(c, spec(actors));
    const checked = checkRegistration(await bodyOf(c));
    if ('issues' in checked) throw invalidInput('the registration breaks a rule', { issues: checked.issues });
    const given = checked.ok;
    const minted = given.secret === null && given.secretEnv === null ? mintSecret() : null;
    const made = await createWebhook({
        tenant: caller.tenant,
        url: given.url,
        types: given.types,
        signatureHeader: given.signatureHeader,
        attempts: given.attempts,
        secret: minted ?? given.secret,
        secretEnv: given.secretEnv,
        createdBy: caller.subject,
    });
    if (made === null) throw limitReached(WEBHOOK_MAX_PER_TENANT);
    return answer(c, {
        id: made.id,
        url: given.url,
        types: given.types,
        signatureHeader: given.signatureHeader,
        attempts: given.attempts,
        createdAt: made.createdAt,
        ...(minted === null ? {} : { secret: minted }),
    });
};

/** `GET /webhooks` (R17-55). */
const list = (actors: readonly string[]) => async (c: Context) => {
    const caller = await gate(c, spec(actors));
    return answer(c, { items: (await listWebhooks({ tenant: caller.tenant })).map(customerView) });
};

/** `DELETE /webhooks/{id}` (R17-56): an unknown and a foreign id answer alike. */
const remove = (actors: readonly string[]) => async (c: Context) => {
    const caller = await gate(c, spec(actors));
    const id = c.req.param('id') ?? '';
    if (!await deleteWebhook(id, caller.tenant)) throw accessDenied(WEBHOOK_DOOR);
    return answer(c, { id });
};

/** `POST /webhooks/{id}/resume` (R17-56, R17-186). */
const resume = (actors: readonly string[]) => async (c: Context) => {
    const caller = await gate(c, spec(actors));
    const id = c.req.param('id') ?? '';
    const state = await resumeWebhook(id, { tenant: caller.tenant });
    if (state === null) throw accessDenied(WEBHOOK_DOOR);
    return answer(c, { id, state });
};

/** The four doors (R17-51), open to the domain's `webhook-actors`. */
export const webhookRoutes = (app: Hono, actors: readonly string[]): void => {
    app.post('/webhooks', register(actors));
    app.get('/webhooks', list(actors));
    app.delete('/webhooks/:id', remove(actors));
    app.post('/webhooks/:id/resume', resume(actors));
};

/** `GET /_dev/webhooks` (R17-65): every subscription of every tenant, with the rows waiting. */
export const devWebhooks = async (c: Context) =>
    c.json({
        items: (await listWebhooks('every')).map((view) => ({
            ...customerView(view),
            tenant: view.tenant,
            pending: view.pending,
        })),
    });
