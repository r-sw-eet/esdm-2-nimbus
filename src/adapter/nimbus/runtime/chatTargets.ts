// The chat target doors of 0020 (R17-42): the domain's role admins register the team chats of their tenant for the
// notifications with a `chat` channel. The URL is an `encrypt` secret: never answered, never logged.

import type { Context, Hono } from 'hono';
import type { Caller } from './caller.ts';
import { doorMarks } from './doorChecks.ts';
import { accessDenied, invalidInput, limitReached, notFound } from './errors.ts';
import { type DoorSpec, gate } from './gate.ts';
import { urlProblem } from './urlCheck.ts';
import {
    addChatTarget,
    CHAT_PLATFORMS,
    CHAT_TARGETS_MAX,
    deleteChatTarget,
    listChatTargets,
} from '../eventstore/notifyDelivery.ts';

/** The door name of rate limits (R17-47). */
export const CHAT_TARGETS_DOOR = 'notifications/chat-targets';
export const CHAT_BODY_MAX_BYTES = 16_384;

type Issue = { path: (string | number)[]; rule: string; message: string };

const spec = (admins: readonly string[]): DoorSpec => ({
    name: CHAT_TARGETS_DOOR,
    path: CHAT_TARGETS_DOOR,
    actors: admins,
    refusesActingAs: false,
    needsConfirmed: false,
    ...doorMarks(CHAT_TARGETS_DOOR),
});

/** A role admin with a tenant in the token; a token without one is ACCESS_DENIED. */
const admin = async (c: Context, admins: readonly string[]): Promise<Caller & { tenant: string }> => {
    const caller = await gate(c, spec(admins));
    if (caller.tenant === null) throw accessDenied(CHAT_TARGETS_DOOR);
    return caller as Caller & { tenant: string };
};

const answer = (c: Context, body: unknown) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(body, 200);
};

const bodyOf = async (c: Context): Promise<unknown> => {
    const text = await c.req.text();
    if (new TextEncoder().encode(text).length > CHAT_BODY_MAX_BYTES) {
        throw invalidInput('the body is too large', {
            issues: [{ path: [], rule: 'size', message: `at most ${CHAT_BODY_MAX_BYTES} bytes` }],
        });
    }
    try {
        return JSON.parse(text);
    } catch {
        throw invalidInput('the body is no JSON', { issues: [{ path: [], rule: 'json', message: 'is no JSON' }] });
    }
};

/** R17-42: `{platform, url, notifications}`; `notifications` names notifications with a `chat` channel. */
export const checkChatTarget = (
    body: unknown,
    chat: readonly string[],
): { ok: { platform: string; url: string; notifications: string[] } } | { issues: Issue[] } => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { issues: [{ path: [], rule: 'object', message: 'is no JSON object' }] };
    }
    const given = body as Record<string, unknown>;
    const issues: Issue[] = [];
    for (const key of Object.keys(given)) {
        if (!['platform', 'url', 'notifications'].includes(key)) {
            issues.push({ path: [key], rule: 'unknown', message: 'is no field' });
        }
    }
    if (typeof given.platform !== 'string' || !CHAT_PLATFORMS.includes(given.platform)) {
        issues.push({ path: ['platform'], rule: 'enum', message: `is one of ${CHAT_PLATFORMS.join(', ')}` });
    }
    if (typeof given.url !== 'string') issues.push({ path: ['url'], rule: 'url', message: 'is required' });
    else {
        const problem = urlProblem(given.url);
        if (problem !== null) issues.push({ path: ['url'], rule: 'url', message: problem });
    }
    const names = given.notifications;
    if (!Array.isArray(names) || names.length === 0 || new Set(names).size !== names.length) {
        issues.push({
            path: ['notifications'],
            rule: 'notifications',
            message: 'is a list of notifications, each once',
        });
    } else {
        names.forEach((name, index) => {
            if (typeof name !== 'string' || !chat.includes(name)) {
                issues.push({ path: ['notifications', index], rule: 'unknown', message: 'has no chat channel' });
            }
        });
    }
    return issues.length > 0 ? { issues } : {
        ok: { platform: given.platform as string, url: given.url as string, notifications: names as string[] },
    };
};

/** `POST /notifications/chat-targets`. */
const register = (admins: readonly string[], chat: readonly string[]) => async (c: Context) => {
    const caller = await admin(c, admins);
    const checked = checkChatTarget(await bodyOf(c), chat);
    if ('issues' in checked) throw invalidInput('the chat target breaks a rule', { issues: checked.issues });
    const made = await addChatTarget(caller.tenant, checked.ok);
    if (made === null) throw limitReached(CHAT_TARGETS_MAX);
    return answer(c, made);
};

/** `GET /notifications/chat-targets`: the caller's tenant, without the URLs. */
const list = (admins: readonly string[]) => async (c: Context) => {
    const caller = await admin(c, admins);
    const items = await listChatTargets(caller.tenant);
    return answer(c, { items, total: items.length });
};

/** `DELETE /notifications/chat-targets/{id}`: an unknown and another tenant's id answer alike. */
const remove = (admins: readonly string[]) => async (c: Context) => {
    const caller = await admin(c, admins);
    const id = c.req.param('id') ?? '';
    if (!await deleteChatTarget(caller.tenant, id)) throw notFound();
    return answer(c, { id });
};

/** The chat target doors of R17-42, open to the domain's `role-admins`. */
export const chatRoutes = (app: Hono, admins: readonly string[], chat: readonly string[]): void => {
    app.post('/notifications/chat-targets', register(admins, chat));
    app.get('/notifications/chat-targets', list(admins));
    app.delete('/notifications/chat-targets/:id', remove(admins));
};
