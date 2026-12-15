// Live app events (0016) at generation: the stream door only with `stream-actors`, 0016-E4, the client contract of
// the stream operation, the catalog entry and the module files.

import { assert, assertEquals } from '@std/assert';
import { findingsOf, generateApp, privateApp, privateTest } from './v06Kit.ts';

const EXAMPLE = '0016-live-app-events';
const MODEL = 'model/board.esdm.yaml';

/** The example on a target, its model text changed by `edit`. */
const streamApp = async (
    target: 'nimbus-eventsourcingdb' | 'nimbus-postgres',
    edit = (text: string) => text,
    skipLint = true,
) => {
    const dir = await privateApp(EXAMPLE);
    try {
        const path = `${dir}/${MODEL}`;
        await Deno.writeTextFile(path, edit(await Deno.readTextFile(path)));
        return await generateApp(dir, target, { skipLint });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const STREAM_ACTORS = '    esdm-extensions.io/stream-actors: member\n';

// blueprint-test: R17-67.stream-door
privateTest('the stream door exists only with stream-actors; a query events/stream is 0016-E4', async () => {
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres'] as const) {
        const app = await streamApp(target);
        assertEquals(app.code, 0, app.log.join('\n'));
        assert(app.files.has('src/streamModel.ts'), target);
        assert(app.files.get('src/http.ts')!.includes('streamRoutes(app, STREAM_ACTORS);'), target);
        assert(app.files.get('src/streamModel.ts')!.includes("STREAM_ACTORS: readonly string[] | null = ['member']"));
        assert(app.files.get('src/main.ts')!.includes('await endStreams();'), target);

        // Without stream-actors (the events go out through webhook doors only) there is no stream route.
        const webhooksOnly = await streamApp(
            target,
            (text) => text.replace(STREAM_ACTORS, '    esdm-extensions.io/webhook-actors: member\n'),
        );
        assertEquals(webhooksOnly.code, 0, webhooksOnly.log.join('\n'));
        assert(!webhooksOnly.files.has('src/streamModel.ts'), target);
        assert(!webhooksOnly.files.get('src/http.ts')!.includes('streamRoutes'), target);
        assert(!webhooksOnly.files.has('src/shared/streamDoor.ts'), target);
        assertEquals(JSON.parse(webhooksOnly.files.get('openapi.json')!).paths['/events/stream'], undefined);
    }

    // `anonymous` opens the door to everyone: no actor list at the gate.
    const open = await streamApp(
        'nimbus-eventsourcingdb',
        (text) => text.replace(STREAM_ACTORS, STREAM_ACTORS.replace('member', 'anonymous')),
    );
    assert(open.files.get('src/streamModel.ts')!.includes('STREAM_ACTORS: readonly string[] | null = null;'));

    // 0016-E4: a context `events` with a query `stream` takes the door's path; 0016-E2: an unknown actor.
    const clash = await streamApp(
        'nimbus-eventsourcingdb',
        (text) =>
            text.replaceAll('name: planning\n', 'name: events\n').replaceAll(
                'boundedContext: planning',
                'boundedContext: events',
            ).replace('name: team-tasks\n', 'name: stream\n'),
    );
    assertEquals(clash.code, 1);
    assert(findingsOf(clash.log).some((line) => line.startsWith('error 0016-E4: ')), clash.log.join('\n'));
    const ghost = await streamApp(
        'nimbus-eventsourcingdb',
        (text) => text.replace(STREAM_ACTORS, '    esdm-extensions.io/stream-actors: member, ghost\n'),
    );
    assertEquals(findingsOf(ghost.log).filter((line) => line.includes('0016-')), [
        'error 0016-E2: domain "board": stream-actors names "ghost", which is no actor',
    ]);
    const badRule = await streamApp(
        'nimbus-eventsourcingdb',
        (text) => text.replace(/stream-access: .*\n/, 'stream-access: event.data.title +\n'),
    );
    assert(
        findingsOf(badRule.log).some((line) => line.startsWith('error 0016-E2: ') && line.includes('stream-access')),
    );
});

// blueprint-test: R17-77.openapi-stream
privateTest('the client contract lists the stream operation; the catalog lists the door and its types', async () => {
    const app = await streamApp('nimbus-postgres');
    const doc = JSON.parse(app.files.get('openapi.json')!);
    const get = doc.paths['/events/stream'].get;
    assertEquals(Object.keys(get.responses['200'].content), ['text/event-stream']);
    assertEquals(
        get.parameters.map((p: { name: string; in: string }) => `${p.in}:${p.name}`),
        ['query:types', 'query:subject', 'query:after', 'header:Last-Event-ID'],
    );
    assertEquals(Object.keys(get.responses).sort(), ['200', '400', '401', '403', '429', '503']);
    assert(get.responses['429'].headers['Retry-After'] !== undefined);
    assertEquals(get.security, [{ bearerAuth: [] }]);
    assert(doc.components.schemas['WebhookEnvelope.board.task.created'] !== undefined);
    assert(app.files.get('src/openapi.ts')!.includes('/events/stream'));

    const catalog = app.files.get('src/dev/catalog.ts')!;
    assert(catalog.includes('"path": "/events/stream"'), catalog);
    assert(catalog.includes('"door": "events-stream"'));
    assert(catalog.includes('"type": "board.task.moved"'), 'an app without webhook doors lists the deliverable types');

    const modules = JSON.parse(app.files.get('modules.json')!).modules;
    assertEquals(modules.stream?.files, ['src/shared/streamDoor.ts', 'src/shared/streamHub.ts', 'src/streamModel.ts']);
    assert(app.files.get('src/limits.ts') === undefined || app.files.get('src/limits.ts')!.includes('events-stream'));
});
