import { BOTH } from './live.ts';
import { familyApp } from './family.ts';
import { checkDrivers } from './liveStores.ts';

// An editor cannot resolve what these files import from the app, so they opt out of its check and are checked here.
const checked = async (name: string): Promise<string> =>
    (await Deno.readTextFile(new URL(name, import.meta.url))).replace(/^\/\/ @ts-nocheck.*\n/m, '');

Deno.test('the test kit type-checks in the generated app of every target', async () => {
    const [kit, telemetry, proxy] = await Promise.all(['./kit.ts', './telemetry.ts', './proxy.ts'].map(checked));
    for (const target of BOTH) {
        const files = new Map([...await familyApp('library', target), ['telemetry.ts', telemetry], [
            'proxy.ts',
            proxy,
        ]]);
        await checkDrivers(files, { [target]: kit });
    }
});
