// Live app events (0016) in a running app on real stores, both targets, with one HTTP worker beside the main isolate:
// the refusals before a stream, the parameters, the SSE shape, live order, tenant and rule, resume, token end,
// the limits and the end at shutdown.

import { assert, assertEquals } from '@std/assert';
import { feedSse, type SseState } from '../scripts/conformanceStream.ts';
import type { TargetName } from './family.ts';
import { type App, withApp } from './live.ts';
import { type Answer, bearer, nowS, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

const key = await signer('EdDSA');

const token = (sub: string, tenant: string, roles: string[], expS = 600) =>
    key.sign({ sub, tenant, roles, aud: 'board-test', iat: nowS(), exp: nowS() + expS });

const generatorTarget = (target: TargetName) => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres';

const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the check holds, at most `ms`. */
const until = async (check: () => boolean, ms = 15_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error('waited in vain');
        await quiet(100);
    }
};

// deno-lint-ignore no-explicit-any -- the stream state is read field by field
type Json = any;

/** The runner's SSE reader, closed by cancelling the body: an abort alone may leave an earlier connection open. */
class StreamClient {
    #open = new Map<string, SseState & { pending: Json; open: boolean; reader: ReadableStreamDefaultReader<string> }>();

    async open(name: string, url: string, headers: Record<string, string>): Promise<Json> {
        this.close(name);
        const res = await fetch(url, { headers });
        const answerHeaders = Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));
        if (res.status !== 200 || !(answerHeaders['content-type'] ?? '').startsWith('text/event-stream')) {
            const raw = await res.text();
            let body: Json = raw;
            try {
                body = JSON.parse(raw);
            } catch { /* not JSON */ }
            return { status: res.status, body, headers: answerHeaders };
        }
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
        const conn = { retry: null, lastId: null, items: [], comments: 0, pending: {}, open: true, reader };
        this.#open.set(name, conn);
        (async () => {
            let rest = '';
            try {
                for (let next = await reader.read(); !next.done; next = await reader.read()) {
                    rest = feedSse(conn, rest + next.value);
                }
            } catch { /* cancelled */ }
            conn.open = false;
        })();
        return { status: 200, body: null, headers: answerHeaders };
    }

    read(name: string): { body: Json } {
        const conn = this.#open.get(name)!;
        const { open, retry, items, comments } = conn;
        return { body: { open, retry, total: items.length, items: structuredClone(items), comments } };
    }

    close(name: string): void {
        const conn = this.#open.get(name);
        if (conn === undefined) return;
        conn.reader.cancel().catch(() => {});
        conn.open = false;
    }

    closeAll(): void {
        for (const name of this.#open.keys()) this.close(name);
    }
}

const streamLive = (name: string, test: (app: App) => Promise<void>, edit = (text: string) => text): void => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as TargetName[]) {
        privateTest(`${target}: ${name}`, async () => {
            const dir = await privateApp('0016-live-app-events');
            let generated;
            try {
                const path = `${dir}/model/board.esdm.yaml`;
                await Deno.writeTextFile(path, edit(await Deno.readTextFile(path)));
                generated = await generateApp(dir, generatorTarget(target));
            } finally {
                await Deno.remove(dir, { recursive: true });
            }
            assertEquals(generated.code, 0, generated.log.join('\n'));
            await withApp(target, {
                files: replaceWith(generated.files),
                // The live kit fills every compose variable; the rate settings file stays unset.
                env: { AUTH_PUBLIC_KEY: key.publicPem, DEV_CONSOLE: 'true', HTTP_WORKERS: '1', RATE_LIMITS_FILE: '' },
            }, test);
        });
    }
};

// blueprint-test: R17-68.refusals-before-stream
// blueprint-test: R17-69.parameters
// blueprint-test: R17-70.sse-shape
// blueprint-test: R17-71.live-order
// blueprint-test: R17-72.resume
// blueprint-test: R17-73.tenant-and-rule
// blueprint-test: R17-74.token-end
// blueprint-test: R17-76.limits
streamLive(
    'the stream door: refusals, parameters, order, tenant and rule, resume, token end and limits',
    async (app) => {
        const api = await serve(app);
        const streams = new StreamClient();
        try {
            const url = api.url;
            const ann = await token('p-ann', 't-red', ['member']);
            const bob = await token('p-bob', 't-red', ['member']);
            const cat = await token('p-cat', 't-blue', ['member']);
            const guest = await token('p-gus', 't-red', ['viewer']);
            const open = (name: string, query: string, as: string | null, headers: Record<string, string> = {}) =>
                streams.open(name, `${url}/events/stream${query}`, { ...(as === null ? {} : bearer(as)), ...headers });
            const read = (name: string): Json => streams.read(name).body;
            const post = async (path: string, body: unknown, as: string) => {
                const answer: Answer = await postJson(`${url}/planning/${path}`, body, bearer(as));
                assertEquals(answer.status, 200, answer.text);
            };
            const code = (answer: Json) => [answer.status, answer.body?.details?.errorCode];

            // R17-68: refusals are JSON, never a stream.
            const none = await open('s0', '', null);
            assertEquals(code(none), [401, 'TOKEN_MISSING']);
            assert(!String(none.headers?.['content-type']).startsWith('text/event-stream'));
            assertEquals(code(await open('s0', '', guest)), [403, 'FORBIDDEN']);

            // R17-69: an unknown parameter, an unknown or empty type, a differing `after`.
            for (
                const [query, parameter, headers] of [
                    ['?column=todo', 'column', {}],
                    ['?types=board.task.deleted', 'types', {}],
                    ['?types=', 'types', {}],
                    ['?subject=', 'subject', {}],
                    ['?after=1', 'after', { 'Last-Event-ID': '2' }],
                ] as [string, string, Record<string, string>][]
            ) {
                const answer = await open('s0', query, ann, headers);
                assertEquals(code(answer), [400, 'INVALID_PARAMETER'], query);
                assertEquals(answer.body.details.parameter, parameter, query);
            }

            // R17-70: the headers and the first line.
            const first = await open('s-ann', '', ann);
            assertEquals(first.status, 200);
            assertEquals(first.headers?.['content-type'], 'text/event-stream; charset=utf-8');
            assertEquals(first.headers?.['cache-control'], 'no-store');
            assertEquals(first.headers?.['x-accel-buffering'], 'no');
            assertEquals((await open('s-bob', '', bob)).status, 200);
            assertEquals((await open('s-cat', '', cat)).status, 200);
            await until(() => read('s-ann').retry === 3000);

            // R17-71, R17-73: store order, each once; tenant scope; the rule hides a private task from others.
            await post('create-task', { id: 't-1', team: 't-red', owner: 'p-ann', title: 'Plan', private: false }, ann);
            await post(
                'create-task',
                { id: 't-2', team: 't-red', owner: 'p-ann', title: 'Secret', private: true },
                ann,
            );
            await post('move-task', { id: 't-1', column: 'doing' }, bob);
            await post(
                'create-task',
                { id: 't-3', team: 't-blue', owner: 'p-cat', title: 'Blue', private: false },
                cat,
            );
            await until(() => read('s-cat').total === 1 && read('s-ann').total === 3 && read('s-bob').total === 2);
            await quiet(500);
            const annItems = read('s-ann').items;
            assertEquals(annItems.map((item: Json) => [item.data.type, item.data.subject]), [
                ['board.task.created', 't-1'],
                ['board.task.created', 't-2'],
                ['board.task.moved', 't-1'],
            ]);
            assertEquals(annItems[0].data.specversion, '1.0');
            assertEquals(annItems[0].data.source, 'https://esdm-extensions.io/board');
            assertEquals(annItems[0].id, annItems[0].data.id);
            assert(Number(annItems[1].id) > Number(annItems[0].id) && Number(annItems[2].id) > Number(annItems[1].id));
            const bobItems = read('s-bob').items;
            assertEquals(bobItems.map((item: Json) => item.data.subject), ['t-1', 't-1']);
            assertEquals(read('s-cat').items.map((item: Json) => item.data.subject), ['t-3']);
            assertEquals(read('s-ann').total, 3, 'the blue task stays out of the red stream');

            // R17-72: a reconnect gets exactly the missed events, then live ones.
            const seen = bobItems[1].id as string;
            streams.close('s-bob');
            await post('move-task', { id: 't-1', column: 'done' }, ann);
            await post('create-task', { id: 't-4', team: 't-red', owner: 'p-ann', title: 'Next', private: false }, ann);
            assertEquals((await open('s-bob2', '', bob, { 'Last-Event-ID': seen })).status, 200);
            await until(() => read('s-bob2').total === 2);
            await post('move-task', { id: 't-4', column: 'doing' }, ann);
            await until(() => read('s-bob2').total === 3);
            await quiet(500);
            assertEquals(read('s-bob2').items.map((item: Json) => [item.data.subject, item.data.type]), [
                ['t-1', 'board.task.moved'],
                ['t-4', 'board.task.created'],
                ['t-4', 'board.task.moved'],
            ]);
            // `after` works as the header does; a resume id above the head, or no number, is resume-lost.
            assertEquals((await open('s-after', `?after=${seen}&types=board.task.created`, bob)).status, 200);
            await until(() => read('s-after').total === 1);
            assertEquals(read('s-after').items[0].data.subject, 't-4');
            streams.close('s-after');
            for (const lost of ['999999999', 'x-1']) {
                assertEquals((await open('s-lost', '', bob, { 'Last-Event-ID': lost })).status, 200);
                await until(() => read('s-lost').total === 1);
                assertEquals(read('s-lost').items[0], { id: null, event: 'resume-lost', data: { after: lost } });
                streams.close('s-lost');
            }

            // R17-69: the record and type filters.
            assertEquals((await open('s-t4', '?subject=t-4&types=board.task.moved', bob)).status, 200);
            await post('move-task', { id: 't-1', column: 'todo' }, ann);
            await post('move-task', { id: 't-4', column: 'done' }, ann);
            await until(() => read('s-t4').total === 1);
            assertEquals(read('s-t4').items[0].data.data, { id: 't-4', column: 'done' });

            // R17-76: five open streams per caller; a closed one frees its place.
            streams.close('s-bob2');
            streams.close('s-t4');
            for (const name of ['b1', 'b2', 'b3', 'b4', 'b5']) assertEquals((await open(name, '', bob)).status, 200);
            const sixth = await open('b6', '', bob);
            assertEquals(code(sixth), [429, 'TOO_MANY_STREAMS']);
            assertEquals(sixth.body.details.limit, 5);
            assert(sixth.headers?.['retry-after'] !== undefined);
            streams.close('b5');
            let again: Json = null;
            for (let i = 0; i < 20 && again?.status !== 200; i++) {
                if (i > 0) await quiet(100);
                again = await open('b6', '', bob);
            }
            assertEquals(again.status, 200);

            // R17-74: at `exp` on the app clock the stream says why and closes.
            const short = await token('p-ann', 't-red', ['member'], 120);
            assertEquals((await open('s-short', '', short)).status, 200);
            assertEquals((await postJson(`${url}/_dev/advance-clock`, { seconds: 180 })).status, 200);
            await until(() => !read('s-short').open);
            assertEquals(read('s-short').items, [{ id: null, event: 'end', data: { reason: 'token' } }]);

            // R17-70: the keep-alive comment after a quiet while.
            await until(() => read('s-ann').comments > 0, 20_000);
            assert(read('s-ann').open);
        } finally {
            streams.closeAll();
            await api.stop();
        }
    },
);

// blueprint-test: R17-68.refusals-before-stream
streamLive('an empty rate bucket answers JSON before the stream', async (app) => {
    const api = await serve(app);
    const streams = new StreamClient();
    try {
        const answers: Json[] = [];
        for (let i = 1; i <= 4; i++) {
            const as = await token(`p-${i}`, 't-red', ['member']);
            answers.push(await streams.open(`s${i}`, `${api.url}/events/stream`, bearer(as)));
        }
        assertEquals(answers.map((answer) => answer.status), [200, 200, 429, 429]);
        assertEquals(answers[2].body.details.errorCode, 'RATE_LIMITED');
        assert(!String(answers[2].headers?.['content-type']).startsWith('text/event-stream'));
    } finally {
        streams.closeAll();
        await api.stop();
    }
}, (text) =>
    text.replace(
        '    esdm-extensions.io/stream-actors: member\n',
        '    esdm-extensions.io/stream-actors: member\n    esdm-extensions.io/rate-limit: 2/1m\n' +
            '    esdm-extensions.io/rate-burst: "2"\n    esdm-extensions.io/rate-key: tenant\n',
    ));

// R17-75: the end at shutdown.
streamLive('at SIGTERM every stream ends with reason shutdown', async (app) => {
    const api = await serve(app);
    const streams = new StreamClient();
    try {
        const ann = await token('p-ann', 't-red', ['member']);
        assertEquals((await streams.open('a', `${api.url}/events/stream`, bearer(ann))).status, 200);
        assertEquals((await streams.open('b', `${api.url}/events/stream`, bearer(ann))).status, 200);
        await until(() => streams.read('b').body.retry === 3000);
        api.term();
        assertEquals(await api.exit, 0);
        for (const name of ['a', 'b']) {
            const body = streams.read(name).body;
            assertEquals(body.open, false);
            assertEquals(body.items, [{ id: null, event: 'end', data: { reason: 'shutdown' } }]);
        }
    } finally {
        streams.closeAll();
        await api.stop();
    }
});
