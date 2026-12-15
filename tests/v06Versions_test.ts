// Model versioning (0018): the upcast steps against an independent vector, the per-version client contract, the lock
// file, the lint codes and byte identity for apps without a versions document.

// The CLI first: the part modules load through it, as in the generator.
import { findingsOf, generateApp, privateApp, privateExample, privateTest } from './v06Kit.ts';
import { versionsTableTs } from '../src/adapter/nimbus/v06/versions.ts';
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { readSteps } from '../src/lint/v06/versionsPlan.ts';
import { checkFeel, parseFeel } from '../src/feel/feel.ts';

const VECTOR = JSON.parse(Deno.readTextFileSync(new URL('./v06/upcast-steps.json', import.meta.url)));

type Case = {
    name: string;
    current: number;
    version: number;
    input: Record<string, unknown>;
    steps: Record<string, unknown>;
    expect?: unknown;
    fails?: string;
};

const generated = async (target: string): Promise<{ app: string; files: Map<string, string> }> => {
    const app = await privateApp('0018-model-versioning');
    const { code, files } = await generateApp(app, target);
    assertEquals(code, 0);
    return { app, files };
};

/** A folder with the generated runtime of the example and a `src/versions.ts` holding one event per vector case. */
const vectorApp = async (app: Map<string, string>): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'v06-upcast-' });
    await Deno.mkdir(`${dir}/src/shared`, { recursive: true });
    for (const [path, text] of app) {
        if (/^src\/shared\/[^/]+\.ts$/.test(path)) await Deno.writeTextFile(`${dir}/${path}`, text);
    }
    const events = (VECTOR.cases as Case[]).map((c, i) => {
        const errors: string[] = [];
        const steps = readSteps(c.steps, c.name, errors);
        assertEquals(errors, [], c.name);
        return {
            event: `case-${i}`,
            aggregate: null,
            type: `v.a.case-${i}`,
            current: c.current,
            steps,
            was: [],
            document: '',
        };
    });
    await Deno.writeTextFile(`${dir}/src/versions.ts`, versionsTableTs({ events, api: null }));
    return dir;
};

privateTest('steps rename, add, remove and convert as the independent vector says', async () => {
    // blueprint-test: R17-91.steps
    // blueprint-test: R17-94.upcast-failure
    // blueprint-test: R17-107.erased-into-convert
    const { app, files } = await generated('nimbus-postgres');
    const dir = await vectorApp(files);
    const { upcast } = await import(`file://${dir}/src/shared/upcast.ts`);
    for (const [i, c] of (VECTOR.cases as Case[]).entries()) {
        let got: unknown;
        try {
            got = upcast(`v.a.case-${i}`, c.version, structuredClone(c.input), 'e-1').data;
        } catch (error) {
            assert(c.fails !== undefined, `${c.name}: ${(error as Error).message}`);
            assertStringIncludes((error as Error).message, c.fails, c.name);
            assertStringIncludes((error as Error).message, 'event e-1', c.name);
            continue;
        }
        assertEquals(c.fails, undefined, `${c.name} should fail`);
        assertEquals(got, c.expect, c.name);
    }
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(app, { recursive: true });
});

privateTest('every served older API version gets its own client contract', async () => {
    // blueprint-test: R17-103.openapi-per-version
    const { app, files } = await generated('nimbus-eventsourcingdb');
    const current = JSON.parse(files.get('openapi.json')!);
    const older = JSON.parse(files.get('openapi.v2.json')!);
    assertEquals(current.info['x-api-version'], 3);
    assertEquals(older.info['x-api-version'], 2);
    const command = older.components.schemas.RegisterCustomerCommand;
    assert('fullName' in command.properties && !('name' in command.properties) && !('locale' in command.properties));
    assert(older.paths['/crm/register-customer'].post.deprecated);
    assert(current.paths['/crm/register-customer'].post.responses['410'] !== undefined);
    const header = current.paths['/crm/register-customer'].post.parameters.find((p: { name: string }) =>
        p.name === 'Api-Version'
    );
    assertEquals(header?.in, 'header');
    assertStringIncludes(files.get('src/http.ts')!, 'openapiOf(c, OPENAPI)');
    assertStringIncludes(files.get('src/versions.ts')!, JSON.stringify('"x-api-version": 2').slice(1, -1));
    // Version 1 has its sunset in the past: no contract is served for it.
    assert(!files.has('openapi.v1.json'));
    await Deno.remove(app, { recursive: true });
});

privateTest('the lock file keeps locked shapes and adds the current ones', async () => {
    // blueprint-test: R17-104.lock-file
    const locked = JSON.parse(
        await Deno.readTextFile(`${privateExample('0018-model-versioning')}/model/versions.lock.json`),
    );
    const { app } = await generated('nimbus-postgres');
    const text = await Deno.readTextFile(`${app}/model/versions.lock.json`);
    const lock = JSON.parse(text);
    assertEquals(lock.format, 1);
    for (const [name, versions] of Object.entries<Record<string, unknown>>(locked.events)) {
        for (const [version, shape] of Object.entries(versions)) assertEquals(lock.events[name][version], shape);
    }
    for (const [version, doors] of Object.entries<Record<string, unknown>>(locked.api)) {
        for (const [door, shape] of Object.entries(doors)) assertEquals(lock.api[version][door], shape);
    }
    assert(lock.events['customer-registered']['3'] !== undefined, 'the current shape is added');
    assert(lock.api['3'] !== undefined, 'the current API version is added');
    assertEquals(text, JSON.stringify(lock, null, 2) + '\n');
    assertEquals(Object.keys(lock.events), Object.keys(lock.events).sort());
    // A second generation finds nothing new to lock.
    const again = await generateApp(app, 'nimbus-postgres');
    assertEquals(again.code, 0);
    assertEquals(await Deno.readTextFile(`${app}/model/versions.lock.json`), text);
    await Deno.remove(app, { recursive: true });
});

privateTest('a model without a versions document writes no lock file and no tables', async () => {
    // blueprint-test: R17-90.no-versions-no-change
    const app = await privateApp('0011-host-platforms');
    const { code, files } = await generateApp(app, 'nimbus-postgres');
    assertEquals(code, 0);
    assert(!files.has('src/versionDoors.ts') && !files.has('openapi.v1.json'));
    assertStringIncludes(files.get('src/versions.ts')!, 'events: {}, api: null');
    await Deno.stat(`${app}/model/versions.lock.json`).then(() => assert(false, 'a lock file'), () => {});
    await Deno.remove(app, { recursive: true });
});

Deno.test('each lint code of 0018 is raised by its fixture, and an error refuses the model', async () => {
    // blueprint-test: R17-105.lint-codes
    const codes = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'W1', 'W2', 'W3'];
    for (const code of codes) {
        const dir = new URL(`./v06/lint/0018-${code}/`, import.meta.url).pathname;
        const out = await generateApp(dir, 'nimbus-eventsourcingdb');
        const severity = code.startsWith('E') ? 'error' : 'warning';
        assert(
            findingsOf(out.log).some((l) => l.startsWith(`${severity} 0018-${code}: `)),
            `0018-${code}\n${out.log.join('\n')}`,
        );
        assertEquals(out.code, severity === 'error' ? 1 : 0, `0018-${code}`);
    }
});

Deno.test('string() and number() parse anywhere in a step; the checker refuses them outside the steps', () => {
    assertEquals(parseFeel('number(data.amount) * 100'), {
        t: 'bin',
        op: '*',
        l: { t: 'call', fn: 'number', args: [{ t: 'path', target: { t: 'id', name: 'data' }, property: 'amount' }] },
        r: { t: 'num', v: 100 },
    });
    assertEquals(parseFeel('string(number(x))'), {
        t: 'call',
        fn: 'string',
        args: [{ t: 'call', fn: 'number', args: [{ t: 'id', name: 'x' }] }],
    });
    assertEquals(checkFeel(parseFeel('string(amount) = "1"'), { amount: { is: 'number' } }, 'predicate'), [
        'string() is read only in the steps of a versions document (0018)',
    ]);
});
