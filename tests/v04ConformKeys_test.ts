import { assert, assertEquals, assertThrows } from '@std/assert';
import {
    caseMisses,
    caseRequest,
    DEFAULT_CLAIMS,
    devCapture,
    devRequest,
    expandValue,
    expectationMisses,
    fileBytes,
    isFlagsOnly,
    isSequential,
    issueField,
    locate,
    multipartParts,
    parseSize,
    resolvePlaceholders,
    runsOf,
    stepFlags,
    tenantClaims,
    tokenChoice,
    tokenClaims,
    uploadDoors,
} from '../scripts/conformanceRules.ts';
import { pendingFiles, runCompose, signToken, tokenKey, withRunExtras } from '../scripts/conformanceParts.ts';

// The step keys of the 0.4 scenarios (actors, uploads, field-types, sign-in, data-classes) as the runner reads them.

const TOKENS = {
    'admin-a': { sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'] },
    'wrong-aud': { sub: 'u-ann', tenant: 'c-a', roles: ['company-admin'], aud: 'another-app' },
    acting: { sub: 'u-ann', tenant: 'c-a', roles: [], act: { sub: 'u-sup' } },
};

Deno.test('tokens: and as: give the named claims, the app audience unless the token names its own', () => {
    const claims = tokenClaims(TOKENS, 'admin-a', 'directory-test', 1000);
    assertEquals(claims, {
        aud: 'directory-test',
        iat: 1000,
        exp: 4600,
        sub: 'u-ann',
        tenant: 'c-a',
        roles: ['company-admin'],
    });
    assertEquals(tokenClaims(TOKENS, 'wrong-aud', 'directory-test', 1000).aud, 'another-app');
    assertEquals(tokenClaims(TOKENS, 'acting', 'directory-test', 1000).act, { sub: 'u-sup' });
    assertThrows(() => tokenClaims(TOKENS, 'nobody', 'x', 0), Error, 'names no token');
});

Deno.test('a runner token is an EdDSA JWT that the PEM public key verifies', async () => {
    const { privateKey, publicPem } = await tokenKey();
    const token = await signToken(
        tokenClaims(TOKENS, 'admin-a', 'directory-test', Math.floor(Date.now() / 1000)),
        privateKey,
    );
    const der = Uint8Array.from(atob(publicPem.replace(/-----[A-Z ]+-----|\s/g, '')), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('spki', der, { name: 'Ed25519' }, false, ['verify']);
    const [head, body, sig] = token.split('.');
    const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    assert(await crypto.subtle.verify('Ed25519', key, unb64(sig), new TextEncoder().encode(`${head}.${body}`)));
    assertEquals(JSON.parse(new TextDecoder().decode(unb64(head))).alg, 'EdDSA');
    assertEquals(JSON.parse(new TextDecoder().decode(unb64(body))).sub, 'u-ann');
});

Deno.test('bearer:, as:, tenant: and the default tenant pick the token of a call', () => {
    assertEquals(tokenChoice({ bearer: '$access', as: 'admin-a' }, false), { kind: 'bearer', token: '$access' });
    assertEquals(tokenChoice({ as: 'admin-a', tenant: 't-2' }, false), { kind: 'as', name: 'admin-a' });
    assertEquals(tokenChoice({ tenant: 't-2' }, false), { kind: 'tenant', tenant: 't-2' });
    assertEquals(tokenChoice({ post: 'custom-fields/define-type' }, false), { kind: 'tenant', tenant: 't-1' });
    assertEquals(tokenChoice({ post: 'registry/register-site' }, true), { kind: 'tenant', tenant: 't-1' });
    assertEquals(tokenChoice({ post: 'registry/register-site' }, false), { kind: 'none' });
    const claims = tenantClaims('t-2', ['company-admin'], { ...DEFAULT_CLAIMS, actors: 'groups' }, 'aud', 0);
    assertEquals([claims.tenant, claims.groups, claims.sub], ['t-2', ['company-admin'], 'c4-admin-t-2']);
});

Deno.test('a placeholder resolves by its longest capture name', () => {
    assertEquals(resolvePlaceholders('$refresh2 $refresh', { refresh: 'a', refresh2: 'b' }), 'b a');
});

Deno.test('multipart: a file value is a file part of its kind and size, anything else the JSON text', () => {
    const parts = multipartParts({ id: 'com-1', logo: { file: 'tiny.png', kind: 'png', size: '2KB' } });
    assertEquals(parts[0], { name: 'id', text: '"com-1"' });
    const file = parts[1] as { name: string; filename: string; bytes: Uint8Array; type: string };
    assertEquals([file.name, file.filename, file.type, file.bytes.length], ['logo', 'tiny.png', 'image/png', 2000]);
    assertEquals([...file.bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assertEquals([...fileBytes({ kind: 'exe', size: '1KB' }).bytes.subarray(0, 2)], [0x4d, 0x5a]);
    assertEquals(multipartParts({ logo: 'file_01JFAKE' }), [{ name: 'logo', text: '"file_01JFAKE"' }]);
    assertEquals([parseSize('6MB'), parseSize('5 mb'), parseSize(12)], [6_000_000, 5_000_000, 12]);
});

Deno.test('dev: is a POST to _dev/<action> with the other keys; logs stay with the runner', () => {
    assertEquals(devRequest({ name: 'clock', dev: 'advance-clock', minutes: 61 }), {
        action: 'advance-clock',
        path: '_dev/advance-clock',
        body: { minutes: 61 },
    });
    assertEquals(devRequest({ name: 'l', dev: 'logs', absent: ['x'] }).path, null);
    assertEquals(devCapture({}, { capture: 'C' }, { token: 'abc' }), { C: 'abc' });
    assert(isSequential({ dev: 'replay' }) && isSequential({ files: 'pending' }) && !isSequential({ get: 'x' }));
});

Deno.test('expect: status, code, ids, total, fields, first-<field> and the event map', () => {
    const issues = { details: { errorCode: 'INVALID_INPUT', issues: [{ path: ['data', 'stars'], rule: 'max' }] } };
    assertEquals(
        expectationMisses({ expect: { status: 400, fields: [{ field: 'stars', rule: 'max' }] } }, {
            status: 400,
            body: issues,
        }),
        [],
    );
    assertEquals(
        expectationMisses({ expect: { status: 400, fields: [{ field: 'tier', rule: 'options' }] } }, {
            status: 400,
            body: issues,
        }),
        ['no issue tier/options'],
    );
    assertEquals(
        expectationMisses({ expect: { status: 409, code: 'TYPE_IN_USE' } }, {
            status: 409,
            body: { details: { errorCode: 'TYPE_IN_USE' } },
        }),
        [],
    );
    const list = { items: [{ id: 'i-1', tier: 'gold' }], total: 1 };
    assertEquals(
        expectationMisses({ expect: { status: 200, total: 1, ids: ['i-1'], 'first-tier': 'gold' } }, {
            status: 200,
            body: list,
        }),
        [],
    );
    const events = [
        { event: 'directory.profile_changed', payload: {}, metadata: { caller: { subject: 'u-eve', tenant: 'c-a' } } },
        { event: 'directory.profile_changed', payload: {}, metadata: { caller: { subject: 'u-ann', tenant: 'c-a' } } },
    ];
    const want = { 'profile-changed': [{ caller: { subject: 'u-ann' } }, { caller: { subject: 'u-eve' } }] };
    assertEquals(expectationMisses({ get: '_dev/events', expect: want }, { status: 200, body: events }), []);
    assertEquals(
        expectationMisses({ get: '_dev/events', expect: want }, { status: 200, body: events.slice(0, 1) }).length,
        1,
    );
    // The public form keeps working: body keys of the mock answer.
    assertEquals(
        expectationMisses({ expect: { capability: 'x', attempts: 2 } }, {
            status: 200,
            body: { capability: 'x', attempts: 2 },
        }),
        [],
    );
});

Deno.test('files:, contains: with field-is-id, absent: and header', () => {
    assertEquals(expectationMisses({ files: 'pending', expect: 0 }, { status: 200, body: 0 }), []);
    assertEquals(expectationMisses({ files: 'pending', expect: 0 }, { status: 200, body: 1 }).length, 1);
    const rows = [{ event: 'portal.logo_set', payload: { logo: 'file_01JF0000000000000000000000' } }];
    assertEquals(expectationMisses({ contains: 'logo-set', 'field-is-id': 'logo' }, { status: 200, body: rows }), []);
    const bytes = [{ event: 'portal.logo_set', payload: { logo: 'iVBORw0KGgo AAA' } }];
    assertEquals(expectationMisses({ contains: 'logo-set', 'field-is-id': 'logo' }, { status: 200, body: bytes }), [
        'field-is-id: logo is no id',
    ]);
    assertEquals(expectationMisses({ absent: ['secret'] }, { status: 200, body: 'a secret line' }).length, 1);
    assertEquals(
        expectationMisses({ expect: { status: 429, header: 'Retry-After' } }, {
            status: 429,
            body: null,
            headers: { 'retry-after': '1' },
        }),
        [],
    );
});

const FIELD_TYPES = { steps: [{ name: 'base', post: 'registry/register-site', body: { id: 's-0', title: 'Base' } }] };

Deno.test('cases: x runs: reuse the first step, put the field into the model or into customFields', () => {
    assertEquals(runsOf({ runs: ['model', 'custom'] }), ['model', 'custom']);
    assertEquals(runsOf({}), ['model']);
    const model = caseRequest(FIELD_TYPES, 'model', { field: 'zip', value: '12345' }, 1);
    assertEquals(model.body, { id: 'c4-model-2', title: 'Base', zip: '12345' });
    assertEquals(model.post, 'registry/register-site');
    const custom = caseRequest(FIELD_TYPES, 'custom', { field: 'title', value: { repeat: 'x', times: 3 } }, 0);
    assertEquals(custom.body, { id: 'c4-custom-1', title: 'Base', customFields: { title: 'xxx' } });
    assertEquals(custom.at, ['customFields', 'title']);
    const file = caseRequest(
        FIELD_TYPES,
        'custom',
        { field: 'logo', value: { file: 'a.png', kind: 'png', size: 1 } },
        0,
    );
    assertEquals(Object.keys(file.multipart), ['id', 'title', 'customFields.logo']);
    assertEquals(expandValue({ note: { repeat: 'ab', times: 2 } }), { note: 'abab' });
});

Deno.test('a case expects its rule and message, or the stored value', () => {
    const refused = {
        status: 400,
        body: { details: { issues: [{ path: ['data', 'customFields', 'zip'], rule: 'pattern', message: 'Five' }] } },
    };
    assertEquals(issueField(refused.body.details.issues[0]), 'customFields.zip');
    assertEquals(caseMisses({ fail: 'pattern', message: 'Five' }, ['customFields', 'zip'], refused, undefined), []);
    assertEquals(
        caseMisses({ fail: 'pattern', message: 'Six' }, ['customFields', 'zip'], refused, undefined).length,
        1,
    );
    assertEquals(
        caseMisses({ value: 'A@B.TEST', stored: 'A@b.test' }, ['contact'], { status: 200, body: {} }, 'A@b.test'),
        [],
    );
    assertEquals(caseMisses({ fail: 'upload-max', status: 413 }, ['logo'], { status: 413, body: {} }, undefined), []);
});

Deno.test('a path of an extra scenario resolves in the workspace, else beside the extra folder', () => {
    const have = new Set(['/ws/esdm-extensions/examples/todo', '/private/unpublished/examples/0004-actors/model']);
    const exists = (p: string) => have.has(p);
    assertEquals(
        locate('esdm-extensions/examples/todo', '/ws', '/private/unpublished', exists),
        '/ws/esdm-extensions/examples/todo',
    );
    assertEquals(
        locate('esdm-extensions/examples/0004-actors/model', '/ws', '/private/unpublished', exists),
        '/private/unpublished/examples/0004-actors/model',
    );
    assertEquals(locate('esdm-extensions/examples/x', '/ws', null, exists), '/ws/esdm-extensions/examples/x');
});

Deno.test('the run compose gets the token key and a host folder for the upload store; pending files are counted', async () => {
    const compose = {
        services: {
            api: { environment: { A: '1' }, volumes: [{ type: 'volume', source: 'files-data', target: '/app/files' }] },
            worker: { environment: {}, volumes: [{ type: 'volume', source: 'files-data', target: '/app/files' }] },
            postgres: { volumes: [{ type: 'volume', source: 'pg', target: '/var/lib/postgresql/data' }] },
        },
    };
    const out = withRunExtras(compose, { AUTH_PUBLIC_KEY: 'pem' }, '/tmp/up');
    assertEquals(out.services.api.environment, { A: '1', AUTH_PUBLIC_KEY: 'pem' });
    assertEquals(out.services.worker.volumes, [{ type: 'bind', source: '/tmp/up', target: '/app/files' }]);
    assertEquals(out.services.postgres.volumes[0].type, 'volume');
    const dir = await Deno.makeTempDir({ prefix: 'esdm-c4-files-' });
    try {
        assertEquals(await pendingFiles(dir), 0);
        await Deno.mkdir(`${dir}/.meta`);
        await Deno.writeTextFile(`${dir}/.meta/file_a.json`, '{"state":"pending"}');
        await Deno.writeTextFile(`${dir}/.meta/file_b.json`, '{"state":"kept"}');
        assertEquals(await pendingFiles(dir), 1);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

Deno.test('a body sent to a command with an upload field goes as multipart: the runner finds those commands', () => {
    const docs = [
        {
            kind: 'command',
            name: 'register-site',
            scope: { boundedContext: 'registry' },
            data: { properties: { id: { type: 'string' }, logo: { type: 'string', 'x-field-type': 'image' } } },
        },
        {
            kind: 'command',
            name: 'set-company-logo',
            scope: { boundedContext: 'listing' },
            data: {
                properties: {
                    logo: { type: 'string', metadata: { annotations: { 'esdm-extensions.io/upload': 'image' } } },
                },
            },
        },
        { kind: 'command', name: 'rename', scope: { boundedContext: 'registry' }, data: { properties: { id: {} } } },
    ];
    assertEquals([...uploadDoors(docs)], ['registry/register-site', 'listing/set-company-logo']);
});

Deno.test('flags: a step sets the served values; a flags or wait step alone makes no call; an event count', () => {
    assertEquals(stepFlags({ name: 's', flags: { newPricing: true, beta: 'yes' } }), { newPricing: true, beta: false });
    assertEquals(stepFlags({ name: 's', post: 'billing/place-order' }), null);
    assert(isFlagsOnly({ name: 'flip', flags: { newPricing: true }, wait: 'flags-refreshed' }));
    assert(!isFlagsOnly({ name: 'on', flags: { newPricing: true }, post: 'billing/place-order' }));
    const events = [
        { event: 'billing.order.placed', payload: { id: 'ord-1' } },
        { event: 'billing.order.placed', payload: { id: 'ord-2' } },
        { event: 'billing.charge.created', payload: { id: 'ord-1' } },
    ];
    const cp = (expect: unknown) => ({ name: 'c', get: '_dev/events', expect });
    assertEquals(expectationMisses(cp({ placed: 2, created: 1 }), { status: 200, body: events }), []);
    assertEquals(expectationMisses(cp({ created: 2 }), { status: 200, body: events }).length, 1);
});

Deno.test('the side service gives each role its FLAGS_URL and the sign-in delivery address', () => {
    const emitted = { services: { api: { environment: { A: '1' } }, worker: { environment: {} }, readstore: {} } };
    const side = { file: '/s.ts', flags: true, deliveries: true };
    const compose = runCompose(emitted, { api: 18110, mock: 18114, side: 18116 }, null, '/m.ts', side);
    assertEquals(compose.services.api.environment, {
        A: '1',
        FLAGS_URL: 'http://c4side:9001/flags/api',
        SIGN_IN_DELIVERY_URL: 'http://c4side:9001/deliveries',
    });
    assertEquals(compose.services.worker.environment.FLAGS_URL, 'http://c4side:9001/flags/worker');
    assertEquals(compose.services.c4side.ports, ['127.0.0.1:18116:9001']);
    const tokensOnly = runCompose(emitted, { api: 1, mock: 2, side: 3 }, null, '/m.ts', { ...side, flags: false });
    assertEquals(tokensOnly.services.api.environment.FLAGS_URL, undefined);
    assertEquals(runCompose(emitted, { api: 18110, mock: 18114 }, null, '/m.ts').services.c4side, undefined);
});

Deno.test('the run key gives its private half as PKCS#8 PEM for an app that issues its own tokens', async () => {
    const key = await tokenKey();
    const der = Uint8Array.from(
        atob(key.privatePem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')),
        (c) => c.charCodeAt(0),
    );
    const own = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
    const token = await signToken({ sub: 'a-1' }, own);
    const spki = Uint8Array.from(
        atob(key.publicPem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')),
        (c) => c.charCodeAt(0),
    );
    const pub = await crypto.subtle.importKey('spki', spki, { name: 'Ed25519' }, false, ['verify']);
    const [head, body, sig] = token.split('.');
    const bytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    assert(await crypto.subtle.verify({ name: 'Ed25519' }, pub, bytes, new TextEncoder().encode(`${head}.${body}`)));
});
