// Custom code stubs (1005): the lints, the pair of files, the signature id, the ledger and the drift refusal, what a
// removed stub leaves, the plain inputs and the client contract (R17-158 to R17-171).

import { assert, assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { runGenerate } from '../src/cli/generate.ts';
import { runCustom } from '../src/cli/custom.ts';
import { canonicalJson, signatureId, signatureOf, stubsOf } from '../src/adapter/nimbus/v06/customStubs.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { findingsOf, generateApp } from './v06Kit.ts';

const FIXTURE = new URL('./v06/stubs/', import.meta.url).pathname;
const LINT = new URL('./v06/lint/', import.meta.url).pathname;
const TARGET = 'nimbus-postgres';
const VECTOR: { cases: { name: string; seat: Record<string, unknown>; canonical: string; id: string }[] } = JSON
    .parse(await Deno.readTextFile(new URL('./v06/stub-signature.json', import.meta.url)));

/** Runs a CLI entry and answers its exit code and every line it printed. */
const captured = async (run: () => Promise<number>): Promise<{ code: number; log: string[] }> => {
    const log: string[] = [];
    const [out, err] = [console.log, console.error];
    console.log = (...args: unknown[]) => void log.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => void log.push(args.map(String).join(' '));
    try {
        return { code: await run(), log };
    } finally {
        [console.log, console.error] = [out, err];
    }
};

/** An app folder with the fixture model, edited by `edit`; the output folder is `<app>/out/nimbus-postgres`. */
const appWith = async (edit: (text: string) => string = (t) => t): Promise<string> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-stubs-' });
    await Deno.mkdir(`${dir}/model`);
    const text = await Deno.readTextFile(`${FIXTURE}model/library.esdm.yaml`);
    await Deno.writeTextFile(`${dir}/model/library.esdm.yaml`, edit(text));
    return dir;
};

const generate = (app: string, model = 'model') =>
    captured(() => runGenerate([app, '-o', `${app}/out`, '--target', TARGET, '--skip-lint', '--model', model]));

const custom = (app: string, ...args: string[]) =>
    captured(() => runCustom([...args.slice(0, 1), app, ...args.slice(1), '-o', `${app}/out`, '--target', TARGET]));

const outOf = (app: string): string => `${app}/out/nimbus-postgres`;

const read = (app: string, path: string): Promise<string> => Deno.readTextFile(`${outOf(app)}/${path}`);

const exists = (path: string): boolean => {
    try {
        Deno.statSync(path);
        return true;
    } catch {
        return false;
    }
};

/** Every file below a folder with its bytes and its modification time. */
const snapshot = async (dir: string, prefix = ''): Promise<Map<string, string>> => {
    const files = new Map<string, string>();
    for await (const entry of Deno.readDir(`${dir}/${prefix}`)) {
        const path = prefix + entry.name;
        if (entry.isDirectory) { for (const [p, v] of await snapshot(dir, path + '/')) files.set(p, v); }
        else {
            const info = await Deno.stat(`${dir}/${path}`);
            files.set(path, `${info.mtime?.getTime()}:${await Deno.readTextFile(`${dir}/${path}`)}`);
        }
    }
    return files;
};

/** What fills the fee without its stub (0005). */
const MAPPING = "    esdm-extensions.io/mapping: '{ id: id, cents: days }'\n";

const ledger = async (app: string) => JSON.parse(await read(app, '.custom-stubs.json'));

/** A hand-written body of the loan check for the signature `id`. */
const ownBody = (id: string | null): string =>
    (id === null ? '' : `// esdm-stub: loan-check ${id}\n`) +
    "import type { LoanCheck } from '../src/custom/loanCheck.interface.ts';\n\n" +
    "export const loanCheck: LoanCheck = async ({ data }) => (data.days > 30 ? { code: 'TOO_LONG', message: 'no' } : 'ok');\n";

const withApp = async (app: string, test: () => Promise<void>): Promise<void> => {
    try {
        await test();
    } finally {
        await Deno.remove(app, { recursive: true });
    }
};

// blueprint-test: R17-158.annotations
Deno.test('custom on a query is 1005-E1, a doubled name E2, custom-errors on a policy E4, custom with mapping E5', async () => {
    const want: Record<string, string> = {
        '1005-E1': 'error 1005-E1: query "list-fees": custom sits on a query',
        '1005-E2':
            'error 1005-E2: command "extend-loan": the custom stub "loan-check" is declared by command "lend-book"',
        '1005-E4': 'error 1005-E4: policy "fee-on-lent": custom-errors needs custom on a command',
        '1005-E5': 'error 1005-E5: policy "fee-on-lent": custom and mapping both fill the command',
    };
    for (const [code, line] of Object.entries(want)) {
        const out = await generateApp(LINT + code, 'nimbus-eventsourcingdb');
        assertEquals(out.code, 1, code);
        assert(findingsOf(out.log).some((found) => found.startsWith(line)), `${code}\n${out.log.join('\n')}`);
    }
    // The stubs of the fixture are no 0002-W3 and their policy is no 0005-E2.
    const clean = await generateApp(FIXTURE, 'nimbus-eventsourcingdb');
    assertEquals(clean.code, 0, clean.log.join('\n'));
    assertEquals(findingsOf(clean.log).filter((line) => !line.includes('1005-W1')), []);
});

Deno.test('a stub name or a refusal code of the wrong form, or a code of the family tables, is refused', async () => {
    const cases: [(t: string) => string, string][] = [
        [(t) => t.replace('custom: loan-check', 'custom: Loan_Check'), '1005-E1: command "lend-book": the stub name'],
        [(t) => t.replace('TOO_LONG, BOOK_RESERVED', 'too-long'), '1005-E4: command "lend-book": "too-long" is not'],
        [
            (t) => t.replace('TOO_LONG, BOOK_RESERVED', 'NOT_FOUND'),
            '1005-E4: command "lend-book": "NOT_FOUND" is a code',
        ],
    ];
    for (const [edit, line] of cases) {
        const app = await appWith(edit);
        await withApp(app, async () => {
            const out = await generate(app);
            assertEquals(out.code, 1);
            assert(findingsOf(out.log).some((found) => found.startsWith(`error ${line}`)), out.log.join('\n'));
        });
    }
});

// blueprint-test: R17-159.pair-paths
Deno.test('the interface is in .generated-files, the body and the ledger are not; the image copies custom/', async () => {
    const app = await appWith();
    await withApp(app, async () => {
        assertEquals((await generate(app)).code, 0);
        const listed = (await read(app, '.generated-files')).split('\n');
        assert(listed.includes('src/custom/loanCheck.interface.ts'));
        assert(listed.includes('src/custom/loanFee.interface.ts'));
        assertEquals(listed.filter((p) => p.startsWith('custom/') || p === '.custom-stubs.json'), []);
        for (const body of ['custom/loanCheck.ts', 'custom/loanFee.ts', 'custom/extendCheck.ts']) {
            assert(exists(`${outOf(app)}/${body}`), body);
        }
        const book = await ledger(app);
        assertEquals(Object.keys(book.stubs), ['extend-check', 'loan-check', 'loan-fee']);
        assertEquals(book.stubs['loan-check'].body, 'custom/loanCheck.ts');
        assertEquals(book.stubs['loan-fee'].seat, 'policy');
        const docker = await read(app, 'Dockerfile');
        assertEquals(docker.match(/^COPY custom custom$/gm)?.length, 2, docker);
        // R17-161: the fresh body names its signature on its first line and calls notImplemented.
        const body = await read(app, 'custom/loanCheck.ts');
        assertEquals(body.split('\n')[0], `// esdm-stub: loan-check ${book.stubs['loan-check'].signature}`);
        assertStringIncludes(body, "notImplemented('loan-check')");
    });
});

// blueprint-test: R17-160.signature-id
Deno.test('the signature id is the SHA-256 of the canonical seat, as the vector computes it', async () => {
    const model = createModel(await loadDirectory(`${FIXTURE}model`));
    const stubs = stubsOf(model);
    for (const [name, c] of [['loan-check', VECTOR.cases[0]], ['loan-fee', VECTOR.cases[1]]] as const) {
        const stub = stubs.find((s) => s.name === name)!;
        assertEquals(signatureOf(stub), c.seat, c.name);
        assertEquals(canonicalJson(signatureOf(stub)), c.canonical, c.name);
        assertEquals(signatureId(stub), c.id, c.name);
    }
});

// blueprint-test: R17-162.no-ledger-owns
Deno.test('with the ledger deleted every existing body is kept, and none of them is fresh any more', async () => {
    const app = await appWith();
    await withApp(app, async () => {
        assertEquals((await generate(app)).code, 0);
        await Deno.remove(`${outOf(app)}/.custom-stubs.json`);
        const before = await snapshot(`${outOf(app)}/custom`);
        assertEquals((await generate(app)).code, 0);
        assertEquals(await snapshot(`${outOf(app)}/custom`), before);
        const status = await custom(app, 'status');
        assertEquals(status.code, 0);
        const states = JSON.parse(status.log.at(-1)!).stubs.map((s: { state: string }) => s.state);
        assertEquals(states, ['owned', 'owned', 'owned']);
    });
});

Deno.test('a fresh body is rewritten, a deleted one comes back, an edited one is kept byte for byte', async () => {
    const app = await appWith();
    await withApp(app, async () => {
        assertEquals((await generate(app)).code, 0);
        const id = (await ledger(app)).stubs['loan-check'].signature;
        await Deno.writeTextFile(`${outOf(app)}/custom/loanCheck.ts`, ownBody(id));
        await Deno.remove(`${outOf(app)}/custom/loanFee.ts`);
        const out = await generate(app);
        assertEquals(out.code, 0);
        assertEquals(await read(app, 'custom/loanCheck.ts'), ownBody(id));
        assert(exists(`${outOf(app)}/custom/loanFee.ts`));
        assertEquals(findingsOf(out.log).filter((l) => l.includes('1005-W1')).length, 2, out.log.join('\n'));
        const status = await custom(app, 'status', 'loan-check');
        assertEquals(JSON.parse(status.log.at(-1)!), {
            name: 'loan-check',
            seat: 'command',
            state: 'owned',
            signature: id,
            written: id,
            body: 'custom/loanCheck.ts',
        });
    });
});

// blueprint-test: R17-163.nothing-written
Deno.test('a drifted body refuses the generation with 1005-E3, and every file keeps its bytes and its time', async () => {
    const app = await appWith();
    await withApp(app, async () => {
        assertEquals((await generate(app)).code, 0);
        await Deno.writeTextFile(`${outOf(app)}/custom/loanCheck.ts`, ownBody(null));
        await Deno.mkdir(`${app}/model-v2`);
        const text = await Deno.readTextFile(`${app}/model/library.esdm.yaml`);
        await Deno.writeTextFile(
            `${app}/model-v2/library.esdm.yaml`,
            text.replace(
                '    days: { type: integer, minimum: 1 }\n  required: [id, book, days]',
                (m) => m.replace('  required', '    note: { type: string }\n  required'),
            ),
        );
        const before = await snapshot(outOf(app));
        await new Promise((resolve) => setTimeout(resolve, 20));
        const out = await generate(app, 'model-v2');
        assertEquals(out.code, 1);
        assertEquals(await snapshot(outOf(app)), before);
        const line = out.log.find((l) => l.startsWith('1005-E3: '));
        assert(line !== undefined, out.log.join('\n'));
        const model = createModel(await loadDirectory(`${app}/model-v2`));
        const now = signatureId(stubsOf(model).find((s) => s.name === 'loan-check')!);
        assertStringIncludes(line, "'loan-check'");
        assertStringIncludes(line, 'written for none');
        assertStringIncludes(line, now);
        assertStringIncludes(line, '`custom adopt loan-check`');
        assertStringIncludes(line, `esdm-stub: loan-check ${now}`);
        // Only the changed seat drifts: the policy's body is fresh and would be rewritten.
        assertEquals(out.log.filter((l) => l.startsWith('1005-E3: ')).length, 1);
        // R17-165: status names the drift; adopt writes the fresh body and the generation passes.
        const status = await custom(app, 'status', 'loan-check', '--model', `${app}/model-v2`);
        assertEquals(JSON.parse(status.log.at(-1)!).state, 'drifted');
        const adopt = await custom(app, 'adopt', 'loan-check', '--model', `${app}/model-v2`);
        assertEquals([adopt.code, adopt.log.at(-1)], [0, '{"adopted":"loan-check"}']);
        assertEquals((await generate(app, 'model-v2')).code, 0);
        assertEquals((await read(app, 'custom/loanCheck.ts')).split('\n')[0], `// esdm-stub: loan-check ${now}`);
        assertEquals((await custom(app, 'adopt', 'no-such-stub')).code, 1);
    });
});

// blueprint-test: R17-164.removed-stub
Deno.test('a removed stub: its fresh body goes, an owned one stays marked removed, warns 1005-W2, is not imported', async () => {
    const app = await appWith();
    await withApp(app, async () => {
        assertEquals((await generate(app)).code, 0);
        const id = (await ledger(app)).stubs['loan-check'].signature;
        await Deno.writeTextFile(`${outOf(app)}/custom/loanCheck.ts`, ownBody(id));
        const text = await Deno.readTextFile(`${app}/model/library.esdm.yaml`);
        await Deno.writeTextFile(
            `${app}/model/library.esdm.yaml`,
            text.replace('    esdm-extensions.io/custom: loan-check\n', '').replace(
                '    esdm-extensions.io/custom-errors: TOO_LONG, BOOK_RESERVED\n',
                '',
            ).replace('    esdm-extensions.io/custom: loan-fee\n', MAPPING),
        );
        const out = await generate(app);
        assertEquals(out.code, 0, out.log.join('\n'));
        assert(findingsOf(out.log).some((l) => l.startsWith("warning 1005-W2: custom stub 'loan-check'")));
        assertEquals(await read(app, 'custom/loanCheck.ts'), ownBody(id));
        assert(!exists(`${outOf(app)}/custom/loanFee.ts`), 'the fresh body of a removed stub stays');
        assert(!exists(`${outOf(app)}/src/custom/loanCheck.interface.ts`), 'the interface of a removed stub stays');
        const book = await ledger(app);
        assertEquals(book.stubs['loan-check'].removed, true);
        assertEquals(book.stubs['loan-fee'], undefined);
        const generated = (await read(app, '.generated-files')).split('\n').filter((p) => p.endsWith('.ts'));
        for (const path of generated) {
            assert(!(await read(app, path)).includes('custom/loanCheck'), `${path} imports the removed body`);
        }
        // No stub left in the model: the owned body keeps the ledger; without it the ledger goes.
        await Deno.writeTextFile(
            `${app}/model/library.esdm.yaml`,
            (await Deno.readTextFile(`${app}/model/library.esdm.yaml`)).replace(
                '    esdm-extensions.io/custom: extend-check\n',
                '',
            ),
        );
        assertEquals((await generate(app)).code, 0);
        assert(!exists(`${outOf(app)}/custom/extendCheck.ts`));
        assertEquals(Object.keys((await ledger(app)).stubs), ['loan-check']);
        await Deno.remove(`${outOf(app)}/custom/loanCheck.ts`);
        assertEquals((await generate(app)).code, 0);
        assert(!exists(`${outOf(app)}/.custom-stubs.json`), 'a ledger without stubs stays');
    });
});

// blueprint-test: R17-169.plain-inputs
Deno.test('the inputs of a stub are plain data types only: no import, no class, no function among them', async () => {
    const out = await generateApp(FIXTURE, TARGET);
    for (const path of ['src/custom/loanCheck.interface.ts', 'src/custom/loanFee.interface.ts']) {
        const text = out.files.get(path)!;
        assert(!/^import /m.test(text), path);
        const input = /export interface \w+Input \{([\s\S]*?)\n\}/.exec(text)![1];
        const types = [...input.matchAll(/readonly \w+\??: (.*);/g)].map((m) => m[1]).join(' ');
        assertMatch(types, /^[\w\s{}?:;|[\]]*$/, `${path}: ${types}`);
        assert(!/=>|Promise|Date|Map|Set|\bany\b/.test(types), `${path}: ${types}`);
    }
});

// blueprint-test: R17-170.byte-identity
Deno.test('a model without custom emits no src/custom/, no custom/, no ledger and no stub runtime', async () => {
    const app = await appWith((t) =>
        t.replace('    esdm-extensions.io/custom: loan-fee\n', MAPPING).replace(
            /^ {4}esdm-extensions\.io\/custom(-errors)?: .*\n/gm,
            '',
        )
    );
    await withApp(app, async () => {
        assertEquals((await generate(app)).code, 0);
        const files = [...(await snapshot(outOf(app))).keys()];
        assertEquals(files.filter((p) => /^(src\/)?custom\/|custom-stubs|customStub/.test(p)), []);
        assert(!(await read(app, 'Dockerfile')).includes('custom'));
    });
});

// blueprint-test: R17-171.openapi-stubs
Deno.test('a stub command lists 409 CUSTOM_REFUSAL with its codes and 501 STUB_EMPTY; the catalog names the seats', async () => {
    const out = await generateApp(FIXTURE, TARGET);
    const doc = JSON.parse(out.files.get('openapi.json')!);
    const answers = doc.paths['/desk/lend-book'].post.responses;
    assertStringIncludes(answers['409'].description, 'CUSTOM_REFUSAL, details.errorCode BOOK_RESERVED, TOO_LONG');
    assertStringIncludes(answers['501'].description, 'STUB_EMPTY');
    assertEquals(doc.paths['/desk/charge-fee'].post.responses['501'], undefined);
    const catalog = out.files.get('src/dev/catalog.ts')!;
    const json = JSON.parse(catalog.slice(catalog.indexOf('{'), -2));
    const commands = json.contexts.find((c: { name: string }) => c.name === 'desk').commands;
    assertEquals(commands.find((c: { name: string }) => c.name === 'lend-book').custom, {
        name: 'loan-check',
        seat: 'command',
    });
    assertEquals(json.policies, ['fee-on-lent']);
    assertEquals(json.policyStubs['fee-on-lent'], {
        name: 'loan-fee',
        seat: 'policy',
    });
});

Deno.test('a 0.6 policy routes its command inside a span of its reaction (R17-80); the 0.5 reaction module is as before', async () => {
    const out = await generateApp(FIXTURE, TARGET);
    const policy = out.files.get('src/policies/feeOnLent.policy.ts')!;
    assertStringIncludes(policy, "await routeCaused('policy_fee_on_lent_1', command);");
    assert(!policy.includes('getRouter'), policy);
    const reaction = out.files.get('src/shared/reaction.ts')!;
    assertStringIncludes(reaction, "import { span } from './telemetry.ts';");
    assertStringIncludes(reaction, "'reaction.send',");
    const plain = await generateApp(new URL('../examples/v04-flags', import.meta.url).pathname, TARGET);
    const before = plain.files.get('src/shared/reaction.ts')!;
    assert(!before.includes('span') && !before.includes('routeCaused'), before);
    assertStringIncludes(
        plain.files.get('src/policies/chargeWithNewPricing.policy.ts') ?? '',
        "getRouter('commandRouter').route",
    );
});
