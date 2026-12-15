// The remembered answers of command tool calls with an idempotency key (R17-183), in the read store collection
// `mcp_calls`: a running call holds a claim row, so a second call with the same key waits for its answer.

import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { clockNow } from './clock.ts';
import { sleep } from './failure.ts';
import type { DoorAnswer } from './mcpTools.ts';

/** MCP_IDEMPOTENCY_MS (section C): how long a 2xx answer is answered again. */
export const MCP_IDEMPOTENCY_MS = 600_000;
/** How long a running call's claim holds before another call with the same key may run. */
export const MCP_CLAIM_MS = 30_000;

const COLLECTION = 'mcp_calls';
const POLL_MS = 50;

interface CallRow {
    key_hash: string;
    subject: string;
    status: number | null;
    body: string | null;
    expires_at: Date;
}

const hex = (bytes: ArrayBuffer): string =>
    [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The key of a call: the SHA-256 hex of the subject (or empty) and the key, one line each. */
export const keyHash = async (subject: string | null, key: string): Promise<string> =>
    hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${subject ?? ''}\n${key}`)));

let indexed: Promise<unknown> | null = null;

const calls = async () => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const collection = (await getMongoConnectionManager().getDatabase(env.MONGO_DB)).collection<CallRow>(COLLECTION);
    indexed ??= collection.createIndex({ key_hash: 1 }, { unique: true, name: 'mcp_calls_key' }).catch((error) => {
        indexed = null;
        throw error;
    });
    await indexed;
    return collection;
};

const duplicate = (error: unknown): boolean => (error as { code?: unknown })?.code === 11000;

const ok = (status: number): boolean => status >= 200 && status < 300;

/**
 * Answers the remembered answer of the key, or runs the call once: a 2xx answer is kept for MCP_IDEMPOTENCY_MS, a
 * refusal or a crash leaves nothing behind, so the next call with the key is judged again.
 */
export const onceByKey = async (
    hash: string,
    subject: string | null,
    run: () => Promise<DoorAnswer>,
): Promise<DoorAnswer> => {
    const rows = await calls();
    for (;;) {
        await rows.deleteMany({ expires_at: { $lte: new Date(clockNow()) } });
        const found = await rows.findOne({ key_hash: hash });
        if (found !== null && found.status !== null && found.body !== null) {
            return { status: found.status, body: found.body };
        }
        if (found !== null) {
            await sleep(POLL_MS);
            continue;
        }
        try {
            await rows.insertOne({
                key_hash: hash,
                subject: subject ?? '',
                status: null,
                body: null,
                expires_at: new Date(clockNow() + MCP_CLAIM_MS),
            });
        } catch (error) {
            if (duplicate(error)) continue;
            throw error;
        }
        let answer: DoorAnswer;
        try {
            answer = await run();
        } catch (error) {
            await rows.deleteOne({ key_hash: hash, status: null });
            throw error;
        }
        if (ok(answer.status)) {
            await rows.updateOne({ key_hash: hash }, {
                $set: {
                    status: answer.status,
                    body: answer.body,
                    expires_at: new Date(clockNow() + MCP_IDEMPOTENCY_MS),
                },
            });
        } else {
            await rows.deleteOne({ key_hash: hash, status: null });
        }
        return answer;
    }
};
