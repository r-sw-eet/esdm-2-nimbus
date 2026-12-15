// R16-53 in the image (decision 1 before the build): the build stage writes /app/sbom.cdx.json from deno.lock.

import { assert, assertEquals } from '@std/assert';
import { runGenerate } from '../src/cli/generate.ts';

const ROOT = new URL('../', import.meta.url).pathname;
const decoder = new TextDecoder();

const sh = async (cmd: string[], cwd: string) => {
    const out = await new Deno.Command(cmd[0], { args: cmd.slice(1), cwd, stdout: 'piped', stderr: 'piped' })
        .output();
    return { code: out.code, stdout: decoder.decode(out.stdout), stderr: decoder.decode(out.stderr) };
};

// blueprint-test: R16-53.sbom
Deno.test('the image holds the SBOM of its deno.lock and its base image', async () => {
    const out = await Deno.makeTempDir({ prefix: 'esdm-v05sbomlive-' });
    const tag = `esdm-v05-sbom-${crypto.randomUUID().slice(0, 8)}`;
    try {
        const log = console.log;
        console.log = () => {};
        try {
            assertEquals(await runGenerate([`${ROOT}examples/todo`, '-o', out, '--skip-lint']), 0);
        } finally {
            console.log = log;
        }
        const dir = `${out}/${[...Deno.readDirSync(out)][0].name}`;
        const dockerfile = await Deno.readTextFile(`${dir}/Dockerfile`);
        const entries = /^RUN deno cache --frozen (.+)$/m.exec(dockerfile)![1].split(' ');
        assertEquals((await sh(['deno', 'install', '--entrypoint', ...entries], dir)).code, 0);
        const build = await sh(['docker', 'build', '-q', '-t', tag, '.'], dir);
        assertEquals(build.code, 0, build.stderr.slice(-2000));
        const cat = await sh(['docker', 'run', '--rm', '--entrypoint', 'cat', tag, '/app/sbom.cdx.json'], dir);
        assertEquals(cat.code, 0, cat.stderr);
        const sbom = JSON.parse(cat.stdout);
        assertEquals(sbom.specVersion, '1.6');
        const lock = JSON.parse(await Deno.readTextFile(`${dir}/deno.lock`));
        const names = new Set(
            sbom.components.map((c: { name: string; group?: string }) =>
                c.group === undefined ? c.name : `${c.group}/${c.name}`
            ),
        );
        for (const key of [...Object.keys(lock.jsr ?? {}), ...Object.keys(lock.npm ?? {})]) {
            const name = key.slice(0, key.indexOf('@', 1));
            assert(names.has(name), `${name} of deno.lock is not in the image's SBOM`);
        }
        const from = /^FROM (\S+)$/m.exec(dockerfile.slice(dockerfile.indexOf('\nFROM ', 1)))?.[1] ?? '';
        const image = sbom.components.find((c: { type: string }) => c.type === 'container');
        assertEquals(`sha256:${image.hashes[0].content}`, from.slice(from.indexOf('@') + 1));
    } finally {
        await sh(['docker', 'rmi', '-f', tag], out);
        await Deno.remove(out, { recursive: true });
    }
});
