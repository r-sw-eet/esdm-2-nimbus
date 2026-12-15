import { assert, assertEquals } from '@std/assert';
import { readAuth } from '../src/model/auth.ts';
import { parseMapping } from '../src/model/documentLoader.ts';
import { gateFindings } from '../src/model/gates.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Findings } from '../src/model/types.ts';

// The lint codes of the 0.5 drafts (R16-4). Each case edits one valid model so that the rule under test breaks: the
// edited model raises the code, the valid one raises no 0.5 code at all.

const MODEL = `
kind: domain
name: shop
metadata:
  annotations:
    esdm-extensions.io/lang: feel
    esdm-extensions.io/audit-callers: admin
    esdm-extensions.io/audit-callers-access: subject = caller.subject or list contains(caller.actors, "admin")
---
kind: bounded-context
name: sales
scope: { domain: shop }
---
kind: actor
name: admin
scope: { domain: shop, boundedContext: sales }
type: human
---
kind: actor
name: auditor
scope: { domain: shop, boundedContext: sales }
type: human
---
kind: aggregate
name: account
scope: { domain: shop, boundedContext: sales }
identifiedBy: { source: state, field: id }
metadata:
  annotations:
    esdm-extensions.io/audit: admin, auditor
    esdm-extensions.io/audit-access: record.id = caller.tenant
    esdm-extensions.io/audit-personal: list contains(caller.actors, "auditor")
state:
  type: object
  properties:
    id: { type: string }
    title: { type: string }
  required: [id]
---
kind: event
name: registered
scope: { domain: shop, boundedContext: sales, aggregate: account }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-data-class: personal, x-data-subject: id }
    password: { type: string, x-data-class: secret, x-secret: hash }
  required: [id, email, password]
---
kind: event
name: renamed
scope: { domain: shop, boundedContext: sales, aggregate: account }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    title: { type: string, x-data-class: none }
  required: [id, title]
---
kind: event
name: subscribed
scope: { domain: shop, boundedContext: sales, aggregate: account }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
kind: event
name: closed
scope: { domain: shop, boundedContext: sales, aggregate: account }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
kind: command
name: register
scope: { domain: shop, boundedContext: sales, aggregate: account }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/sign-in: register
    esdm-extensions.io/sign-in-actors: admin
    esdm-extensions.io/rate-limit: 3/1h
    esdm-extensions.io/rate-key: address
    esdm-extensions.io/challenge: "true"
data:
  type: object
  properties:
    id: { type: string }
    email: { type: string, x-data-class: personal, x-sign-in: name }
    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }
  required: [id, email, password]
publishes: [registered]
---
kind: command
name: rename
scope: { domain: shop, boundedContext: sales, aggregate: account }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: admin
    esdm-extensions.io/needs-factor: "true"
    esdm-extensions.io/rate-limit: 10/1m
data:
  type: object
  properties:
    id: { type: string }
    title: { type: string }
  required: [id, title]
publishes: [renamed]
---
kind: command
name: subscribe
scope: { domain: shop, boundedContext: sales, aggregate: account }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: anonymous
    esdm-extensions.io/rate-limit: 5/1m
    esdm-extensions.io/rate-key: address
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [subscribed]
---
kind: command
name: close-account
scope: { domain: shop, boundedContext: sales, aggregate: account }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: admin, auditor
    esdm-extensions.io/access: state.id = caller.tenant
    esdm-extensions.io/forget: "true"
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [closed]
---
kind: read-model
name: accounts
scope: { domain: shop, boundedContext: sales }
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    title: { type: string }
  required: [id]
projections:
  - { boundedContext: sales, aggregate: account, event: registered, rule: Insert a row. }
---
kind: query
name: my-accounts
scope: { domain: shop, boundedContext: sales }
readModel: accounts
metadata:
  annotations:
    esdm-extensions.io/actors: admin
    esdm-extensions.io/rows: row.id = caller.tenant
result: { type: array, items: { type: object } }
`;

const AUTH = `
auth:
  issue:
    privateKey: \${AUTH_PRIVATE_KEY}
    passkeys: { rpId: shop.example, origins: ["https://shop.example", "http://localhost:3000"] }
  audience: shop
  claims: { tenant: org.id, factor: { amr: [mfa] } }
`;

const ISSUER: [string, string] = [
    '  issue:\n    privateKey: ${AUTH_PRIVATE_KEY}\n    passkeys: { rpId: shop.example, origins: ["https://shop.example", "http://localhost:3000"] }\n',
    '  issuer: https://id.shop.example\n',
];
// Issuer mode has no register command (0004-E12); the edit drops the sign-in marks.
const NO_REGISTER: [string, string][] = [
    ['    esdm-extensions.io/sign-in: register\n    esdm-extensions.io/sign-in-actors: admin\n', ''],
    ['x-data-class: personal, x-sign-in: name', 'x-data-class: personal'],
    ['x-secret: hash, x-sign-in: password', 'x-secret: hash'],
];

type Edit = [string, string];

const lint = (edits: Edit[] = [], authEdits: Edit[] = []): Findings => {
    let text = MODEL;
    for (const [from, to] of edits) {
        assert(text.includes(from), `the model has no "${from}"`);
        text = text.replace(from, to);
    }
    let auth = AUTH;
    for (const [from, to] of authEdits) {
        assert(auth.includes(from), `auth.yaml has no "${from}"`);
        auth = auth.replace(from, to);
    }
    const documents = text.split(/^---$/m).map((part) => parseMapping(part, 'model')).filter((d) =>
        Object.keys(d).length > 0
    );
    const model = createModel(documents, {});
    const raw = parseMapping(auth, 'auth.yaml');
    model.auth = { path: 'auth.yaml', raw, config: readAuth(raw).config };
    return gateFindings(model);
};

const V05 = /^(1002-|0003-E1[0-2]|0003-W[45]|0004-E1[5-7]|0004-W[45]|0011-E[89])/;

const codes = (findings: Findings): string[] =>
    [...new Set([...findings.errors, ...findings.warnings].map((m) => m.split(':')[0]))].sort();

const v05Codes = (findings: Findings): string[] => codes(findings).filter((c) => V05.test(c));

Deno.test('the valid 0.5 model raises no error and no 0.5 code', () => {
    const valid = lint();
    assertEquals(valid.errors, []);
    assertEquals(v05Codes(valid), []);
    assertEquals(lint(NO_REGISTER, [ISSUER]).errors, []);
});

/** Each code with the edits that break its rule; `only` when the edit raises no other 0.5 code. */
const CASES: { code: string; what: string; edits?: Edit[]; auth?: Edit[]; only?: boolean }[] = [
    {
        code: '1002-E1',
        what: 'a window that is none of RATE_WINDOWS',
        edits: [['rate-limit: 10/1m', 'rate-limit: 10/1w']],
        only: true,
    },
    { code: '1002-E1', what: 'a count of 0', edits: [['rate-limit: 10/1m', 'rate-limit: 0/1m']], only: true },
    {
        code: '1002-E2',
        what: 'a burst of 0',
        edits: [['rate-limit: 10/1m', 'rate-limit: 10/1m\n    esdm-extensions.io/rate-burst: "0"']],
        only: true,
    },
    {
        code: '1002-E2',
        what: 'a burst without a limit on the door or the domain',
        edits: [[
            'esdm-extensions.io/rows: row.id = caller.tenant',
            'esdm-extensions.io/rows: row.id = caller.tenant\n    esdm-extensions.io/rate-burst: "4"',
        ]],
        only: true,
    },
    {
        code: '1002-E3',
        what: 'a key that is no kind',
        edits: [[
            'rate-limit: 5/1m\n    esdm-extensions.io/rate-key: address',
            'rate-limit: 5/1m\n    esdm-extensions.io/rate-key: address, everyone',
        ]],
        only: true,
    },
    {
        code: '1002-E4',
        what: 'a rate annotation on an aggregate',
        edits: [[
            '    esdm-extensions.io/audit: admin, auditor',
            '    esdm-extensions.io/audit: admin, auditor\n    esdm-extensions.io/rate-limit: 3/1m',
        ]],
    },
    {
        code: '1002-E5',
        what: 'a challenge on a gated door',
        edits: [[
            'esdm-extensions.io/rate-limit: 10/1m',
            'esdm-extensions.io/rate-limit: 10/1m\n    esdm-extensions.io/challenge: "true"',
        ]],
        only: true,
    },
    {
        code: '1002-E5',
        what: 'a challenge value other than true or false',
        edits: [['esdm-extensions.io/challenge: "true"', 'esdm-extensions.io/challenge: "yes"']],
        only: true,
    },
    {
        code: '1002-W1',
        what: 'a public command without a limit beside limited ones',
        edits: [['    esdm-extensions.io/rate-limit: 5/1m\n    esdm-extensions.io/rate-key: address\n', '']],
        only: true,
    },
    {
        code: '1002-W2',
        what: 'a tenant key on an open door',
        edits: [[
            'rate-limit: 5/1m\n    esdm-extensions.io/rate-key: address',
            'rate-limit: 5/1m\n    esdm-extensions.io/rate-key: tenant',
        ]],
        only: true,
    },
    {
        code: '0003-E10',
        what: 'an audit actor that does not exist',
        edits: [['audit: admin, auditor', 'audit: admin, nobody']],
        only: true,
    },
    { code: '0003-E10', what: 'audit-callers of every actor', edits: [['audit-callers: admin', 'audit-callers: "*"']] },
    {
        code: '0003-E11',
        what: 'an audit-access rule over a field the record lacks',
        edits: [['audit-access: record.id = caller.tenant', 'audit-access: record.owner = caller.tenant']],
        only: true,
    },
    {
        code: '0003-E11',
        what: 'an audit-personal rule over record',
        edits: [['audit-personal: list contains(caller.actors, "auditor")', 'audit-personal: record.id = subject']],
        only: true,
    },
    {
        code: '0003-E12',
        what: 'audit-access without audit',
        edits: [['    esdm-extensions.io/audit: admin, auditor\n', '']],
    },
    {
        code: '0003-E12',
        what: 'audit-callers-access without audit-callers',
        edits: [['    esdm-extensions.io/audit-callers: admin\n', '']],
    },
    {
        code: '0003-W4',
        what: 'audit without audit-access',
        edits: [['    esdm-extensions.io/audit-access: record.id = caller.tenant\n', '']],
        only: true,
    },
    {
        code: '0003-W5',
        what: 'audit-callers-access that does not read subject',
        edits: [['access: subject = caller.subject or list contains', 'access: list contains']],
        only: true,
    },
    {
        code: '0004-E15',
        what: 'needs-factor on a public door',
        edits: [[
            '    esdm-extensions.io/actors: anonymous\n',
            '    esdm-extensions.io/actors: anonymous\n    esdm-extensions.io/needs-factor: "true"\n',
        ]],
        only: true,
    },
    {
        code: '0004-E15',
        what: 'a needs-factor value other than true or false',
        edits: [['needs-factor: "true"', 'needs-factor: "always"']],
        only: true,
    },
    {
        code: '0004-E16',
        what: 'needs-factor in issuer mode without claims.factor',
        edits: NO_REGISTER,
        auth: [ISSUER, [', factor: { amr: [mfa] }', '']],
    },
    {
        code: '0004-E17',
        what: 'a passkey origin that is not https',
        auth: [['"http://localhost:3000"', '"http://shop.example"']],
        only: true,
    },
    { code: '0004-E17', what: 'passkeys without rpId', auth: [['rpId: shop.example, ', '']], only: true },
    {
        code: '0004-E17',
        what: 'an origin with a path',
        auth: [['"https://shop.example"', '"https://shop.example/app"']],
        only: true,
    },
    {
        code: '0004-W4',
        what: 'a forget command every actor may call without an access rule',
        edits: [['    esdm-extensions.io/access: state.id = caller.tenant\n', '']],
        only: true,
    },
    {
        code: '0004-W4',
        what: 'a public forget command',
        edits: [['    esdm-extensions.io/actors: admin, auditor\n', '    esdm-extensions.io/actors: anonymous\n']],
    },
    {
        code: '0004-W5',
        what: 'a write door without actors and without a caller of its own',
        edits: [['    esdm-extensions.io/actors: anonymous\n', '']],
        only: true,
    },
    {
        code: '0011-E8',
        what: 'logout.backChannel outside issuer mode',
        auth: [['  audience: shop\n', '  audience: shop\n  logout: { backChannel: true, clientId: shop }\n']],
        only: true,
    },
    {
        code: '0011-E9',
        what: 'logout.backChannel without clientId',
        edits: NO_REGISTER,
        auth: [ISSUER, ['  audience: shop\n', '  audience: shop\n  logout: { backChannel: true }\n']],
    },
];

// blueprint-test: R16-4.lint-codes
Deno.test('each lint error and warning of the 0.5 drafts is raised with its prefixed code', () => {
    for (const { code, what, edits = [], auth = [], only } of CASES) {
        const found = lint(edits, auth);
        const raised = v05Codes(found);
        assert(raised.includes(code), `${code} (${what}): raised ${JSON.stringify(raised)}`);
        if (only === true) assertEquals(raised, [code], `${code} (${what}) raises only its own code`);
        const isError = code.split('-')[1].startsWith('E');
        const list = isError ? found.errors : found.warnings;
        assert(list.some((m) => m.startsWith(code + ': ')), `${code} is ${isError ? 'an error' : 'a warning'}`);
    }
});

// blueprint-test: R16-15.challenge-only-open-doors
Deno.test('challenge on a gated door is 1002-E5; on an open door and the register command it is no finding', () => {
    const gated = lint([[
        'esdm-extensions.io/rate-limit: 10/1m',
        'esdm-extensions.io/rate-limit: 10/1m\n    esdm-extensions.io/challenge: "true"',
    ]]);
    assertEquals(
        gated.errors.filter((m) => m.startsWith('1002-E5')),
        ['1002-E5: command "rename": challenge on a door that needs a token; only open doors take one'],
    );
    const open = lint([[
        'esdm-extensions.io/rate-key: address\ndata:\n  type: object\n  properties:\n    id: { type: string }\n  required: [id]\npublishes: [subscribed]',
        'esdm-extensions.io/rate-key: address\n    esdm-extensions.io/challenge: "true"\ndata:\n  type: object\n  properties:\n    id: { type: string }\n  required: [id]\npublishes: [subscribed]',
    ]]);
    assertEquals(v05Codes(open), []);
});

// blueprint-test: R16-36.factor-config
Deno.test('needs-factor in issuer or key mode without claims.factor is 0004-E16; a bad factor rule is refused', () => {
    const issuer = lint(NO_REGISTER, [ISSUER, [', factor: { amr: [mfa] }', '']]);
    // The edit leaves the register command open without actors: 0004-W5 beside the error.
    assertEquals(issuer.errors, [
        '0004-E16: command "rename": needs-factor while auth.yaml (issuer) has no claims.factor; name the amr or acr ' +
        'values the provider sets',
    ]);
    // Issue mode has its default rule {amr: [mfa]}.
    assertEquals(lint([], [[', factor: { amr: [mfa] }', '']]).errors, []);
    for (const rule of ['{ amr: [mfa], acr: [x] }', '{ amr: [] }', '{ amr: [2] }', '{ other: [x] }']) {
        const found = lint([], [['factor: { amr: [mfa] }', `factor: ${rule}`]]);
        assert(found.errors.some((m) => m.includes('claims.factor')), `${rule}: ${JSON.stringify(found.errors)}`);
    }
});

// blueprint-test: R16-46.lint-warnings
Deno.test('a public forget command is 0004-W4; a write door without actors in a model using 0004 is 0004-W5', () => {
    const publicForget = lint([['    esdm-extensions.io/actors: admin, auditor\n', '']]);
    assert(publicForget.warnings.includes('0004-W4: command "close-account": it ends a record and is public'));
    const noActors = lint([['    esdm-extensions.io/actors: anonymous\n', '']]);
    assert(noActors.warnings.some((m) => m.startsWith('0004-W5: command "subscribe"')));
    // `actors: [anonymous]` is open on purpose (decision 5), the register command is open by design.
    assertEquals(lint().warnings.filter((m) => /^0004-W[45]/.test(m)), []);
});
