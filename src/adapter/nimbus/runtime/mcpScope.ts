// What a door needs to know while it runs as an MCP tool call (R17-177, R17-183): the token audience `/mcp` accepts
// and the causation of a call with an idempotency key. Outside a tool call there is none.

import { AsyncLocalStorage } from 'node:async_hooks';

export interface McpCall {
    /** The canonical resource URI `<APP_BASE_URL>/mcp`, the one more audience a token may carry on the call. */
    audience: string;
    /** `mcp:<SHA-256 hex of subject and key>` for a command call with `_idempotencyKey`, else null. */
    causation: string | null;
}

const scope = new AsyncLocalStorage<McpCall>();

/** The MCP call the current door runs in, or null for an HTTP request. */
export const mcpCall = (): McpCall | null => scope.getStore() ?? null;

/** Runs a door inside an MCP call. */
export const inMcpCall = <T>(call: McpCall, work: () => Promise<T>): Promise<T> => scope.run(call, work);
