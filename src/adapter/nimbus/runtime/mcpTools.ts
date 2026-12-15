// The tools of the MCP server (1007, R17-179): read from the app's own client contract, so every command and query
// door another part adds to a bounded context, `access` or `custom-fields` is a tool without a list kept here.

/** One JSON value of the client contract. */
// deno-lint-ignore no-explicit-any
type Json = any;

/** A tool: what `tools/list` shows, and the door a call runs. */
export interface McpTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    /** The bounded context the slice of R17-180 reads. */
    context: string;
    method: 'POST' | 'GET';
    path: string;
}

/** What the generator knows of the model: the contexts that hold tools and the model's descriptions by route. */
export interface McpToolModel {
    contexts: readonly string[];
    descriptions: Readonly<Record<string, string>>;
}

/** The argument a command tool takes as its idempotency key (R17-183). */
export const IDEMPOTENCY_ARGUMENT = '_idempotencyKey';

const ROUTE = /^\/([^/{}]+)\/([^/{}]+)$/;

const resolved = (value: Json, schemas: Record<string, Json>, depth = 0): Json => {
    if (depth > 32 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => resolved(item, schemas, depth + 1));
    const ref = value['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
        return resolved(schemas[ref.slice('#/components/schemas/'.length)] ?? {}, schemas, depth + 1);
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolved(item, schemas, depth + 1)]));
};

const commandInput = (operation: Json, schemas: Record<string, Json>): Record<string, unknown> | null => {
    const content = operation?.requestBody?.content;
    if (content === undefined) return { type: 'object', properties: { [IDEMPOTENCY_ARGUMENT]: { type: 'string' } } };
    const json = content['application/json'];
    // A multipart door (R15-47) takes files, which no tool argument carries.
    if (json === undefined) return null;
    const schema = resolved(json.schema ?? {}, schemas);
    return {
        ...schema,
        type: 'object',
        properties: { ...(schema.properties ?? {}), [IDEMPOTENCY_ARGUMENT]: { type: 'string' } },
    };
};

const queryInput = (operation: Json, schemas: Record<string, Json>): Record<string, unknown> => {
    const parameters = ((operation?.parameters ?? []) as Json[]).filter((p) => p?.in === 'query');
    const properties = Object.fromEntries(parameters.map((p) => {
        const schema = resolved(p.schema ?? {}, schemas);
        return [p.name, typeof p.description === 'string' ? { ...schema, description: p.description } : schema];
    }));
    const required = parameters.filter((p) => p.required === true).map((p) => String(p.name));
    return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) };
};

/** A door with a proof of work: a challenge stops machines on purpose (R17-179, T24). */
const challenged = (operation: Json): boolean =>
    ((operation?.parameters ?? []) as Json[]).some((p) => p?.in === 'header' && /^x-challenge$/i.test(p?.name ?? ''));

/**
 * The tools of a client contract: each `POST` (command) and `GET` (query) route `/<context>/<name>` of the contexts
 * the model names, except multipart and challenge doors, sorted by name; the first route of a name wins.
 */
export const toolsOf = (openapi: Json, model: McpToolModel): McpTool[] => {
    const schemas = openapi?.components?.schemas ?? {};
    const tools = new Map<string, McpTool>();
    for (const path of Object.keys(openapi?.paths ?? {}).sort()) {
        const route = ROUTE.exec(path);
        if (route === null || !model.contexts.includes(route[1])) continue;
        for (const method of ['post', 'get'] as const) {
            const operation = openapi.paths[path][method];
            if (operation === undefined || typeof operation.operationId !== 'string') continue;
            if (challenged(operation)) continue;
            const inputSchema = method === 'post' ? commandInput(operation, schemas) : queryInput(operation, schemas);
            if (inputSchema === null || tools.has(operation.operationId)) continue;
            const at = `${route[1]}/${route[2]}`;
            tools.set(operation.operationId, {
                name: operation.operationId,
                description: model.descriptions[at] ?? at,
                inputSchema,
                context: route[1],
                method: method === 'post' ? 'POST' : 'GET',
                path,
            });
        }
    }
    return [...tools.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
};

/** R17-179: a query call's arguments as the query string 0008 reads; a list repeats its key. */
export const queryString = (args: Record<string, unknown>): string => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(args)) {
        for (const item of Array.isArray(value) ? value : [value]) {
            if (item === undefined || item === null) continue;
            search.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item));
        }
    }
    const text = search.toString();
    return text === '' ? '' : '?' + text;
};

/** The answer of a door: its status and its body as text. */
export interface DoorAnswer {
    status: number;
    body: string;
}

const parsed = (text: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

/** R17-182: a 2xx answer or a refusal as the tool result; null for a 500, which is the JSON-RPC error -32603. */
export const toolResult = (answer: DoorAnswer): Record<string, unknown> | null => {
    if (answer.status === 500) return null;
    const body = parsed(answer.body);
    const content = [{ type: 'text', text: answer.body }];
    if (answer.status >= 200 && answer.status < 300) {
        return { content, ...(isObject(body) ? { structuredContent: body } : {}), isError: false };
    }
    return { content, structuredContent: { status: answer.status, ...(isObject(body) ? body : {}) }, isError: true };
};
