// Runtime telemetry (1006, R17-78 to R17-89), on only with the generator option `telemetry: signals`: the spans and
// counters of the shared modules come alive (runtime/telemetrySignals.ts), the worker reads its gauges at each export,
// otel.ts takes the standard export variables, and the app gets `alerts/security.yaml` and a README section.

import type { Model } from '../../../model/types.ts';
import { hasSignIn, hasUploads } from '../doorEmitter.ts';
import type { Part05 } from '../parts.ts';
import { q } from '../quote.ts';
import { usesLimits } from '../v05/limits.ts';
import { usesStream } from '../../../lint/v06/stream.ts';
import { usesWebhooks } from './webhooks.ts';

export const TELEMETRY_PATH = 'src/shared/telemetry.ts';
export const GAUGES_PATH = 'src/telemetryGauges.ts';
export const ALERTS_PATH = 'alerts/security.yaml';
const OTEL_PATH = 'src/otel.ts';
const ENV_EXAMPLE_PATH = '.env.example';
const ENGINE_PATH = 'src/process/engine.ts';
const HTTP_PATH = 'src/http.ts';
const COMPOSE_PATHS = ['compose.yaml', 'compose.override.yaml', 'compose.prod.yaml'];

/** Section C of the draft: the thresholds of the alert file, written as numbers (R17-88, decision I22). */
export const ALERT_SIGN_IN_FAILED_PER_5M = 50;
export const ALERT_429_PER_5M = 200;
export const ALERT_CHALLENGE_FAILED_PER_5M = 100;

/** Whether the app was generated with `telemetry: signals` (R17-78); without it the app is the one of 0.5. */
export const usesTelemetry = (model: Model): boolean => model.options.telemetry === 'signals';

const doorOf = (d: ReturnType<Model['doors']>[number]) => d.kind === 'command' ? d.command.door : d.query.door;

/** Whether a door asks for the proof of work of the 1002 amendment (R16-15), in the model or the settings file. */
const hasChallenge = (model: Model): boolean => {
    const root = model.rateLimits.raw?.['rate-limits'] as Record<string, unknown> | undefined;
    const doors = (root?.challenge as Record<string, unknown> | undefined)?.doors;
    return (Array.isArray(doors) && doors.length > 0) || model.doors().some((d) => doorOf(d).challenge);
};

/** Whether 429 answers are counted: own sign-in (TOO_MANY_ATTEMPTS) or the rate limits of 0.5. */
const hasRateLimits = (model: Model): boolean => hasSignIn(model) || usesLimits(model);

/** One metric of 1006 as the README names it. */
export interface Metric {
    name: string;
    type: 'counter' | 'gauge';
    labels: string;
    counts: string;
}

const metric = (name: string, type: Metric['type'], labels: string, counts: string): Metric => ({
    name,
    type,
    labels,
    counts,
});

/** The metrics of R17-83 and R17-84 this app has: a metric whose part the app lacks is not created (R17-84). */
export const metricsOf = (model: Model): Metric[] => {
    const signIn = hasSignIn(model);
    const webhooks = usesWebhooks(model);
    const kinds = [
        'subscription',
        ...(model.processManagers.length > 0 ? ['process'] : []),
        ...(webhooks ? ['webhook'] : []),
    ];
    const gated = model.doors().some((d) => doorOf(d).actors !== null);
    return [
        metric('esdm_subscription_lag', 'gauge', '`subscription`', 'the store head minus the saved position'),
        metric('esdm_halted', 'gauge', kinds.map((k) => `\`kind="${k}"\``).join(', '), 'how many are halted now'),
        ...(model.wiring.outbound.size > 0
            ? [metric('esdm_outbound_total', 'counter', '`system`, `capability`, `outcome`', 'each outbound attempt')]
            : []),
        ...(webhooks
            ? [
                metric('esdm_webhook_deliveries_total', 'counter', '`outcome`', 'each delivery attempt'),
                metric('esdm_webhook_pending', 'gauge', 'none', 'the deliveries waiting'),
            ]
            : []),
        ...(usesStream(model)
            ? [
                metric('esdm_streams_open', 'gauge', 'none', 'the streams open now'),
                metric('esdm_stream_events_total', 'counter', 'none', 'each message a stream sent'),
            ]
            : []),
        ...(signIn
            ? [
                metric('esdm_sign_in_total', 'counter', '`outcome`', 'each answer of `auth/sign-in`'),
                metric('esdm_sign_in_wait_total', 'counter', '`key`', 'each sign-in wait that starts'),
                metric('esdm_refresh_reuse_total', 'counter', 'none', 'each reused refresh token'),
                metric('esdm_mail_suppressed_total', 'counter', '`purpose`', 'each mail the limit held back'),
                metric('esdm_hash_busy_total', 'counter', 'none', 'each 503 BUSY of the hashing cap'),
            ]
            : []),
        ...(gated
            ? [
                metric('esdm_token_refused_total', 'counter', '`reason`', 'each 401 of the token check'),
                metric('esdm_access_refused_total', 'counter', '`door`, `code`', 'each 403'),
            ]
            : []),
        ...(hasRateLimits(model) ? [metric('esdm_rate_limited_total', 'counter', '`door`, `code`', 'each 429')] : []),
        ...(hasChallenge(model)
            ? [metric('esdm_challenge_total', 'counter', '`door`, `outcome`', 'each challenge answer')]
            : []),
        ...(hasUploads(model)
            ? [metric('esdm_upload_infected_total', 'counter', '`field`', 'each infected upload')]
            : []),
    ];
};

/** One rule of the alert file. */
export interface Alert {
    name: string;
    expr: string;
    severity: 'warning' | 'critical';
    summary: string;
}

/** R17-88: the alerts of 1006 section 6 whose metric the app has, in the order of the section. */
export const alertsOf = (model: Model): Alert[] => {
    const signIn = hasSignIn(model);
    const all: [boolean, Alert][] = [
        [signIn, {
            name: 'SignInFailuresHigh',
            expr: `sum(increase(esdm_sign_in_total{outcome="failed"}[5m])) > ${ALERT_SIGN_IN_FAILED_PER_5M}`,
            severity: 'warning',
            summary: `More than ${ALERT_SIGN_IN_FAILED_PER_5M} failed sign-ins in 5 minutes`,
        }],
        [signIn, {
            name: 'SignInLockouts',
            expr: 'sum(increase(esdm_sign_in_wait_total{key="address"}[15m])) > 0',
            severity: 'warning',
            summary: 'An address had to wait before it could sign in again (guessing over many names)',
        }],
        [signIn, {
            name: 'RefreshTokenReuse',
            expr: 'sum(increase(esdm_refresh_reuse_total[15m])) > 0',
            severity: 'critical',
            summary: 'A refresh token was used twice: a stolen refresh token is likely',
        }],
        [hasRateLimits(model), {
            name: 'RateLimitedHigh',
            expr: `sum by (door) (increase(esdm_rate_limited_total[5m])) > ${ALERT_429_PER_5M}`,
            severity: 'warning',
            summary: `More than ${ALERT_429_PER_5M} answers 429 of one door in 5 minutes`,
        }],
        [hasChallenge(model), {
            name: 'ChallengeFailuresHigh',
            expr: `sum(increase(esdm_challenge_total{outcome="failed"}[5m])) > ${ALERT_CHALLENGE_FAILED_PER_5M}`,
            severity: 'warning',
            summary: `More than ${ALERT_CHALLENGE_FAILED_PER_5M} failed challenges in 5 minutes`,
        }],
        [signIn, {
            name: 'HashingBusy',
            expr: 'sum(increase(esdm_hash_busy_total[5m])) > 0',
            severity: 'warning',
            summary: 'The password hashing was busy (a register or sign-in flood)',
        }],
        [hasUploads(model), {
            name: 'UploadInfected',
            expr: 'sum(increase(esdm_upload_infected_total[5m])) > 0',
            severity: 'critical',
            summary: 'An upload was found infected',
        }],
    ];
    return all.filter(([has]) => has).map(([, alert]) => alert);
};

/** The generated `alerts/security.yaml` in the Prometheus rule format (R17-88). */
export const alertsYaml = (model: Model): string => {
    const alerts = alertsOf(model);
    return [
        '# The security alerts of 1006 section 6 for this app, in the Prometheus rule format (R17-88): a starting',
        '# point. The format has no variables, so the thresholds are numbers; edit this copy to tune them.',
        'groups:',
        `  - name: ${q(model.domain + '-security')}`,
        ...(alerts.length === 0 ? ['    rules: []'] : [
            '    rules:',
            ...alerts.flatMap((alert) => [
                `      - alert: ${alert.name}`,
                `        expr: ${q(alert.expr)}`,
                '        labels:',
                `          severity: ${alert.severity}`,
                '        annotations:',
                `          summary: ${q(alert.summary)}`,
            ]),
        ]),
        '',
    ].join('\n');
};

/** The generated `src/telemetryGauges.ts`: the gauges of R17-83 the worker reads from the stores at each export. */
export const gaugesTs = (model: Model): string => {
    const processes = model.processManagers.length > 0;
    const webhooks = usesWebhooks(model);
    const instruments = ['lag', 'halted', ...(webhooks ? ['pending'] : [])].join(', ');
    return [
        '// R17-83: the gauges of the worker, read from the stores at each export, so the halted gauge and /health',
        '// cannot disagree; generated.',
        '',
        "import { getLogger } from '@nimbus-cqrs/core';",
        "import { type BatchObservableResult, metrics } from '@opentelemetry/api';",
        "import { head } from './eventstore/store.ts';",
        ...(webhooks ? ["import { listWebhooks } from './eventstore/webhookQueue.ts';"] : []),
        "import { PROCESS_MANAGERS, SUBSCRIPTION_IDS } from './names.ts';",
        "import { subscriptionDocs } from './shared/cursor.ts';",
        "import { healthReport } from './shared/health.ts';",
        '',
        '/** Starts the gauges in the role that runs the feeds; `stop` takes them off the meter. */',
        'export const startGauges = (): { stop(): Promise<void> } => {',
        "    const meter = metrics.getMeter('esdm');",
        "    const lag = meter.createObservableGauge('esdm_subscription_lag', {",
        "        description: 'The store head position minus the saved position of the subscription',",
        '    });',
        "    const halted = meter.createObservableGauge('esdm_halted', { description: 'How many are halted now' });",
        ...(webhooks
            ? [
                "    const pending = meter.createObservableGauge('esdm_webhook_pending', {",
                "        description: 'The webhook deliveries waiting, all subscriptions',",
                '    });',
            ]
            : []),
        '    const observe = async (result: BatchObservableResult): Promise<void> => {',
        '        try {',
        '            const report = await healthReport(SUBSCRIPTION_IDS, PROCESS_MANAGERS);',
        "            result.observe(halted, report.haltedSubscriptions.length, { kind: 'subscription' });",
        ...(processes
            ? ["            result.observe(halted, report.haltedProcesses.length, { kind: 'process' });"]
            : []),
        '            const newest = (await head()) ?? 0;',
        '            const cursors = await subscriptionDocs();',
        '            const docs = await cursors.find({ _id: { $in: [...SUBSCRIPTION_IDS] } }).toArray();',
        '            const saved = new Map(docs.map((doc) => [String(doc._id), Number(doc.position ?? 0)]));',
        '            for (const id of SUBSCRIPTION_IDS) {',
        '                result.observe(lag, Math.max(0, newest - (saved.get(id) ?? 0)), { subscription: id });',
        '            }',
        ...(webhooks
            ? [
                "            const hooks = await listWebhooks('every');",
                "            const stopped = hooks.filter((hook) => hook.state === 'halted').length;",
                "            result.observe(halted, stopped, { kind: 'webhook' });",
                '            result.observe(pending, hooks.reduce((sum, hook) => sum + hook.pending, 0));',
            ]
            : []),
        '        } catch (error) {',
        '            // A store away at export time gives no value this round, never a broken export.',
        "            const message = 'a gauge could not read its store';",
        "            getLogger().debug({ category: 'Telemetry', message, error: error as Error });",
        '        }',
        '    };',
        `    meter.addBatchObservableCallback(observe, [${instruments}]);`,
        '    return {',
        '        stop: () => {',
        `            meter.removeBatchObservableCallback(observe, [${instruments}]);`,
        '            return Promise.resolve();',
        '        },',
        '    };',
        '};',
        '',
    ].join('\n');
};

/** Replaces `from` in `text` exactly once; a template that moved fails the generation, never a silent gap. */
const patch = (path: string, text: string, from: string, to: string): string => {
    if (text.split(from).length !== 2) throw new Error(`telemetry: ${path} holds not exactly one "${from.trim()}"`);
    return text.replace(from, () => to);
};

/** R17-87: otel.ts with the standard variables of the export interval and the span batch delay, logging JSON lines. */
export const signalsOtel = (text: string): string =>
    [
        [
            "const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\\/$/, '');\n",
            [
                "const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\\/$/, '');",
                '',
                '// R17-87: the standard variables; one that is unset or no positive number keeps the default.',
                'const positive = (name: string, fallback: number): number => {',
                '    const value = Number(process.env[name]);',
                '    return Number.isFinite(value) && value > 0 ? value : fallback;',
                '};',
                "export const METRIC_INTERVAL_MS = positive('OTEL_METRIC_EXPORT_INTERVAL', EXPORT_INTERVAL_MS);",
                "export const SPAN_DELAY_MS = positive('OTEL_BSP_SCHEDULE_DELAY', 5000);",
                '',
                '// R17-86: the lines of this module are JSON lines too.',
                'const line = (level: string, message: string): string =>',
                '    JSON.stringify({ time: new Date().toISOString(), level, message });',
                '',
            ].join('\n'),
        ],
        [
            "            'service.name': process.env.OTEL_SERVICE_NAME ?? ",
            '            // Each isolate exports its own counts, so each is an instance of its own.\n' +
            "            'service.instance.id': crypto.randomUUID(),\n" +
            "            'service.name': process.env.OTEL_SERVICE_NAME ?? ",
        ],
        [
            "new BatchSpanProcessor(new OTLPTraceExporter({ url: endpoint + '/v1/traces' })),",
            "new BatchSpanProcessor(new OTLPTraceExporter({ url: endpoint + '/v1/traces' }), {\n" +
            '                        scheduledDelayMillis: SPAN_DELAY_MS,\n' +
            '                    }),',
        ],
        [
            'exportIntervalMillis: EXPORT_INTERVAL_MS,',
            'exportIntervalMillis: METRIC_INTERVAL_MS,\n' +
            '                        exportTimeoutMillis: Math.min(30_000, METRIC_INTERVAL_MS),',
        ],
        [
            "console.log('OpenTelemetry SDK registered, exporting to ' + endpoint);",
            "console.log(line('info', 'OpenTelemetry SDK registered, exporting to ' + endpoint));",
        ],
        [
            "console.error('OpenTelemetry setup failed (continuing without): ' + error);",
            "console.error(line('error', 'OpenTelemetry setup failed (continuing without): ' + error));",
        ],
    ].reduce((out, [from, to]) => patch(OTEL_PATH, out, from, to), text);

/** R17-80: the process engine routes each command of its outbox inside a span of the `subscription.handle` it runs in. */
export const spannedEngine = (text: string): string =>
    [
        [
            "import { createCommand, getLogger, getRouter } from '@nimbus-cqrs/core';",
            "import { createCommand, getLogger } from '@nimbus-cqrs/core';",
        ],
        [
            "import { OTHER_STORE } from '../shared/errors.ts';",
            "import { OTHER_STORE } from '../shared/errors.ts';\nimport { routeCaused } from '../shared/reaction.ts';",
        ],
        [
            "        await getRouter('commandRouter').route(createCommand({",
            '        await routeCaused(source, createCommand({',
        ],
        [
            "            data: outgoing.data,\n        }));\n        return 'done';",
            "            data: outgoing.data,\n        }) as Parameters<typeof routeCaused>[1]);\n        return 'done';",
        ],
    ].reduce((out, [from, to]) => patch(ENGINE_PATH, out, from, to), text);

/** R17-84: every 403 the app answers is counted once, where the answer is written, with the code it carries. */
export const countedRefusals = (text: string): string =>
    [
        [
            "import { healthReport } from './shared/health.ts';\n",
            "import { healthReport } from './shared/health.ts';\nimport { countRefused } from './shared/telemetry.ts';\n",
        ],
        [
            '        error.details = { errorCode: error.name, ...error.details };\n    }\n',
            '        error.details = { errorCode: error.name, ...error.details };\n    }\n' +
            '    if (error instanceof Exception && error.statusCode === 403) countRefused(error.details, c.req.routePath);\n',
        ],
    ].reduce((out, [from, to]) => patch(HTTP_PATH, out, from, to), text);

const readme = (model: Model): string =>
    [
        '## Telemetry',
        '',
        'Generated with `telemetry: signals` (1006). Beside the spans and metrics every app has (`HTTP <METHOD> <path>`,',
        '`router.route`, the store writes), each event a subscription handles is a span `subscription.handle` in the',
        'trace of the request that stored it, a command a reaction sends runs inside it, and each outbound attempt is a',
        'CLIENT span that names the host only. Log lines are JSON with `time`, `level`, `message` and, inside a span,',
        '`trace_id` and `span_id`.',
        '',
        'The metrics of this app (the gauges come from the worker, read at each export):',
        '',
        ...metricsOf(model).map((m) => `- \`${m.name}\` (${m.type}; labels ${m.labels}): ${m.counts}`),
        '',
        `\`${ALERTS_PATH}\` holds the security alerts in the Prometheus rule format, with numbers as thresholds; copy it`,
        'to your Prometheus and tune it there.',
        '',
        'Export: set `OTEL_EXPORTER_OTLP_ENDPOINT` to the OTLP/HTTP address of a collector (for example',
        '`http://collector:4318`); unset, nothing is exported. `OTEL_SERVICE_NAME` names the service,',
        '`OTEL_METRIC_EXPORT_INTERVAL` (ms, default 10000) and `OTEL_BSP_SCHEDULE_DELAY` (ms, default 5000) set how',
        'often metrics and spans go out. Logs stay on stdout.',
    ].join('\n');

export const telemetryPart: Part05 = {
    release: '0.6',
    moduleNames: ['telemetry'],
    used: usesTelemetry,
    runtime: () => [['telemetrySignals.ts', TELEMETRY_PATH]],
    files: (model) => [[ALERTS_PATH, alertsYaml(model)], [GAUGES_PATH, gaugesTs(model)]],
    workerLoops: () => ({
        imports: ["import { startGauges } from './telemetryGauges.ts';"],
        starts: ['startGauges()'],
    }),
    moduleFiles: () => ({ telemetry: [TELEMETRY_PATH, GAUGES_PATH, OTEL_PATH, ALERTS_PATH] }),
    readme,
    finish: (_model, files) => [
        [OTEL_PATH, signalsOtel(files.get(OTEL_PATH)!)],
        [HTTP_PATH, countedRefusals(files.get(HTTP_PATH)!)],
        [
            ENV_EXAMPLE_PATH,
            patch(
                ENV_EXAMPLE_PATH,
                patch(ENV_EXAMPLE_PATH, files.get(ENV_EXAMPLE_PATH)!, 'LOG_FORMAT=pretty\n', 'LOG_FORMAT=json\n'),
                '# OTEL_SERVICE_NAME=app\n',
                '# OTEL_SERVICE_NAME=app\n# OTEL_METRIC_EXPORT_INTERVAL=10000\n# OTEL_BSP_SCHEDULE_DELAY=5000\n',
            ),
        ],
        // R17-86: with the option every log line is JSON, also where the compose files asked for the pretty lines.
        ...COMPOSE_PATHS.filter((path) => files.has(path)).map((path): [string, string] => [
            path,
            files.get(path)!.replaceAll('LOG_FORMAT: pretty', 'LOG_FORMAT: json'),
        ]),
        ...(files.has(ENGINE_PATH) ? [[ENGINE_PATH, spannedEngine(files.get(ENGINE_PATH)!)] as [string, string]] : []),
    ],
};
