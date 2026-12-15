// `ops rebuild-audit-index` (R16-33): every row of `audit_index` goes, then one pass over the event store writes them
// again with the inserts of the subscription, which may write beside it. Like every verb it talks to the stores only.

import { AUDIT_INDEX } from '../auditModel.ts';
import { type AuditRow, clearAuditIndex, hasAuditIndex, insertRows } from './auditIndex.ts';
import { connect, head, observe } from './store.ts';
import { load } from '../shared/cursor.ts'; // @v06
import { storedTypes as stored } from '../shared/upcast.ts'; // @v06

type Answer = { code: number; body: unknown };

/** Rows written per insert. */
export const REBUILD_BATCH = 500;

// @v05only {
// /** Reads every event up to the head of the store once and indexes the model's own; answers the rows of the pass. */
// export const rebuildAuditIndex = async (): Promise<number> => {
//     const end = await head();
//     await clearAuditIndex();
//     if (end === null) return 0;
//     const stop = new AbortController();
//     let rows = 0;
// @v05only }
// @v06 {
/** What a pass did: the rows it read, how far the index holds every event, and whether that is its end. */
type Pass = { rows: number; reached: number | null; whole: boolean };

/**
 * Indexes the model events after `after` up to `end`, until the time `until`. With `lenient` a record whose event
 * cannot be read is left out from there on, and the pass is not whole; else it throws.
 */
const indexEvents = async (
    after: number | null,
    end: number,
    until: number | null = null,
    lenient = false,
): Promise<Pass> => {
    if (until !== null && until <= Date.now()) return { rows: 0, reached: after, whole: false };
    const stop = new AbortController();
    const timer = until === null ? undefined : setTimeout(() => stop.abort(), until - Date.now());
    const unread = new Set<string>();
    const rowOf = (event: Parameters<typeof AUDIT_INDEX.row>[0]): AuditRow | null => {
        if (unread.has(event.subject)) return null;
        try {
            return AUDIT_INDEX.row(event);
        } catch (error) {
            if (!lenient) throw error;
            unread.add(event.subject);
            return null;
        }
    };
    let reached = after;
    let rows = 0;
    // @v06 }
    let batch: AuditRow[] = [];
    try {
        // @v05only {
        // for await (const item of observe(null, { subject: '/', types: AUDIT_INDEX.types }, stop.signal)) {
        // @v05only }
        // @v06 {
        for await (const item of observe(after, { subject: '/', types: stored(AUDIT_INDEX.types) }, stop.signal)) {
            if (stop.signal.aborted) break;
            // @v06 }
            if (!('position' in item)) continue;
            if (item.event !== null) {
                // @v05only {
                // const row = AUDIT_INDEX.row(item.event);
                // @v05only }
                const row = rowOf(item.event); // @v06
                if (row !== null) batch.push(row);
            }
            if (batch.length >= REBUILD_BATCH || item.position >= end) {
                await insertRows(batch);
                rows += batch.length;
                batch = [];
                if (unread.size === 0) reached = item.position; // @v06
            }
            if (item.position >= end) break;
        }
        // @v06 {
    } catch (error) {
        // The end of the time breaks the read off; what is indexed by then stays.
        if (!stop.signal.aborted) throw error;
        // @v06 }
    } finally {
        clearTimeout(timer); // @v06
        stop.abort();
    }
    // @v05only {
    // return rows;
    // @v05only }
    return { rows, reached, whole: (reached ?? -1) >= end }; // @v06
};

// @v06 {
/** Reads every event up to the head of the store once and indexes the model's own; answers the rows of the pass. */
export const rebuildAuditIndex = async (): Promise<number> => {
    const end = await head();
    await clearAuditIndex();
    return end === null ? 0 : (await indexEvents(null, end)).rows;
};

/**
 * R17-126: writes the rows the subscription `audit-index` has not written yet, from its cursor (or `after`, where an
 * earlier pass ended) to the head of now. It leaves the cursor alone and needs no worker.
 */
export const indexToHead = async (after: number | null, until: number | null): Promise<Omit<Pass, 'rows'>> => {
    // The cursor first: every row up to it is written, and the head only grows.
    const cursor = await load('audit-index');
    const from = cursor === null || after === null ? cursor ?? after : Math.max(cursor, after);
    const end = await head();
    if (end === null || (from !== null && from >= end)) return { reached: from, whole: true };
    return await indexEvents(from, end, until, true);
};

// @v06 }
export const opsRebuildAuditIndex = async (rest: string[]): Promise<Answer | null> => {
    if (rest.length > 0) return null;
    connect();
    if (!await hasAuditIndex()) {
        return {
            code: 2,
            body: { error: 'NO_AUDIT_INDEX', message: 'audit_index does not exist: start the app once first' },
        };
    }
    return { code: 0, body: { rebuilt: 'audit-index', rows: await rebuildAuditIndex() } };
};
