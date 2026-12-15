import { assert, assertEquals } from '@std/assert';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { planBoundary } from '../src/model/boundaryPlan.ts';
import { planQuery } from '../src/model/queryPlan.ts';
import { loadWiring, planWiring } from '../src/model/wiring.ts';
import { esdbBoundaryStore } from '../src/adapter/nimbus/boundaryEmitter.ts';
import { composeWithEnv, externalCalls, externalRoutes } from '../src/adapter/nimbus/externalEmitter.ts';
import { type ExternalChecks, foldedRuntime } from './foldedRuntime.ts';
import { NamedRule } from '../src/model/types.ts';

const { fingerprint, signatureOk } = await foldedRuntime<ExternalChecks>('external.ts');

const example = (name: string) => new URL(`../examples/${name}/model`, import.meta.url).pathname;
const load = async (name: string) => createModel(await loadDirectory(example(name)));

const withWiring = async (name: string) => {
    const model = await load(name);
    model.wiring = await loadWiring(example(name), null);
    return model;
};

// Catches criteria planned as one conjunction: the registered/removed alternatives must stay apart.
Deno.test('0007: the users boundary plans one clause per consulted event, keyed by email', async () => {
    const model = await load('users');
    const result = planBoundary(model.boundaries[0], model);
    assertEquals(result.errors, []);
    const plan = result.plan!;
    assertEquals(plan.keys.map((k) => k.name), ['email']);
    for (const consult of plan.consults) {
        assert(consult.conjuncts.every((clause) => clause.some((c) => c.field === 'email' && c.key === 'email')));
    }
});

// Catches the documented-but-broken bound `e.id > n` (HTTP 500 on EventSourcingDB 1.2.0).
Deno.test('0007: the ESDB precondition bounds by e.id AS INT after the read position', () => {
    const store = esdbBoundaryStore();
    assert(store.includes('e.id AS INT >'));
    assert(store.includes('e.data.payload.'));
});

// Catches a constraint that names a parameter the query never declares going unnoticed.
Deno.test('0008: a constraint over an undeclared parameter is an error, the example is clean', async () => {
    const model = await load('directory');
    const context = model.boundedContexts.find((c) => c.name === 'listing')!;
    const query = context.queries.find((q) => q.name === 'find-companies')!;
    const readModel = context.readModel(query.readModel)!;
    assertEquals(planQuery(query, readModel, 'id').errors, []);
    const broken = Object.assign(Object.create(Object.getPrototypeOf(query)), query, {
        constraints: [new NamedRule('bad', 'row.district = nowhere')],
    });
    assert(planQuery(broken, readModel, 'id').errors.length > 0);
});

// Catches a gate that lets the example through with errors, or loses the no-retry warning.
Deno.test('0010: the example wiring is clean, warns W2 for postbox, and binds the handler', async () => {
    const result = planWiring(await withWiring('external-systems'));
    assertEquals(result.errors, []);
    assert(result.warnings.some((w) => w.includes('W2') && w.includes('postbox')));
    assertEquals(result.plan!.handlers.map((h) => h.calls.map((c) => c.capability)), [['send-transactional-template']]);
    assertEquals(result.plan!.envNames, [
        'POSTBOX_API_KEY',
        'POSTBOX_BASE_URL',
        'PSP_API_KEY',
        'PSP_BASE_URL',
        'PSP_WEBHOOK_SECRET',
    ]);
});

// Catches E1/E3/E4: a wrong direction, a value in an env field, a payload missing a required field.
Deno.test('0010: the lint refuses a wrong side, a secret value and an incomplete payload', async () => {
    const model = await withWiring('external-systems');
    model.wiring.inbound.set('postbox', { routes: {} });
    const psp = model.wiring.inbound.get('psp')!;
    const routes = psp['routes'] as Record<string, Record<string, unknown>>;
    routes['receive-payment-settled'] = {
        ...routes['receive-payment-settled'],
        token: { kind: 'hmac', env: 'sk_live_abcdef', header: 'X-Signature' },
        payload: '{ id: paymentId }',
    };
    const errors = planWiring(model).errors.join('\n');
    assert(errors.includes('E1'));
    assert(errors.includes('E3'));
    assert(errors.includes('E4') && errors.includes('misses "amount"'));
});

// Catches a route that builds the command before checking the token, or a call that ignores retry.
Deno.test('0010: the route checks the token first; the call carries the declared retry', async () => {
    const plan = planWiring(await withWiring('external-systems')).plan!;
    const routes = externalRoutes(plan, 'https://example.test');
    assert(routes.indexOf('signatureOk(') < routes.indexOf('createCommand('));
    assert(routes.includes("'id': body['paymentId'],"));
    const calls = externalCalls(plan);
    assert(calls.includes('times: 3,') && calls.includes('backoffMs: 2000,'));
    assert(calls.includes("baseUrl('POSTBOX_BASE_URL', 'https://api.postbox.com/v3')"));
});

// Catches an HMAC over the parsed body instead of the raw bytes, and a check that accepts no secret.
Deno.test('0010: signatureOk verifies the raw body HMAC and refuses without a secret', async () => {
    const raw = new TextEncoder().encode('{"paymentId":"com-1","amount":49}');
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode('s3'),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, raw))].map((b) =>
        b.toString(16).padStart(2, '0')
    ).join('');
    Deno.env.set('C4_TEST_SECRET', 's3');
    assertEquals(await signatureOk('hmac', 'C4_TEST_SECRET', sig, raw), true);
    assertEquals(await signatureOk('hmac', 'C4_TEST_SECRET', 'sha256=' + sig, raw), true);
    assertEquals(
        await signatureOk('hmac', 'C4_TEST_SECRET', sig, new TextEncoder().encode('{"paymentId":"com-1","amount":50}')),
        false,
    );
    assertEquals(await signatureOk('hmac', 'C4_TEST_UNSET', sig, raw), false);
    assertEquals(await fingerprint('/a', raw) === await fingerprint('/b', raw), false);
});

// Catches env values written into the compose file instead of names resolved from the environment.
Deno.test('0010: compose gains env names only', () => {
    const compose = '  api:\n    environment:\n      HTTP_PORT: "3100"\n    depends_on:\n      - mongo';
    assertEquals(
        composeWithEnv(compose, ['PSP_WEBHOOK_SECRET']),
        '  api:\n    environment:\n      HTTP_PORT: "3100"\n      PSP_WEBHOOK_SECRET: "${PSP_WEBHOOK_SECRET:-}"\n    depends_on:\n      - mongo',
    );
});

// Catches the old annotation gate: an unannotated lookup must still get a plan, so it answers
// { items, total } and never the bare row or 404.
Deno.test('0008: an unannotated one-row query is a key lookup in the envelope', async () => {
    const model = await load('todo');
    const context = model.boundedContexts.find((c) => c.queries.some((q) => q.name === 'get-task'))!;
    const query = context.queries.find((q) => q.name === 'get-task')!;
    const result = planQuery(query, context.readModel(query.readModel)!, 'id');
    assertEquals(result.errors, []);
    assertEquals(result.plan!.list, false);
    assertEquals(result.plan!.keyLookup, 'id');
    assertEquals(result.plan!.params.map((p) => p.name), ['id']);
});

// Catches an unannotated list that keeps answering every row: it pages at 50 like an annotated one.
Deno.test('0008: an unannotated list query pages at 50 by default and ignores prose constraints', async () => {
    const model = await load('todo');
    const context = model.boundedContexts.find((c) => c.queries.some((q) => q.name === 'list-tasks'))!;
    const query = context.queries.find((q) => q.name === 'list-tasks')!;
    const plan = planQuery(query, context.readModel(query.readModel)!, 'id').plan!;
    assertEquals(plan.list, true);
    assertEquals(plan.params.find((p) => p.name === 'pageSize')?.default, 50);
    assertEquals(plan.params.find((p) => p.name === 'page')?.default, 1);
    assertEquals(plan.constraints, []);
});
