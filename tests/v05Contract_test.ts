import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { setPartsOverride } from '../src/adapter/nimbus/parts.ts';
import { BLUEPRINT_VERSION, GENERATOR_VERSION } from '../src/version.ts';
import { familyApp } from './family.ts';
import { auditApp } from './v05AuditKit.ts';
import { directoryApp, notesApp } from './v05FactorKit.ts';
import { portalApp } from './v05FilesKit.ts';
import { limitsApp } from './v05LimitsKit.ts';
import { peopleApp } from './v05TokenEndKit.ts';

// The client contract and the module map of 0.5 (R16-2, R16-63): the new answers, headers and doors in openapi.json,
// and the new modules in modules.json.

// deno-lint-ignore no-explicit-any
type Json = any;

const contract = (files: Map<string, string>): Json => JSON.parse(files.get('openapi.json')!);

/** Every operation of the document as `METHOD path`. */
const operations = (doc: Json): Map<string, Json> => {
    const out = new Map<string, Json>();
    for (const [path, methods] of Object.entries(doc.paths as Record<string, Json>)) {
        for (const [method, operation] of Object.entries(methods as Record<string, Json>)) {
            out.set(`${method.toUpperCase()} ${path}`, operation);
        }
    }
    return out;
};

const codes = (operation: Json): string[] => Object.keys(operation.responses);
const headerParameters = (operation: Json): string[] =>
    (operation.parameters ?? []).filter((p: Json) => p.in === 'header').map((p: Json) => p.name);

const PASSKEYS = '    passkeys:\n      rpId: localhost\n      origins: ["http://localhost"]\n';

// blueprint-test: R16-2.openapi-new-answers
Deno.test('limited, challenge, factor and upload operations list exactly their new answers and headers', async () => {
    // Rate limits and challenges: the 1002 directory with its settings file.
    const limits = operations(contract(await limitsApp('nimbus-esdb')));
    const limited = [...limits].filter(([, op]) => op['x-rate-limit'] !== undefined).map(([name]) => name).sort();
    assertEquals(limited, [
        'GET /challenge',
        'GET /companies/list-companies',
        'GET /inquiries/list-my-inquiries',
        'POST /companies/change-company-profile',
        'POST /companies/delist-company',
        'POST /inquiries/acknowledge-inquiry',
        'POST /inquiries/send-inquiry',
        'POST /newsletter/register',
        'POST /newsletter/unsubscribe',
    ]);
    for (const name of limited) {
        const op = limits.get(name);
        assert(codes(op).includes('429'), `${name} lists 429`);
        assertEquals(Object.keys(op.responses['429'].headers), ['Retry-After', 'RateLimit', 'RateLimit-Policy'], name);
        assertEquals(Object.keys(op.responses['200'].headers), ['RateLimit', 'RateLimit-Policy'], name);
    }
    // `limit: off` in the settings file switches the door's limit off; the settings win over the annotation.
    assertEquals(codes(limits.get('POST /companies/list-company')).includes('429'), false);
    assertEquals(limits.get('GET /companies/list-companies')['x-rate-limit'], {
        door: 'list-companies',
        count: 3,
        windowS: 60,
        burst: 3,
        key: ['address'],
    });
    assertEquals(limits.get('GET /challenge')['x-rate-limit'].key, ['address']);
    // The model's challenge and the one of the settings file; no other door takes one.
    const challenged = [...limits].filter(([, op]) => headerParameters(op).includes('X-Challenge'))
        .map(([name]) => name).sort();
    assertEquals(challenged, ['POST /newsletter/register', 'POST /newsletter/unsubscribe']);
    for (const name of challenged) {
        const op = limits.get(name);
        for (const code of ['403', '428', '503']) assert(codes(op).includes(code), `${name} lists ${code}`);
        assertStringIncludes(op.responses['403'].description, 'CHALLENGE_FAILED');
        assertStringIncludes(op.responses['428'].description, 'CHALLENGE_REQUIRED');
    }
    assertEquals(codes(limits.get('POST /companies/change-company-profile')).includes('428'), false);
    assertEquals(codes(limits.get('GET /challenge')), ['200', '400', '429']);

    // needs-factor: 401 FACTOR_REQUIRED with the RFC 9470 header on that door only.
    const factor = operations(contract(await directoryApp('nimbus-esdb')));
    const factorDoors = [...factor].filter(([, op]) =>
        String(op.responses['401']?.description ?? '').includes('FACTOR_REQUIRED')
    ).map(([name]) => name);
    assertEquals(factorDoors, ['POST /companies/delist-company']);
    assertEquals(Object.keys(factor.get('POST /companies/delist-company').responses['401'].headers), [
        'WWW-Authenticate',
    ]);

    // Uploads: 422 FILE_INFECTED and 503 SCAN_UNAVAILABLE with Retry-After; the download headers of R16-50.
    const portal = operations(contract(await portalApp('nimbus-postgres')));
    for (const name of ['POST /listing/set-company-logo', 'POST /listing/set-company-brochure']) {
        const op = portal.get(name);
        assertStringIncludes(op.responses['422'].description, 'FILE_INFECTED');
        assertStringIncludes(op.responses['503'].description, 'SCAN_UNAVAILABLE');
        assertEquals(Object.keys(op.responses['503'].headers), ['Retry-After']);
    }
    assertEquals(codes(portal.get('POST /listing/list-company')).includes('422'), false);
    assertEquals(Object.keys(portal.get('GET /files/{id}').responses['200'].headers), [
        'Content-Security-Policy',
        'X-Content-Type-Options',
        'Content-Disposition',
        'Cross-Origin-Resource-Policy',
    ]);

    // An app without any 0.5 part keeps the answers of 0.4.
    setPartsOverride([]);
    try {
        const old = operations(contract(await limitsApp('nimbus-postgres')));
        for (const [name, op] of old) {
            assertEquals(op['x-rate-limit'], undefined, name);
            assert(!codes(op).includes('428') && !codes(op).includes('422'), name);
        }
        assertEquals(old.has('GET /challenge'), false);
    } finally {
        setPartsOverride(null);
    }
});

Deno.test('the doors of 0.5 are in the contract with their answers and schemas', async () => {
    // Own sign-in: the second factor, the account lock and, with issue.passkeys, the passkey doors.
    const notes = contract(
        await notesApp('nimbus-postgres', [{
            file: 'wiring/auth.yaml',
            from: '    refreshDays: 30\n',
            to: '    refreshDays: 30\n' + PASSKEYS,
        }]),
    );
    const ops = operations(notes);
    const expected: [string, string[]][] = [
        ['POST /auth/sign-in/factor', ['200', '400', '401', '413', '429', '503']],
        ['POST /auth/factor/totp/start', ['200', '401', '403', '409', '503']],
        ['POST /auth/factor/totp/confirm', ['200', '400', '401', '403', '409', '413', '503']],
        ['POST /auth/factor/totp/remove', ['200', '400', '401', '403', '409', '413', '503']],
        ['POST /auth/factor/recovery/renew', ['200', '400', '401', '403', '409', '413', '503']],
        ['POST /auth/passkey/register-options', ['200', '401', '403', '413', '503']],
        ['POST /auth/passkey/register', ['200', '400', '401', '403', '413', '503']],
        ['POST /auth/passkey/sign-in-options', ['200', '413', '503']],
        ['POST /auth/passkey/sign-in', ['200', '400', '401', '413', '429', '503']],
        ['POST /access/lock-account', ['200', '400', '401', '403', '413', '503']],
        ['POST /access/unlock-account', ['200', '400', '401', '403', '413', '503']],
    ];
    for (const [name, want] of expected) assertEquals(codes(ops.get(name)), want, name);
    // The enrollment doors need `mfa` on an account with a factor (R16-42); sign-in answers the factor challenge.
    for (
        const name of [
            'POST /auth/factor/totp/start',
            'POST /auth/passkey/register',
            'POST /auth/factor/recovery/renew',
        ]
    ) {
        assertStringIncludes(ops.get(name).responses['401'].description, 'FACTOR_REQUIRED', name);
    }
    assertEquals(ops.get('POST /auth/sign-in').responses['401'].content['application/json'].schema, {
        anyOf: [{ $ref: '#/components/schemas/Error' }, { $ref: '#/components/schemas/FactorChallenge' }],
    });
    assertEquals(ops.get('POST /auth/passkey/sign-in').responses['200'].content['application/json'].schema, {
        $ref: '#/components/schemas/TokenPair',
    });
    assert(notes.components.schemas.TokenPair && notes.components.schemas.FactorChallenge);
    // Without issue.passkeys there is no passkey door.
    assertEquals(operations(contract(await notesApp('nimbus-postgres'))).has('POST /auth/passkey/sign-in'), false);

    // The audit doors and their schemas.
    const audit = contract(await auditApp('nimbus-esdb'));
    const auditOps = operations(audit);
    for (const name of ['GET /audit/callers/{subject}', 'GET /audit/companies/company/{id}']) {
        assertEquals(codes(auditOps.get(name)), ['200', '400', '401', '403', '503'], name);
        assertEquals(auditOps.get(name).responses['200'].content['application/json'].schema, {
            $ref: '#/components/schemas/AuditPage',
        });
        assertEquals(
            auditOps.get(name).parameters.map((p: Json) => p.name).slice(1),
            ['types', 'from', 'to', 'sort', 'page', 'pageSize'],
        );
    }
    assert(audit.components.schemas.AuditEntry && audit.components.schemas.AuditPage);

    // The back-channel logout door takes a form body and answers 200 or 400.
    const back = operations(contract(await peopleApp('nimbus-esdb'))).get('POST /auth/backchannel-logout');
    assertEquals(codes(back), ['200', '400', '413', '503']);
    assertEquals(Object.keys(back.requestBody.content), ['application/x-www-form-urlencoded']);
});

Deno.test('the lock doors are system doors of the rate settings and limited by the domain default', async () => {
    const files = await notesApp('nimbus-esdb', [{
        file: 'model/notes.esdm.yaml',
        from: '    esdm-extensions.io/role-admins: writer\n',
        to: '    esdm-extensions.io/role-admins: writer\n    esdm-extensions.io/rate-limit: 100/1m\n',
    }]);
    const limits = files.get('src/limits.ts')!;
    assertStringIncludes(limits, "'access/lock-account': {},");
    assertStringIncludes(limits, "'access/unlock-account': {},");
    assertStringIncludes(limits.split('system: [')[1], "'access/lock-account', 'access/unlock-account'");
    const lock = operations(contract(files)).get('POST /access/lock-account');
    assertEquals(lock['x-rate-limit'], {
        door: 'access/lock-account',
        count: 100,
        windowS: 60,
        burst: 100,
        key: ['caller'],
    });
});

const MODULES_05 = [
    'rateLimit',
    'framing',
    'challenge',
    'keyRing',
    'audit',
    'factor',
    'passkeys',
    'tokenEnd',
    'fileScan',
    'sbom',
    'prodSetup',
];

/** The functions a module lists that none of its files exports. */
const notExported = (files: Map<string, string>, module: { files: string[]; functions: Record<string, string> }) =>
    Object.values(module.functions).filter((symbol) =>
        !module.files.some((file) =>
            new RegExp(`export (const|async function|function|class) ${symbol}\\b`).test(files.get(file) ?? '')
        )
    );

// blueprint-test: R16-63.modules-json
Deno.test('modules.json names the blueprint and lists the modules of 0.5', async () => {
    const apps: [string, Map<string, string>, string[]][] = [
        ['limits', await limitsApp('nimbus-postgres'), ['rateLimit', 'framing', 'challenge']],
        ['notes', await notesApp('nimbus-esdb'), ['framing', 'keyRing', 'factor']],
        ['audit', await auditApp('nimbus-esdb'), ['framing', 'audit', 'tokenEnd']],
        ['portal', await portalApp('nimbus-postgres'), ['framing', 'fileScan']],
    ];
    for (const [name, files, used] of apps) {
        const json = JSON.parse(files.get('modules.json')!);
        assertEquals([json.generatorVersion, json.blueprint], [GENERATOR_VERSION, BLUEPRINT_VERSION], name);
        for (const id of MODULES_05) {
            const module = json.modules[id];
            assert(module !== undefined, `${name} lists ${id}`);
            assertEquals(notExported(files, module), [], `${name}: every function of ${id} is exported`);
        }
        for (const id of used) {
            assert(json.modules[id].files.length > 0, `${name} has files for ${id}`);
            assert(Object.keys(json.modules[id].functions).length > 0, `${name} lists functions of ${id}`);
        }
    }
    // A module the app does not use is listed without files and functions; without any 0.5 part, none is used.
    const limits = JSON.parse(apps[0][1].get('modules.json')!);
    assertEquals(limits.modules.audit, { files: [], functions: {} });
    setPartsOverride([]);
    try {
        const json = JSON.parse((await familyApp('todo', 'nimbus-esdb', [])).get('modules.json')!);
        assertEquals(json.blueprint, BLUEPRINT_VERSION);
        for (const id of MODULES_05) assertEquals(json.modules[id], { files: [], functions: {} }, id);
    } finally {
        setPartsOverride(null);
    }
});
