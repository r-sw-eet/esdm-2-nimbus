// R15-75 to R15-78: the image takes exactly the locked packages and runs with named rights only, the read store has a
// login and the api a local port, and the server sends a CSP, ends slow bodies and logs a client that left at info.

import { assert, assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { familyApp } from './family.ts';
import { type App, BOTH, freePort, live } from './live.ts';
import { call, replaceWith, v04App } from './v04DoorsKit.ts';
import { CREATING, png, postParts, storedFiles } from './v04W3DoorsKit.ts';

const TODO = { example: 'todo' };

const until = async (ask: () => boolean | Promise<boolean>, ms = 60_000): Promise<boolean> => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
        if (await ask()) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
};

/** The arguments of the image's CMD, as JSON. */
const command = (dockerfile: string): string[] => {
    const line = dockerfile.split('\n').find((l) => l.startsWith('CMD '));
    assert(line !== undefined, dockerfile);
    return JSON.parse(line.slice(4));
};

for (const target of BOTH) {
    // blueprint-test: R15-75.image-from-lock-and-digest
    Deno.test(`${target}: R15-75 the image is built from deno.lock with --frozen on a base pinned by digest`, async () => {
        for (const example of ['todo', 'v04-uploads']) {
            const dockerfile = (await familyApp(example, target)).get('Dockerfile')!;
            assertMatch(dockerfile, /^FROM denoland\/deno:2\.9\.2@sha256:[0-9a-f]{64}$/m);
            assertStringIncludes(dockerfile, '\nCOPY deno.json deno.lock ./\n');
            assertStringIncludes(dockerfile, '\nRUN deno cache --frozen src/main.ts src/worker.ts src/ops.ts\n');
        }
    });

    // blueprint-test: R15-76.container-rights
    Deno.test(`${target}: R15-76 the container runs as deno with net, env, read of /app and named writes`, async () => {
        for (
            const [example, writes] of [['todo', '/tmp/esdm-worker.alive'], [
                'v04-uploads',
                '/app/files,/tmp/esdm-worker.alive',
            ]]
        ) {
            const dockerfile = (await familyApp(example, target)).get('Dockerfile')!;
            const args = command(dockerfile);
            assertEquals(args, [
                'run',
                '--allow-net',
                '--allow-env',
                '--allow-sys=osRelease',
                '--allow-read=/app,/tmp/esdm-worker.alive',
                `--allow-write=${writes}`,
                'src/main.ts',
            ]);
            assert(
                dockerfile.indexOf('\nUSER deno\n') > 0 &&
                    dockerfile.indexOf('\nUSER deno\n') < dockerfile.indexOf('\nCMD '),
            );
            assertEquals(/(^|\s)-A(\s|$)|--allow-all/.test(dockerfile), false, dockerfile);
            assertStringIncludes(dockerfile, `exec deno run ${args.slice(1, -1).join(' ')} --quiet /app/src/ops.ts`);
        }
        const uploads = (await familyApp('v04-uploads', target)).get('Dockerfile')!;
        assertStringIncludes(uploads, 'mkdir -p /app/files && chown deno:deno /app/files');
    });

    // blueprint-test: R15-77.read-store-login-and-local-port
    Deno.test(`${target}: R15-77 the read store has a login from the environment and the api a port on 127.0.0.1`, async () => {
        const files = await familyApp('todo', target);
        const compose = files.get('compose.yaml')!;
        const readstore = compose.slice(compose.indexOf('\n  readstore:\n'), compose.indexOf('\n  api:\n'));
        assertStringIncludes(readstore, '      MONGO_INITDB_ROOT_USERNAME: app\n');
        assertStringIncludes(readstore, '      MONGO_INITDB_ROOT_PASSWORD: "${MONGO_PASSWORD:-}"\n');
        assertStringIncludes(readstore, 'secrets: [readstore]');
        assertStringIncludes(compose, '  readstore:\n    environment: MONGO_PASSWORD\n');
        for (const role of ['api', 'worker']) {
            const service = compose.slice(compose.indexOf(`\n  ${role}:\n`)).split('\n\n')[0];
            assertStringIncludes(service, '      MONGO_USER: app\n');
            assertStringIncludes(service, '      MONGO_PASSWORD: ${MONGO_PASSWORD:-}\n');
        }
        assertStringIncludes(compose, '    ports:\n      - "127.0.0.1:8080:3100"\n');
        assertEquals(/"8080:3100"/.test(compose), false);
        const local = files.get('compose.override.yaml')!;
        assertStringIncludes(
            local,
            '  readstore:\n    secrets: !reset []\n    environment:\n      MONGO_INITDB_ROOT_PASSWORD: "app"\n',
        );
        assertStringIncludes(files.get('.env.example')!, 'MONGO_USER=app\nMONGO_PASSWORD=app\n');
        assertStringIncludes(files.get('src/mongodb.ts')!, 'process.env.MONGO_PASSWORD');
    });
}

/** The api of a test app with the rights of the image: /app is the app's folder, the heartbeat a file of its own. */
const asImage = async (app: App, env: Record<string, string>) => {
    const port = freePort();
    const beat = `${app.dir}/worker.alive`;
    const args = command(app.files.get('Dockerfile')!).map((arg) =>
        arg.replaceAll('/tmp/esdm-worker.alive', beat).replaceAll('/app', app.dir)
    );
    const child = new Deno.Command(Deno.execPath(), {
        args,
        cwd: app.dir,
        env: {
            ...app.env,
            LOG_LEVEL: 'info',
            OTEL_SDK_DISABLED: 'true',
            APP_CPUS: '1',
            APP_ROLE: 'all',
            HTTP_PORT: String(port),
            OPS_HEARTBEAT: beat,
            ...env,
        },
        stdout: 'piped',
        stderr: 'piped',
    }).spawn();
    let text = '';
    const read = async (stream: ReadableStream<Uint8Array>) => {
        for await (const part of stream.pipeThrough(new TextDecoderStream() as never)) text += part;
    };
    const ended = Promise.all([read(child.stdout), read(child.stderr)]);
    const url = `http://127.0.0.1:${port}`;
    const ready = async () => {
        const answer = await fetch(url + '/health/ready').catch(() => null);
        await answer?.body?.cancel();
        return answer?.ok === true;
    };
    const stop = async () => {
        try {
            child.kill('SIGKILL');
        } catch {
            // ended on its own
        }
        await child.status;
        await ended;
    };
    if (!await until(ready)) {
        await stop();
        throw new Error('the app does not start with the rights of the image:\n' + text);
    }
    return { url, port, output: () => text, stop };
};

/** Sends raw bytes and reads what comes back until the server closes or the time is up. */
const raw = async (port: number, parts: string[], gapMs: number, waitMs: number): Promise<string> => {
    const connection = await Deno.connect({ hostname: '127.0.0.1', port });
    let answer = '';
    const reading = (async () => {
        const buffer = new Uint8Array(4096);
        try {
            for (;;) {
                const n = await connection.read(buffer);
                if (n === null) return;
                answer += new TextDecoder().decode(buffer.subarray(0, n));
            }
        } catch {
            // closed
        }
    })();
    try {
        for (const part of parts) {
            if (answer !== '') break;
            await connection.write(new TextEncoder().encode(part)).catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, gapMs));
        }
        await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, waitMs))]);
    } finally {
        try {
            connection.close();
        } catch {
            // closed by the server
        }
    }
    return answer;
};

const HEAD = (length: number) =>
    `POST /tasks/add-task HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;

// blueprint-test: R15-76.app-runs-with-the-image-rights
live('R15-76: the app boots, takes a command and answers a query with the rights of the image', TODO, async (app) => {
    const api = await asImage(app, {});
    try {
        const added = await fetch(api.url + '/tasks/add-task', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'Buy milk' }),
        });
        const text = await added.text();
        assert(added.ok, `${added.status} ${text}\n${api.output()}`);
        assert(
            await until(async () => {
                const list = await fetch(api.url + '/tasks/list-tasks');
                return list.ok && JSON.stringify(await list.json()).includes('Buy milk');
            }, 20_000),
            api.output(),
        );
        assertEquals(/NotCapable|PermissionDenied|Requires .* access/.test(api.output()), false, api.output());
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-78.csp-slow-body-and-client-abort
live(
    'R15-78: answers carry the CSP, a slow body ends with 408, a client that left is logged at info',
    TODO,
    async (app) => {
        const api = await asImage(app, { BODY_READ_TIMEOUT_MS: '1500', BODY_IDLE_TIMEOUT_MS: '600' });
        try {
            for (const path of ['/health', '/health/ready', '/no/such/route', '/tasks/list-tasks']) {
                const answer = await fetch(api.url + path);
                await answer.body?.cancel();
                assertEquals(
                    answer.headers.get('content-security-policy'),
                    "default-src 'none'; frame-ancestors 'none'",
                    path,
                );
            }
            const body = JSON.stringify({ title: 'slow' });
            // Nothing after the first bytes: the idle limit ends the read.
            const idle = await raw(api.port, [HEAD(100) + body.slice(0, 5)], 0, 5_000);
            assertMatch(idle, /^HTTP\/1\.1 408 /, idle);
            assertStringIncludes(idle, 'REQUEST_TIMEOUT');
            // One byte below the idle limit each: the limit of the whole body ends it.
            const drip = await raw(api.port, [HEAD(400), ...'x'.repeat(400)], 300, 5_000);
            assertMatch(drip, /^HTTP\/1\.1 408 /, drip);
            // A client that leaves in the middle of its body.
            for (let i = 0; i < 3; i++) await raw(api.port, [HEAD(1000) + body.slice(0, 8)], 0, 0);
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            assertEquals(api.output().includes('An unhandled error occurred'), false, api.output());
            assertStringIncludes(api.output(), 'the client went away');
        } finally {
            await api.stop();
        }
    },
);

// blueprint-test: R15-77.app-signs-in-to-the-read-store
live('R15-77: the app signs in to a read store with a login by MONGO_USER and MONGO_PASSWORD', TODO, async (app) => {
    const withLogin = new URL(Deno.env.get('ESDM_IT_MONGO_AUTH_URL')!);
    const [user, password] = [decodeURIComponent(withLogin.username), decodeURIComponent(withLogin.password)];
    withLogin.username = '';
    withLogin.password = '';
    const api = await asImage(app, {
        MONGO_URL: withLogin.href,
        MONGO_USER: user,
        MONGO_PASSWORD: password,
        MONGO_DB: 'it_login_' + crypto.randomUUID().slice(0, 8),
    });
    try {
        const list = await fetch(api.url + '/tasks/list-tasks');
        assertEquals(list.status, 200, await list.text());
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-78.file-answer-sandbox
live('R15-78: a file answer carries the CSP with sandbox, stored with the write right of the image', {
    targets: ['nimbus-esdb'],
    files: replaceWith(await v04App('v04-uploads', 'nimbus-esdb', CREATING)),
}, async (app) => {
    const api = await asImage(app, {});
    try {
        const stored = await postParts(api.url + '/listing/set-company-logo', { id: 'c-9', logo: png(80) });
        assertEquals(stored.status, 200, stored.text + api.output());
        const [path] = await storedFiles(app.dir);
        const read = await call(`${api.url}/files/${path.split('/').at(-1)!}`);
        assertEquals([read.status, read.headers.get('content-type')], [200, 'image/png']);
        assertEquals(
            read.headers.get('content-security-policy'),
            "default-src 'none'; frame-ancestors 'none'; sandbox",
        );
    } finally {
        await api.stop();
    }
});
