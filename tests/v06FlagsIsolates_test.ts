// R15-51 in an api with HTTP workers: one isolate reads FLAGS_URL for the whole process, so after the first read of
// a changed flag no door still answers for the old value.

import { assert, assertEquals } from '@std/assert';
import { BOTH, live } from './live.ts';
import { postJson, replaceWith, serve } from './v04DoorsKit.ts';
import { eventually, optionsApp } from './v04W3DoorsKit.ts';

const FLAG_POLL_MS = 10_000;
const HTTP_WORKERS = 3;
/** Longer than the workers of one process take to start one after the other. */
const QUIET_MS = 3_000;
/** The least time between a read and the next request of somebody who watches the reads. */
const SEEN_MS = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const flagServer = (initial: Record<string, boolean>) => {
    let values = initial;
    let reads = 0;
    let lastRead = 0;
    let onRead = () => {};
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, () => {
        reads++;
        lastRead = Date.now();
        onRead();
        return Response.json(values);
    });
    return {
        url: `http://127.0.0.1:${server.addr.port}/flags`,
        set: (next: Record<string, boolean>) => {
            values = next;
            reads = 0;
            return new Promise<void>((resolve) => onRead = resolve);
        },
        reads: () => reads,
        quiet: () => Date.now() - lastRead > QUIET_MS,
        close: () => server.shutdown(),
    };
};

// blueprint-test: R15-51.flag-poll
for (const target of BOTH) {
    live('after the first read of a changed flag every HTTP worker answers for the new value', {
        targets: [target],
        files: replaceWith(await optionsApp('v04-flags', target, { flags: 'url' })),
    }, async (app) => {
        const flags = flagServer({ newPricing: true });
        const api = await serve(app, { FLAGS_URL: flags.url, HTTP_WORKERS: String(HTTP_WORKERS) });
        const answers = async (round: string) =>
            await Promise.all(
                Array.from({ length: 24 }, async (_, i) =>
                    (await postJson(api.url + '/billing/create-charge', { id: `${round}-${i}`, amount: 5 })).status),
            );
        const change = async (newPricing: boolean) => {
            assert(await eventually(() => Promise.resolve(flags.quiet()), FLAG_POLL_MS), 'the polls have a pause');
            await flags.set({ newPricing });
            await sleep(SEEN_MS);
        };
        try {
            assertEquals(new Set(await answers('start')), new Set([200]));
            await change(false);
            assertEquals(new Set(await answers('off')), new Set([501]));
            await change(true);
            assertEquals(new Set(await answers('on')), new Set([200]));
            assertEquals(flags.reads(), 1, 'one isolate reads for the process');
        } finally {
            await api.stop();
            await flags.close();
        }
    });
}
