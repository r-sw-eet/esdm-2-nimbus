import { assert, assertEquals, assertRejects } from '@std/assert';
import { readConfig } from '../src/cli/config.ts';
import { loadAuth, readAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { patternProblem } from '../src/model/fieldTypes.ts';
import { gateFindings } from '../src/model/gates.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Model } from '../src/model/types.ts';
import { loadWiring, planWiring } from '../src/model/wiring.ts';

// Parsing of the 0.4 annotations (0002 flags, 0003, 0004, 0011, 0012, 0017) into the resolved model, read from the
// v04 example apps the way `generate` reads them.

const EXAMPLES = new URL('../examples/', import.meta.url).pathname;
const V04 = ['v04-actors', 'v04-sign-in', 'v04-data-classes', 'v04-uploads', 'v04-field-types', 'v04-flags'];

const load = async (app: string): Promise<Model> => {
    const dir = `${EXAMPLES}${app}`;
    const { config } = await readConfig(`${dir}/esdmgen.yaml`);
    const model = createModel(
        await loadDirectory(`${dir}/model`),
        (config['options'] ?? {}) as Record<string, unknown>,
    );
    model.wiring = await loadWiring(`${dir}/model`, null);
    model.auth = await loadAuth(`${dir}/model`, null);
    return model;
};

const command = (model: Model, name: string) => {
    const found = model.aggregates().flatMap((a) => a.commands).find((c) => c.name === name);
    assert(found !== undefined, `no command "${name}"`);
    return found;
};
const query = (model: Model, name: string) => {
    const found = model.boundedContexts.flatMap((c) => c.queries).find((q) => q.name === name);
    assert(found !== undefined, `no query "${name}"`);
    return found;
};

for (const app of V04) {
    Deno.test(`the example ${app} loads and passes the gate with no error`, async () => {
        assertEquals(gateFindings(await load(app)).errors, []);
    });
}

Deno.test('0004: doors carry actors, access, rows, acting-as and grantable', async () => {
    const model = await load('v04-actors');
    assertEquals(command(model, 'change-company-profile').door, {
        actors: ['company-admin', 'support-agent'],
        access: 'state.id = caller.tenant or "support-agent" in caller.actors',
        rows: null,
        refusesActingAs: false,
        grantable: true,
        needsConfirmed: false,
        when: null,
        rate: { limit: null, burst: null, key: null },
        challenge: false,
        needsFactor: false,
        openOnPurpose: false,
    });
    assertEquals(command(model, 'delist-company').door.refusesActingAs, true);
    assertEquals(command(model, 'list-company').door.grantable, false);
    assertEquals(command(model, 'send-inquiry').door.actors, null);
    assertEquals(query(model, 'list-my-inquiries').door.rows, 'row.companyId = caller.tenant');
    assertEquals(query(model, 'list-companies').door.actors, null);
});

Deno.test('0004: the domain carries its actors, role admins and acting-as actors', async () => {
    const model = await load('v04-actors');
    assertEquals(model.actors.map((a) => [a.name, a.boundedContext, a.type]), [
        ['company-admin', 'companies', 'human'],
        ['support-agent', 'companies', 'human'],
    ]);
    assertEquals(model.access, { roleAdmins: ['company-admin'], actingAs: ['support-agent'] });
});

Deno.test('0004: auth.yaml beside the model is found and read in key mode', async () => {
    const model = await load('v04-actors');
    assert(model.auth.path?.endsWith('/wiring/auth.yaml'));
    assertEquals(model.auth.config, {
        mode: 'key',
        key: '${AUTH_PUBLIC_KEY}',
        issuer: null,
        issue: null,
        audience: 'directory-test',
        claims: { subject: 'sub', tenant: 'tenant', actors: 'roles' },
    });
});

Deno.test('0004 section 10: own sign-in reads the issue mode and the register command', async () => {
    const model = await load('v04-sign-in');
    assertEquals(model.auth.config?.mode, 'issue');
    assertEquals(model.auth.config?.issue, { privateKey: '${AUTH_PRIVATE_KEY}', accessMinutes: 15, refreshDays: 30 });
    assertEquals(command(model, 'register').signIn, {
        actors: ['writer'],
        name: 'email',
        password: 'password',
        tenant: null,
        actorsField: null,
    });
    assertEquals(command(model, 'write-note').signIn, null);
    assertEquals(command(model, 'write-note').door.needsConfirmed, true);
    const password = command(model, 'register').data.field('password');
    assertEquals([password?.signIn, password?.dataClass, password?.secretKind], ['password', 'secret', 'hash']);
});

Deno.test('0011: readAuth reads an issuer with dotted claim paths and fills the defaults', () => {
    const { config, errors } = readAuth({
        auth: { issuer: 'https://id.example.com/realms/a', audience: 'a', claims: { actors: 'realm_access.roles' } },
    });
    assertEquals(errors, []);
    assertEquals(config?.mode, 'issuer');
    assertEquals(config?.claims, { subject: 'sub', tenant: 'tenant', actors: 'realm_access.roles' });
});

Deno.test('0004: two auth files beside one model are refused when read', async () => {
    const dir = await Deno.makeTempDir();
    try {
        await Deno.mkdir(`${dir}/model`);
        await Deno.mkdir(`${dir}/wiring`);
        const text = 'auth:\n  key: ${K}\n  audience: a\n';
        await Deno.writeTextFile(`${dir}/auth.yaml`, text);
        await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, text);
        await assertRejects(() => loadAuth(`${dir}/model`, null), Error, 'two auth files');
        await Deno.remove(`${dir}/auth.yaml`);
        assertEquals((await loadAuth(`${dir}/model`, null)).config?.audience, 'a');
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

Deno.test('0003: event fields carry their data class, secret kind, data subject and custom fields', async () => {
    const model = await load('v04-data-classes');
    const registered = model.aggregate('customers', 'customer')?.event('registered');
    const marks = registered?.data.fields.map((f) => [f.name, f.dataClass, f.secretKind]);
    assertEquals(marks, [
        ['id', 'none', null],
        ['name', 'personal', null],
        ['email', 'personal', null],
        ['password', 'secret', 'hash'],
        ['customFields', null, null],
        ['status', 'none', null],
    ]);
    assertEquals(registered?.data.field('customFields')?.customFields, { endEvents: ['forgotten'] });
    assertEquals(command(model, 'forget-customer').forget, true);
    assertEquals(command(model, 'change-email').forget, false);
    const notes = await load('v04-sign-in');
    assertEquals(notes.aggregate('notebook', 'note')?.event('written')?.data.field('text')?.dataSubject, 'owner');
});

Deno.test('0012: an upload field has its kind and limit, and the command its store', async () => {
    const model = await load('v04-uploads');
    const logo = command(model, 'set-company-logo');
    assertEquals(logo.uploadFields().map((f) => [f.name, f.upload]), [
        ['logo', { kind: 'image', maxBytes: 5_000_000, declaredMax: true }],
    ]);
    assertEquals(logo.uploadStore, 'local');
    assertEquals(logo.data.field('id')?.upload, null);
});

Deno.test('0017: a field resolves its type, a named type with the stricter options, and the defaults', async () => {
    const model = await load('v04-field-types');
    assertEquals([...model.fieldTypes.keys()], ['postal-code-de', 'article-code']);
    const fields = command(model, 'register-site').data;
    assertEquals(fields.field('zip')?.fieldType, {
        base: 'text',
        named: 'postal-code-de',
        options: { maxLength: 1000, pattern: '^[0-9]{5}$' },
        checks: [],
        label: 'Postal code',
        message: 'Five digits, e.g. 12345',
    });
    assertEquals(fields.field('title')?.fieldType?.options, { maxLength: 80 });
    assertEquals(fields.field('stars')?.fieldType?.options, { max: 5 });
    assertEquals(fields.field('seats')?.fieldType?.checks, ['value <= 500']);
    assertEquals(fields.field('seats')?.fieldType?.options, { minimum: 1 });
    assertEquals(fields.field('tier')?.fieldType?.options.options, [
        { value: 'gold', label: 'Gold', color: 'amber' },
        { value: 'silver', label: 'Silver', color: 'gray' },
    ]);
    assertEquals(fields.field('partner')?.fieldType?.options, { many: false, to: 'site' });
    assertEquals(fields.field('founded')?.fieldType?.options, { maximum: 'today' });
    assertEquals(fields.field('logo')?.upload, { kind: 'image', maxBytes: 2_000_000, declaredMax: true });
    assertEquals(fields.field('id')?.fieldType, null);
});

Deno.test('0017: a field tightens a named type, and the stricter value wins', () => {
    const model = createModel([
        { kind: 'domain', name: 'd' },
        {
            apiVersion: 'esdm-extensions.io/field-types/v1',
            kind: 'field-types',
            domain: 'd',
            types: {
                code: { base: 'text', maxLength: 10, pattern: '^[A-Z]+$', check: 'value != "X"' },
            },
        },
        {
            kind: 'aggregate',
            name: 'a',
            scope: { boundedContext: 'c' },
            identifiedBy: { field: 'id' },
            state: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    code: { type: 'string', 'x-field-type': 'code', maxLength: 4, 'x-check': 'value != "Y"' },
                },
            },
        },
    ]);
    assertEquals(model.aggregate('c', 'a')?.state.field('code')?.fieldType, {
        base: 'text',
        named: 'code',
        options: { maxLength: 4, pattern: '^[A-Z]+$' },
        checks: ['value != "X"', 'value != "Y"'],
        label: null,
        message: null,
    });
});

Deno.test('0017: a pattern that cannot run in linear time is named', () => {
    assertEquals(patternProblem('^[0-9]{5}$'), null);
    assertEquals(patternProblem('^[A-Z]{2}-[0-9]{4}$'), null);
    assert(patternProblem('(a+)+$')?.includes('not linear'));
    assert(patternProblem('^(\\w*)*$')?.includes('not linear'));
    assert(patternProblem('(a)\\1')?.includes('back reference'));
    assert(patternProblem('(')?.includes('no valid'));
});

Deno.test('0002 flags: the domain declares flags, doors and reactions carry their gate', async () => {
    const model = await load('v04-flags');
    assertEquals(model.flags, { names: ['newPricing'], source: 'url' });
    assertEquals(command(model, 'create-charge').door.when, 'flags.newPricing = true');
    assertEquals(command(model, 'place-order').door.when, null);
    assertEquals(model.policies[0].when, 'flags.newPricing = true and event.total > 0');
});

Deno.test('0004 section 9: an inbound route names the system actor it calls as', () => {
    const model = createModel([
        { kind: 'domain', name: 'd' },
        { kind: 'external-system', name: 'psp', direction: 'inbound', capabilities: ['paid'] },
        {
            kind: 'aggregate',
            name: 'a',
            scope: { boundedContext: 'c' },
            identifiedBy: { field: 'id' },
            state: {
                type: 'object',
                properties: { id: { type: 'string' } },
            },
        },
        {
            kind: 'event',
            name: 'e',
            scope: { boundedContext: 'c', aggregate: 'a' },
            data: { type: 'object', properties: { id: { type: 'string' } } },
        },
        {
            kind: 'command',
            name: 'pay',
            scope: { boundedContext: 'c', aggregate: 'a' },
            publishes: ['e'],
            data: {
                type: 'object',
                properties: { id: { type: 'string' } },
                required: ['id'],
            },
        },
    ]);
    model.wiring.inbound.set('psp', {
        system: 'psp',
        routes: {
            paid: {
                capability: 'paid',
                path: '/hooks/psp/paid',
                token: { kind: 'bearer', env: 'T' },
                payload: '{ id: ref }',
                command: { boundedContext: 'c', aggregate: 'a', name: 'pay' },
                answer: { status: 200, idempotent: true },
                actor: 'psp',
            },
        },
    });
    const { plan, errors } = planWiring(model);
    assertEquals(errors, []);
    assertEquals(plan?.routes.map((r) => r.actor), ['psp']);
});
