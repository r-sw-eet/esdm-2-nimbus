import { assert, assertEquals } from '@std/assert';
import { familyApp } from './family.ts';
import { withActor } from './v04DecideKit.ts';

// A process manager of an app that knows callers gets the engine that sends its name and the trigger's caller, and
// its feed hands the stored event's caller on (R15-9); an app without 0004 keeps both files as they were.

// blueprint-test: R15-9.reaction-carries-caller
Deno.test('the feed of a process manager passes the caller to an engine that knows callers', async () => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        const aware = await familyApp('library', target, [withActor('library', 'cataloging')]);
        assert(aware.get('src/process/engine.ts')!.includes('called(onEvent(def, doc, event), def.name, event)'));
        assert(aware.get('src/process/loanWatch.feed.ts')!.includes('caller: (event as { caller?: unknown }).caller'));
        const plain = await familyApp('library', target);
        assertEquals(plain.get('src/process/engine.ts')!.includes('called('), false);
        assertEquals(plain.get('src/process/loanWatch.feed.ts')!.includes('caller'), false);
    }
});
