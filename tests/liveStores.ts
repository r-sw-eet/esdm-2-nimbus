// The live-store tests run a driver inside a generated app against real stores; without a store they are
// skipped, so `checkDrivers` type-checks every driver against the app on every run instead.

import { assertEquals } from '@std/assert';

/** Writes the generated app and the driver into a fresh directory; the caller removes it. */
export const writeApp = async (files: Map<string, string>, driver: string): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-live-' });
    for (const [path, text] of files) {
        await Deno.mkdir(dir + '/' + path.split('/').slice(0, -1).join('/'), { recursive: true });
        await Deno.writeTextFile(dir + '/' + path, text);
    }
    await Deno.writeTextFile(dir + '/driver.ts', driver);
    return dir;
};

/** Runs the driver in the app; its last stdout line is its JSON answer. */
export const runDriver = async (
    files: Map<string, string>,
    driver: string,
    env: Record<string, string>,
): Promise<{ line: string; result: Record<string, unknown> }> => {
    const dir = await writeApp(files, driver);
    try {
        const out = await new Deno.Command('deno', {
            args: ['run', '-A', '--no-check', 'driver.ts'],
            cwd: dir,
            env: { LOG_LEVEL: 'error', ...env },
            stderr: 'inherit',
        }).output();
        const line = new TextDecoder().decode(out.stdout).trim().split('\n').pop() ?? '';
        return { line, result: JSON.parse(line) };
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const ANSI_COLOUR = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

/** Fails when a driver no longer type-checks against the app (an import of code that is gone, say). */
export const checkDrivers = async (files: Map<string, string>, drivers: Record<string, string>): Promise<void> => {
    for (const [name, driver] of Object.entries(drivers)) {
        const dir = await writeApp(files, driver);
        try {
            const out = await new Deno.Command('deno', {
                args: ['check', 'driver.ts'],
                cwd: dir,
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            const errors = new TextDecoder().decode(out.stderr).replace(ANSI_COLOUR, '');
            assertEquals(out.success, true, `${name} does not type-check against the generated app:\n${errors}`);
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    }
};
