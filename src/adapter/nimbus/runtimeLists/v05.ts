// Runtime files of the 0.5 hooks: [source in runtime/, path in the app]; each lands only where a module imports it.
export const RUNTIME: readonly [string, string][] = [
    ['doorChecks.ts', 'src/shared/doorChecks.ts'],
    ['mainIsolate.ts', 'src/shared/mainIsolate.ts'],
    ['clock.ts', 'src/shared/clock.ts'],
    ['framing.ts', 'src/shared/framing.ts'],
    ['factor.ts', 'src/shared/factor.ts'],
];
