import { assertEquals, assertStringIncludes } from '@std/assert';
import { parse } from '@std/yaml';
import {
    converge,
    mergedCompose,
    MOCK_SOURCE,
    outboundRoutes,
    runCompose,
    WEBHOOK_SECRET,
} from '../scripts/conformanceParts.ts';
import { EXAMPLES, familyApp, type Json, type TargetName, writeFiles } from './family.ts';
import { freePort } from './live.ts';

// The conformance runner itself; its pure steps are in the vectors `runner-*`.

const wiringOf = (side: string, systems: string[]): Json[] =>
    systems.map((system) =>
        parse(Deno.readTextFileSync(`${EXAMPLES}0010-external-systems/external-systems/${side}/${system}.yaml`))
    );
const WIRING = { outbound: wiringOf('outbound', ['postbox', 'psp']), inbound: wiringOf('inbound', ['psp']) };

// blueprint-test: C4-3.override-publishes-only-the-api
for (const target of ['nimbus-esdb', 'nimbus-postgres'] as TargetName[]) {
    Deno.test(`${target}: of the app only the api has a port, and both roles call the mock`, async () => {
        const dir = await writeFiles(await familyApp('0010-external-systems', target));
        const emitted = await mergedCompose(dir, 'c4-runner').finally(() => Deno.remove(dir, { recursive: true }));
        const { services } = runCompose(emitted, { api: 18110, mock: 18114 }, WIRING, '/c4mock.ts');
        const { mock, ...app } = services;
        const published = Object.entries<Json>(app).filter(([, s]) => s.ports !== undefined);
        assertEquals(published.map(([name, s]) => [name, s.ports]), [['api', ['127.0.0.1:18110:3100']]]);
        assertEquals(mock.ports, ['127.0.0.1:18114:9000']);
        for (const role of ['api', 'worker']) {
            const { POSTBOX_BASE_URL, POSTBOX_API_KEY, PSP_BASE_URL, PSP_API_KEY, PSP_WEBHOOK_SECRET, APP_ROLE } =
                services[role].environment;
            assertEquals([POSTBOX_API_KEY, PSP_API_KEY], ['c4-outbound-key', 'c4-outbound-key']);
            assertEquals({ POSTBOX_BASE_URL, PSP_BASE_URL, PSP_WEBHOOK_SECRET, APP_ROLE }, {
                POSTBOX_BASE_URL: 'http://mock:9000/postbox',
                PSP_BASE_URL: 'http://mock:9000/psp',
                PSP_WEBHOOK_SECRET: WEBHOOK_SECRET,
                APP_ROLE: role,
            });
        }
    });
}

// blueprint-test: C4-5.checkpoint-waits-until-it-settles
Deno.test('a checkpoint waits for the row of the step before it', async () => {
    const from = Date.now();
    const server = Deno.serve(
        { hostname: '127.0.0.1', port: 0, onListen: () => {} },
        () => Response.json(Date.now() - from < 2000 ? { items: [], total: 0 } : { items: [{ id: 'a' }], total: 1 }),
    );
    try {
        const read = async () => {
            const response = await fetch(`http://127.0.0.1:${server.addr.port}/tasks/list-tasks`);
            return [{ status: response.status, body: await response.json() }];
        };
        assertEquals(await converge(read), {
            records: [{ status: 200, body: { items: [{ id: 'a' }], total: 1 } }],
            settled: true,
        });
    } finally {
        await server.shutdown();
    }
});

// blueprint-test: C4.mock-fails-the-first-call
Deno.test('the mock fails the first call of a capability and knows its routes', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-mock-' });
    await Deno.writeTextFile(`${dir}/mock.ts`, MOCK_SOURCE);
    const port = freePort();
    const routes = outboundRoutes({ outbound: WIRING.outbound.slice(0, 1), inbound: [] });
    const mock = new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-check', `${dir}/mock.ts`, JSON.stringify(routes), String(port)],
        stdout: 'null',
        stderr: 'null',
    }).spawn();
    const ask = async (method: string, path: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            body: method === 'POST' ? '{}' : undefined,
        });
        return [response.status, await response.json()];
    };
    try {
        for (let tries = 0;; tries++) {
            const up = await ask('GET', '/mock/postbox/calls').catch(() => null);
            if (up !== null) break;
            if (tries > 100) throw new Error('the mock did not start');
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const statuses = [];
        for (const path of ['/postbox/smtp/email', '/postbox/smtp/email', '/postbox/unknown']) {
            statuses.push((await ask('POST', path))[0]);
        }
        assertEquals(statuses, [500, 200, 404]);
        assertEquals(await ask('GET', '/mock/postbox/calls'), [200, {
            capability: 'send-transactional-template',
            attempts: 2,
        }]);
    } finally {
        mock.kill();
        await mock.status;
        await Deno.remove(dir, { recursive: true });
    }
});

// blueprint-test: C4-7.missing-golden-file-fails
Deno.test('a scenario without a golden file fails the run', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-c4-' });
    try {
        await Deno.mkdir(`${dir}/scenarios`);
        await Deno.writeTextFile(`${dir}/registry.yaml`, 'divergences: []\n');
        // No target of its own: nothing is booted, so only the golden file decides.
        await Deno.writeTextFile(
            `${dir}/scenarios/none.yaml`,
            'app: none\nmodel: esdm-2-nimbus/examples/todo/model\ntargets: []\nsteps: []\ncheckpoints: []\n',
        );
        const run = async () => {
            const out = await new Deno.Command(Deno.execPath(), {
                args: ['run', '-A', new URL('../scripts/conformance.ts', import.meta.url).pathname, 'none'],
                env: { C4_DIR: dir },
                stdout: 'piped',
                stderr: 'piped',
            }).output();
            return { code: out.code, text: new TextDecoder().decode(out.stdout) };
        };
        const missing = await run();
        assertEquals(missing.code, 1);
        assertStringIncludes(missing.text, 'no golden file');
        await Deno.mkdir(`${dir}/golden`);
        await Deno.writeTextFile(`${dir}/golden/none.observations.json`, '{"steps":[],"checkpoints":[]}');
        assertEquals((await run()).code, 0);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});
