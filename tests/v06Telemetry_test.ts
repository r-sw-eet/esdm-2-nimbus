// Runtime telemetry (1006) at generation: the option keeps every other app as it was, the alert file, the README,
// the export variables and the process engine's span (R17-78, R17-80, R17-87 to R17-89).

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { parse } from '@std/yaml';
import { appFiles, DESK } from './v06TelemetryKit.ts';
import { generateApp, privateApp, privateTest } from './v06Kit.ts';

const TARGETS = ['nimbus-eventsourcingdb', 'nimbus-postgres'];
const LIBRARY = new URL('../examples/library', import.meta.url).pathname;

/** Reads YAML with PyYAML, a parser that is not the generator's. */
const pyYaml = async (text: string): Promise<unknown> => {
    const out = await new Deno.Command('python3', {
        args: ['-I', '-c', 'import sys, json, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))'],
        stdin: 'piped',
        stdout: 'piped',
    }).spawn();
    const writer = out.stdin.getWriter();
    await writer.write(new TextEncoder().encode(text));
    await writer.close();
    const { stdout } = await out.output();
    return JSON.parse(new TextDecoder().decode(stdout));
};

// blueprint-test: R17-78.section-10-unchanged
Deno.test('without telemetry: signals the app is byte for byte the one of off; with it the signals are generated', async () => {
    for (const target of TARGETS) {
        const plain = await appFiles({ yaml: DESK }, target, '');
        const off = await appFiles({ yaml: DESK }, target, '{ telemetry: off }');
        assertEquals([...off.keys()].sort(), [...plain.keys()].sort(), target);
        for (const [path, text] of plain) assertEquals(off.get(path), text, `${target}: ${path}`);
        assert(!plain.has('alerts/security.yaml') && !plain.has('src/telemetryGauges.ts'), target);
        assert(!(plain.get('src/shared/telemetry.ts') ?? '').includes('withSpan'), target);

        const signals = await appFiles({ yaml: DESK }, target, '{ telemetry: signals }');
        assertStringIncludes(signals.get('src/shared/telemetry.ts')!, "import { withSpan } from '@nimbus-cqrs/core';");
        assert(signals.has('alerts/security.yaml') && signals.has('src/telemetryGauges.ts'), target);
        assertStringIncludes(signals.get('src/main.ts')!, '[startClockFollow(), startGauges()]');
        assertStringIncludes(signals.get('src/main.ts')!, 'logFormatter(jsonLogFormatter)');
        assert(!signals.get('compose.yaml')!.includes('LOG_FORMAT: pretty'), 'R17-86: JSON lines also under compose');
        assertStringIncludes(signals.get('.env.example')!, 'LOG_FORMAT=json\n');
    }
});

// blueprint-test: R17-87.export-interval
Deno.test('otel.ts reads the export interval and the span delay, and its own lines are JSON', async () => {
    const otel = (await appFiles({ yaml: DESK }, 'nimbus-postgres', '{ telemetry: signals }')).get('src/otel.ts')!;
    for (
        const piece of [
            "positive('OTEL_METRIC_EXPORT_INTERVAL', EXPORT_INTERVAL_MS)",
            "positive('OTEL_BSP_SCHEDULE_DELAY', 5000)",
            'exportIntervalMillis: METRIC_INTERVAL_MS,',
            'exportTimeoutMillis: Math.min(30_000, METRIC_INTERVAL_MS),',
            'scheduledDelayMillis: SPAN_DELAY_MS,',
            "'service.instance.id': crypto.randomUUID(),",
            "console.log(line('info', 'OpenTelemetry SDK registered, exporting to ' + endpoint));",
        ]
    ) assertStringIncludes(otel, piece);
    assert(!otel.includes('exportIntervalMillis: EXPORT_INTERVAL_MS'));
});

// blueprint-test: R17-88.alert-file
privateTest(
    'alerts/security.yaml is Prometheus rule YAML with the alerts of the metrics a sign-in app has',
    async () => {
        const dir = await privateApp('1006-runtime-telemetry');
        try {
            const generated = await generateApp(dir, 'nimbus-postgres');
            assertEquals(generated.code, 0, generated.log.join('\n'));
            const text = generated.files.get('alerts/security.yaml')!;
            const doc = await pyYaml(text) as { groups: { name: string; rules: Record<string, unknown>[] }[] };
            assertEquals(parse(text), doc);
            assertEquals(Object.keys(doc), ['groups']);
            assertEquals(doc.groups.length, 1);
            assertEquals(doc.groups[0].name, 'helpdesk-security');
            const rules = doc.groups[0].rules;
            assertEquals(rules.map((r) => r.alert), [
                'SignInFailuresHigh',
                'SignInLockouts',
                'RefreshTokenReuse',
                'RateLimitedHigh',
                'HashingBusy',
            ]);
            for (const rule of rules) {
                assertEquals(Object.keys(rule).sort(), ['alert', 'annotations', 'expr', 'labels'], String(rule.alert));
                assert(['warning', 'critical'].includes((rule.labels as { severity: string }).severity));
                assert(
                    /^sum(?: by \(door\) )?\(increase\(esdm_\w+_total(?:\{[^}]*\})?\[(?:5|15)m\]\)\) > \d+$/.test(
                        String(rule.expr),
                    ),
                    String(rule.expr),
                );
            }
            assertEquals(rules.map((r) => String(r.expr).split(' > ')[1]), ['50', '0', '0', '200', '0']);
            // Every metric an alert reads is one the app has, so no alert watches a series that never comes.
            const readme = generated.files.get('README.md')!;
            for (const rule of rules) {
                const name = /esdm_\w+_total/.exec(String(rule.expr))![0];
                assertStringIncludes(readme, '`' + name + '`');
            }
        } finally {
            await Deno.remove(dir, { recursive: true });
        }
    },
);

Deno.test('an app without sign-in, limits, challenges or uploads gets an alert file without rules', async () => {
    const text = (await appFiles({ yaml: DESK }, 'nimbus-postgres', '{ telemetry: signals }')).get(
        'alerts/security.yaml',
    )!;
    assertEquals(await pyYaml(text), { groups: [{ name: 'desk-security', rules: [] }] });
});

Deno.test('the README names the metrics of the app, the alert file and the export variables', async () => {
    const readme = (await appFiles({ yaml: DESK }, 'nimbus-postgres', '{ telemetry: signals }'))
        .get('README.md')!;
    for (
        const piece of [
            '## Telemetry',
            '`esdm_subscription_lag` (gauge',
            '`esdm_halted` (gauge; labels `kind="subscription"`)',
            '`alerts/security.yaml`',
            '`OTEL_EXPORTER_OTLP_ENDPOINT`',
            '`OTEL_METRIC_EXPORT_INTERVAL`',
        ]
    ) assertStringIncludes(readme, piece);
    assert(!readme.includes('esdm_sign_in_total'), 'an app without sign-in names no sign-in metric');
});

Deno.test('the process engine routes its commands inside a reaction span with the option, as before without', async () => {
    for (const target of TARGETS) {
        const plain = (await appFiles({ folder: LIBRARY }, target, '')).get('src/process/engine.ts')!;
        assertStringIncludes(plain, "await getRouter('commandRouter').route(createCommand({");
        const engine = (await appFiles({ folder: LIBRARY }, target, '{ telemetry: signals }')).get(
            'src/process/engine.ts',
        )!;
        assertStringIncludes(engine, "import { routeCaused } from '../shared/reaction.ts';");
        assertStringIncludes(engine, 'await routeCaused(source, createCommand({');
        assert(!engine.includes('getRouter'), target);
    }
});
