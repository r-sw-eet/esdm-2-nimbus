// Flags of the 0002 amendment at the door (R15-51): 501 FLAG_OFF while a `when` is false, values from the
// environment or polled from FLAGS_URL, and a failed poll keeps the last values.

import { assert, assertEquals } from '@std/assert';
import { askApp } from './family.ts';
import { live } from './live.ts';
import { call, postJson, replaceWith, serve } from './v04DoorsKit.ts';
import { eventually, optionsApp } from './v04W3DoorsKit.ts';

const FLAG_POLL_MS = 10_000;

/** A FLAGS_URL whose answer a test changes while the app runs; `down` answers 503. */
const flagServer = (initial: Record<string, boolean>) => {
    let values = initial;
    let down = false;
    const server = Deno.serve(
        { hostname: '127.0.0.1', port: 0, onListen: () => {} },
        () => down ? new Response('down', { status: 503 }) : Response.json(values),
    );
    return {
        url: `http://127.0.0.1:${server.addr.port}/flags`,
        set: (next: Record<string, boolean>) => void (values = next),
        setDown: (value: boolean) => void (down = value),
        close: () => server.shutdown(),
    };
};

// blueprint-test: R15-51.flag-poll
live('a flipped flag takes effect within one poll; a failed poll keeps the values and marks degraded', {
    targets: ['nimbus-postgres'],
    files: replaceWith(await optionsApp('v04-flags', 'nimbus-postgres', { flags: 'url' })),
}, async (app) => {
    const flags = flagServer({ newPricing: false });
    const api = await serve(app, { FLAGS_URL: flags.url });
    try {
        const door = api.url + '/billing/create-charge';
        const off = await postJson(door, { id: 'ch-1', amount: 5 });
        assertEquals([off.status, off.body.error, off.body.details], [501, 'NOT_IMPLEMENTED', {
            errorCode: 'FLAG_OFF',
            door: 'create-charge',
            needs: 'flags.newPricing = true',
        }]);
        flags.set({ newPricing: true });
        const flipped = Date.now();
        let status = 0;
        assert(
            await eventually(
                async () => (status = (await postJson(door, { id: 'ch-1', amount: 5 })).status) !== 501,
                FLAG_POLL_MS + 3_000,
            ),
            'the flag is on within one poll',
        );
        assertEquals(status, 200);
        assert(Date.now() - flipped <= FLAG_POLL_MS + 3_000);
        flags.setDown(true);
        assert(
            await eventually(
                async () => (await call(api.url + '/health')).body.status.flags === 'degraded',
                FLAG_POLL_MS + 3_000,
            ),
            'a failed read marks degraded',
        );
        const kept = await postJson(door, { id: 'ch-2', amount: 5 });
        assertEquals(kept.status, 200, 'the last values stay');
    } finally {
        await api.stop();
        await flags.close();
    }
});

live('R15-51.flag-poll: without a first read of FLAGS_URL the app is not ready and a gated door is 503', {
    targets: ['nimbus-postgres'],
    files: replaceWith(await optionsApp('v04-flags', 'nimbus-postgres', { flags: 'url' })),
}, async (app) => {
    const flags = flagServer({ newPricing: true });
    flags.setDown(true);
    const api = await serve(app, { FLAGS_URL: flags.url }, 'all', false);
    try {
        const ready = await call(api.url + '/health/ready');
        assertEquals([ready.status, ready.body.details.errorCode], [503, 'STARTING']);
        assertEquals(ready.body.message, 'the flags are not read yet');
        const door = await postJson(api.url + '/billing/create-charge', { id: 'ch-1', amount: 5 });
        assertEquals([door.status, door.body.message], [503, 'The flags are not read yet']);
    } finally {
        await api.stop();
        await flags.close();
    }
});

Deno.test('R15-51.flag-poll: the env source reads FLAGS_<NAME> once; a missing value is false', async () => {
    const files = await optionsApp('v04-flags', 'nimbus-postgres', { flags: 'env' });
    const body = `
import { FLAGS } from './src/flags.ts';
import { flagsReady, isOn, startFlags } from './src/shared/flags.ts';
await startFlags(FLAGS);
return [FLAGS.source, flagsReady(), isOn('newPricing'), isOn('undeclared')];`;
    assertEquals(await askApp(files, body, null, { FLAGS_NEW_PRICING: 'true' }), ['env', true, true, false]);
    assertEquals(await askApp(files, body, null, {}), ['env', true, false, false]);
    assert(files.get('compose.yaml')!.includes('FLAGS_NEW_PRICING: "${FLAGS_NEW_PRICING:-}"'));
});
