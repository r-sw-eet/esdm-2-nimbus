// `esdm-2-nimbus custom`: the verbs of the custom code stubs (1005). The stub lane fills them; until then each call
// prints the usage and exits 64 (EX_USAGE).

export const CUSTOM_USAGE = `Usage:
  deno run -A src/main.ts custom <verb> <app-dir> [options]

The verbs of the custom code stubs (1005) are not built yet.
`;

/** Runs `custom <verb> ...`; answers the exit code. */
export const runCustom = (_args: string[]): Promise<number> => {
    console.error(CUSTOM_USAGE);
    return Promise.resolve(64);
};
