// Agent MCP server (option `mcp: true`) (1007, R17-172 to R17-185). An empty part until lane MCP fills it: used by no model.

import type { Model } from '../../../model/types.ts';
import type { Part05 } from '../parts.ts';

export const mcpPart: Part05 = {
    release: '0.6',
    moduleNames: ['mcp'],
    used: (_model: Model): boolean => false,
};
