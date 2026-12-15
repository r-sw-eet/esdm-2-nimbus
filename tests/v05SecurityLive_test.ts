// R16-55: the security runner in generate mode on both targets; it needs SECURITY_SET (the folder of checks.yaml).

import { assertEquals } from '@std/assert';

const SET = Deno.env.get('SECURITY_SET');

// blueprint-test: R16-55.security-set-generate
Deno.test({
    name: 'the security runner passes every check of the set on both targets, a skip only with a reason',
    ignore: SET === undefined,
    fn: async () => {
        const work = await Deno.makeTempDir({ prefix: 'security-live-' });
        try {
            const out = await new Deno.Command('deno', {
                args: [
                    'run',
                    '-A',
                    new URL('../scripts/security.ts', import.meta.url).pathname,
                    '--set',
                    SET!,
                    '--report',
                    `${work}/report.json`,
                ],
                env: { SECURITY_WORK: work },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
            const rows: { target: string; id: string; status: string; reason?: string }[] = JSON.parse(
                await Deno.readTextFile(`${work}/report.json`),
            ).rows;
            assertEquals(rows.filter((r) => r.status === 'fail').map((r) => `${r.target} ${r.id}`), [], text);
            assertEquals(
                rows.filter((r) => r.status === 'skip' && !r.reason).map((r) => `${r.target} ${r.id}`),
                [],
                'a skip names its reason',
            );
            assertEquals(new Set(rows.map((r) => r.target)), new Set(['nimbus-esdb', 'nimbus-postgres']));
            assertEquals(out.code, 0, text);
        } finally {
            await Deno.remove(work, { recursive: true });
        }
    },
});
