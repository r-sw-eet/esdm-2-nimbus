// The lints of Agent MCP server (option `mcp: true`) (1007); the codes and their owner are in ../v06Codes.ts. Empty until lane MCP fills it.

import type { V06Lint } from '../v06Rules.ts';

export const mcpLint: V06Lint = {
    findings: () => ({ errors: [], warnings: [] }),
    placement: () => [],
};
