// The parts of the client contract that every door of 0.6 shares (lane G06): the API version of 0018 on every
// operation, the rate answers of the limits and the acting refusal on the doors the parts add, the security schemes
// of the hosts through the part hook, and one hash over the finished document.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { createHash } from 'node:crypto';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

// deno-lint-ignore no-explicit-any
type Json = any;

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];

/** Every operation of a document with its path and method. */
const operations = (doc: Json): [string, string, Json][] =>
    Object.entries<Json>(doc.paths).flatMap(([path, item]) =>
        METHODS.filter((m) => item[m] !== undefined).map((m) => [path, m, item[m]] as [string, string, Json])
    );

/** The app of a private example, changed by `edit` before it generates; the files of the postgres target. */
const appOf = async (
    example: string,
    edit: (dir: string) => Promise<void> = () => Promise.resolve(),
    target = 'nimbus-postgres',
): Promise<Map<string, string>> => {
    const dir = await privateApp(example);
    try {
        await edit(dir);
        const out = await generateApp(dir, target);
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const contract = (files: Map<string, string>, path = 'openapi.json'): Json => JSON.parse(files.get(path)!);

/** The version names the contract: the hash of its paths and components as served (openapiEmitter.ts). */
const hashOf = (doc: Json): string =>
    createHash('sha256').update(JSON.stringify({ paths: doc.paths, components: doc.components })).digest('hex')
        .slice(0, 12);

// blueprint-test: R17-103.openapi-versions
privateTest(
    'with an api document every door takes Api-Version once and lists 410, in each served document',
    async () => {
        const files = await appOf('0018-model-versioning');
        const documents = [...files.keys()].filter((p) => /^openapi(\.v\d+)?\.json$/.test(p));
        assert(documents.length >= 2, documents.join(', '));
        for (const path of documents) {
            const doc = contract(files, path);
            let doors = 0;
            for (const [at, method, operation] of operations(doc)) {
                const headers = (operation.parameters ?? []).filter((p: Json) => p.name === 'Api-Version');
                if (/^\/(openapi\.json|health|_dev\/|\.well-known\/)/.test(at)) {
                    assertEquals(headers.length, 0, `${path} ${method} ${at}`);
                    continue;
                }
                assertEquals(headers.length, 1, `${path} ${method} ${at}: the Api-Version parameter`);
                assert(operation.responses['410'] !== undefined, `${path} ${method} ${at}: 410`);
                doors++;
            }
            assert(doors >= 6, `${path}: only ${doors} doors`);
        }
        assertEquals(hashOf(contract(files)), contract(files).info.version.split('+')[1], 'the hash of the contract');
    },
);

// blueprint-test: R17-155.openapi-hosts
// blueprint-test: R17-148.link-rate
privateTest('a host app: the scheme of each host, HOST_LINK_RATE on both complete doors, one hash', async () => {
    const files = await appOf('0011-host-platforms');
    const doc = contract(files);
    assertEquals(doc.components.securitySchemes.hostAuth_chat.type, 'openIdConnect');
    assertEquals(hashOf(doc), doc.info.version.split('+')[1], 'the hash covers the host schemes');
    for (const door of ['complete-host-link', 'complete-account-link']) {
        const operation = doc.paths[`/access/${door}`].post;
        assertEquals(operation['x-rate-limit'], {
            door: `access/${door}`,
            count: 10,
            windowS: 3600,
            burst: 10,
            key: ['caller'],
        });
        assert(operation.responses['200'].headers.RateLimit !== undefined, door);
        assertStringIncludes(
            files.get('src/limits.ts')!,
            `'access/${door}': { rate: { limit: { count: 10, windowS: 3600 }`,
        );
    }
    assertEquals(doc.paths['/access/start-host-link'].post['x-rate-limit'], undefined);
});

// blueprint-test: R17-47.openapi-doors
privateTest('with rate limits every door a part of 0.6 adds names its limit and its RateLimit headers', async () => {
    const files = await appOf('0015-outbound-webhooks', async (dir) => {
        await Deno.writeTextFile(`${dir}/rate-limits.yaml`, 'rate-limits:\n  default: 100/1m\n');
    });
    const doc = contract(files);
    const hooks = operations(doc).filter(([path]) => path.startsWith('/webhooks'));
    assertEquals(hooks.length, 4);
    for (const [path, method, operation] of hooks) {
        assertEquals(operation['x-rate-limit']?.door, 'webhooks', `${method} ${path}`);
        assertEquals(operation['x-rate-limit']?.count, 100, `${method} ${path}`);
        assert(operation.responses['429'].headers['Retry-After'] !== undefined, `${method} ${path}`);
    }
});

privateTest('with acting-as the link doors of a host app list the acting refusal in their 403', async () => {
    const files = await appOf('0011-host-platforms', async (dir) => {
        const path = `${dir}/model/directory.esdm.yaml`;
        const text = await Deno.readTextFile(path);
        await Deno.writeTextFile(
            path,
            text.replace(
                'esdm-extensions.io/role-admins: company-admin\n',
                'esdm-extensions.io/role-admins: company-admin\n    esdm-extensions.io/acting-as: company-admin\n',
            ),
        );
    });
    const doc = contract(files);
    for (const door of ['start-host-link', 'complete-host-link', 'unlink-host-account']) {
        assertStringIncludes(doc.paths[`/access/${door}`].post.responses['403'].description, 'ACTING_AS_REFUSED');
    }
});
