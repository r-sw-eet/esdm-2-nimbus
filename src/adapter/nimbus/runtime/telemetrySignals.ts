// The telemetry of an app generated with `telemetry: signals` (1006, R17-78 to R17-86), in place of the no-op of
// telemetry.ts. Spans come from the framework's `withSpan`, metrics from the meter of @opentelemetry/api; the SDK is
// the one otel.ts registers, so these spans and metrics join the framework's own.

import { withSpan } from '@nimbus-cqrs/core';
import {
    context,
    type Counter,
    defaultTextMapGetter,
    isSpanContextValid,
    metrics,
    ROOT_CONTEXT,
    type Span,
    SpanKind as OtelSpanKind,
    trace,
    type UpDownCounter,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

/** The span kinds of OpenTelemetry the rules name. */
export type SpanKind = 'internal' | 'server' | 'client' | 'consumer' | 'producer';

/** Span attributes and metric labels: plain values only, never a body, a path or a credential (R17-81, R17-85). */
export type Attributes = Record<string, string | number | boolean>;

/** One open span: `set` adds attributes before it ends, such as the outcome. */
export interface SpanHandle {
    set(attributes: Attributes): void;
}

const KINDS: Record<SpanKind, OtelSpanKind> = {
    internal: OtelSpanKind.INTERNAL,
    server: OtelSpanKind.SERVER,
    client: OtelSpanKind.CLIENT,
    consumer: OtelSpanKind.CONSUMER,
    producer: OtelSpanKind.PRODUCER,
};

// A stored traceparent is W3C trace context whatever propagator the process registered.
const W3C = new W3CTraceContextPropagator();

/**
 * Runs `work` inside the span `name` (R17-79 to R17-82). `parent` is a stored `traceparent` to continue (R17-79);
 * null keeps the current context, so a reaction's span is a child of the `subscription.handle` it runs in (R17-80).
 */
export const span = <T>(
    name: string,
    kind: SpanKind,
    attributes: Attributes,
    work: (span: SpanHandle) => Promise<T>,
    parent: string | null = null,
): Promise<T> => {
    const traced = withSpan(
        { name, kind: KINDS[kind], attributes },
        (open: Span) => work({ set: (more) => void open.setAttributes(more) }),
    );
    if (parent === null) return traced();
    const stored = W3C.extract(ROOT_CONTEXT, { traceparent: parent }, defaultTextMapGetter);
    // A traceparent that does not parse starts a new trace, as an event without one (R17-79).
    return context.with(stored, traced);
};

const counters = new Map<string, Counter>();

/**
 * Counts one occurrence of a metric of R17-83 or R17-84, such as `esdm_sign_in_total`. A counter is made at its
 * first count, so a metric whose part the app does not have is never created (R17-84).
 */
export const count = (metric: string, labels: Attributes = {}): void => {
    let counter = counters.get(metric);
    if (counter === undefined) {
        counter = metrics.getMeter('esdm').createCounter(metric);
        counters.set(metric, counter);
    }
    counter.add(1, labels);
};

/**
 * R17-84: one 403 answer, counted where the answer is written, by the code it carries and its door: the door the
 * answer names, else the last step of the route (a model name), never a value of the path.
 */
export const countRefused = (details: Record<string, unknown> | undefined, route: string): void => {
    const last = route.split('/').pop() ?? '';
    const door = typeof details?.door === 'string' ? details.door : /^[a-z][a-z0-9-]*$/.test(last) ? last : '-';
    count('esdm_access_refused_total', { door, code: String(details?.errorCode ?? 'FORBIDDEN') });
};

const gauges = new Map<string, UpDownCounter>();

/**
 * Moves an up-down gauge of R17-83 by `delta`, such as `esdm_streams_open`: each isolate exports its own part, and
 * the sum over the instances is the value. Made at its first move, as a counter is.
 */
export const adjust = (metric: string, delta: number, labels: Attributes = {}): void => {
    let gauge = gauges.get(metric);
    if (gauge === undefined) {
        gauge = metrics.getMeter('esdm').createUpDownCounter(metric);
        gauges.set(metric, gauge);
    }
    gauge.add(delta, labels);
};

/** R17-82: the HTTP span of the request held open past its answer until `end`. */
export interface HeldSpan extends SpanHandle {
    end(): void;
}

/**
 * R17-82: holds the HTTP span the current request runs in. The framework ends it when the handler returns its
 * Response; held, that end waits for `end`, so a stream's span lasts as long as its connection.
 */
export const holdSpan = (): HeldSpan => {
    const open = trace.getActiveSpan();
    if (open === undefined) return { set: () => {}, end: () => {} };
    const ending = open.end.bind(open);
    let asked = false;
    let done = false;
    open.end = (...given) => {
        if (done) return ending(...given);
        asked = true;
    };
    return {
        set: (more) => void open.setAttributes(more),
        end: () => {
            if (done) return;
            done = true;
            open.end = ending;
            if (asked) ending();
        },
    };
};

/** R17-86: the fields a log line gets inside a span (`trace_id`, `span_id`). */
export const logFields = (): Record<string, string> => {
    const open = trace.getActiveSpan()?.spanContext();
    return open === undefined || !isSpanContextValid(open) ? {} : { trace_id: open.traceId, span_id: open.spanId };
};

type LogRecord = { timestamp?: Date; level?: string; message?: string } & Record<string, unknown>;

/**
 * R17-86: the log formatter of main.ts and worker.ts. Each line is the JSON formatter's one object with `time`
 * (RFC 3339 UTC) in place of `timestamp`, `level` and `message` first, and the ids of the span it is written in.
 */
export const logFormatter = <F>(formatter: F): F =>
    ((record: LogRecord) => {
        const { timestamp, level, message, ...rest } = record;
        const time = (timestamp instanceof Date ? timestamp : new Date()).toISOString();
        return (formatter as (record: unknown) => string | string[])({
            time,
            level,
            message,
            ...rest,
            ...logFields(),
        });
    }) as F;
