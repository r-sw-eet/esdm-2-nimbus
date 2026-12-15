// The PostgreSQL event store's envelope: one row of the `eventstore` table.

import { Event } from '@nimbus-cqrs/core';
import { upcast } from '../shared/upcast.ts'; // @v06

/** One row of the `eventstore` table - the store-level event envelope. */
export type StoreEvent = {
    id: string;
    /** The event type and subject under the names every store shares. */
    type: string;
    subject: string;
    aggregate: string;
    aggregateId: string;
    playhead: number;
    event: string;
    source: string;
    /** Null for an event that another writer stored without one. */
    correlationId: string | null;
    /** The reaction (policy or process manager) whose command appended the event, null for a caller's own. */
    causationId: string | null;
    payload: Record<string, unknown>;
    recordedOn: Date;
    /** Who wrote it (R15-12): `{subject, tenant}`, plus `realSubject` and `system` when set; null before 0.4. */
    caller: Record<string, unknown> | null;
    version: number; // @v06
    traceparent?: string | null; // @v06
};

// Named, never `*`: a later release adds a column under this one's prepared statements.
export const EVENT_COLUMNS = [
    'id',
    'aggregate',
    'aggregate_id',
    'playhead',
    'event',
    'source',
    'correlation_id',
    'causation_id',
    'payload',
    'recorded_on',
    'caller',
    'event_version', // @v06
    'traceparent', // @v06
];

export const rowToStoreEvent = (row: Record<string, unknown>): StoreEvent => {
    return {
        id: String(row.id),
        type: String(row.event),
        subject: `/${String(row.aggregate)}/${String(row.aggregate_id)}`,
        aggregate: String(row.aggregate),
        aggregateId: String(row.aggregate_id),
        playhead: Number(row.playhead),
        event: String(row.event),
        source: String(row.source),
        correlationId: typeof row.correlation_id === 'string' ? row.correlation_id : null,
        causationId: typeof row.causation_id === 'string' ? row.causation_id : null,
        payload: row.payload as Record<string, unknown>,
        recordedOn: row.recorded_on as Date,
        caller: row.caller !== null && typeof row.caller === 'object' ? row.caller as Record<string, unknown> : null,
        version: Number(row.event_version ?? 1), // @v06
        traceparent: typeof row.traceparent === 'string' ? row.traceparent : null, // @v06
    };
};

export const subjectToStream = (
    subject: string,
): { aggregate: string; aggregateId: string } => {
    const segments = subject.split('/').filter((segment) => segment !== '');

    return {
        aggregate: segments[0] ?? '',
        aggregateId: segments.slice(1).join('/'),
    };
};

export const storeEventToNimbusEvent = <TEvent extends Event>(
    storeEvent: StoreEvent,
): TEvent => {
    const shape = upcast(storeEvent.event, storeEvent.version, storeEvent.payload, storeEvent.id); // @v06
    return {
        specversion: '1.0',
        id: storeEvent.id,
        ...(storeEvent.correlationId === null ? {} : { correlationid: storeEvent.correlationId }),
        time: storeEvent.recordedOn.toISOString(),
        source: storeEvent.source,
        // @v05only {
        // type: storeEvent.event,
        // @v05only }
        type: shape.type, // @v06
        subject: `/${storeEvent.aggregate}/${storeEvent.aggregateId}`,
        // @v05only {
        // data: storeEvent.payload,
        // @v05only }
        data: shape.data, // @v06
        ...(storeEvent.caller === null ? {} : { caller: storeEvent.caller }),
    } as TEvent;
};
