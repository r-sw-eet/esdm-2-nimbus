// The runner's MCP client (`mcp:`, runner keys of 0.6): JSON-RPC posted to /mcp, the answer recorded as the
// JSON-RPC result, an `rpcError`, or the HTTP body when the answer holds no JSON-RPC.

import type { Answer, Json } from './conformanceRules.ts';

export const MCP_CLIENT_VERSION = '2025-06-18';

/** The state of the MCP client of one run: ids count from 1, the version an `initialize` answered. */
export class McpState {
    nextId = 1;
    protocolVersion: string | null = null;
}

/** What one `mcp:` step sends: method and body, or a bare HTTP method. */
export type McpRequest =
    | { kind: 'rpc'; method: string; body: string; notify?: Json }
    | { kind: 'raw'; body: string }
    | { kind: 'http'; method: string }
    | { kind: 'discover' };

const rpc = (state: McpState, method: string, params?: Json): { method: string; body: string } => ({
    method,
    body: JSON.stringify({ jsonrpc: '2.0', id: state.nextId++, method, ...(params === undefined ? {} : { params }) }),
});

/** The request of an `mcp:` value in any of its forms. */
export const mcpRequest = (state: McpState, spec: Json): McpRequest => {
    if (spec === 'discover') return { kind: 'discover' };
    if (spec === 'initialize') {
        return {
            kind: 'rpc',
            ...rpc(state, 'initialize', {
                protocolVersion: MCP_CLIENT_VERSION,
                capabilities: {},
                clientInfo: { name: 'c4', version: '1' },
            }),
            notify: { jsonrpc: '2.0', method: 'notifications/initialized' },
        };
    }
    if (spec === 'ping') return { kind: 'rpc', ...rpc(state, 'ping') };
    if (spec === null || typeof spec !== 'object') throw new Error(`mcp: unknown form ${JSON.stringify(spec)}`);
    if (spec.raw !== undefined) return { kind: 'raw', body: String(spec.raw) };
    if (spec.http !== undefined) return { kind: 'http', method: String(spec.http).toUpperCase() };
    if (spec.list !== undefined) {
        if (spec.list !== 'tools' && spec.list !== 'resources') throw new Error(`mcp: list ${spec.list}`);
        return { kind: 'rpc', ...rpc(state, `${spec.list}/list`) };
    }
    if (spec.call !== undefined) {
        return {
            kind: 'rpc',
            ...rpc(state, 'tools/call', { name: String(spec.call), arguments: spec.arguments ?? {} }),
        };
    }
    if (spec.read !== undefined) return { kind: 'rpc', ...rpc(state, 'resources/read', { uri: String(spec.read) }) };
    if (spec.method !== undefined) return { kind: 'rpc', ...rpc(state, String(spec.method), spec.params) };
    throw new Error(`mcp: unknown form ${JSON.stringify(spec)}`);
};

/** The path of `/mcp` with `contexts: [a, b]`. */
export const mcpPath = (contexts: Json): string =>
    Array.isArray(contexts) && contexts.length > 0 ? `mcp?contexts=${contexts.map(String).join(',')}` : 'mcp';

/** The headers of an MCP request: JSON in, JSON or SSE out, the answered version after an initialize. */
export const mcpHeaders = (state: McpState): Record<string, string> => ({
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(state.protocolVersion === null ? {} : { 'MCP-Protocol-Version': state.protocolVersion }),
});

const parseJson = (text: string): Json => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

/** The JSON-RPC message of an answer: plain JSON, or the first `data:` of a `text/event-stream` answer. */
const message = (answer: Answer): Json => {
    if ((answer.headers?.['content-type'] ?? '').startsWith('text/event-stream')) {
        const data = (answer.raw ?? '').split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) =>
            l.slice(5).trimStart()
        );
        return parseJson(data.join('\n'));
    }
    return answer.body;
};

const sorted = (values: Json[]): string[] => values.map(String).sort();

/**
 * The recorded body: the `result` (with `names`, `uris`, `envelope` or `json` added for list, call and read), an
 * `{rpcError: {code, message}}`, or the HTTP body when the answer holds no JSON-RPC.
 */
export const mcpBody = (method: string | null, answer: Answer): Json => {
    const msg = message(answer);
    const isRpc = msg !== null && typeof msg === 'object' && !Array.isArray(msg) && msg.jsonrpc === '2.0';
    if (!isRpc) return answer.body;
    if (msg.error !== undefined) return { rpcError: { code: msg.error.code, message: msg.error.message } };
    if (answer.status !== 200) return answer.body;
    const result: Json = msg.result ?? null;
    if (result === null || typeof result !== 'object') return result;
    const firstText = (list: Json): Json => parseJson(String(Array.isArray(list) ? list[0]?.text ?? '' : ''));
    if (method === 'tools/list') return { ...result, names: sorted((result.tools ?? []).map((t: Json) => t.name)) };
    if (method === 'resources/list') {
        return { ...result, uris: sorted((result.resources ?? []).map((r: Json) => r.uri)) };
    }
    if (method === 'tools/call') {
        const envelope = firstText(result.content);
        return envelope === undefined ? result : { ...result, envelope };
    }
    if (method === 'resources/read') {
        const json = firstText(result.contents);
        return json === undefined ? result : { ...result, json };
    }
    return result;
};

/** The version an `initialize` answered, kept for the later requests of the run. */
export const answeredVersion = (method: string | null, answer: Answer, body: Json): string | null =>
    method === 'initialize' && answer.status === 200 && typeof body?.protocolVersion === 'string'
        ? body.protocolVersion
        : null;

/** `resource_metadata="<url>"` of a `WWW-Authenticate` header. */
export const resourceMetadataUrl = (header: string | undefined): string | null =>
    /resource_metadata="([^"]+)"/.exec(header ?? '')?.[1] ?? null;
