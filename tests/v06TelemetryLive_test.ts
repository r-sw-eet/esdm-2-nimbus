// Runtime telemetry (1006) in a running app with `telemetry: signals`: outbound spans, the gauges of the worker, one
// trace from the door to the last read model, JSON log lines and the export interval (R17-79 to R17-87).

import { assert, assertEquals } from '@std/assert';
import { parseSpans, sameTrace } from '../scripts/conformanceOtel.ts';
import { EXAMPLES, type TargetName } from './family.ts';
import { BOTH, freePort, live } from './live.ts';
import { appFiles, CLI_TARGET, DESK, useFiles } from './v06TelemetryKit.ts';

const SIGNALS = '{ telemetry: signals }';
const signalled = async (source: { yaml: string } | { folder: string }) =>
    Object.fromEntries(
        await Promise.all(BOTH.map(async (t) => [t, await appFiles(source, CLI_TARGET[t], SIGNALS)] as const)),
    ) as Record<TargetName, Map<string, string>>;

const EXTERNAL = await signalled({ folder: EXAMPLES + '0010-external-systems' });
const LIBRARY = await signalled({ folder: EXAMPLES + 'library' });
const DESK_APP = await signalled({ yaml: DESK });

const OUTBOUND = `import { send } from './src/external/runtime.ts';
const answers = [503, 200];
const server = await standIn((_, wire) => wire.send(answers.shift(), {}));
await send({ system: 'shop', capability: 'call', method: 'POST', path: '/orders/{id}', url: server.url + '/orders/k-1?token=t0ken',
    auth: null, times: 3, backoffMs: 0, logResponse: false }, {});
return { spans: spans('outbound shop.call'), counted: (await measured()).filter((m) => m.name === 'esdm_outbound_total') };`;

for (const target of BOTH) {
    // blueprint-test: R17-81.outbound-spans
    live('an outbound call with one retry gives two CLIENT spans with the host only, and counts both attempts', {
        example: '0010-external-systems',
        events: false,
        targets: [target],
        files: useFiles(EXTERNAL[target]),
    }, async (app) => {
        const got = await app.ask(OUTBOUND) as { spans: unknown[]; counted: unknown[] };
        const attempt = (n: number, status: number, outcome: string) => ({
            name: 'outbound shop.call',
            kind: 'CLIENT',
            error: false,
            attributes: {
                'http.request.method': 'POST',
                'server.address': '127.0.0.1',
                'esdm.attempt': n,
                'http.response.status_code': status,
                'esdm.outcome': outcome,
            },
        });
        assertEquals(got, {
            spans: [attempt(1, 503, 'failed'), attempt(2, 200, 'sent')],
            counted: [{
                name: 'esdm_outbound_total',
                unit: '',
                points: [
                    { labels: { capability: 'call', outcome: 'failed', system: 'shop' }, value: 1 },
                    { labels: { capability: 'call', outcome: 'sent', system: 'shop' }, value: 1 },
                ],
            }],
        });
        const text = JSON.stringify(got.spans);
        for (const secret of ['/orders', 'k-1', 'token', 't0ken']) assert(!text.includes(secret), secret);
    });

    // blueprint-test: R17-83.runtime-metrics
    live('a halted subscription gives esdm_halted 1 and every subscription its lag behind the store head', {
        example: 'library',
        targets: [target],
        files: useFiles(LIBRARY[target]),
    }, async (app) => {
        const got = await app.ask(`await boot();
await feed3();
const { SUBSCRIPTION_IDS } = await import('./src/names.ts');
const { head } = await import('./src/eventstore/store.ts');
const id = SUBSCRIPTION_IDS[0];
await (await coll('subscriptions')).updateOne({ _id: id }, { $set: { position: 1, state: 'halted', event_id: '2',
    event_type: 'test.row.a', error: 'x', attempts: 3, since: new Date().toISOString() } }, { upsert: true });
const { startGauges } = await import('./src/telemetryGauges.ts');
const gauges = startGauges();
const all = await measured();
await gauges.stop();
const of = (name) => all.find((m) => m.name === name)?.points ?? [];
const newest = await head();
const lags = of('esdm_subscription_lag');
return {
    halted: of('esdm_halted'),
    lag: lags.find((p) => p.labels.subscription === id).value === newest - 1,
    others: lags.filter((p) => p.labels.subscription !== id).every((p) => p.value === newest),
    every: lags.length === SUBSCRIPTION_IDS.length && newest > 1,
};`);
        assertEquals(got, {
            halted: [{ labels: { kind: 'process' }, value: 0 }, { labels: { kind: 'subscription' }, value: 1 }],
            lag: true,
            others: true,
            every: true,
        });
    });

    // blueprint-test: R17-86.json-logs
    // blueprint-test: R17-87.export-interval
    live(
        'the door, the policy, its command and the read model are one trace; logs are JSON; metrics go out each second',
        {
            model: DESK,
            targets: [target],
            files: useFiles(DESK_APP[target]),
        },
        async (app) => {
            const traces: string[] = [];
            const metricPosts: number[] = [];
            const receiver = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
                const body = await request.text();
                const path = new URL(request.url).pathname;
                if (path === '/v1/traces') traces.push(body);
                if (path === '/v1/metrics') metricPosts.push(performance.now());
                return Response.json({});
            });
            const port = freePort();
            await app.ask('await boot();\nawait started();\nreturn 0;');
            const started = app.start('all', {
                HTTP_PORT: String(port),
                OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${receiver.addr.port}`,
                OTEL_METRIC_EXPORT_INTERVAL: '1000',
                OTEL_BSP_SCHEDULE_DELAY: '200',
                // The router's lines are debug lines, and they are the ones written inside a span.
                LOG_LEVEL: 'debug',
            });
            const url = `http://127.0.0.1:${port}`;
            try {
                for (let i = 0; i < 600; i++) {
                    const up = await fetch(url + '/health/ready').then(
                        async (r) => (await r.body?.cancel(), r.ok),
                        () => false,
                    );
                    if (up) break;
                    await new Promise((resolve) => setTimeout(resolve, 100));
                }
                const before = metricPosts.length;
                await new Promise((resolve) => setTimeout(resolve, 2000));
                assert(metricPosts.length > before, 'no metrics export within 2 s');

                const response = await fetch(url + '/support/open-ticket', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ id: 'k-1', title: 'Printer' }),
                });
                assertEquals(response.status, 200, (await response.text()) + started.output().slice(-3000));
                const chain = [
                    'HTTP POST /support/open-ticket',
                    'router.route',
                    'subscription.handle',
                    'reaction.send',
                    'router.route',
                    'subscription.handle',
                ];
                let joined = false;
                for (let i = 0; i < 300 && !joined; i++) {
                    joined = sameTrace(parseSpans(traces.join('\n')).items, chain);
                    if (!joined) await new Promise((resolve) => setTimeout(resolve, 100));
                }
                const names = parseSpans(traces.join('\n')).items.map((s) =>
                    `${s.name} ${s.traceId} ${s.spanId} ${s.parentSpanId}`
                );
                assert(joined, names.join('\n'));

                // The notices of the Deno runtime itself (a warning box, a deprecation) are no lines of the app.
                const runtime = (line: string) =>
                    /^[\u2500-\u257f]|^Deno\.serve: /.test(
                        line.split(String.fromCharCode(27)).join('').replace(/^(\[[0-9;]*m)+/, ''),
                    );
                const lines = started.output().split('\n').filter((line) => line.trim() !== '' && !runtime(line));
                const parsed = lines.map((line) => {
                    try {
                        return JSON.parse(line) as Record<string, unknown>;
                    } catch {
                        throw new Error('not a JSON line: ' + line);
                    }
                });
                for (const line of parsed) {
                    assert(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(String(line.time)), JSON.stringify(line));
                    assert(typeof line.level === 'string' && typeof line.message === 'string', JSON.stringify(line));
                }
                assert(
                    parsed.some((line) =>
                        /^[0-9a-f]{32}$/.test(String(line.trace_id)) && /^[0-9a-f]{16}$/.test(String(line.span_id))
                    ),
                );
            } finally {
                await started.stop();
                await receiver.shutdown();
            }
        },
    );
}
