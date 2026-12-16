// The event-sourced core of the contexts the generator adds on its own (0004 `access`, 0003 `custom-fields`): one
// subject per tenant or person, a decision on its folded events, and a read model row the command waits for.

import { createEvent, type Event, Exception, getLogger, InvalidInputException } from '@nimbus-cqrs/core';
import { getCorrelationId } from '@nimbus-cqrs/hono';
import type { Hono } from 'hono';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/core';
import { head, load, type StoreEvent, storeEventToNimbusEvent } from '../eventstore/store.ts';
import { type Caller, callerMeta } from '../shared/caller.ts';
import { ensure } from '../shared/cursor.ts';
import { doorMarks } from '../shared/doorChecks.ts'; // @v05
import { roleNotApplied } from '../shared/errors.ts';
import { bearer, gate } from '../shared/gate.ts';
import { run } from '../shared/subscription.ts';
import { commandBody } from '../write/body.ts';
import {
    lostRace,
    MUTATE_ATTEMPTS,
    onVersion,
    pristine,
    type Version,
    versionOf,
    writeEvents,
} from '../write/decide.ts';
import { SYSTEM } from './systemModel.ts';

/** What the generator writes into `systemModel.ts` of the app. */
export interface SystemModel {
    domain: string;
    source: string;
    /** Every door of the model by its route, with its actors (null: public) and whether a custom role may open it. */
    doors: readonly { path: string; actors: readonly string[] | null; grantable: boolean }[];
    roleAdmins: readonly string[];
    actingAs: readonly string[];
    /** The aggregates with custom fields, each with its `endEvents`. */
    records: Readonly<Record<string, readonly string[]>>;
    aggregates: readonly string[];
    actors: readonly string[];
    /** The named types of `*.fieldtypes.yaml`, in the custom field spelling. */
    modelTypes: Readonly<
        Record<
            string,
            {
                name: string;
                base: string;
                options: Record<string, unknown>;
                label: string | null;
                message: string | null;
            }
        >
    >;
}

/** ROLE_APPLY_WAIT_MS of the blueprint constants: how long a command waits for its read model row (R15-18). */
export const ROLE_APPLY_WAIT_MS = 5_000;

/** One context of the generator's own: its events live under `/<name>/<key>`, its rows in one collection. */
export interface SystemContext<S> {
    /** The context name and the first segment of its subjects. */
    readonly name: string;
    readonly collection: string;
    /** The event names of the context, without the domain. */
    readonly events: readonly string[];
    readonly initial: () => S;
    /** Applies one stored event; `name` is the event name without the domain and context. */
    readonly evolve: (state: S, name: string, data: Record<string, unknown>, time: string) => S;
}

/** One event a decision appends, by its short name. */
export type Decided = { name: string; data: Record<string, unknown> };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A subject segment of any text: base64url, the alphabet every store takes in a subject. */
export const segment = (text: string): string =>
    btoa(String.fromCharCode(...encoder.encode(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const unsegment = (text: string): string =>
    decoder.decode(
        Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
    );

export const typeOf = (context: { name: string }, name: string): string => `${SYSTEM.domain}.${context.name}.${name}`;

const subjectOf = (context: { name: string }, key: string): string => `/${context.name}/${segment(key)}`;

const shortName = (context: { name: string }, type: string): string | null => {
    const prefix = `${SYSTEM.domain}.${context.name}.`;
    return type.startsWith(prefix) ? type.slice(prefix.length) : null;
};

/** The state of one key folded from its events, and the version the decision read. */
export const loadState = async <S>(context: SystemContext<S>, key: string): Promise<{ state: S; version: Version }> => {
    let state = context.initial();
    let version: Version = null;
    for await (const stored of load(subjectOf(context, key))) {
        const event = storeEventToNimbusEvent(stored as StoreEvent);
        const name = shortName(context, event.type);
        if (name !== null) state = context.evolve(state, name, event.data as Record<string, unknown>, event.time);
        version = versionOf(stored as StoreEvent);
    }
    return { state, version };
};

const notPristine = (error: unknown): boolean =>
    error instanceof Exception && error.details?.errorCode === 'SUBJECT_NOT_PRISTINE';

/**
 * Decides on the folded state and appends on the version it read; a lost race decides again. The events carry the
 * caller (R15-12). The command answers once its row is written, at most ROLE_APPLY_WAIT_MS later (R15-18).
 */
export const decideAndWrite = async <S, R>(
    context: SystemContext<S>,
    key: string,
    command: string,
    caller: Caller,
    correlationId: string,
    decide: (state: S) => { events: Decided[]; result: R },
): Promise<R> => {
    const subject = subjectOf(context, key);
    for (let attempt = 1;; attempt++) {
        const { state, version } = await loadState(context, key);
        const { events, result } = decide(state);
        if (events.length === 0) return result;
        const built: Event[] = events.map(({ name, data }) => ({
            ...createEvent<Event>({
                type: typeOf(context, name),
                source: SYSTEM.source,
                correlationid: correlationId,
                subject,
                data,
            }),
            caller: callerMeta(caller),
        }));
        try {
            await writeEvents(built, [version === null ? pristine(subject) : onVersion(subject, version)]);
        } catch (error) {
            if (!(lostRace(error) || notPristine(error)) || attempt >= MUTATE_ATTEMPTS) throw error;
            continue;
        }
        await applied(context, key, command);
        return result;
    }
};

// ---- the read model -------------------------------------------------------------------------

export type Row<S> = { _id: string; revision: number; state: S };

const collection = async <S>(context: SystemContext<S>) => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    return db.collection<Row<S>>(context.collection);
};

const DUPLICATE_KEY = 11000;

/** Folds the key again from the store and writes its row, unless a newer one is there already. */
export const writeRow = async <S>(context: SystemContext<S>, key: string): Promise<void> => {
    const { state, version } = await loadState(context, key);
    if (version === null) return;
    const revision = Number(version);
    const rows = await collection(context);
    try {
        await rows.updateOne(
            { _id: key, revision: { $lt: revision } },
            { $set: { revision, state } },
            { upsert: true },
        );
    } catch (error) {
        // A newer row of the same key won: the upsert met its id.
        if ((error as { code?: unknown }).code !== DUPLICATE_KEY) throw error;
    }
};

/** R15-18: the command's answer means its row is written; after ROLE_APPLY_WAIT_MS the answer is 503. */
const applied = async <S>(context: SystemContext<S>, key: string, command: string): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), ROLE_APPLY_WAIT_MS);
    });
    try {
        const outcome = await Promise.race([writeRow(context, key).then(() => 'written' as const), late]);
        if (outcome === 'late') throw new Error('no answer in time');
    } catch (error) {
        // The event stays stored; the feed of the worker writes the row later.
        getLogger().warn({
            category: 'System',
            message: `the row of ${command} is not written yet`,
            error: error as Error,
        });
        throw roleNotApplied();
    } finally {
        clearTimeout(timer);
    }
};

/** The row of one key, or null. */
export const readRow = async <S>(context: SystemContext<S>, key: string): Promise<S | null> =>
    (await (await collection(context)).findOne({ _id: key }))?.state as S ?? null;

/** Every row whose state fits a filter, for the hooks that look across tenants. */
export const findRows = async <S>(context: SystemContext<S>, filter: Record<string, unknown>): Promise<Row<S>[]> =>
    await (await collection(context)).find(filter as never).toArray() as Row<S>[];

// ---- the feed that writes rows a command could not ----------------------------------------------

const feedOf = (context: SystemContext<unknown>) => ({
    id: `system_${context.collection}_1`,
    start: 'beginning' as const,
    subject: `/${context.name}`,
    types: context.events.map((name) => typeOf(context, name)),
    key: (event: { subject: string }) => event.subject,
    handle: async (event: { subject: string }) => {
        const key = event.subject.split('/').filter((part) => part !== '')[1];
        if (key !== undefined) await writeRow(context, unsegment(key));
    },
});

/** In the worker: one feed per context, so a row missed by its command is written from the store. */
export const startSystemFeeds = async (contexts: readonly SystemContext<unknown>[]): Promise<void> => {
    const feeds = contexts.map(feedOf);
    await ensure(feeds, head);
    for (const feed of feeds) {
        run(feed as never).catch((error) =>
            getLogger().critical({ category: 'System', message: `the feed ${feed.id} ended`, error: error as Error })
        );
    }
};

// ---- the bodies of the doors ------------------------------------------------------------------

export type Body = Record<string, unknown>;

type Issue = { path: (string | number)[]; rule: string; limit?: unknown };

/** The body of a door as an object; a field of the wrong kind is one issue (0017 section 2 shape). */
export class BodyCheck {
    readonly issues: Issue[] = [];
    readonly body: Body;

    constructor(raw: unknown) {
        this.body = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Body : {};
    }

    private fail(name: string, rule: string, limit?: unknown): undefined {
        this.issues.push({ path: ['data', name], rule, ...(limit === undefined ? {} : { limit }) });
        return undefined;
    }

    text(name: string, required = true, max = 200): string | undefined {
        const value = this.body[name];
        if (value === undefined) return required ? this.fail(name, 'required') : undefined;
        if (typeof value !== 'string' || value === '') return this.fail(name, 'type', 'string');
        if (value.length > max) return this.fail(name, 'maxLength', max);
        return value;
    }

    texts(name: string, max = 500): string[] | undefined {
        const value = this.body[name];
        if (value === undefined) return this.fail(name, 'required');
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return this.fail(name, 'type', 'array');
        if (value.length > max) return this.fail(name, 'maxItems', max);
        return [...new Set(value as string[])];
    }

    /** Throws the 400 with every issue, in the order the fields were read. */
    done(): void {
        if (this.issues.length > 0) {
            throw new InvalidInputException('The provided input is invalid', {
                errorCode: 'INVALID_INPUT',
                issues: this.issues,
            });
        }
    }
}

/** A door of a context of the generator's own: its gate and what it runs. */
export interface SystemDoor {
    readonly name: string;
    readonly actors: readonly string[] | null;
    /** `token` is the bearer token of the request. */
    readonly run: (body: unknown, caller: Caller, correlationId: string, token: string | null) => Promise<unknown>;
}

/**
 * The routes `/<context>/<door>` of the doors of one context: the body, then the gate of R15-1 (the access commands
 * refuse an acting token, R15-20), then the command.
 */
export const mount = (web: Hono, context: string, doors: readonly SystemDoor[], refusesActingAs: boolean): void => {
    for (const door of doors) {
        const spec = {
            name: door.name,
            path: `${context}/${door.name}`,
            actors: door.actors,
            refusesActingAs,
            needsConfirmed: false,
            ...doorMarks(`${context}/${door.name}`), // @v05
        };
        web.post(`/${context}/${door.name}`, async (c) => {
            const body = await commandBody(c);
            const caller = await gate(c, spec);
            return c.json(await door.run(body, caller, getCorrelationId(c), bearer(c)));
        });
    }
};
