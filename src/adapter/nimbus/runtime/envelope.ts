// R17-59: the event envelope of a webhook delivery and of the stream (0015, 0016): CloudEvents 1.0 in JSON, the keys
// in a fixed order, no white space. Built once, when the delivery row is written; every attempt sends these bytes.

/** What the envelope reads of a stored event. */
export interface EnvelopeEvent {
    /** The store event id. */
    id: string;
    /** The event's stored source (R7-2). */
    source: string;
    /** The stored type. */
    type: string;
    /** The record id. */
    subject: string;
    /** The stored time. */
    time: string | Date;
    /** The stored payload. */
    data: Record<string, unknown>;
}

/** The time as RFC 3339 in UTC with milliseconds. */
const utcMillis = (time: string | Date): string => {
    const date = time instanceof Date ? time : new Date(time);
    if (Number.isNaN(date.getTime())) throw new Error(`the stored time ${JSON.stringify(String(time))} is no time`);
    return date.toISOString();
};

/**
 * The envelope bytes: `specversion`, `id`, `source`, `type`, `subject`, `time`, `datacontenttype`, `dataversion` (only
 * at version 2 or more), `data`. `hidden` names the payload fields left out: the `personal` and `secret` fields of
 * the event and its custom fields (0003).
 */
export const envelope = (event: EnvelopeEvent, version: number, hidden: readonly string[]): string => {
    const data: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(event.data)) {
        if (!hidden.includes(name)) data[name] = value;
    }
    return JSON.stringify({
        specversion: '1.0',
        id: String(event.id),
        source: event.source,
        type: event.type,
        subject: event.subject,
        time: utcMillis(event.time),
        datacontenttype: 'application/json',
        ...(version >= 2 ? { dataversion: version } : {}),
        data,
    });
};
