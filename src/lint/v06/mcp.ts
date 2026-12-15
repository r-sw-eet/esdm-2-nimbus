// The lints of the agent MCP server (1007, R17-185): 1007-E1, E2, W1, W2, raised only with the option `mcp: true`.
// The reading of which model door becomes a tool lives here, so the generator and the lint read it alike.

import type { BoundedContext, Findings, Model } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';

/** MCP_TOOLS_WARN (section C): above this many tools an agent without a slice gets too many. */
export const MCP_TOOLS_WARN = 64;

/** The argument a command tool takes as its idempotency key (R17-183). */
export const IDEMPOTENCY_ARGUMENT = '_idempotencyKey';

/** The MCP tool name form: 1 to 128 of `[A-Za-z0-9_.-]`. */
export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/** A command or query door of the model, and why it is no tool (null: it is one). */
export interface McpDoor {
    context: string;
    name: string;
    route: string;
    kind: 'command' | 'query';
    skipped: 'upload' | 'challenge' | null;
}

export const usesMcp = (model: Model): boolean => model.options.mcp === true;

const challengeDoors = (model: Model): string[] => {
    const root = model.rateLimits.raw?.['rate-limits'];
    const challenge = root !== null && typeof root === 'object' ? (root as Record<string, unknown>)['challenge'] : null;
    const doors = challenge !== null && typeof challenge === 'object'
        ? (challenge as Record<string, unknown>)['doors']
        : null;
    return Array.isArray(doors) ? doors.map(String) : [];
};

/** Every command and query door of the model's bounded contexts, in model order (R17-179). */
export const mcpDoors = (model: Model): McpDoor[] => {
    const listed = challengeDoors(model);
    const challenged = (route: string, name: string, marked: boolean) =>
        marked || listed.includes(route) || listed.includes(name);
    const queries = (context: BoundedContext) =>
        context.queries.filter((query) => context.readModel(query.readModel) !== null);
    return model.boundedContexts.flatMap((context) => [
        ...context.aggregates.flatMap((aggregate) =>
            aggregate.commands.map((command): McpDoor => {
                const route = `${context.name}/${command.name}`;
                const skipped = command.uploadFields().length > 0
                    ? 'upload'
                    : challenged(route, command.name, command.door.challenge)
                    ? 'challenge'
                    : null;
                return { context: context.name, name: command.name, route, kind: 'command', skipped };
            })
        ),
        ...queries(context).map((query): McpDoor => {
            const route = `${context.name}/${query.name}`;
            const skipped = challenged(route, query.name, query.door.challenge) ? 'challenge' : null;
            return { context: context.name, name: query.name, route, kind: 'query', skipped };
        }),
    ]);
};

const findings = (model: Model): Findings => {
    if (!usesMcp(model)) return { errors: [], warnings: [] };
    const errors: string[] = [];
    const warnings: string[] = [];
    const doors = mcpDoors(model);
    const tools = doors.filter((door) => door.skipped === null);
    const seen = new Map<string, string>();
    for (const tool of tools) {
        if (!TOOL_NAME.test(tool.name)) {
            errors.push(`1007-E1: ${tool.route}: the tool name "${tool.name}" is not 1 to 128 of [A-Za-z0-9_.-]`);
        }
        const first = seen.get(tool.name);
        if (first !== undefined) {
            errors.push(`1007-E1: ${tool.route}: the tool name "${tool.name}" is taken by ${first}`);
        } else seen.set(tool.name, tool.route);
    }
    for (const context of model.boundedContexts) {
        for (const aggregate of context.aggregates) {
            for (const command of aggregate.commands) {
                if (command.data.fields.some((field) => field.name === IDEMPOTENCY_ARGUMENT)) {
                    errors.push(
                        `1007-E2: ${context.name}/${command.name}: the data property ${IDEMPOTENCY_ARGUMENT} is the tool's idempotency key`,
                    );
                }
            }
        }
    }
    for (const door of doors.filter((door) => door.skipped !== null)) {
        const why = door.skipped === 'upload' ? 'an upload command' : 'a door with a challenge';
        warnings.push(`1007-W1: ${door.route}: ${why} is HTTP only and no MCP tool`);
    }
    if (tools.length > MCP_TOOLS_WARN) {
        warnings.push(
            `1007-W2: the app has ${tools.length} MCP tools, more than ${MCP_TOOLS_WARN}; an agent without a slice gets all`,
        );
    }
    return { errors, warnings };
};

export const mcpLint: V06Lint = {
    findings,
    placement: () => [],
};
