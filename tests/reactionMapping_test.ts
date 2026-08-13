import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';

// Extension proposal 0005: a declared mapping must reproduce the documented default exactly, and
// must actually take effect when it differs — the first check alone would also pass if the
// annotation were silently ignored.

const MODEL_DIR = new URL('../examples/manufacturing/model', import.meta.url).pathname;
const DEFAULT_MAPPING = '{ requestId: id, customerName: customerName, product: product, quantity: quantity }';
/** Unique to the reaction document: only a policy carries deliveryGuarantee. */
const POLICY_ANCHOR = 'scope:\n  domain: manufacturing\ndeliveryGuarantee:';
const REACTION = 'src/policies/draftQuoteOnRequest.policy.ts';

/** The example model, optionally carrying the mapping annotation, generated to a file map. */
const generate = async (mapping: string | null): Promise<Map<string, string>> => {
    const work = await Deno.makeTempDir();
    try {
        for await (const entry of Deno.readDir(MODEL_DIR)) {
            let text = await Deno.readTextFile(`${MODEL_DIR}/${entry.name}`);
            if (entry.name === 'manufacturing.esdm.yaml') {
                // Independent of whether the fixture itself declares a mapping: drop any, add ours.
                text = text.replace(/\nmetadata:\n {2}annotations:\n {4}esdm-extensions\.io\/mapping: "[^"]*"/, '');
                if (mapping !== null) {
                    text = text.replace(
                        POLICY_ANCHOR,
                        `metadata:\n  annotations:\n    esdm-extensions.io/mapping: "${mapping}"\n` + POLICY_ANCHOR,
                    );
                }
            }
            await Deno.writeTextFile(`${work}/${entry.name}`, text);
        }
        const model = createModel(await loadDirectory(work));

        return new NimbusEventSourcingDbAdapter().generate(model, { appName: 'manufacturing' }).files();
    } finally {
        await Deno.remove(work, { recursive: true });
    }
};

Deno.test('a mapping that states the default changes nothing', async () => {
    const plain = await generate(null);
    const annotated = await generate(DEFAULT_MAPPING);

    assertEquals([...annotated.keys()].sort(), [...plain.keys()].sort());
    for (const [path, content] of plain) {
        assertEquals(annotated.get(path), content, `differs: ${path}`);
    }
});

Deno.test('a different mapping reaches the emitted reaction', async () => {
    const swapped = '{ requestId: id, customerName: product, product: customerName, quantity: quantity }';

    const reaction = (await generate(swapped)).get(REACTION);

    assert(reaction !== undefined, `${REACTION} was not emitted`);
    assertStringIncludes(reaction, 'customerName: event.data.product,');
    assertStringIncludes(reaction, 'product: event.data.customerName,');
});

Deno.test('the example model still carries the reaction this test rewrites', async () => {
    const model = createModel(await loadDirectory(MODEL_DIR));

    assertEquals(model.policies.map((p) => p.name), ['draft-quote-on-request']);
});
