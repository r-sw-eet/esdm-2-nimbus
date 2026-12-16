// Helpers of the wave 3 model and reads tests: a guard over `caller` for the actors example, and a PostgreSQL
// database of its own for the personal values of an EventSourcingDB app.

import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { gateFindings } from '../src/model/gates.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Findings } from '../src/model/types.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { type Edit, exampleDir } from './family.ts';

/** What the lint gate of `generate` finds in a repo example, read with its wiring and `auth.yaml` as the CLI does. */
export const v04Findings = async (example: string, edits: Edit[] = []): Promise<Findings> => {
    const dir = await exampleDir(example, edits);
    try {
        const model = createModel(await loadDirectory(`${dir}/model`));
        model.wiring = await loadWiring(`${dir}/model`, null);
        model.auth = await loadAuth(`${dir}/model`, null);
        return gateFindings(model);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** A state machine whose guard reads the caller: a company changes only for its own tenant or for staff. */
export const GUARDED: Edit[] = [{
    file: 'model/company.statemachine.yaml',
    from: null,
    to: [
        'apiVersion: schema.esdm.io/state-machine/v1',
        'kind: state-machine',
        'name: company-lifecycle',
        'scope: { domain: directory, boundedContext: companies, aggregate: company }',
        'initial: listed',
        'states:',
        '  - { name: listed }',
        '  - { name: delisted, final: true }',
        'transitions:',
        '  - { on: listed, to: listed }',
        '  - { on: delisted, to: delisted }',
        'neutral: [profile-changed]',
        'admits:',
        '  - { command: change-company-profile, from: [listed], when: \'id = caller.tenant or caller.tenant = "staff"\' }',
        '  - { command: delist-company, from: [listed] }',
        '',
    ].join('\n'),
}, {
    // The machine keeps its own status, so the state cannot have a field of this name.
    file: 'model/directory.esdm.yaml',
    from: '    status: { type: string, default: listed }\n  required: [id, name, status]',
    to: '  required: [id, name]',
}];

/** An invariant over the caller: no company of the tenant "blocked". */
export const INVARIANT: Edit = {
    file: 'model/directory.esdm.yaml',
    from: '  required: [id, name]\n---\napiVersion: schema.esdm.io/core/v1\nkind: event\nname: listed',
    to: '  required: [id, name]\n' +
        'invariants:\n  - name: no-blocked-tenant\n    rule: \'feel: caller.tenant != "blocked"\'\n' +
        '---\napiVersion: schema.esdm.io/core/v1\nkind: event\nname: listed',
};

/** Drops a database `freshDatabase` made. */
export const dropDatabase = async (url: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(Deno.env.get('ESDM_IT_POSTGRES_URL')!, { max: 1, onnotice: () => {} });
    try {
        await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    } finally {
        await sql.end();
    }
};
