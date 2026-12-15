// `collector: otlp` and `telemetry: spans | metrics` (runner keys of 0.6): an OpenTelemetry collector on the
// compose network writes what both roles export into a host folder, and the runner reads it from there.

import type { Json } from './conformanceRules.ts';

/** The collector image (core distribution 0.114.0, which holds the OTLP receiver and the file exporter). */
export const OTEL_IMAGE =
    'otel/opentelemetry-collector@sha256:f18d8a998ad75ccabad3318e96c442969c9b7e095b77e4912799951b3c0fbc26';
export const OTEL_PORT = 4318;
export const OTEL_ENDPOINT = `http://c4otel:${OTEL_PORT}`;
const OUT = '/c4out';

/** The collector's configuration: OTLP over HTTP in, one JSON-lines file per signal out. */
export const collectorConfig = (): string =>
    [
        'receivers:',
        '  otlp:',
        '    protocols:',
        '      http:',
        `        endpoint: 0.0.0.0:${OTEL_PORT}`,
        'exporters:',
        '  file/traces:',
        `    path: ${OUT}/traces.jsonl`,
        '    flush_interval: 200ms',
        '  file/metrics:',
        `    path: ${OUT}/metrics.jsonl`,
        '    flush_interval: 200ms',
        'service:',
        '  pipelines:',
        '    traces: { receivers: [otlp], exporters: [file/traces] }',
        '    metrics: { receivers: [otlp], exporters: [file/metrics] }',
        '',
    ].join('\n');

/** The environment both roles get with `collector: otlp`. */
export const OTEL_ENV: Record<string, string> = {
    OTEL_EXPORTER_OTLP_ENDPOINT: OTEL_ENDPOINT,
    OTEL_METRIC_EXPORT_INTERVAL: '1000',
    OTEL_BSP_SCHEDULE_DELAY: '200',
};

/** The service `c4otel`, never published; it runs as the runner's user so the runner can read its files. */
export const withCollector = (compose: Json, configFile: string, outDir: string, user: string): Json => {
    const out = structuredClone(compose);
    out.services.c4otel = {
        image: OTEL_IMAGE,
        command: ['--config=/etc/c4otel.yaml'],
        user,
        volumes: [`${configFile}:/etc/c4otel.yaml:ro`, `${outDir}:${OUT}`],
    };
    for (const role of ['api', 'worker'].filter((r) => out.services?.[r] !== undefined)) {
        const service = out.services[role];
        service.environment = { ...service.environment, ...OTEL_ENV };
    }
    return out;
};

/** The collector says this once its receivers listen. */
export const COLLECTOR_READY = 'Everything is ready';

/** An OTLP attribute value as plain JSON. */
const anyValue = (v: Json): Json => {
    if (v === null || typeof v !== 'object') return v ?? null;
    if ('stringValue' in v) return v.stringValue;
    if ('intValue' in v) return Number(v.intValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('boolValue' in v) return v.boolValue;
    if ('arrayValue' in v) return (v.arrayValue?.values ?? []).map(anyValue);
    if ('kvlistValue' in v) return attributes(v.kvlistValue?.values);
    return null;
};

const attributes = (list: Json): Record<string, Json> =>
    Object.fromEntries((Array.isArray(list) ? list : []).map((a: Json) => [String(a.key), anyValue(a.value)]));

const jsonLines = (text: string): Json[] =>
    text.split('\n').filter((l) => l.trim() !== '').flatMap((l) => {
        try {
            return [JSON.parse(l)];
        } catch {
            return [];
        }
    });

/** `telemetry: spans`: every span of the traces file, ordered by start time. */
export const parseSpans = (text: string): { total: number; items: Json[] } => {
    const spans: { start: bigint; span: Json }[] = [];
    for (const doc of jsonLines(text)) {
        for (const rs of doc.resourceSpans ?? []) {
            for (const ss of rs.scopeSpans ?? []) {
                for (const s of ss.spans ?? []) {
                    spans.push({
                        start: BigInt(s.startTimeUnixNano ?? 0),
                        span: {
                            name: s.name,
                            kind: s.kind ?? null,
                            traceId: s.traceId,
                            spanId: s.spanId,
                            parentSpanId: s.parentSpanId === undefined || s.parentSpanId === '' ? null : s.parentSpanId,
                            attributes: attributes(s.attributes),
                        },
                    });
                }
            }
        }
    }
    spans.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    return { total: spans.length, items: spans.map((s) => s.span) };
};

/** A series key: `<name>{<label>="<value>",...}` with the labels sorted, no braces without labels. */
export const seriesKey = (name: string, labels: Record<string, Json>): string => {
    const keys = Object.keys(labels).sort();
    if (keys.length === 0) return name;
    return `${name}{${keys.map((k) => `${k}="${String(labels[k])}"`).join(',')}}`;
};

/** `telemetry: metrics`: the newest value of each series (a histogram: its count). */
export const parseMetrics = (text: string): { series: Record<string, number> } => {
    const newest = new Map<string, { at: bigint; value: number }>();
    for (const doc of jsonLines(text)) {
        for (const rm of doc.resourceMetrics ?? []) {
            for (const sm of rm.scopeMetrics ?? []) {
                for (const m of sm.metrics ?? []) {
                    const data = m.sum ?? m.gauge ?? m.histogram ?? m.exponentialHistogram;
                    const histogram = m.histogram !== undefined || m.exponentialHistogram !== undefined;
                    for (const p of data?.dataPoints ?? []) {
                        const key = seriesKey(String(m.name), attributes(p.attributes));
                        const value = histogram ? Number(p.count ?? 0) : Number(p.asInt ?? p.asDouble ?? 0);
                        const at = BigInt(p.timeUnixNano ?? 0);
                        const seen = newest.get(key);
                        if (seen === undefined || at >= seen.at) newest.set(key, { at, value });
                    }
                }
            }
        }
    }
    return {
        series: Object.fromEntries([...newest].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.value])),
    };
};

/**
 * `same-trace`: spans with these names exist, all of one trace, each one after the first a descendant of the one
 * before it. A name may repeat; the search tries every choice.
 */
export const sameTrace = (spans: Json[], names: string[]): boolean => {
    if (names.length === 0) return true;
    const byId = new Map(spans.map((s) => [`${s.traceId}/${s.spanId}`, s]));
    const isDescendant = (child: Json, ancestor: Json): boolean => {
        let at = child;
        for (let hops = 0; hops < 1000 && at?.parentSpanId; hops++) {
            if (at.parentSpanId === ancestor.spanId) return true;
            at = byId.get(`${child.traceId}/${at.parentSpanId}`);
        }
        return false;
    };
    const extend = (from: Json, rest: string[]): boolean =>
        rest.length === 0 ||
        spans.some((s) =>
            s.name === rest[0] && s.traceId === from.traceId && isDescendant(s, from) && extend(s, rest.slice(1))
        );
    return spans.some((s) => s.name === names[0] && extend(s, names.slice(1)));
};
