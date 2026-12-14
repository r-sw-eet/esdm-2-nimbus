import { assert, assertEquals } from '@std/assert';
import { readAuth } from '../src/model/auth.ts';
import { parseMapping } from '../src/model/documentLoader.ts';
import { gateFindings } from '../src/model/gates.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Findings } from '../src/model/types.ts';

// The lint codes of 0003, 0004, 0011, 0012, 0017 and the 0002 flags amendment. Each case edits one valid model so
// that exactly the rule under test breaks: the edited model raises the code, the valid one does not.

const MODEL = `
kind: domain
name: shop
metadata:
  annotations:
    esdm-extensions.io/lang: feel
    esdm-extensions.io/role-admins: admin
    esdm-extensions.io/acting-as: agent
    esdm-extensions.io/flags: newPricing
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
name: agent
scope: { domain: shop, boundedContext: sales }
type: human
---
kind: actor
name: psp
scope: { domain: shop, boundedContext: sales }
type: system
---
kind: external-system
name: psp
scope: { domain: shop }
direction: inbound
capabilities: [receive-paid]
---
kind: aggregate
name: account
scope: { domain: shop, boundedContext: sales }
identifiedBy: { source: state, field: id }
state:
  type: object
  properties:
    id: { type: string }
    email: { type: string }
    stars: { type: integer }
    status: { type: string, default: open }
  required: [id, status]
---
kind: event
name: registered
scope: { domain: shop, boundedContext: sales, aggregate: account }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-field-type: email, x-data-class: personal, x-sign-in: name }
    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }
    zip: { type: string, x-field-type: postal-code, maxLength: 5, x-data-class: none }
    customFields: { type: object, x-custom-fields: { endEvents: [closed] } }
  required: [id, email, password]
---
kind: event
name: profile-changed
scope: { domain: shop, boundedContext: sales, aggregate: account }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    stars: { type: integer, x-field-type: rating, x-max: 5, x-check: "value >= 1", x-data-class: none }
    tier: { type: string, x-field-type: select, enum: [gold, silver], x-options: [ { value: gold, color: amber }, { value: silver, color: gray } ], x-data-class: none }
    partner: { type: string, x-field-type: link, x-to: account, x-data-class: none }
    logo: { type: string, x-data-class: none }
    password: { type: string, x-data-class: secret, x-secret: hash }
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
kind: event
name: paid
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
data:
  type: object
  properties:
    id: { type: string }
    email: { type: string, x-data-class: personal, x-sign-in: name }
    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }
    zip: { type: string, x-field-type: postal-code }
  required: [id, email, password]
publishes: [registered]
---
kind: command
name: change-profile
scope: { domain: shop, boundedContext: sales, aggregate: account }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: admin, agent
    esdm-extensions.io/access: state.id = caller.tenant or list contains(caller.actors, "agent")
    esdm-extensions.io/when: flags.newPricing = true
    esdm-extensions.io/upload-store: local
    esdm-extensions.io/needs-confirmed: "true"
data:
  type: object
  properties:
    id: { type: string }
    stars: { type: integer }
    password: { type: string, x-data-class: secret, x-secret: hash }
    logo:
      type: string
      metadata:
        annotations:
          esdm-extensions.io/upload: image
          esdm-extensions.io/upload-max: 2MB
  required: [id]
publishes: [profile-changed]
---
kind: command
name: close-account
scope: { domain: shop, boundedContext: sales, aggregate: account }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: admin
    esdm-extensions.io/access: state.status = "open"
    esdm-extensions.io/acting-as: refuse
    esdm-extensions.io/forget: "true"
    esdm-extensions.io/grantable: "false"
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [closed]
---
kind: command
name: mark-paid
scope: { domain: shop, boundedContext: sales, aggregate: account }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: psp
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [paid]
---
kind: read-model
name: accounts
scope: { domain: shop, boundedContext: sales }
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    email: { type: string }
    status: { type: string }
  required: [id, status]
projections:
  - { boundedContext: sales, aggregate: account, event: registered, rule: Insert a row. }
  - { boundedContext: sales, aggregate: account, event: closed, rule: Set status to closed. }
---
kind: query
name: my-accounts
scope: { domain: shop, boundedContext: sales }
readModel: accounts
metadata:
  annotations:
    esdm-extensions.io/lang: feel
    esdm-extensions.io/actors: admin
    esdm-extensions.io/rows: row.id = caller.tenant
    esdm-extensions.io/when: flags.newPricing
parameters:
  type: object
  properties:
    status: { type: string }
constraints:
  - name: with-status
    rule: row.status = status
result: { type: array, items: { type: object } }
---
kind: policy
name: welcome
scope: { domain: shop }
metadata:
  annotations:
    esdm-extensions.io/when: flags.newPricing and event.id != ""
handles: [{ boundedContext: sales, aggregate: account, event: closed }]
emits: [{ boundedContext: sales, aggregate: account, command: mark-paid }]
---
apiVersion: esdm-extensions.io/field-types/v1
kind: field-types
domain: shop
types:
  postal-code: { base: text, pattern: "^[0-9]{5}$", maxLength: 5, label: Postal code, message: Five digits }
`;

const AUTH = `
auth:
  issue:
    privateKey: \${AUTH_PRIVATE_KEY}
  audience: shop
  claims: { tenant: org.id, actors: roles }
`;

const ROUTE = {
    system: 'psp',
    routes: {
        'receive-paid': {
            capability: 'receive-paid',
            path: '/hooks/psp/paid',
            token: { kind: 'bearer', env: 'PSP_TOKEN' },
            payload: '{ id: ref }',
            command: { boundedContext: 'sales', aggregate: 'account', name: 'mark-paid' },
            answer: { status: 200, idempotent: true },
            actor: 'psp',
        },
    },
};

type Edit = [string, string];

const lint = (edits: Edit[] = [], authEdits: Edit[] = [], route: Record<string, unknown> | null = ROUTE): Findings => {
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
    const model = createModel(documents, { flags: 'url' });
    const raw = parseMapping(auth, 'auth.yaml');
    model.auth = { path: 'auth.yaml', raw, config: readAuth(raw).config };
    if (route !== null) model.wiring.inbound.set('psp', route);
    return gateFindings(model);
};

const codes = (findings: Findings): string[] =>
    [...new Set([...findings.errors, ...findings.warnings].map((m) => m.split(':')[0]))].sort();

const VALID = lint();

Deno.test('the valid model raises no error of 0.4', () => {
    assertEquals(VALID.errors, []);
});

/** The scopes and references of the aggregate `account` under another name; the edits run one after the other. */
const renamed = (name: string): Edit[] => {
    const count = MODEL.split('aggregate: account').length - 1;
    const scope: Edit[] = Array.from({ length: count }, () => ['aggregate: account', `aggregate: ${name}`]);
    return [...scope, ['x-to: account', `x-to: ${name}`]];
};

/** Each code with the edits that break exactly its rule. */
const CASES: {
    code: string;
    what?: string;
    edits?: Edit[];
    auth?: Edit[];
    route?: Record<string, unknown> | null;
}[] = [
    // 0003
    {
        code: '0003-E1',
        edits: [[
            'id: { type: string, x-data-class: none }\n  required: [id]\n---\nkind: event\nname: paid',
            'id: { type: string, x-data-class: public }\n  required: [id]\n---\nkind: event\nname: paid',
        ]],
    },
    { code: '0003-E2', edits: [['    logo: { type: string, x-data-class: none }', '    logo: { type: string }']] },
    {
        code: '0003-E3',
        edits: [[
            '    stars: { type: integer }\n    password: { type: string, x-data-class: secret, x-secret: hash }',
            '    stars: { type: integer }\n    password: { type: string, x-data-class: personal }',
        ]],
    },
    {
        code: '0003-E4',
        edits: [[
            '    status: { type: string }\n  required: [id, status]',
            '    status: { type: string }\n    password: { type: string }\n  required: [id, status]',
        ]],
    },
    {
        code: '0003-E5',
        edits: [[
            'password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }\n    zip',
            'password: { type: string, x-data-class: secret, x-sign-in: password }\n    zip',
        ]],
    },
    {
        code: '0003-E6',
        edits: [[
            '    id: { type: string, x-data-class: none }\n    email:',
            '    id: { type: string, x-data-class: personal }\n    email:',
        ]],
    },
    {
        code: '0003-E7',
        edits: [['x-custom-fields: { endEvents: [closed] }', 'x-custom-fields: { endEvents: [deleted] }']],
    },
    { code: '0003-E8', what: 'a constraint', edits: [['rule: row.status = status', 'rule: row.email = status']] },
    {
        code: '0003-E8',
        what: 'a sort',
        edits: [[
            '    status: { type: string }\nconstraints:',
            '    status: { type: string }\n    sort: { type: string, enum: [email] }\nconstraints:',
        ], [
            '    status: { type: string }\n  required: [id, status]',
            '    status: { type: string }\n  required: [id, email, status]',
        ]],
    },
    {
        code: '0003-W1',
        edits: [['    email: { type: string }\n    status: { type: string }', '    status: { type: string }']],
    },
    {
        code: '0003-W2',
        edits: [[
            '    password: { type: string, x-data-class: secret, x-secret: hash }\n  required: [id]\n---\nkind: event\nname: closed',
            '  required: [id]\n---\nkind: event\nname: closed',
        ], [
            '    stars: { type: integer }\n    password: { type: string, x-data-class: secret, x-secret: hash }',
            '    stars: { type: integer }',
        ]],
    },
    { code: '0003-W3', edits: [['    esdm-extensions.io/forget: "true"\n', '']] },
    // 0004
    {
        code: '0004-E1',
        edits: [['esdm-extensions.io/actors: admin, agent', 'esdm-extensions.io/actors: admin, ghost']],
    },
    { code: '0004-E2', edits: [['esdm-extensions.io/actors: admin, agent', "esdm-extensions.io/actors: '*'"]] },
    {
        code: '0004-E3',
        route: { ...ROUTE, routes: { 'receive-paid': { ...ROUTE.routes['receive-paid'], actor: 'admin' } } },
    },
    {
        code: '0004-E4',
        edits: [[
            'kind: actor\nname: agent\nscope: { domain: shop, boundedContext: sales }',
            'kind: actor\nname: admin\nscope: { domain: shop, boundedContext: support }',
        ]],
    },
    { code: '0004-E5', auth: [['  audience: shop\n', '']] },
    { code: '0004-E6', edits: [['rule: row.status = status', 'rule: row.id = status']] },
    {
        code: '0004-E7',
        edits: [['esdm-extensions.io/access: state.status = "open"', 'esdm-extensions.io/access: row.status = "open"']],
    },
    {
        code: '0004-E7',
        what: 'a row rule the store cannot run',
        edits: [['esdm-extensions.io/rows: row.id = caller.tenant', 'esdm-extensions.io/rows: row.id = row.status']],
    },
    { code: '0004-E8', edits: [['esdm-extensions.io/role-admins: admin', 'esdm-extensions.io/role-admins: owner']] },
    { code: '0004-E9', edits: [['    esdm-extensions.io/acting-as: agent\n', '']] },
    {
        code: '0004-E10',
        edits: [[
            '    email: { type: string, x-data-class: personal, x-sign-in: name }\n    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }\n    zip: { type: string, x-field-type: postal-code }',
            '    email: { type: string, x-data-class: personal }\n    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }\n    zip: { type: string, x-field-type: postal-code }',
        ]],
    },
    {
        code: '0004-E11',
        edits: [[
            '    email: { type: string, x-data-class: personal, x-sign-in: name }\n    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }\n    zip: { type: string, x-field-type: postal-code }',
            '    email: { type: string, x-data-class: personal, x-sign-in: name }\n    password: { type: string, x-data-class: secret, x-secret: encrypt, x-sign-in: password }\n    zip: { type: string, x-field-type: postal-code }',
        ]],
    },
    {
        code: '0004-E13',
        what: 'access',
        edits: [['kind: aggregate\nname: account\n', 'kind: aggregate\nname: access\n'], ...renamed('access')],
    },
    {
        code: '0004-E13',
        what: 'acting',
        edits: [['kind: aggregate\nname: account\n', 'kind: aggregate\nname: acting\n'], ...renamed('acting')],
    },
    {
        code: '0004-E14',
        edits: [[
            '    status: { type: string, default: open }\n',
            '    status: { type: string, default: open }\n    caller: { type: string }\n',
        ]],
    },
    {
        code: '0003-E9',
        edits: [
            ['kind: aggregate\nname: account\n', 'kind: aggregate\nname: custom-fields\n'],
            ...renamed('custom-fields'),
        ],
    },
    { code: '0004-E12', auth: [['issue:\n    privateKey: ${AUTH_PRIVATE_KEY}', 'key: ${AUTH_PUBLIC_KEY}']] },
    {
        code: '0004-W1',
        edits: [[
            '    esdm-extensions.io/actors: admin\n    esdm-extensions.io/access: state.status',
            '    esdm-extensions.io/access: state.status',
        ]],
    },
    { code: '0004-W2', edits: [['    esdm-extensions.io/rows: row.id = caller.tenant\n', '']] },
    { code: '0004-W3', edits: [['    esdm-extensions.io/sign-in: register\n', '']] },
    // 0011
    {
        code: '0011-E1',
        auth: [['issue:\n    privateKey: ${AUTH_PRIVATE_KEY}', 'issuer: http://id.example.com/realms/shop']],
    },
    { code: '0011-E2', auth: [['tenant: org.id', 'tenant: org..id']] },
    // 0012
    {
        code: '0012-E1',
        edits: [['    logo:\n      type: string\n      metadata:', '    logo:\n      type: integer\n      metadata:']],
    },
    { code: '0012-E2', edits: [['esdm-extensions.io/upload-store: local', 'esdm-extensions.io/upload-store: ftp']] },
    {
        code: '0012-E3',
        edits: [[
            '    id: { type: string }\n  required: [id]\npublishes: [paid]',
            '    id: { type: string }\n    logo:\n      type: string\n      metadata: { annotations: { esdm-extensions.io/upload: image, esdm-extensions.io/upload-max: 1MB } }\n  required: [id]\npublishes: [paid]',
        ]],
    },
    {
        code: '0012-E4',
        edits: [[
            '    logo:\n      type: string\n      metadata:',
            '    logo:\n      type: string\n      x-data-class: secret\n      x-secret: encrypt\n      metadata:',
        ]],
    },
    { code: '0012-E5', edits: [['esdm-extensions.io/upload-max: 2MB', 'esdm-extensions.io/upload-max: 2GB']] },
    { code: '0012-E6', what: 'minio', edits: [['upload-store: local', 'upload-store: minio']] },
    { code: '0012-E6', what: 's3', edits: [['upload-store: local', 'upload-store: s3']] },
    {
        code: '0012-E7',
        edits: [[
            '    status: { type: string }\n  required: [id, status]\nprojections:\n',
            '    status: { type: string }\n    logo: { type: string }\n  required: [id, status]\nprojections:\n' +
            '  - { boundedContext: sales, aggregate: account, event: profile-changed, rule: Set the logo. }\n',
        ]],
    },
    {
        code: '0012-E8',
        edits: [[
            '    status: { type: string }\n  required: [id, status]',
            '    status: { type: string }\n    logo: { type: integer, metadata: { annotations: { esdm-extensions.io/file: "true" } } }\n  required: [id, status]',
        ]],
    },
    {
        code: '0012-E9',
        edits: [
            [
                '    esdm-extensions.io/lifecycle: mutate\n    esdm-extensions.io/actors: admin, agent',
                '    esdm-extensions.io/lifecycle: create\n    esdm-extensions.io/actors: admin, agent',
            ],
            ['    id: { type: string }\n    stars: { type: integer }\n', '    stars: { type: integer }\n'],
            [
                '          esdm-extensions.io/upload-max: 2MB\n  required: [id]',
                '          esdm-extensions.io/upload-max: 2MB\n      x-data-class: personal\n  required: []',
            ],
        ],
    },
    { code: '0012-W1', edits: [['          esdm-extensions.io/upload-max: 2MB\n', '']] },
    { code: '0012-W2', edits: [['esdm-extensions.io/upload: image', 'esdm-extensions.io/upload: any']] },
    // 0017
    { code: '0017-E1', edits: [['x-field-type: rating, x-max: 5', 'x-field-type: stars, x-max: 5']] },
    {
        code: '0017-E2',
        edits: [['stars: { type: integer, x-field-type: rating', 'stars: { type: number, x-field-type: rating']],
    },
    { code: '0017-E3', edits: [['x-field-type: rating, x-max: 5', 'x-field-type: rating, x-max: 11']] },
    { code: '0017-E4', edits: [['{ value: silver, color: gray }', '{ value: silver, color: beige }']] },
    { code: '0017-E5', edits: [['x-to: account', 'x-to: customer']] },
    { code: '0017-E6', edits: [['pattern: "^[0-9]{5}$"', 'pattern: "^([0-9]+)+$"']] },
    {
        code: '0017-E7',
        edits: [['x-field-type: postal-code, maxLength: 5,', 'x-field-type: postal-code, maxLength: 9,']],
    },
    {
        code: '0017-W1',
        edits: [['x-field-type: email, x-data-class: personal', 'x-field-type: email, x-data-class: none']],
    },
    // 0002 flags
    {
        code: '0002-flags-E1',
        edits: [[
            'esdm-extensions.io/when: flags.newPricing = true',
            'esdm-extensions.io/when: flags.oldPricing = true',
        ]],
    },
    {
        code: '0002-flags-E2',
        edits: [['esdm-extensions.io/when: flags.newPricing = true', `esdm-extensions.io/when: '"on"'`]],
    },
    {
        code: '0002-flags-E3',
        edits: [['esdm-extensions.io/flags: newPricing', 'esdm-extensions.io/flags: newPricing=true']],
    },
    {
        code: '0002-flags-E4',
        edits: [[
            'paradigm: tabular\nschema:',
            'paradigm: tabular\nmetadata: { annotations: { esdm-extensions.io/when: flags.newPricing } }\nschema:',
        ]],
    },
    {
        code: '0002-flags-E5',
        edits: [[
            'esdm-extensions.io/when: flags.newPricing\n',
            'esdm-extensions.io/when: flags.newPricing and data.id = "x"\n',
        ]],
    },
    {
        code: '0002-flags-E6',
        edits: [['esdm-extensions.io/flags: newPricing', 'esdm-extensions.io/flags: newPricing, new-pricing']],
    },
    {
        code: '0002-flags-W1',
        edits: [['esdm-extensions.io/flags: newPricing', 'esdm-extensions.io/flags: newPricing, betaCohort']],
    },
    {
        code: '0002-flags-W2',
        edits: [[
            'esdm-extensions.io/when: flags.newPricing = true',
            'esdm-extensions.io/when: flags.newPricing = true and data.id != ""',
        ]],
    },
];

for (const { code, what, edits = [], auth = [], route = ROUTE } of CASES) {
    // blueprint-test: R15-54.lint-codes
    Deno.test(`R15-54.lint-codes: ${code}${what === undefined ? '' : ` (${what})`} is raised by its rule and only then`, () => {
        const broken = lint(edits, auth, route);
        assert(codes(broken).includes(code), `${code} is missing in ${JSON.stringify(broken, null, 1)}`);
        const raised = (f: Findings) => [...f.errors, ...f.warnings].filter((m) => m.startsWith(`${code}:`));
        // The valid model has one public door by intent, so W1 is judged by the door it names.
        const own = code === '0004-W1' ? raised(VALID).filter((m) => m.includes('close-account')) : raised(VALID);
        assertEquals(own, [], `the valid model raises ${code}`);
    });
}
