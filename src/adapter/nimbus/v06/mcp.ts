// Agent MCP server (1007, R17-172 to R17-185), on with the generator option `mcp: true`: `POST /mcp`, the protected
// resource metadata and one tool per command and query door. The tools are read from the app's final client
// contract at boot, so a door another part adds to a context is a tool without a change here.

import { parseAll } from '@std/yaml';
import { hasAuth } from '../doorEmitter.ts';
import { mcpDoors, usesMcp } from '../../../lint/v06/mcp.ts';
import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';
import { q } from '../quote.ts';

export const MCP_MODEL_PATH = 'src/mcpModel.ts';

const RUNTIME: [string, string][] = [
    ['mcp.ts', 'src/shared/mcp.ts'],
    ['mcpTools.ts', 'src/shared/mcpTools.ts'],
    ['mcpCalls.ts', 'src/shared/mcpCalls.ts'],
    ['mcpScope.ts', 'src/shared/mcpScope.ts'],
];

const yamlFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of Deno.readDirSync(dir)) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory) out.push(...yamlFiles(path));
        else if (/\.ya?ml$/.test(entry.name)) out.push(path);
    }
    return out.sort();
};

/** The `description` of each command and query as written, by route `<context>/<name>` (R17-179). */
export const descriptions = (model: Model): Record<string, string> => {
    const dir = model.v06.modelDir;
    const written = new Map<string, string>();
    if (dir !== null) {
        for (const file of yamlFiles(dir)) {
            let documents: unknown[];
            try {
                documents = parseAll(Deno.readTextFileSync(file), { schema: 'core' }) as unknown[];
            } catch {
                continue;
            }
            for (const doc of documents) {
                const d = doc as Record<string, unknown> | null;
                if (d === null || typeof d !== 'object' || (d.kind !== 'command' && d.kind !== 'query')) continue;
                const context = (d.scope as Record<string, unknown> | undefined)?.boundedContext;
                if (typeof context !== 'string' || typeof d.name !== 'string') continue;
                if (typeof d.description === 'string' && d.description.trim() !== '') {
                    written.set(`${context}/${d.name}`, d.description.trim());
                }
            }
        }
    }
    const routes = mcpDoors(model).map((door) => door.route);
    return Object.fromEntries(
        routes.filter((route) => written.has(route)).map((route) => [route, written.get(route)!]),
    );
};

/** The generated `src/mcpModel.ts`: the domain, the bounded contexts, the descriptions and the auth model. */
export const mcpModelTs = (model: Model): string => {
    const auth = hasAuth(model);
    const described = Object.entries(descriptions(model));
    return [
        '// The MCP server of the model (1007): the contexts whose doors are tools and their descriptions; generated.',
        '',
        ...(auth ? ["import { AUTH_MODEL } from './auth.ts';"] : []),
        "import type { McpModel } from './shared/mcp.ts';",
        '',
        'export const MCP_MODEL: McpModel = {',
        `    domain: ${q(model.domain)},`,
        `    contexts: [${model.boundedContexts.map((context) => q(context.name)).join(', ')}],`,
        ...(described.length === 0 ? ['    descriptions: {},'] : [
            '    descriptions: {',
            ...described.map(([route, text]) => `        ${q(route)}: ${q(text)},`),
            '    },',
        ]),
        `    auth: ${auth ? 'AUTH_MODEL' : 'null'},`,
        '};',
        '',
    ].join('\n');
};

const README = `## MCP server (1007)

The app serves its commands and queries as tools of an MCP server (Model Context Protocol, stateless Streamable
HTTP): \`POST /mcp\` takes one JSON-RPC message and answers JSON. Each tool is one command or query door, named by
its \`operationId\` of \`openapi.json\`; a tool call runs the door in process with the caller's token, so it passes
every check the HTTP door makes and answers the same refusals. Upload doors and doors with a challenge are HTTP only.

- \`/mcp?contexts=<a>,<b>\` lists and reaches only the tools of those bounded contexts.
- A command tool call may carry \`_idempotencyKey\`: the same key of the same caller answers the first 2xx answer
  again for ten minutes and runs nothing.
- Resources: \`esdm://openapi\` always, \`esdm://catalog\` only with \`DEV_CONSOLE=true\`.
- A browser request whose \`Origin\` is neither the origin of \`APP_BASE_URL\` nor in \`MCP_ALLOWED_ORIGINS\` (a space
  list) is refused with 403.
- With \`auth.yaml\` every request needs a token whose audience is the \`audience\` of \`auth.yaml\` or
  \`<APP_BASE_URL>/mcp\`. A request without one answers 401 with \`WWW-Authenticate\` pointing at the protected resource
  metadata \`<APP_BASE_URL>/.well-known/oauth-protected-resource/mcp\`, which names the authorization server. With an
  issuer an MCP client signs in on its own; own sign-in (\`issue\` mode) is no full OAuth server, so an agent needs a
  token configured in its client.`;

export const mcpPart: Part05 = {
    release: '0.6',
    moduleNames: ['mcp'],
    used: usesMcp,
    runtime: () => RUNTIME,
    files: (model: Model) => [[MCP_MODEL_PATH, mcpModelTs(model)]],
    routes: () => ({
        imports: ["import { MCP_MODEL } from './mcpModel.ts';", "import { mcpRoutes } from './shared/mcp.ts';"],
        beforeReady: ['mcpRoutes(app, MCP_MODEL);'],
        afterReady: [],
    }),
    envNames: () => [{
        name: 'MCP_ALLOWED_ORIGINS',
        value: '',
        comment: 'Origins (space list) of browser pages that may call /mcp besides APP_BASE_URL (1007).',
    }],
    composeEnv: () => ['MCP_ALLOWED_ORIGINS'],
    moduleFiles: () => ({ mcp: [MCP_MODEL_PATH, ...RUNTIME.map(([, path]) => path)] }),
    readme: () => README,
};
