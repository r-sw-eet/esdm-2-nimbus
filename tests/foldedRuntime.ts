// A runtime template as an app with no 0.6 part gets it: the marked 0.6 lines removed, so its app-relative
// imports (`../shared/...`) do not have to resolve inside the generator tree.
export const foldedRuntime = async <T>(name: string): Promise<T> => {
    // Loaded late: parts.ts sits in an import cycle that must start from the emitters.
    const { hooked } = await import('../src/adapter/nimbus/parts.ts');
    const text = hooked(Deno.readTextFileSync(new URL(`../src/adapter/nimbus/runtime/${name}`, import.meta.url)), true);
    const dir = await Deno.makeTempDir({ prefix: 'nimbus-folded-' });
    const path = `${dir}/${name}`;
    await Deno.writeTextFile(path, text);
    return await import(path) as T;
};

/** The pure checks of runtime/external.ts that the tests call. */
export interface ExternalChecks {
    signatureOk(
        kind: string,
        envName: string,
        given: string | undefined,
        raw: Uint8Array<ArrayBuffer>,
    ): Promise<boolean>;
    fingerprint(path: string, raw: Uint8Array<ArrayBuffer>): Promise<string>;
}
