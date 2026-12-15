// The doors of the recipient (0020 section 6, R17-34 to R17-37): the inbox, marking items read, and the preferences.
// Every door needs a token; an acting token may read the inbox only.

import { Exception } from '@nimbus-cqrs/core';
import type { Context, Hono } from 'hono';
import type { Caller } from './caller.ts';
import { doorMarks } from './doorChecks.ts';
import { invalidInput, tokenMissing } from './errors.ts';
import { type DoorSpec, gate } from './gate.ts';
import {
    markRead,
    NOTIFY_PAGE_DEFAULT,
    NOTIFY_PAGE_MAX,
    NOTIFY_READ_IDS_MAX,
    personalChannels,
    reaches,
    readInbox,
    readPreferences,
    specNamed,
    writePreferences,
} from '../eventstore/notifyFeed.ts';

/** The door names of rate limits (R17-47). */
export const INBOX_DOOR = 'notifications';
export const READ_DOOR = 'notifications/read';
export const PREFERENCES_DOOR = 'notifications/preferences';
/** A body of these doors is small; a larger one is refused unread. */
export const NOTIFY_BODY_MAX_BYTES = 65_536;

type Issue = { path: (string | number)[]; rule: string; message: string };

const spec = (name: string, refusesActingAs: boolean): DoorSpec => ({
    name,
    path: name,
    actors: null,
    refusesActingAs,
    needsConfirmed: false,
    ...doorMarks(name),
});

/** Every door needs a token, whatever actors it holds (401 without one). */
const reader = async (c: Context, name: string, refusesActingAs: boolean): Promise<Caller> => {
    const caller = await gate(c, spec(name, refusesActingAs));
    if (caller.subject === null) throw tokenMissing();
    return caller;
};

const answer = (c: Context, body: unknown) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(body, 200);
};

const bodyOf = async (c: Context): Promise<unknown> => {
    const text = await c.req.text();
    if (new TextEncoder().encode(text).length > NOTIFY_BODY_MAX_BYTES) {
        throw invalidInput('the body is too large', {
            issues: [{ path: [], rule: 'size', message: `at most ${NOTIFY_BODY_MAX_BYTES} bytes` }],
        });
    }
    try {
        return JSON.parse(text);
    } catch {
        throw invalidInput('the body is no JSON', { issues: [{ path: [], rule: 'json', message: 'is no JSON' }] });
    }
};

const refused = (issues: Issue[]) => invalidInput('the request breaks a rule', { issues });

const parameter = (name: string, message: string, code = 'INVALID_PARAMETER'): Exception =>
    new Exception('INVALID_INPUT', message, { errorCode: code, query: INBOX_DOOR, parameter: name }, 400);

const WHOLE = /^[1-9][0-9]{0,8}$/;

/** R17-34: `unread=true`, `page` from 1, `pageSize` from 1 to NOTIFY_PAGE_MAX; any other parameter is refused. */
export const inboxParams = (url: string): { unread: boolean; page: number; pageSize: number } => {
    const params = new URL(url).searchParams;
    for (const name of [...new Set(params.keys())].sort()) {
        if (!['unread', 'page', 'pageSize'].includes(name)) {
            throw parameter(name, `${name} is not a parameter of ${INBOX_DOOR}`, 'UNKNOWN_PARAMETER');
        }
        if (params.getAll(name).length > 1) throw parameter(name, `${name} is given twice`);
    }
    const unread = params.get('unread');
    if (unread !== null && unread !== 'true' && unread !== 'false') {
        throw parameter('unread', 'unread is true or false');
    }
    const page = params.get('page') ?? '1';
    if (!WHOLE.test(page)) throw parameter('page', 'page is a whole number from 1');
    const size = params.get('pageSize') ?? String(NOTIFY_PAGE_DEFAULT);
    if (!WHOLE.test(size) || Number(size) > NOTIFY_PAGE_MAX) {
        throw parameter('pageSize', `pageSize is a whole number from 1 to ${NOTIFY_PAGE_MAX}`);
    }
    return { unread: unread === 'true', page: Number(page), pageSize: Number(size) };
};

/** `GET /notifications` (R17-34); an acting token reads what the user sees (R17-37). */
const inbox = async (c: Context) => {
    const caller = await reader(c, INBOX_DOOR, false);
    const paging = inboxParams(c.req.url);
    return answer(c, await readInbox({ subject: caller.subject!, tenant: caller.tenant }, paging));
};

/** R17-35: `{ids}` of 1 to NOTIFY_READ_IDS_MAX texts, or `{all: true}`. */
export const checkRead = (body: unknown): { ok: readonly string[] | 'all' } | { issues: Issue[] } => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { issues: [{ path: [], rule: 'object', message: 'is no JSON object' }] };
    }
    const given = body as Record<string, unknown>;
    const unknown = Object.keys(given).filter((key) => key !== 'ids' && key !== 'all');
    if (unknown.length > 0) return { issues: [{ path: [unknown[0]], rule: 'unknown', message: 'is no field' }] };
    if (given.all !== undefined) {
        if (given.all !== true || given.ids !== undefined) {
            return { issues: [{ path: ['all'], rule: 'all', message: 'is true, without ids' }] };
        }
        return { ok: 'all' };
    }
    const ids = given.ids;
    if (
        !Array.isArray(ids) || ids.length < 1 || ids.length > NOTIFY_READ_IDS_MAX ||
        ids.some((id) => typeof id !== 'string')
    ) {
        return { issues: [{ path: ['ids'], rule: 'ids', message: `is a list of 1 to ${NOTIFY_READ_IDS_MAX} ids` }] };
    }
    return { ok: ids as string[] };
};

/** `POST /notifications/read` (R17-35). */
const read = async (c: Context) => {
    const caller = await reader(c, READ_DOOR, true);
    const checked = checkRead(await bodyOf(c));
    if ('issues' in checked) throw refused(checked.issues);
    return answer(c, { marked: await markRead({ subject: caller.subject!, tenant: caller.tenant }, checked.ok) });
};

/** A BCP 47 language tag: a language, then subtags of 1 to 8 letters or digits. */
const TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

/** R17-36: a checked `PUT` body, or its issues; a locked channel set off is a conflict, checked after. */
export const checkPreferences = (
    body: unknown,
    actors: readonly string[],
): { ok: { locale: string | null; channels: { notification: string; channel: string; on: boolean }[] } } | {
    issues: Issue[];
} => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { issues: [{ path: [], rule: 'object', message: 'is no JSON object' }] };
    }
    const given = body as Record<string, unknown>;
    const issues: Issue[] = [];
    for (const key of Object.keys(given)) {
        if (key !== 'locale' && key !== 'channels') {
            issues.push({ path: [key], rule: 'unknown', message: 'is no field' });
        }
    }
    const locale = given.locale;
    if (locale !== undefined && (typeof locale !== 'string' || !TAG.test(locale) || locale.length > 35)) {
        issues.push({ path: ['locale'], rule: 'locale', message: 'is a BCP 47 language tag' });
    }
    const raw = given.channels ?? [];
    const channels: { notification: string; channel: string; on: boolean }[] = [];
    if (!Array.isArray(raw)) issues.push({ path: ['channels'], rule: 'channels', message: 'is a list' });
    else {
        raw.forEach((item, index) => {
            const choice = (item !== null && typeof item === 'object' ? item : {}) as Record<string, unknown>;
            const spec = typeof choice.notification === 'string' ? specNamed(choice.notification) : undefined;
            if (spec === undefined || !reaches(spec, actors)) {
                issues.push({
                    path: ['channels', index, 'notification'],
                    rule: 'unknown',
                    message: 'is no notification',
                });
                return;
            }
            if (!personalChannels(spec).some((channel) => channel.name === choice.channel)) {
                issues.push({ path: ['channels', index, 'channel'], rule: 'unknown', message: 'is no channel of it' });
                return;
            }
            if (typeof choice.on !== 'boolean') {
                issues.push({ path: ['channels', index, 'on'], rule: 'boolean', message: 'is true or false' });
                return;
            }
            channels.push({ notification: spec.name, channel: String(choice.channel), on: choice.on });
        });
    }
    return issues.length > 0 ? { issues } : { ok: { locale: (locale as string | undefined) ?? null, channels } };
};

/** 409 PREFERENCE_LOCKED: a locked channel cannot be turned off (R17-36). */
export const preferenceLocked = (notification: string, channel: string): Exception =>
    new Exception('CONFLICT', `${channel} of ${notification} cannot be turned off`, {
        errorCode: 'PREFERENCE_LOCKED',
        notification,
        channel,
    }, 409);

/** `GET /notifications/preferences` (R17-36). */
const preferences = async (c: Context) => {
    const caller = await reader(c, PREFERENCES_DOOR, true);
    return answer(c, await readPreferences(caller.subject!, caller.actors));
};

/** `PUT /notifications/preferences` (R17-36): nothing of the request is stored when one choice is refused. */
const setPreferences = async (c: Context) => {
    const caller = await reader(c, PREFERENCES_DOOR, true);
    const checked = checkPreferences(await bodyOf(c), caller.actors);
    if ('issues' in checked) throw refused(checked.issues);
    for (const choice of checked.ok.channels) {
        const channel = specNamed(choice.notification)!.channels.find((ch) => ch.name === choice.channel)!;
        if (channel.locked && !choice.on) throw preferenceLocked(choice.notification, choice.channel);
    }
    await writePreferences(caller.subject!, checked.ok.locale, checked.ok.channels);
    return answer(c, await readPreferences(caller.subject!, caller.actors));
};

/** The doors of R17-34 to R17-36. */
export const inboxRoutes = (app: Hono): void => {
    app.get('/notifications', inbox);
    app.post('/notifications/read', read);
    app.get('/notifications/preferences', preferences);
    app.put('/notifications/preferences', setPreferences);
};
