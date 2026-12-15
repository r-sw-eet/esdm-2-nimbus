// R17-1: every lint code of the 0.6 drafts, with the lane that owns it and the lint module under v06/ that raises it.
// Each code fires only for a model that uses its feature, so a 0.5 model raises none (R17-3).

/** The lanes of the 0.6 build, each the one owner of its codes. */
export type V06Lane = 'SCH' | 'MAIL' | 'N1' | 'WH' | 'STR' | 'VER' | 'PDE' | 'EXP' | 'IMP' | 'HOST' | 'STUB' | 'MCP';

/** The lint modules under src/lint/v06/, by the name of their part. */
export type V06LintModule =
    | 'schedule'
    | 'mailTemplate'
    | 'notifications'
    | 'webhooks'
    | 'stream'
    | 'versions'
    | 'personalExport'
    | 'exports'
    | 'imports'
    | 'hostAuth'
    | 'customStubs'
    | 'mcp';

export interface V06Code {
    /** The prefixed code, the first word of its finding, such as `0013-E1`. */
    code: string;
    severity: 'error' | 'warning';
    lane: V06Lane;
    module: V06LintModule;
    /** A code that only a generator option can raise (R17-1: 1007 with `mcp: true`). */
    option?: 'mcp' | 'telemetry';
    /** A code that is no lint finding but a refusal before any write (1005-E3, R17-163). */
    refusal?: 'beforeWrite';
}

export const V06_CODES: readonly V06Code[] = [
    { code: '0013-E1', severity: 'error', lane: 'SCH', module: 'schedule' },
    { code: '0013-E2', severity: 'error', lane: 'SCH', module: 'schedule' },
    { code: '0013-E3', severity: 'error', lane: 'SCH', module: 'schedule' },
    { code: '0013-E4', severity: 'error', lane: 'SCH', module: 'schedule' },
    { code: '0013-W1', severity: 'warning', lane: 'SCH', module: 'schedule' },
    { code: '0013-W2', severity: 'warning', lane: 'SCH', module: 'schedule' },
    { code: '0014-E1', severity: 'error', lane: 'MAIL', module: 'mailTemplate' },
    { code: '0014-E2', severity: 'error', lane: 'MAIL', module: 'mailTemplate' },
    { code: '0014-E3', severity: 'error', lane: 'MAIL', module: 'mailTemplate' },
    { code: '0014-E4', severity: 'error', lane: 'MAIL', module: 'mailTemplate' },
    { code: '0014-E5', severity: 'error', lane: 'MAIL', module: 'mailTemplate' },
    { code: '0014-E6', severity: 'error', lane: 'MAIL', module: 'mailTemplate' },
    { code: '0020-E1', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-E2', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-E3', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-E4', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-E5', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-E6', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-E7', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-E8', severity: 'error', lane: 'N1', module: 'notifications' },
    { code: '0020-W1', severity: 'warning', lane: 'N1', module: 'notifications' },
    { code: '0020-W2', severity: 'warning', lane: 'N1', module: 'notifications' },
    { code: '0020-W3', severity: 'warning', lane: 'N1', module: 'notifications' },
    { code: '0015-E1', severity: 'error', lane: 'WH', module: 'webhooks' },
    { code: '0015-E3', severity: 'error', lane: 'WH', module: 'webhooks' },
    { code: '0015-E4', severity: 'error', lane: 'WH', module: 'webhooks' },
    { code: '0015-E5', severity: 'error', lane: 'WH', module: 'webhooks' },
    { code: '0016-E2', severity: 'error', lane: 'STR', module: 'stream' },
    { code: '0016-E4', severity: 'error', lane: 'STR', module: 'stream' },
    { code: '0018-E1', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-E2', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-E3', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-E4', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-E5', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-E6', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-E7', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-E8', severity: 'error', lane: 'VER', module: 'versions' },
    { code: '0018-W1', severity: 'warning', lane: 'VER', module: 'versions' },
    { code: '0018-W2', severity: 'warning', lane: 'VER', module: 'versions' },
    { code: '0018-W3', severity: 'warning', lane: 'VER', module: 'versions' },
    { code: '0019-E1', severity: 'error', lane: 'PDE', module: 'personalExport' },
    { code: '0019-E2', severity: 'error', lane: 'PDE', module: 'personalExport' },
    { code: '0019-E3', severity: 'error', lane: 'PDE', module: 'personalExport' },
    { code: '0019-W2', severity: 'warning', lane: 'PDE', module: 'personalExport' },
    { code: '0008-E9', severity: 'error', lane: 'EXP', module: 'exports' },
    { code: '0008-E10', severity: 'error', lane: 'EXP', module: 'exports' },
    { code: '0008-E11', severity: 'error', lane: 'EXP', module: 'exports' },
    { code: '0008-E12', severity: 'error', lane: 'EXP', module: 'exports' },
    { code: '0008-W4', severity: 'warning', lane: 'EXP', module: 'exports' },
    { code: '0008-W5', severity: 'warning', lane: 'EXP', module: 'exports' },
    { code: '1004-E3', severity: 'error', lane: 'IMP', module: 'imports' },
    { code: '1004-E4', severity: 'error', lane: 'IMP', module: 'imports' },
    { code: '1004-E5', severity: 'error', lane: 'IMP', module: 'imports' },
    { code: '1004-E6', severity: 'error', lane: 'IMP', module: 'imports' },
    { code: '1004-E7', severity: 'error', lane: 'IMP', module: 'imports' },
    { code: '1004-W1', severity: 'warning', lane: 'IMP', module: 'imports' },
    { code: '1004-W2', severity: 'warning', lane: 'IMP', module: 'imports' },
    { code: '0011-E3', severity: 'error', lane: 'HOST', module: 'hostAuth' },
    { code: '0011-E4', severity: 'error', lane: 'HOST', module: 'hostAuth' },
    { code: '0011-E5', severity: 'error', lane: 'HOST', module: 'hostAuth' },
    { code: '0011-E6', severity: 'error', lane: 'HOST', module: 'hostAuth' },
    { code: '0011-E7', severity: 'error', lane: 'HOST', module: 'hostAuth' },
    { code: '0011-W1', severity: 'warning', lane: 'HOST', module: 'hostAuth' },
    { code: '1005-E1', severity: 'error', lane: 'STUB', module: 'customStubs' },
    { code: '1005-E2', severity: 'error', lane: 'STUB', module: 'customStubs' },
    { code: '1005-E3', severity: 'error', lane: 'STUB', module: 'customStubs', refusal: 'beforeWrite' },
    { code: '1005-E4', severity: 'error', lane: 'STUB', module: 'customStubs' },
    { code: '1005-E5', severity: 'error', lane: 'STUB', module: 'customStubs' },
    { code: '1005-W1', severity: 'warning', lane: 'STUB', module: 'customStubs' },
    { code: '1005-W2', severity: 'warning', lane: 'STUB', module: 'customStubs' },
    { code: '1007-E1', severity: 'error', lane: 'MCP', module: 'mcp', option: 'mcp' },
    { code: '1007-E2', severity: 'error', lane: 'MCP', module: 'mcp', option: 'mcp' },
    { code: '1007-W1', severity: 'warning', lane: 'MCP', module: 'mcp', option: 'mcp' },
    { code: '1007-W2', severity: 'warning', lane: 'MCP', module: 'mcp', option: 'mcp' },
];
