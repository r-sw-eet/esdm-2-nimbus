// The production setup running (R16-57, R16-58, R16-60): the C4 scenario `production-setup` of the extra conformance
// folder (C4_EXTRA_DIR) on both targets. It needs ports 80 and 443 of this host and the store ports free.

import { assert, assertEquals } from '@std/assert';

const ROOT = new URL('../', import.meta.url).pathname;
const extra = Deno.env.get('C4_EXTRA_DIR') ?? '';
const ready = extra !== '' && (() => {
    try {
        return Deno.statSync(`${extra}/scenarios/production-setup.yaml`).isFile;
    } catch {
        return false;
    }
})();

/** One target through the C4 runner; its log lines. */
const scenario = async (target: string): Promise<{ code: number; log: string }> => {
    const out = await new Deno.Command('deno', {
        args: ['run', '-A', 'scripts/conformance.ts', 'production-setup', `--extra=${extra}`, `--only=${target}`],
        cwd: ROOT,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const decoder = new TextDecoder();
    return { code: out.code, log: decoder.decode(out.stdout) + decoder.decode(out.stderr) };
};

// blueprint-test: R16-57.proxy
// blueprint-test: R16-58.stores-need-login
// blueprint-test: R16-60.restore-test
Deno.test({
    name: 'only 80 and 443 answer, the proxy limits and hides, stores need a login, backup then restore-test is ok',
    ignore: !ready,
    fn: async () => {
        for (const target of ['nimbus-esdb', 'nimbus-postgres']) {
            const run = await scenario(target);
            const misses = run.log.split('\n').filter((l) => l.includes('FAIL expectation'));
            assertEquals(misses, [], `${target}:\n${run.log.slice(-3000)}`);
            assert(run.log.includes(`${target}: PASS`), run.log.slice(-2000));
            assertEquals(run.code, 0);
        }
    },
});
