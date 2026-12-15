// The agent MCP server (1007, R17-172 to R17-185): stateless JSON-RPC on `POST /mcp`, the protected resource
// metadata of RFC 9728, and one tool per command and query door, each call run through the door in process.

import { getCorrelationId } from '@nimbus-cqrs/hono';
import type { Context, Hono } from 'hono';
import { OPENAPI } from '../openapi.ts';
import { rawBody } from '../write/body.ts';
import { toHttp, tokenMissing } from './errors.ts';
import { type AuthModel, bearer, callerOfToken, keySource, prepareAuth } from './gate.ts';
import { keyHash, onceByKey } from './mcpCalls.ts';
import { inMcpCall } from './mcpScope.ts';
import {
    type DoorAnswer,
    IDEMPOTENCY_ARGUMENT,
    type McpTool,
    type McpToolModel,
    queryString,
    toolResult,
    toolsOf,
} from './mcpTools.ts';
import { count } from './telemetry.ts';
import { ownIssuer } from './token.ts';

/** MCP_PROTOCOL_VERSIONS (section C), newest last. */
export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-11-25', '2026-07-28'] as const;
/** MCP_METADATA_MAX_AGE_S (section C). */
export const MCP_METADATA_MAX_AGE_S = 300;

/** What the generator writes into `src/mcpModel.ts`. */
export interface McpModel extends McpToolModel {
    /** The domain name: `serverInfo.name` and `resource_name`. */
    domain: string;
    /** The actors of `auth.yaml`; null in an app without one, which takes every caller as anonymous. */
    auth: AuthModel | null;
}

/** The generated contexts whose doors are tools too (R17-179). */
const SYSTEM_CONTEXTS = ['access', 'custom-fields'];

const NEWEST = MCP_PROTOCOL_VERSIONS[MCP_PROTOCOL_VERSIONS.length - 1];

/** The canonical resource URI of the endpoint (RFC 8707): no trailing slash, no query. */
export const resourceUri = (): string => `${ownIssuer()}/mcp`;

const metadataUrl = (): string => `${ownIssuer()}/.well-known/oauth-protected-resource/mcp`;

// deno-lint-ignore no-explicit-any
type Json = any;

const isObject = (value: unknown): value is Record<string, Json> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const envelope = (c: Context, status: 400 | 403 | 405, error: string, message: string, details: Json) =>
    c.json({ error, message, details }, status);

const rpcResult = (id: Json, result: Json) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: Json, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** R17-174: an `Origin` other than the app's own or one of MCP_ALLOWED_ORIGINS is refused (DNS rebinding). */
const originAllowed = (origin: string): boolean => {
    const canonical = (text: string): string | null => {
        try {
            const url = new URL(text);
            return url.origin === 'null' ? null : url.origin.toLowerCase();
        } catch {
            return null;
        }
    };
    const asked = canonical(origin);
    if (asked === null) return false;
    const allowed = [ownIssuer(), ...(Deno.env.get('MCP_ALLOWED_ORIGINS') ?? '').split(/\s+/)]
        .filter((entry) => entry !== '')
        .map(canonical);
    return allowed.includes(asked);
};

/** Headers of the `/mcp` request a door does not get: the body's own, the transport's and the correlation. */
const NOT_FORWARDED = new Set([
    'accept',
    'connection',
    'content-encoding',
    'content-length',
    'content-type',
    'host',
    'mcp-protocol-version',
    'mcp-session-id',
    'origin',
    'request-id',
    'transfer-encoding',
    'x-correlation-id',
    'x-request-id',
]);

/** R17-181: the door of a tool, run in process with the `/mcp` request's token, client address and headers. */
const runDoor = async (app: Hono, c: Context, tool: McpTool, args: Record<string, unknown>): Promise<DoorAnswer> => {
    const url = new URL(tool.path + (tool.method === 'GET' ? queryString(args) : ''), c.req.url);
    const headers = new Headers();
    for (const [name, value] of c.req.raw.headers) if (!NOT_FORWARDED.has(name)) headers.set(name, value);
    headers.set('accept', 'application/json');
    headers.set('x-correlation-id', getCorrelationId(c));
    if (tool.method === 'POST') headers.set('content-type', 'application/json');
    const request = new Request(url, {
        method: tool.method,
        headers,
        body: tool.method === 'POST' ? JSON.stringify(args) : undefined,
        signal: c.req.raw.signal,
    });
    const response = await app.fetch(request, c.env);
    return { status: response.status, body: await response.text() };
};

/** The tools and contexts of the app, read once per isolate from its client contract. */
const catalogOf = (model: McpModel) => {
    let read: { tools: McpTool[]; contexts: Set<string> } | null = null;
    return () => {
        if (read !== null) return read;
        const tools = toolsOf(JSON.parse(OPENAPI), {
            contexts: [...model.contexts, ...SYSTEM_CONTEXTS],
            descriptions: model.descriptions,
        });
        read = { tools, contexts: new Set([...model.contexts, ...tools.map((tool) => tool.context)]) };
        return read;
    };
};

const appVersion = (): string => {
    try {
        return String(JSON.parse(OPENAPI)?.info?.version ?? '');
    } catch {
        return '';
    }
};

/** Mounts `/mcp` and, with `auth.yaml`, both metadata paths. */
export const mcpRoutes = (app: Hono, model: McpModel): void => {
    const catalog = catalogOf(model);
    const devConsole = () => Deno.env.get('DEV_CONSOLE') === 'true';

    if (model.auth !== null) {
        // R17-178: one document at both paths; no door, so no rate limit (R16-10).
        const auth = model.auth;
        const metadata = async (c: Context) => {
            await prepareAuth(auth).catch(() => {});
            const settings = keySource()?.settings;
            const issuer = settings?.mode === 'issuer' && settings.issuer !== null ? settings.issuer : ownIssuer();
            return c.body(
                JSON.stringify({
                    resource: resourceUri(),
                    authorization_servers: [issuer],
                    bearer_methods_supported: ['header'],
                    resource_name: model.domain,
                }),
                200,
                { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${MCP_METADATA_MAX_AGE_S}` },
            );
        };
        app.get('/.well-known/oauth-protected-resource/mcp', metadata);
        app.get('/.well-known/oauth-protected-resource', metadata);
    }

    app.on(['GET', 'DELETE'], '/mcp', (c: Context) =>
        c.json(
            {
                error: 'METHOD_NOT_ALLOWED',
                message: 'The MCP endpoint takes POST only',
                details: { errorCode: 'METHOD_NOT_ALLOWED' },
            },
            405,
            { Allow: 'POST' },
        ));

    app.post('/mcp', async (c: Context) => {
        // R17-174: body size, Origin, token, JSON, method.
        const raw = await rawBody(c);
        const origin = c.req.header('origin');
        if (origin !== undefined && !originAllowed(origin)) {
            count('esdm_access_refused_total', { door: 'mcp', code: 'ORIGIN_REFUSED' });
            return envelope(c, 403, 'FORBIDDEN', 'This origin may not call the MCP endpoint', {
                errorCode: 'ORIGIN_REFUSED',
            });
        }
        let subject: string | null = null;
        if (model.auth !== null) {
            try {
                await prepareAuth(model.auth).catch(() => {});
                const caller = await callerOfToken(bearer(c), resourceUri());
                if (caller === null) throw tokenMissing();
                subject = caller.subject;
            } catch (error) {
                const { status, body } = toHttp(error);
                if (status !== 401) throw error;
                const failed = (body.details as Json)?.errorCode === 'TOKEN_MISSING' ? '' : ', error="invalid_token"';
                return c.json(body, 401, {
                    'WWW-Authenticate': `Bearer resource_metadata="${metadataUrl()}"${failed}`,
                });
            }
        }
        const version = c.req.header('mcp-protocol-version');
        if (version !== undefined && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
            return envelope(c, 400, 'INVALID_INPUT', `MCP protocol version ${version} is not spoken here`, {
                errorCode: 'PROTOCOL_VERSION',
                supported: [...MCP_PROTOCOL_VERSIONS],
            });
        }
        const { tools, contexts } = catalog();
        const sliceText = c.req.query('contexts');
        let slice = tools;
        if (sliceText !== undefined) {
            const names = sliceText.split(',').map((name) => name.trim());
            if (names.some((name) => !contexts.has(name))) {
                return envelope(c, 400, 'INVALID_INPUT', 'contexts names a context the app does not have', {
                    errorCode: 'INVALID_PARAMETER',
                    parameter: 'contexts',
                });
            }
            slice = tools.filter((tool) => names.includes(tool.context));
        }

        let message: Json;
        try {
            message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        } catch {
            return c.json(rpcError(null, -32700, 'Parse error'), 400);
        }
        if (Array.isArray(message)) return c.json(rpcError(null, -32600, 'A batch is not taken'));
        if (!isObject(message) || message.jsonrpc !== '2.0') return c.json(rpcError(null, -32600, 'Invalid Request'));
        // R17-173: a response (no method) or a notification (no id) needs no answer.
        if (!('method' in message) || !('id' in message)) return c.body(null, 202);
        const id = message.id;
        if (typeof message.method !== 'string' || !(id === null || ['string', 'number'].includes(typeof id))) {
            return c.json(rpcError(null, -32600, 'Invalid Request'));
        }
        const params: Json = message.params ?? {};

        switch (message.method) {
            case 'initialize': {
                const asked = isObject(params) ? params.protocolVersion : undefined;
                return c.json(rpcResult(id, {
                    protocolVersion: (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : NEWEST,
                    capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
                    serverInfo: { name: model.domain, version: appVersion() },
                }));
            }
            case 'ping':
                return c.json(rpcResult(id, {}));
            case 'tools/list':
                return c.json(rpcResult(id, {
                    tools: slice.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
                }));
            case 'tools/call': {
                if (!isObject(params) || typeof params.name !== 'string') {
                    return c.json(rpcError(id, -32602, 'Invalid params: name is no text'));
                }
                const tool = slice.find((t) => t.name === params.name);
                if (tool === undefined) return c.json(rpcError(id, -32602, `Unknown tool: ${params.name}`));
                const given = params.arguments ?? {};
                if (!isObject(given)) return c.json(rpcError(id, -32602, 'Invalid params: arguments is no object'));
                const { [IDEMPOTENCY_ARGUMENT]: key, ...args } = given;
                if (tool.method === 'POST' && key !== undefined && typeof key !== 'string') {
                    return c.json(rpcError(id, -32602, `Invalid params: ${IDEMPOTENCY_ARGUMENT} is no text`));
                }
                const doorArgs = tool.method === 'POST' ? args : given;
                try {
                    const run = (causation: string | null) =>
                        inMcpCall({ audience: resourceUri(), causation }, () => runDoor(app, c, tool, doorArgs));
                    let answer: DoorAnswer;
                    if (tool.method === 'POST' && typeof key === 'string') {
                        const hash = await keyHash(subject, key);
                        answer = await onceByKey(hash, subject, () => run(`mcp:${hash}`));
                    } else {
                        answer = await run(null);
                    }
                    const result = toolResult(answer);
                    return c.json(result === null ? rpcError(id, -32603, 'Internal error') : rpcResult(id, result));
                } catch {
                    return c.json(rpcError(id, -32603, 'Internal error'));
                }
            }
            case 'resources/list':
                return c.json(rpcResult(id, {
                    resources: [
                        ...(devConsole()
                            ? [{ uri: 'esdm://catalog', name: 'catalog', mimeType: 'application/json' }]
                            : []),
                        { uri: 'esdm://openapi', name: 'openapi', mimeType: 'application/json' },
                    ],
                }));
            case 'resources/read': {
                const uri = isObject(params) ? params.uri : undefined;
                if (uri === 'esdm://openapi') {
                    return c.json(rpcResult(id, { contents: [{ uri, mimeType: 'application/json', text: OPENAPI }] }));
                }
                if (uri === 'esdm://catalog' && devConsole()) {
                    const answer = await app.fetch(new Request(new URL('/_dev/catalog', c.req.url)), c.env);
                    if (answer.status !== 200) return c.json(rpcError(id, -32603, 'Internal error'));
                    return c.json(rpcResult(id, {
                        contents: [{ uri, mimeType: 'application/json', text: await answer.text() }],
                    }));
                }
                return c.json(rpcError(id, -32602, `Unknown resource: ${String(uri)}`));
            }
            default:
                return c.json(rpcError(id, -32601, `Method not found: ${message.method}`));
        }
    });
};
