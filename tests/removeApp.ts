const info = new Deno.Command(Deno.execPath(), { args: ['info', '--json'] }).outputSync();
const { typescriptCache } = JSON.parse(new TextDecoder().decode(info.stdout)) as { typescriptCache: string };

/** Removes a written app and what Deno compiled of it, which nothing else ever deletes. */
export const removeApp = async (dir: string): Promise<void> => {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(`${typescriptCache}/file${dir}`, { recursive: true }).catch(() => {});
};
