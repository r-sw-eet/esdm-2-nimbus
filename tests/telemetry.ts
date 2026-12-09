// Copied into a generated app under test as `telemetry.ts`: spans and metrics stay in memory.

// @ts-nocheck: its imports are those of the app
import { context, metrics, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
    AggregationTemporality,
    InMemoryMetricExporter,
    MeterProvider,
    PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
const exported = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exported)] }));
const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));

const KINDS = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'];

/** The finished spans, oldest first. */
export const spans = (name?: string) =>
    exported.getFinishedSpans().filter((s) => name === undefined || s.name === name).map((s) => ({
        name: s.name,
        kind: KINDS[s.kind],
        error: s.status.code === 2,
        attributes: s.attributes,
    }));

/** Every metric with its points: the value of a counter, the number of records of a histogram. */
export const measured = async () => {
    exporter.reset();
    await reader.forceFlush();
    return exporter.getMetrics().at(-1)?.scopeMetrics.flatMap((scope) =>
        scope.metrics.map((m) => ({
            name: m.descriptor.name,
            unit: m.descriptor.unit,
            points: m.dataPoints.map((p) => ({
                labels: p.attributes,
                value: typeof p.value === 'number' ? p.value : p.value.count,
            })).sort((a, b) => JSON.stringify(a.labels) < JSON.stringify(b.labels) ? -1 : 1),
        }))
    ).sort((a, b) => a.name < b.name ? -1 : 1) ?? [];
};
