import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory, type RawDocument } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';

// A lifecycle-less aggregate (company) next to one whose state machine guards every mutate (task).
const documents: RawDocument[] = [
    { kind: 'domain', name: 'directory' },
    { kind: 'bounded-context', name: 'listing' },
    {
        kind: 'aggregate',
        name: 'company',
        scope: { boundedContext: 'listing' },
        identifiedBy: { field: 'id' },
        state: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id'] },
    },
    {
        kind: 'command',
        name: 'list-company',
        scope: { boundedContext: 'listing', aggregate: 'company' },
        data: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        publishes: ['listed'],
    },
    {
        kind: 'command',
        name: 'rename-company',
        scope: { boundedContext: 'listing', aggregate: 'company' },
        data: {
            type: 'object',
            properties: { id: { type: 'string' }, name: { type: 'string' } },
            required: ['id', 'name'],
        },
        publishes: ['renamed'],
    },
    {
        kind: 'event',
        name: 'listed',
        scope: { boundedContext: 'listing', aggregate: 'company' },
        data: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id'] },
    },
    {
        kind: 'event',
        name: 'renamed',
        scope: { boundedContext: 'listing', aggregate: 'company' },
        data: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id'] },
    },
    {
        kind: 'aggregate',
        name: 'task',
        scope: { boundedContext: 'listing' },
        identifiedBy: { field: 'id' },
        state: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
        kind: 'command',
        name: 'add-task',
        scope: { boundedContext: 'listing', aggregate: 'task' },
        data: { type: 'object', properties: {} },
        publishes: ['task-added'],
    },
    {
        kind: 'command',
        name: 'delete-task',
        scope: { boundedContext: 'listing', aggregate: 'task' },
        data: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        publishes: ['task-deleted'],
    },
    {
        kind: 'event',
        name: 'task-added',
        scope: { boundedContext: 'listing', aggregate: 'task' },
        data: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
        kind: 'event',
        name: 'task-deleted',
        scope: { boundedContext: 'listing', aggregate: 'task' },
        data: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
        kind: 'state-machine',
        name: 'task-lifecycle',
        scope: { boundedContext: 'listing', aggregate: 'task' },
        initial: 'open',
        states: [{ name: 'open' }, { name: 'deleted', final: true }],
        transitions: [{ on: 'task-deleted', to: 'deleted' }],
        admits: [{ command: 'delete-task', from: ['open'] }],
    },
];

const adapters = [
    ['nimbus-eventsourcingdb', () => new NimbusEventSourcingDbAdapter()],
    ['nimbus-postgres', () => new NimbusPostgresAdapter()],
] as const;

for (const [target, adapter] of adapters) {
    const storeVar = 'storeEvent';
    const files = () => adapter().generate(createModel(documents), { appName: 'directory' }).files();

    // Catches the handler that replays and writes with only the isSubjectPopulated precondition:
    // ESDB then answers 500 INTERNAL_SERVER_ERROR and Postgres 409 SUBJECT_NOT_POPULATED, not the family 409.
    Deno.test(`${target}: a mutate without a state machine rejects an unknown id as ILLEGAL_TRANSITION before deciding`, () => {
        const shell = files().get('src/write/listing/company/shell/commands/renameCompany.command.ts')!;

        assertStringIncludes(shell, "import { Event, Exception } from '@nimbus-cqrs/core';");
        assertStringIncludes(shell, '        let version: Version = null;');
        assertStringIncludes(shell, '            version = versionOf(esdbEvent);'.replace('esdbEvent', storeVar));
        assertStringIncludes(shell, '\'rename-company is not allowed while "undefined"\',');
        assertStringIncludes(shell, "{ errorCode: 'ILLEGAL_TRANSITION', command: 'rename-company' },");
        const guard = shell.indexOf('if (version === null)');
        assert(guard > shell.indexOf('version = versionOf('), 'guard must follow the replay loop');
        assert(guard < shell.indexOf('decideRenameCompany(state, command)'), 'guard must run before the decider');
        assert(guard < shell.indexOf('preconditions: [onVersion('), 'guard must run before the store write');
    });

    // Catches a guard emitted twice: the state machine's from-check already answers "undefined" with the same body.
    Deno.test(`${target}: a state-machine guarded mutate and a create carry no shell absence guard`, () => {
        const all = files();
        const guarded = all.get('src/write/listing/task/shell/commands/deleteTask.command.ts')!;
        assertEquals(guarded.includes('if (version === null)'), false);
        assertEquals(guarded.includes('Exception'), false);
        const create = all.get('src/write/listing/company/shell/commands/listCompany.command.ts')!;
        assertEquals(create.includes('version'), false);
    });
}

// Catches the boundary-checked handler (0007) left on the store precondition alone when no state machine guards it.
Deno.test('a boundary-checked mutate without a state machine also rejects an unknown id before deciding', async () => {
    const model = createModel(await loadDirectory(new URL('../examples/users/model', import.meta.url).pathname));
    for (const context of model.boundedContexts) {
        for (const aggregate of context.aggregates) aggregate.stateMachine = null;
    }
    for (const [target, adapter] of adapters) {
        const shell = adapter().generate(model, { appName: 'users' }).files()
            .get('src/write/identity/user/shell/commands/removeUser.command.ts')!;
        assertStringIncludes(shell, 'mutateChecked', target);
        const guard = shell.indexOf('if (version === null)');
        assert(guard > shell.indexOf('version = versionOf('), `${target}: guard must follow the replay loop`);
        assert(
            guard < shell.indexOf('decideRemoveUser(state, command)'),
            `${target}: guard must run before the decider`,
        );
        assertStringIncludes(shell, '\'remove-user is not allowed while "undefined"\',');
    }
});
