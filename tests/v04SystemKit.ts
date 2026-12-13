// Helpers of the system lane tests: an app with the contexts of the generator's own (0004 access, 0003 custom-fields),
// generated from a repo example with its `auth.yaml`.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { type Edit, exampleDir, type TargetName } from './family.ts';
import { STORE_CALLS } from './live.ts';

/** The files of a repo example with its `auth.yaml` and the contexts of the generator's own, as `live` takes them. */
export const systemApp = async (
    example: string,
    target: TargetName,
    edits: Edit[] = [],
): Promise<(files: Map<string, string>) => void> => {
    const dir = await exampleDir(example, edits);
    try {
        const model = createModel(await loadDirectory(`${dir}/model`));
        model.wiring = await loadWiring(`${dir}/model`, null);
        model.auth = await loadAuth(`${dir}/model`, null);
        const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
        const files = adapter.generate(model, { appName: example }).files();
        return (into) => {
            into.clear();
            for (const [path, text] of files) into.set(path, text);
            STORE_CALLS(into);
        };
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** The field types example with a token config, an admin actor and role admins, so a tenant can define fields. */
export const FIELD_EDITS: Edit[] = [
    {
        file: 'model/sites.esdm.yaml',
        from: '    esdm-extensions.io/lang: feel\n---\napiVersion: schema.esdm.io/core/v1\nkind: bounded-context',
        to: [
            '    esdm-extensions.io/lang: feel',
            '    esdm-extensions.io/role-admins: site-admin',
            '---',
            'apiVersion: schema.esdm.io/core/v1',
            'kind: bounded-context',
        ].join('\n'),
    },
    {
        file: 'model/zz-actor.esdm.yaml',
        from: null,
        to: [
            'apiVersion: schema.esdm.io/core/v1',
            'kind: actor',
            'name: site-admin',
            'scope: { domain: sites, boundedContext: registry }',
            'type: human',
            '',
        ].join('\n'),
    },
    {
        file: 'auth.yaml',
        from: null,
        to: 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  audience: sites-test\n  claims: { subject: sub, tenant: tenant, actors: roles }\n',
    },
];
