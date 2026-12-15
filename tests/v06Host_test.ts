// Host platforms (0011 amendment, R17-140 to R17-157): the hosts of auth.yaml, the source of a token, the host token
// checks and caller, the per-host keys, the link codes, the link doors, the health lines and the client contract.
// The runtime checks run in a generated app (its import map), through one probe script per test.

import { assert, assertEquals } from '@std/assert';
import { runGenerate } from '../src/cli/generate.ts';
import { hostAuthLint } from '../src/lint/v06/hostAuth.ts';
import { codeHash, codeOf, readCode, shownCode } from '../src/adapter/nimbus/runtime/linkCodes.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

const EXAMPLE = '0011-host-platforms';

/** The example generated on one target and written to a folder, so a probe can import its modules. */
const writtenApp = async (target = 'nimbus-eventsourcingdb'): Promise<{ dir: string; files: Map<string, string> }> => {
    const app = await privateApp(EXAMPLE);
    try {
        const generated = await generateApp(app, target);
        assertEquals(generated.code, 0, generated.log.join('\n'));
        const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-host-app-' });
        for (const [path, text] of generated.files) {
            await Deno.mkdir(`${dir}/${path.split('/').slice(0, -1).join('/')}`, { recursive: true });
            await Deno.writeTextFile(`${dir}/${path}`, text);
        }
        return { dir, files: generated.files };
    } finally {
        await Deno.remove(app, { recursive: true });
    }
};

/** Runs a probe inside the app folder; its last stdout line is the JSON it reports. */
const probe = async (dir: string, source: string): Promise<Record<string, unknown>> => {
    await Deno.writeTextFile(`${dir}/probe.ts`, PROBE_KIT + source);
    const out = await new Deno.Command('deno', {
        args: ['run', '-A', '--no-check', '--no-lock', 'probe.ts'],
        cwd: dir,
        env: { LOG_LEVEL: 'critical' },
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const text = new TextDecoder().decode(out.stdout).trim().split('\n').at(-1) ?? '';
    assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    return JSON.parse(text);
};

/** ES256 keys, signed tokens and a fake host (discovery and key set) the probes share. */
const PROBE_KIT = `
import { readHosts, type HostSettings } from './src/shared/token.ts';
import { sourceOf, useHosts, setHostLinks, hostsReady, hostsHealth } from './src/shared/hostTokens.ts';

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const enc = (value: unknown) => b64(new TextEncoder().encode(JSON.stringify(value)));
const keyPair = async (kid: string) => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    return { kid, privateKey: pair.privateKey, jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, kid, use: 'sig' } };
};
type Key = Awaited<ReturnType<typeof keyPair>>;
const sign = async (claims: Record<string, unknown>, key: Key) => {
    const input = enc({ alg: 'ES256', typ: 'JWT', kid: key.kid }) + '.' + enc(claims);
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(input));
    return input + '.' + b64(new Uint8Array(sig));
};
const ISSUER = 'https://login.host.example/{tenant}/v2.0';
const DISCOVERY = 'https://login.host.example/common/v2.0/.well-known/openid-configuration';
const host = (more: Partial<HostSettings> = {}): HostSettings => ({
    name: 'chat', issuer: ISSUER, discovery: DISCOVERY, audience: 'directory-in-chat', tenantClaim: 'tid',
    claims: { subject: 'oid', actors: 'roles' }, factor: null, actors: ['company-member'], organisations: ['org-a', 'org-b'],
    ...more,
});
const fakeHost = (keys: { set: Key[]; down: boolean }): typeof fetch => (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (keys.down) throw new Error('the host is away');
    if (url === DISCOVERY) return Response.json({ issuer: 'https://login.host.example/{tenantid}/v2.0', jwks_uri: 'https://login.host.example/keys' });
    if (url === 'https://login.host.example/keys') return Response.json({ keys: keys.set.map((k) => k.jwk) }, { headers: { 'cache-control': 'max-age=0' } });
    return new Response('{}', { status: 404 });
}) as typeof fetch;
const now = () => Math.floor(Date.now() / 1000);
const hostToken = (key: Key, more: Record<string, unknown> = {}, org = 'org-a') => sign({
    iss: ISSUER.replace('{tenant}', org), aud: 'directory-in-chat', tid: 'org-a', oid: 'h-2', iat: now(), exp: now() + 600, ...more,
}, key);
const outcome = async (token: string) => {
    const source = sourceOf(token);
    if (source === null) return 'own';
    try {
        return await source.caller(token);
    } catch (error) {
        const e = error as { details?: { errorCode?: string } };
        return e.details?.errorCode ?? String(error);
    }
};
`;

Deno.test('R17-147 link codes: fixed random bytes give the listed code, its shown form and its hash', async () => {
    // blueprint-test: R17-147.code-shape
    const vector = JSON.parse(await Deno.readTextFile(new URL('./v06/link-code.json', import.meta.url)));
    for (const c of vector.cases) {
        const bytes = Uint8Array.from(c.bytes.match(/../g).map((h: string) => parseInt(h, 16)));
        assertEquals(codeOf(bytes), c.code);
        assertEquals(shownCode(c.code), c.shown);
        assertEquals(await codeHash(c.code), c.sha256);
        for (const typed of c.typed) assertEquals(readCode(typed), c.code, typed);
    }
    for (const bad of vector.notCodes) assertEquals(readCode(bad), null, bad);
});

privateTest(
    'R17-140 hosts of auth.yaml: an empty variable, HTTP outside dev mode, a doubled {tenant} stop the boot naming the host',
    async () => {
        // blueprint-test: R17-140.host-config
        const { dir } = await writtenApp();
        try {
            const result = await probe(
                dir,
                `
const env = (values: Record<string, string>) => (name: string) => values[name];
const base = { name: 'chat', issuer: '\${HOST_CHAT_ISSUER}', discovery: 'https://h.example/d', audience: 'a', 'tenant-claim': 'tid', claims: { subject: 'oid' }, admin: 'true' };
const fail = (hostDoc: Record<string, unknown>, values: Record<string, string>) => {
    try { readHosts({ hosts: [hostDoc] }, env(values)); return 'passed'; } catch (e) { return (e as Error).name + ': ' + (e as Error).message; }
};
console.log(JSON.stringify({
    empty: fail(base, { HOST_CHAT_ISSUER: '' }),
    http: fail(base, { HOST_CHAT_ISSUER: 'http://h.example/{tenant}' }),
    doubled: fail(base, { HOST_CHAT_ISSUER: 'https://h.example/{tenant}/{tenant}' }),
    good: fail(base, { HOST_CHAT_ISSUER: 'https://h.example/{tenant}' }),
    insecure: fail(base, { HOST_CHAT_ISSUER: 'http://h.example/{tenant}', AUTH_ISSUER_INSECURE: 'true' }),
    noList: readHosts({ hosts: [{ ...base, organisations: '\${ORGS}' }] }, env({ HOST_CHAT_ISSUER: 'https://h.example/{tenant}', ORGS: '' }))[0].organisations,
}));
`,
            );
            for (const key of ['empty', 'http', 'doubled']) {
                assert(String(result[key]).startsWith('Misconfigured: host chat'), `${key}: ${result[key]}`);
            }
            assertEquals(result.good, 'passed');
            assertEquals(result.insecure, 'passed');
            assertEquals(result.noList, null);
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    },
);

privateTest('R17-141 to R17-145 the token source, the host checks, the caller, the keys and the factor', async () => {
    // blueprint-test: R17-141.source-by-iss
    // blueprint-test: R17-143.host-token-checks
    // blueprint-test: R17-142.host-key-rotation
    // blueprint-test: R17-145.host-factor
    const { dir } = await writtenApp();
    try {
        // The factor check lands only in an app with a needs-factor door; the probe takes the template with 0.6 on.
        const { hooked } = await import('../src/adapter/nimbus/parts.ts');
        const gate = await Deno.readTextFile(new URL('../src/adapter/nimbus/runtime/factorGate.ts', import.meta.url));
        await Deno.writeTextFile(`${dir}/src/shared/factorGate.ts`, hooked(gate, true, true));
        const r = await probe(
            dir,
            `
import { factorCheck } from './src/shared/factorGate.ts';
const first = await keyPair('k1');
const keys = { set: [first], down: false };
const [cache] = useHosts([host()], ['company-admin', 'company-member', 'support-agent'], fakeHost(keys));
const readyBefore = hostsReady();
await cache.load();
setHostLinks({
    tenantOf: (h, org) => Promise.resolve(h === 'chat' && org === 'org-a' ? 't-acme' : null),
    subjectOf: (h, user) => Promise.resolve(h === 'chat' && user === 'h-3' ? 'u-ann' : null),
});
const own = await outcome(await sign({ iss: 'https://own.example', sub: 'u-1', aud: 'directory', exp: now() + 60 }, first));
const linked = await outcome(await hostToken(first, { oid: 'h-3', roles: ['Admin', 'company-admin'] }));
const unlinked = await outcome(await hostToken(first, { tid: 'org-b', oid: 'h-9' }, 'org-b'));
const otherOrg = await outcome(await hostToken(first, { tid: 'org-b' }, 'org-a'));
const unlisted = await outcome(await hostToken(first, { tid: 'org-z' }, 'org-z'));
const act = await outcome(await hostToken(first, { act: { sub: 'h-1' } }));
const wrongAud = await outcome(await hostToken(first, { aud: 'directory' }));
const noSubject = await outcome(await hostToken(first, { oid: undefined }));
// R17-142: a new key under a new kid is picked up without a restart; a failed refresh shows degraded.
const second = await keyPair('k2');
keys.set = [first, second];
const rotated = await outcome(await hostToken(second));
keys.down = true;
const third = await keyPair('k3');
const away = await outcome(await hostToken(third));
// R17-145: without claims.factor a host caller never shows a factor; with it and amr mfa it passes.
const door = { name: 'change-company-profile', factor: true };
const header = { header: () => {} } as never;
const check = factorCheck(() => ({ amr: ['mfa'] }));
const refused = await check(header, door, { host: { name: 'chat' }, factor: { amr: ['mfa'], acr: null } }).then(() => 'passed', (e) => e.details.errorCode);
useHosts([host({ factor: { amr: ['mfa'] } })], [], fakeHost({ set: [first], down: false }));
const withRule = await check(header, door, { host: { name: 'chat' }, factor: { amr: ['mfa'], acr: null } }).then(() => 'passed', (e) => e.details.errorCode);
const withRuleNoMfa = await check(header, door, { host: { name: 'chat' }, factor: { amr: ['pwd'], acr: null } }).then(() => 'passed', (e) => e.details.errorCode);
console.log(JSON.stringify({ readyBefore, own, linked, unlinked, otherOrg, unlisted, act, wrongAud, noSubject, rotated, away, health: hostsHealth(), refused, withRule, withRuleNoMfa, degradedHealth: cache.health }));
`,
        );
        assertEquals(r.readyBefore, false);
        assertEquals(r.own, 'own');
        const linked = r.linked as Record<string, unknown>;
        assertEquals(linked.subject, 'u-ann');
        assertEquals(linked.tenant, 't-acme');
        assertEquals(linked.actors, ['company-admin', 'company-member']);
        assertEquals(linked.host, { name: 'chat', organisation: 'org-a', user: 'h-3' });
        const unlinked = r.unlinked as Record<string, unknown>;
        assertEquals([unlinked.subject, unlinked.tenant], ['chat:h-9', null]);
        for (const key of ['otherOrg', 'unlisted', 'act', 'wrongAud', 'noSubject', 'away']) {
            assertEquals(r[key], 'TOKEN_INVALID', key);
        }
        assertEquals((r.rotated as Record<string, unknown>).subject, 'chat:h-2');
        assertEquals(r.degradedHealth, 'degraded');
        assertEquals(r.refused, 'FACTOR_REQUIRED');
        assertEquals(r.withRule, 'passed');
        assertEquals(r.withRuleNoMfa, 'FACTOR_REQUIRED');
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

privateTest('R17-146 the six link doors, their answers and events; no event field holds a code or a hash', async () => {
    // blueprint-test: R17-146.link-doors
    const { dir, files } = await writtenApp();
    try {
        const links = files.get('src/system/hostLinks.ts')!;
        for (
            const door of [
                'start-host-link',
                'complete-host-link',
                'start-account-link',
                'complete-account-link',
                'unlink-host-tenant',
                'unlink-host-account',
            ]
        ) {
            assert(links.includes(`name: '${door}'`), door);
        }
        assert(files.get('src/system/http.ts')!.includes('mountHostLinks(httpSystemRouter);'));
        for (
            const event of [
                'host-link-started',
                'host-tenant-linked',
                'host-tenant-unlinked',
                'host-account-linked',
                'host-account-unlinked',
            ]
        ) {
            assert(links.includes(`'${event}'`), event);
        }
        // Every event data object names ids only: no code, no hash.
        const datas = [...links.matchAll(/data: (\{[^}]*\})/g)].map((m) => m[1]);
        assert(datas.length >= 5);
        for (const data of datas) assert(!/code|hash/i.test(data), data);
        assert(links.includes("c.header('Cache-Control', 'private, no-store')"));
        assert(files.get('src/hostRules.ts')!.includes("feel.listContains(feel.path(claims, 'roles'), 'Admin')"));
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

privateTest('R17-152 and R17-155 health lines, the client contract and the catalog with hosts', async () => {
    // blueprint-test: R17-152.health-lines
    // blueprint-test: R17-155.openapi-hosts
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
        const { dir, files } = await writtenApp(target);
        try {
            const http = files.get('src/http.ts')!;
            assert(http.includes('hosts: hostsHealth(),'), target);
            assert(http.includes(`framing: apiCsp().includes("frame-ancestors 'none'") ? 'denied' : 'allowed',`));
            assert(http.includes('hostsReady()'));
            const doc = JSON.parse(files.get('openapi.json')!);
            assertEquals(doc.components.securitySchemes.hostAuth_chat, {
                type: 'openIdConnect',
                openIdConnectUrl: '${HOST_CHAT_DISCOVERY}',
            });
            assert(doc.components.securitySchemes.bearerAuth !== undefined);
            assertEquals(doc.paths['/companies/my-company'].get.security, [{ bearerAuth: [] }, { hostAuth_chat: [] }]);
            assertEquals(doc.paths['/companies/list-companies'].get.security, [{}, { bearerAuth: [] }, {
                hostAuth_chat: [],
            }]);
            const start = doc.paths['/access/start-host-link'].post;
            assertEquals(Object.keys(start.responses['200'].content['application/json'].schema.properties), [
                'id',
                'code',
                'expiresAt',
            ]);
            assert(doc.paths['/access/complete-host-link'].post.responses['409'] !== undefined);
            // The version names the contract: the hash over paths and components as the emitter writes it.
            assert(files.get('src/openapi.ts')!.includes(JSON.stringify(files.get('openapi.json'))));
            assert(files.get('src/dev/catalog.ts')!.includes('"audience": "directory-in-chat"'));
            assertEquals(files.get('postgres/app-role.sh') !== undefined, true);
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    }
    // Without hosts no line: the 0.4 example of the same domain shape has none.
    const plain = await generateApp(new URL('../examples/todo', import.meta.url).pathname, 'nimbus-eventsourcingdb')
        .catch(() => null);
    if (plain !== null && plain.code === 0) assert(!plain.files.get('src/http.ts')!.includes('hostsHealth'));
});

privateTest(
    'R17-157 the host lints: each of 0011-E3 to E7 and W1 is raised; a model without hosts raises none',
    async () => {
        // blueprint-test: R17-157.lint-codes-hosts
        const fixtures = new URL('./v06/lint/', import.meta.url).pathname;
        for (const code of ['0011-E3', '0011-E4', '0011-E5', '0011-E6', '0011-E7', '0011-W1']) {
            const result = await generateApp(`${fixtures}${code}`, 'nimbus-eventsourcingdb', { generate: runGenerate });
            const kind = code.includes('-W') ? 'warning' : 'error';
            assert(result.log.join('\n').includes(`${kind} ${code}: `), `${code}: ${result.log.join('\n')}`);
            assertEquals(result.code, kind === 'error' ? 1 : 0, code);
        }
        const app = await privateApp(EXAMPLE);
        try {
            const result = await generateApp(app, 'nimbus-eventsourcingdb', { skipLint: false });
            assert(!/(error|warning) 0011-/.test(result.log.join('\n')), result.log.join('\n'));
        } finally {
            await Deno.remove(app, { recursive: true });
        }
        const none = hostAuthLint.findings(
            { auth: { config: null }, actors: [], access: { roleAdmins: [] }, v06: { notifications: [] } } as never,
        );
        assertEquals(none, { errors: [], warnings: [] });
    },
);
