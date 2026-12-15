// Runtime telemetry (1006) at the doors of 0015 and 0016 in a running app with `telemetry: signals`, both targets:
// the span and the count of each webhook attempt, the HTTP span of a stream that lasts as long as its connection,
// the stream gauge and counter, and each 403 counted by the code its answer carries (R17-81 to R17-84).

import { assert, assertEquals } from '@std/assert';
import { parseMetrics, parseSpans } from '../scripts/conformanceOtel.ts';
import type { TargetName } from './family.ts';
import { withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, nowS, postJson, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';
import { receiver } from './v06WebhooksKit.ts';

const key = await signer('EdDSA');
const token = (sub: string, tenant: string, roles: string[]) =>
    key.sign({ sub, tenant, roles, aud: 'board-test', iat: nowS(), exp: nowS() + 600 });

const generatorTarget = (target: TargetName) => target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres';

const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The board of 0016 with webhooks for its members too, generated with `telemetry: signals`. */
const boardApp = async (target: TargetName) => {
    const dir = await privateApp('0016-live-app-events');
    try {
        const path = `${dir}/model/board.esdm.yaml`;
        const text = await Deno.readTextFile(path);
        const stream = '    esdm-extensions.io/stream-actors: member\n';
        assert(text.includes(stream));
        await Deno.writeTextFile(
            path,
            text.replace(stream, stream + '    esdm-extensions.io/webhook-actors: member\n'),
        );
        await Deno.writeTextFile(`${dir}/esdmgen.yaml`, 'options: { telemetry: signals }\n');
        return await generateApp(dir, generatorTarget(target));
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const dropPg = async (url: string): Promise<void> => {
    const { default: postgres } = await import('postgres');
    const sql = postgres(Deno.env.get('ESDM_IT_POSTGRES_URL')!, { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

/** Waits until `check` holds, at most `ms`; the message names what was seen last. */
const until = async (check: () => boolean, what: () => string, ms = 40_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error('waited in vain: ' + what());
        await quiet(100);
    }
};

for (const target of ['nimbus-esdb', 'nimbus-postgres'] as TargetName[]) {
    // blueprint-test: R17-81.outbound-spans
    // blueprint-test: R17-82.stream-span
    // blueprint-test: R17-83.runtime-metrics
    // blueprint-test: R17-84.security-counters
    privateTest(
        `${target}: webhook attempts, the stream span and its metrics, and every 403 by its code are signalled`,
        async () => {
            const generated = await boardApp(target);
            assertEquals(generated.code, 0, generated.log.join('\n'));
            const pg = target === 'nimbus-esdb' ? await freshDatabase() : null;
            const traces: string[] = [];
            const metrics: string[] = [];
            const otlp = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
                const body = await request.text();
                const path = new URL(request.url).pathname;
                if (path === '/v1/traces') traces.push(body);
                if (path === '/v1/metrics') metrics.push(body);
                return Response.json({});
            });
            const rec = receiver();
            try {
                await withApp(target, {
                    files: replaceWith(generated.files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        HTTP_WORKERS: '0',
                        RATE_LIMITS_FILE: '',
                        SECRETS_KEY: '01'.repeat(32),
                        SECRETS_KEYS_OLD: '',
                        WEBHOOK_PRIVATE_HOSTS: '127.0.0.1',
                        ...(pg === null ? {} : { PG_URL: pg }),
                    },
                }, async (app) => {
                    const api = await serve(app, {
                        OTEL_SDK_DISABLED: 'false',
                        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(otlp.addr as Deno.NetAddr).port}`,
                        OTEL_METRIC_EXPORT_INTERVAL: '500',
                        OTEL_BSP_SCHEDULE_DELAY: '100',
                    });
                    try {
                        const url = api.url;
                        const ann = await token('p-ann', 't-red', ['member']);
                        const eve = await token('p-eve', 't-red', []);
                        const series = () => parseMetrics(metrics.join('\n')).series;
                        const spans = () => parseSpans(traces.join('\n')).items;
                        const told = () => JSON.stringify(series()) + '\n' + api.output().slice(-2000);

                        // R17-84: the gate's 403 and a door's own 403, each with the code its answer carries.
                        const forbidden: Answer = await postJson(
                            `${url}/planning/create-task`,
                            { id: 't-9', team: 't-red', owner: 'p-eve', title: 'No', private: false },
                            bearer(eve),
                        );
                        assertEquals([forbidden.status, forbidden.body.details.errorCode], [403, 'FORBIDDEN']);
                        const denied = await call(`${url}/webhooks/wh_none`, {
                            method: 'DELETE',
                            headers: bearer(ann),
                        });
                        assertEquals([denied.status, denied.body.details.errorCode], [403, 'ACCESS_DENIED']);

                        // R17-81: one subscription answers 503 once, one halts at its only attempt.
                        rec.answer('a', [503]);
                        rec.answer('h', [503]);
                        const types = ['board.task.created'];
                        for (const [name, extra] of [['a', {}], ['h', { attempts: 1 }]] as const) {
                            const made = await postJson(
                                `${url}/webhooks`,
                                { url: rec.url(name), types, ...extra },
                                bearer(ann),
                            );
                            assert(made.status === 200 || made.status === 201, made.text);
                        }

                        // R17-82: a stream open while an event goes out.
                        const response = await fetch(`${url}/events/stream?types=board.task.created`, {
                            headers: bearer(ann),
                        });
                        assertEquals(response.status, 200);
                        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
                        let read = '';
                        const reading = (async () => {
                            try {
                                for (let next = await reader.read(); !next.done; next = await reader.read()) {
                                    read += next.value;
                                }
                            } catch { /* cancelled */ }
                        })();
                        const created = await postJson(
                            `${url}/planning/create-task`,
                            { id: 't-1', team: 't-red', owner: 'p-ann', title: 'Plan', private: false },
                            bearer(ann),
                        );
                        assertEquals(created.status, 200, created.text);
                        await until(() => read.includes('"t-1"'), () => read);
                        await until(() => series()['esdm_streams_open'] === 1, told);
                        await quiet(1000);
                        const streamSpans = () => spans().filter((s) => s.name === 'HTTP GET /events/stream');
                        assertEquals(streamSpans(), [], 'the span of an open stream has not ended');
                        await reader.cancel();
                        await reading;

                        await until(() => streamSpans().length === 1, () => JSON.stringify(spans().map((s) => s.name)));
                        const { attributes } = streamSpans()[0];
                        assertEquals([attributes['esdm.stream.sent'], attributes['esdm.stream.end']], [1, 'client']);

                        await until(
                            () => rec.of('a').length === 2 && rec.of('h').length === 1,
                            () => rec.got.length + '',
                        );
                        const wanted = {
                            'esdm_access_refused_total{code="ACCESS_DENIED",door="webhooks"}': 1,
                            'esdm_access_refused_total{code="FORBIDDEN",door="create-task"}': 1,
                            'esdm_stream_events_total': 1,
                            'esdm_streams_open': 0,
                            'esdm_webhook_deliveries_total{outcome="delivered"}': 1,
                            'esdm_webhook_deliveries_total{outcome="failed"}': 1,
                            'esdm_webhook_deliveries_total{outcome="halted"}': 1,
                        };
                        const seen = () =>
                            Object.fromEntries(Object.keys(wanted).map((k) => [k, series()[k]])) as typeof wanted;
                        await until(() => JSON.stringify(seen()) === JSON.stringify(wanted), told);
                        assertEquals(seen(), wanted);

                        const delivered = () => spans().filter((s) => s.name === 'webhook.deliver');
                        await until(() => delivered().length === 3, () => JSON.stringify(delivered()));
                        const byAttempt = delivered().map((s) => ({ kind: s.kind, ...s.attributes }));
                        // An event's delivery id is its store event id, the same for every subscription.
                        const ids = new Set(byAttempt.map((s) => s['esdm.delivery.id']));
                        assertEquals(ids.size, 1, JSON.stringify(byAttempt));
                        const shape = byAttempt.map((s) => ({ ...s, 'esdm.delivery.id': typeof s['esdm.delivery.id'] }))
                            .sort((x, y) => JSON.stringify(x) < JSON.stringify(y) ? -1 : 1);
                        const attempt = (n: number, status: number, outcome: string) => ({
                            kind: 3,
                            'http.request.method': 'POST',
                            'server.address': '127.0.0.1',
                            'esdm.attempt': n,
                            'esdm.delivery.id': 'string',
                            'http.response.status_code': status,
                            'esdm.outcome': outcome,
                        });
                        const expected = [attempt(1, 503, 'failed'), attempt(1, 503, 'failed'), attempt(2, 200, 'sent')]
                            .sort((x, y) => JSON.stringify(x) < JSON.stringify(y) ? -1 : 1);
                        assertEquals(shape, expected);
                        const text = JSON.stringify(byAttempt);
                        for (const secret of ['/receivers', 'Signature', 'webhook-attempt']) {
                            assert(!text.toLowerCase().includes(secret.toLowerCase()), secret);
                        }
                    } finally {
                        await api.stop();
                    }
                });
            } finally {
                await rec.close();
                await otlp.shutdown();
                if (pg !== null) await dropPg(pg);
            }
        },
    );
}
