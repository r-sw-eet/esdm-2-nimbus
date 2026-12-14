// R15-68 for the wiring files and auth.yaml: every name and text of them that becomes code, a key, a path or an env
// name passes a strict pattern at load, with or without the external lint, and the emitter writes none of them raw.

import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import * as emitter from '../src/adapter/nimbus/externalEmitter.ts';
import { runGenerate } from '../src/cli/generate.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import type { WiringPlan } from '../src/model/wiring.ts';
import { loadWiring } from '../src/model/wiring.ts';

const ROOT = new URL('../', import.meta.url).pathname;
const APP = `${ROOT}examples/external-systems`;
// More example folders to check, outside this repo (optional).
const EXTRA = Deno.env.get('ESDM_EXTRA_EXAMPLES') ?? '';

const OUTBOUND = `system: psp
base-url: \${PSP_BASE_URL}
auth:
  kind: header
  env: PSP_API_KEY
  header: X-Api-Key
calls:
  create-charge:
    method: POST
    path: /charges/{id}
    params:
      id: { type: string, from: command.id }
    body:
      amount: { type: integer, from: command.amount }
`;

const INBOUND = `system: psp
routes:
  receive-payment-settled:
    capability: receive-payment-settled
    path: /hooks/psp/payment-settled
    token: { kind: hmac, env: PSP_WEBHOOK_SECRET, header: X-Signature }
    payload: "{ id: paymentId, amount: amount }"
    command: { boundedContext: billing, aggregate: payment, name: settle-payment }
`;

/** A wiring folder with one outbound and one inbound file; the caller removes it. */
const wiringWith = async (outbound: string, inbound: string): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-wiring-names-' });
    await Deno.mkdir(`${dir}/outbound`);
    await Deno.mkdir(`${dir}/inbound`);
    await Deno.writeTextFile(`${dir}/outbound/psp.yaml`, outbound);
    await Deno.writeTextFile(`${dir}/inbound/psp.yaml`, inbound);
    return dir;
};

const edit = (text: string, from: string, to: string): string => {
    if (text.split(from).length !== 2) throw new Error(`the edit fits not once: ${from}`);
    return text.replace(from, to);
};

/** Why a wiring folder is refused: the gate's load error, or a 0010 error (it stops generate also with --skip-lint). */
const refusal = async (dir: string): Promise<string> => {
    try {
        const wiring = await loadWiring('/nowhere', dir);
        assert(wiring.errors.length > 0, 'the wiring loaded without an error');
        return wiring.errors.join('\n');
    } catch (error) {
        return (error as Error).message;
    }
};

const wiringRefused = async (outbound: string, inbound: string, ...parts: string[]): Promise<void> => {
    const dir = await wiringWith(outbound, inbound);
    try {
        const message = await refusal(dir);
        for (const part of parts) assertStringIncludes(message, part);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const out = (from: string, to: string, ...parts: string[]) =>
    wiringRefused(edit(OUTBOUND, from, to), INBOUND, ...parts);
const inb = (from: string, to: string, ...parts: string[]) =>
    wiringRefused(OUTBOUND, edit(INBOUND, from, to), ...parts);

// blueprint-test: R15-68.wiring-names-refused
Deno.test('R15-68: crafted names and texts of a wiring file are refused at load, with file and path', async () => {
    const dir = await wiringWith(OUTBOUND, INBOUND);
    try {
        const wiring = await loadWiring('/nowhere', dir);
        assertEquals([...wiring.outbound.keys(), ...wiring.inbound.keys()], ['psp', 'psp']);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
    const file = 'external-systems/outbound/psp.yaml';
    await out('system: psp', 'system: "psp*/x"', `${file}: system: "psp*/x"`, 'a kind name is lower-case kebab-case');
    await out('create-charge:', '"charge(){}//":', `${file}: calls["charge(){}//"]`);
    await out('method: POST', 'method: "POST */ x"', `${file}: calls["create-charge"].method`, 'is not one of GET');
    await out('path: /charges/{id}', 'path: "/charges*/;globalThis.x=1;/*"', `${file}: calls["create-charge"].path`);
    await out('path: /charges/{id}', 'path: "/charges/${process.exit()}"', 'a call path is a URL path');
    await out('path: /charges/{id}', 'path: "/charges/`"', 'a call path is a URL path');
    await out('path: /charges/{id}', 'path: "/charges/\'"', 'a call path is a URL path');
    await out('path: /charges/{id}', 'path: "/charges/{a-b}"', 'a call path is a URL path');
    await out('path: /charges/{id}', 'path: "/charges\\n/x"', 'a call path is a URL path');
    await out('      id: { type', '      "a b": { type', `${file}: calls["create-charge"].params["a b"]`);
    await out(
        '      amount: {',
        '      __proto__: {',
        'calls["create-charge"].body["__proto__"]',
        'every JavaScript object',
    );
    await out('      amount: {', '      "a\'b": {', 'a body key is letters');
    await out('type: integer', 'type: constructor', 'body["amount"].type', 'is not one of string');
    await out('  env: PSP_API_KEY', '  env: "PSP_API_KEY\\nX: y"', `${file}: auth.env`, 'an env name');
    await out('header: X-Api-Key', 'header: "X-Api-Key: 1"', `${file}: auth.header`, 'RFC 9110');
    await out('base-url: ${PSP_BASE_URL}', 'base-url: "https://x.example/\'+x+\'"', `${file}: base-url`);

    const inFile = 'external-systems/inbound/psp.yaml';
    await inb('  receive-payment-settled:', '  "r\\n x":', `${inFile}: routes["r\\n x"]`);
    await inb('capability: receive-payment-settled', 'capability: "a*/b"', '.capability: "a*/b"');
    await inb('path: /hooks/psp/payment-settled', 'path: "/hooks/psp/:id"', '.path', 'without holes or :');
    await inb('path: /hooks/psp/payment-settled', 'path: "/hooks/psp/*"', 'a route path is a URL path');
    await inb('env: PSP_WEBHOOK_SECRET', 'env: "psp secret"', '.token.env', 'an env name');
    await inb('header: X-Signature', 'header: "X-Signature\\r\\nX: 1"', '.token.header', 'RFC 9110');
    await inb(
        '    command:',
        '    actor: "a\',\'b"\n    command:',
        `${inFile}: routes["receive-payment-settled"].actor`,
    );
    await inb('name: settle-payment', 'name: "x\\ny"', '.command.name');
});

// blueprint-test: R15-68.capability-names-refused
Deno.test('R15-68: a crafted capability of an external system in the model is refused at load', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-capability-names-' });
    try {
        const text = await Deno.readTextFile(`${APP}/model/storefront.esdm.yaml`);
        await Deno.writeTextFile(`${dir}/storefront.esdm.yaml`, edit(text, '  - create-charge\n', '  - "charge*/x"\n'));
        const error = await assertRejects(() => loadDirectory(dir), Error);
        assertStringIncludes(error.message, 'external-system "psp": capabilities[0]: "charge*/x"');
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

// blueprint-test: R15-68.auth-names-refused
Deno.test('R15-68: crafted env references and claim paths of auth.yaml are refused at load', async () => {
    const good =
        'auth:\n  key: ${AUTH_KEY}\n  audience: app\n  claims:\n    subject: sub\n    actors: realm_access.roles\n';
    const dir = await Deno.makeTempDir({ prefix: 'esdm-auth-names-' });
    const load = async (text: string) => {
        await Deno.writeTextFile(`${dir}/auth.yaml`, text);
        return loadAuth('/nowhere', `${dir}/auth.yaml`);
    };
    const refused = async (from: string, to: string, ...parts: string[]) => {
        const error = await assertRejects(() => load(edit(good, from, to)), Error);
        for (const part of parts) assertStringIncludes(error.message, part);
    };
    try {
        assertEquals((await load(good)).config?.claims.actors, 'realm_access.roles');
        await refused('actors: realm_access.roles', 'actors: constructor.name', 'auth.yaml: auth.claims.actors');
        await refused('subject: sub', 'subject: __proto__', 'auth.claims.subject', 'every JavaScript object');
        await refused('subject: sub', 'subject: "a b"', 'a claim path segment');
        await refused('key: ${AUTH_KEY}', 'key: "${AUTH_KEY}\\nX: y"', 'auth.yaml: auth.key');
        await refused('audience: app', 'audience: "${aud ience}"', 'auth.yaml: auth.audience');
        await refused(
            'key: ${AUTH_KEY}',
            'issue:\n    privateKey: "${KEY-1}"',
            'auth.yaml: auth.issue.privateKey',
        );
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

const CRAFTED_PATH = '/charges*/;globalThis.WIRING_PWNED=1;/*';

const craftedPlan = (path: string, system = 'psp', capability = 'create-charge'): WiringPlan => ({
    systems: [{
        name: system,
        baseUrl: '',
        baseEnv: 'PSP_BASE_URL',
        auth: null,
        calls: [{
            system,
            capability,
            method: 'POST',
            path,
            params: [],
            body: [],
            times: 1,
            backoffMs: 0,
            logResponse: false,
        }],
        stubs: [],
    }],
    routes: [],
    handlers: [],
    envNames: [],
});

// blueprint-test: R15-68.wiring-comment-break-out
Deno.test('R15-68: a path holding */ no longer breaks out of the doc comment of a call, and load refuses it', async () => {
    const source = emitter.externalCalls(craftedPlan(CRAFTED_PATH));
    const doc = source.split('\n').find((line) => line.startsWith('/**'))!;
    const scope = globalThis as unknown as Record<string, unknown>;
    delete scope['WIRING_PWNED'];
    new Function(doc)();
    assertEquals(scope['WIRING_PWNED'], undefined, `the comment line ran code: ${doc}`);
    assertEquals(doc.indexOf('*/'), doc.length - 2, `the comment ends early: ${doc}`);
    // The literal parts of the url template never open a substitution or end the template.
    const url = emitter.externalCalls(craftedPlan('/a`${globalThis.WIRING_PWNED=2}\\')).split('\n').find((l) =>
        l.includes('url:')
    )!;
    const literal = url.slice(url.indexOf('`') + 1, url.lastIndexOf('`'));
    assert(!/(^|[^\\])(\\\\)*(`|\$\{)/.test(literal), `the url template is open: ${url}`);
    // A comment text is one line and never ends its comment, whatever a name holds.
    assertEquals(emitter.commentText('psp\nglobalThis.x=3 */ y\u2028z'), 'psp globalThis.x=3 * / y z');
    const dir = await wiringWith(edit(OUTBOUND, 'path: /charges/{id}', `path: "${CRAFTED_PATH}"`), INBOUND);
    try {
        assertStringIncludes(
            await refusal(dir),
            '0010 E7: external-systems/outbound/psp.yaml: calls["create-charge"].path',
        );
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

// blueprint-test: R15-68.wiring-refused-with-skip-lint
Deno.test('R15-68: a crafted wiring stops generate also with --skip-lint, and nothing is written', async () => {
    const app = await Deno.makeTempDir({ prefix: 'esdm-wiring-app-' });
    try {
        await Deno.mkdir(`${app}/model`);
        await Deno.copyFile(`${APP}/model/storefront.esdm.yaml`, `${app}/model/storefront.esdm.yaml`);
        await Deno.copyFile(`${APP}/esdmgen.yaml`, `${app}/esdmgen.yaml`);
        const wiring = await wiringWith(
            edit(OUTBOUND, 'path: /charges/{id}', `path: "/charges/{id}*/;globalThis.WIRING_PWNED=1;/*"`),
            INBOUND,
        );
        await Deno.rename(wiring, `${app}/external-systems`);
        assertEquals(await runGenerate([app, '--skip-lint', '--out', `${app}/generated`]), 1);
        assertEquals(await Deno.stat(`${app}/generated`).then(() => true, () => false), false);
    } finally {
        await Deno.remove(app, { recursive: true });
    }
});

/** Every app folder below a root that holds a wiring folder or an auth.yaml. */
const apps = async (root: string): Promise<string[]> => {
    const found: string[] = [];
    for await (const entry of Deno.readDir(root)) {
        if (!entry.isDirectory) continue;
        const dir = `${root}/${entry.name}`;
        const has = (p: string) => Deno.stat(`${dir}/${p}`).then(() => true, () => false);
        if ((await has('external-systems')) || (await has('auth.yaml')) || (await has('wiring/auth.yaml'))) {
            found.push(dir);
        }
    }
    return found.sort();
};

// blueprint-test: R15-68.example-wiring-loads
Deno.test('R15-68: every wiring folder and auth.yaml of the examples still loads', async () => {
    const roots = [`${ROOT}examples`, `${ROOT}tests/family/examples`];
    if (EXTRA !== '' && await Deno.stat(EXTRA).then(() => true, () => false)) roots.push(EXTRA);
    let wiringFiles = 0;
    let authFiles = 0;
    for (const root of roots) {
        for (const dir of await apps(root)) {
            const wiring = await loadWiring(`${dir}/model`, null);
            wiringFiles += wiring.outbound.size + wiring.inbound.size;
            if ((await loadAuth(`${dir}/model`, null)).raw !== null) authFiles++;
        }
    }
    assert(wiringFiles >= 9, `only ${wiringFiles} wiring files found`);
    assert(authFiles >= 2, `only ${authFiles} auth files found`);
    console.log(`wiring files loaded: ${wiringFiles}, auth files loaded: ${authFiles}`);
});
