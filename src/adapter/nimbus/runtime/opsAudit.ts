// `ops rebuild-audit-index` (R16-33): every row of `audit_index` goes, then one pass over the event store writes them
// again with the inserts of the subscription, which may write beside it. Like every verb it talks to the stores only.

import { AUDIT_INDEX } from '../auditModel.ts';
import { type AuditRow, clearAuditIndex, hasAuditIndex, insertRows } from './auditIndex.ts';
import { connect, head, observe } from './store.ts';
import { storedTypes as stored } from '../shared/upcast.ts'; // @v06

type Answer = { code: number; body: unknown };

/** Rows written per insert. */
export const REBUILD_BATCH = 500;

/** Reads every event up to the head of the store once and indexes the model's own; answers the rows of the pass. */
export const rebuildAuditIndex = async (): Promise<number> => {
    const end = await head();
    await clearAuditIndex();
    if (end === null) return 0;
    const stop = new AbortController();
    let rows = 0;
    let batch: AuditRow[] = [];
    try {
        // @v05only {
        // for await (const item of observe(null, { subject: '/', types: AUDIT_INDEX.types }, stop.signal)) {
        // @v05only }
        for await (const item of observe(null, { subject: '/', types: stored(AUDIT_INDEX.types) }, stop.signal)) { // @v06
            if (!('position' in item)) continue;
            if (item.event !== null) {
                const row = AUDIT_INDEX.row(item.event);
                if (row !== null) batch.push(row);
            }
            if (batch.length >= REBUILD_BATCH || item.position >= end) {
                await insertRows(batch);
                rows += batch.length;
                batch = [];
            }
            if (item.position >= end) break;
        }
    } finally {
        stop.abort();
    }
    return rows;
};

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
