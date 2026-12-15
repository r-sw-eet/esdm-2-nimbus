// The push doors of 0020 (R17-41, R17-37): the VAPID public key, and the push subscriptions of the caller, whose
// endpoint and keys are sealed as one `encrypt` secret and never answered or logged. An acting token is refused.

import type { Context, Hono } from 'hono';
import type { Caller } from './caller.ts';
import { doorMarks } from './doorChecks.ts';
import { invalidInput, limitReached, notFound, tokenMissing } from './errors.ts';
import { type DoorSpec, gate } from './gate.ts';
import { urlProblem } from './urlCheck.ts';
import { b64Bytes, p256Point } from './webPush.ts';
import {
    addPushSubscription,
    deletePushSubscription,
    listPushSubscriptions,
    PUSH_SUBSCRIPTIONS_MAX,
    pushKey,
} from '../eventstore/notifyDelivery.ts';

/** The door names of rate limits (R17-47). */
export const PUSH_KEY_DOOR = 'notifications/push-key';
export const PUSH_SUBSCRIPTIONS_DOOR = 'notifications/push-subscriptions';
export const PUSH_BODY_MAX_BYTES = 8_192;

type Issue = { path: (string | number)[]; rule: string; message: string };

const spec = (name: string): DoorSpec => ({
    name,
    path: name,
    actors: null,
    refusesActingAs: true,
    needsConfirmed: false,
    ...doorMarks(name),
});

/** Every push door needs a token of the person itself (401 without one, 403 for an acting one). */
const owner = async (c: Context, name: string): Promise<Caller> => {
    const caller = await gate(c, spec(name));
    if (caller.subject === null) throw tokenMissing();
    return caller;
};

const answer = (c: Context, body: unknown) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(body, 200);
};

const bodyOf = async (c: Context): Promise<unknown> => {
    const text = await c.req.text();
    if (new TextEncoder().encode(text).length > PUSH_BODY_MAX_BYTES) {
        throw invalidInput('the body is too large', {
            issues: [{ path: [], rule: 'size', message: `at most ${PUSH_BODY_MAX_BYTES} bytes` }],
        });
    }
    try {
        return JSON.parse(text);
    } catch {
        throw invalidInput('the body is no JSON', { issues: [{ path: [], rule: 'json', message: 'is no JSON' }] });
    }
};

/** R17-41: `{endpoint, keys: {p256dh, auth}}`; the endpoint passes the URL check of a webhook URL. */
export const checkSubscription = (
    body: unknown,
): { ok: { endpoint: string; p256dh: string; auth: string } } | { issues: Issue[] } => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { issues: [{ path: [], rule: 'object', message: 'is no JSON object' }] };
    }
    const given = body as Record<string, unknown>;
    const issues: Issue[] = [];
    for (const key of Object.keys(given)) {
        if (key !== 'endpoint' && key !== 'keys') issues.push({ path: [key], rule: 'unknown', message: 'is no field' });
    }
    const endpoint = given.endpoint;
    if (typeof endpoint !== 'string') issues.push({ path: ['endpoint'], rule: 'url', message: 'is required' });
    else {
        const problem = urlProblem(endpoint);
        if (problem !== null) issues.push({ path: ['endpoint'], rule: 'url', message: problem });
    }
    const keys = (given.keys !== null && typeof given.keys === 'object' ? given.keys : {}) as Record<string, unknown>;
    if (p256Point(keys.p256dh) === null) {
        issues.push({ path: ['keys', 'p256dh'], rule: 'key', message: 'is no P-256 point in base64url' });
    }
    if (b64Bytes(keys.auth, 16) === null) {
        issues.push({ path: ['keys', 'auth'], rule: 'key', message: 'is no 16 bytes in base64url' });
    }
    return issues.length > 0
        ? { issues }
        : { ok: { endpoint: endpoint as string, p256dh: keys.p256dh as string, auth: keys.auth as string } };
};

/** `GET /notifications/push-key`. */
const key = async (c: Context) => {
    await owner(c, PUSH_KEY_DOOR);
    return answer(c, { key: pushKey() });
};

/** `POST /notifications/push-subscriptions`. */
const subscribe = async (c: Context) => {
    const caller = await owner(c, PUSH_SUBSCRIPTIONS_DOOR);
    const checked = checkSubscription(await bodyOf(c));
    if ('issues' in checked) throw invalidInput('the subscription breaks a rule', { issues: checked.issues });
    const id = await addPushSubscription(caller.subject!, checked.ok);
    if (id === null) throw limitReached(PUSH_SUBSCRIPTIONS_MAX);
    return answer(c, { id });
};

/** `GET /notifications/push-subscriptions`: the origin only. */
const list = async (c: Context) => {
    const caller = await owner(c, PUSH_SUBSCRIPTIONS_DOOR);
    const items = await listPushSubscriptions(caller.subject!);
    return answer(c, { items, total: items.length });
};

/** `DELETE /notifications/push-subscriptions/{id}`: an unknown and another subject's id answer alike. */
const remove = async (c: Context) => {
    const caller = await owner(c, PUSH_SUBSCRIPTIONS_DOOR);
    const id = c.req.param('id') ?? '';
    if (!await deletePushSubscription(caller.subject!, id)) throw notFound();
    return answer(c, { id });
};

/** The push doors of R17-41. */
export const pushRoutes = (app: Hono): void => {
    app.get('/notifications/push-key', key);
    app.post('/notifications/push-subscriptions', subscribe);
    app.get('/notifications/push-subscriptions', list);
    app.delete('/notifications/push-subscriptions/:id', remove);
};
