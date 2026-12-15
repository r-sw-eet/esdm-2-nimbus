// Runtime files of the 0.6 hooks: [source in runtime/, path in the app]; each lands only where a module imports it.
// The hook targets are imported by the `@v06` lines of the shared modules, so every app with a 0.6 part has them.
export const RUNTIME: readonly [string, string][] = [
    ['telemetry.ts', 'src/shared/telemetry.ts'],
    ['upcast.ts', 'src/shared/upcast.ts'],
    ['versionTable.ts', 'src/versions.ts'],
    ['apiVersion.ts', 'src/shared/apiVersion.ts'],
    ['hostTokens.ts', 'src/shared/hostTokens.ts'],
    ['notifyHooks.ts', 'src/shared/notifyHooks.ts'],
    ['envelope.ts', 'src/shared/envelope.ts'],
    ['mcpScope.ts', 'src/shared/mcpScope.ts'],
];
