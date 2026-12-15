// The store as the decisions of an import see it (R17-133, R17-134): the write module reads and appends through here.
// Outside an import, and in mode `each`, it is the store itself; in mode `all` an append only keeps the decided events,
// and a read of a subject sees them after the stored ones, so each row is decided on the rows before it.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Event } from '@nimbus-cqrs/core';
import { append as storeAppend, load as storeLoad, type Precondition, type StoreEvent } from './store.ts';
import { currentVersion } from '../shared/upcast.ts';

export * from './store.ts';

/** The events and preconditions of an import, collected while its rows are decided. */
export interface ImportSession {
    /** Mode `all`: nothing is written until every row is decided. */
    readonly dry: boolean;
    events: Event[];
    preconditions: Precondition[];
}

const sessions = new AsyncLocalStorage<ImportSession>();

/** Runs the decisions of `work` inside a session: what they append is kept in it (and written unless dry). */
export const inSession = <T>(session: ImportSession, work: () => Promise<T>): Promise<T> => sessions.run(session, work);

/** The subject a precondition names, null for one over a query. */
const subjectOf = (precondition: Precondition): string | null => {
    const subject = (precondition as { payload?: { subject?: unknown } }).payload?.subject;
    return typeof subject === 'string' ? subject : null;
};

/** M1 append, as an import sees it. */
export const append = async (events: Event[], preconditions: Precondition[] = []): Promise<void> => {
    const session = sessions.getStore();
    if (session === undefined) return await storeAppend(events, preconditions);
    if (!session.dry) {
        await storeAppend(events, preconditions);
        session.events.push(...events);
        return;
    }
    // A subject an earlier row decided on is judged by that row's precondition: its decided version is not stored yet.
    const touched = new Set(session.events.map((event) => event.subject));
    session.preconditions.push(...preconditions.filter((p) => !touched.has(subjectOf(p) ?? '')));
    session.events.push(...events);
};

/** The events earlier rows of a mode `all` file decided, as a boundary reads stored ones (R17-136). */
export const decidedItems = (): { type: string; data: Record<string, unknown> }[] => {
    const session = sessions.getStore();
    if (session === undefined || !session.dry) return [];
    return session.events.map((event) => ({ type: event.type, data: (event.data ?? {}) as Record<string, unknown> }));
};

/** A decided event as a stored one of either store, so the handler reads it like any other. */
const pending = (event: Event, index: number, playhead: number): StoreEvent => {
    const [, aggregate = '', ...rest] = event.subject.split('/');
    const causation = (event as { causationid?: unknown }).causationid;
    const caller = (event as { caller?: unknown }).caller ?? null;
    const version = currentVersion(event.type);
    return {
        specversion: '1.0',
        id: `pending-${index}`,
        time: event.time,
        source: event.source,
        subject: event.subject,
        type: event.type,
        data: {
            payload: event.data,
            nimbusMeta: {
                ...(event.correlationid == null ? {} : { correlationid: event.correlationid }),
                ...(typeof causation === 'string' ? { causationid: causation } : {}),
                ...(caller === null ? {} : { caller }),
                ...(version > 1 ? { version } : {}),
            },
        },
        aggregate,
        aggregateId: rest.join('/'),
        playhead,
        event: event.type,
        correlationId: event.correlationid ?? null,
        causationId: typeof causation === 'string' ? causation : null,
        payload: event.data,
        recordedOn: new Date(event.time),
        caller,
        version,
    } as unknown as StoreEvent;
};

/** M1 load, as an import sees it: the stored events of the subject, then the ones decided for it. */
export async function* load(subject: string): AsyncGenerator<StoreEvent, void, void> {
    let playhead = 0;
    for await (const event of storeLoad(subject)) {
        playhead = Number((event as { playhead?: unknown }).playhead ?? playhead + 1);
        yield event;
    }
    const session = sessions.getStore();
    if (session === undefined || !session.dry) return;
    for (const [index, event] of session.events.entries()) {
        if (event.subject === subject) yield pending(event, index, ++playhead);
    }
}
