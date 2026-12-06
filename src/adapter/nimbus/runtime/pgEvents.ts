// The PostgreSQL event store's envelope: one row of the `eventstore` table.

import { Event } from '@nimbus-cqrs/core';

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
    correlationId: string;
    /** The reaction (policy or process manager) whose command appended the event, null for a caller's own. */
    causationId: string | null;
    payload: Record<string, unknown>;
    recordedOn: Date;
};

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
        correlationId: String(row.correlation_id),
        causationId: typeof row.causation_id === 'string' ? row.causation_id : null,
        payload: row.payload as Record<string, unknown>,
        recordedOn: row.recorded_on as Date,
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
    return {
        specversion: '1.0',
        id: storeEvent.id,
        correlationid: storeEvent.correlationId,
        time: storeEvent.recordedOn.toISOString(),
        source: storeEvent.source,
        type: storeEvent.event,
        subject: `/${storeEvent.aggregate}/${storeEvent.aggregateId}`,
        data: storeEvent.payload,
    } as TEvent;
};
