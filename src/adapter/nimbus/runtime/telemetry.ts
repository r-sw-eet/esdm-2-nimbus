// The telemetry hooks of 0.6 (1006): every shared module calls these where a span or a metric belongs. This file is
// the no-op every app with a 0.6 part gets; lane TEL fills it for the option `telemetry: signals` (R17-78 to R17-89).

/** The span kinds of OpenTelemetry the rules name. */
export type SpanKind = 'internal' | 'server' | 'client' | 'consumer' | 'producer';

/** Span attributes and metric labels: plain values only, never a body, a path or a credential (R17-81, R17-85). */
export type Attributes = Record<string, string | number | boolean>;

/** One open span: `set` adds attributes before it ends, such as the outcome. */
export interface SpanHandle {
    set(attributes: Attributes): void;
}

const NO_SPAN: SpanHandle = { set: () => {} };

/**
 * Runs `work` inside the span `name` (R17-79 to R17-82). `parent` is a stored `traceparent` to continue, or null
 * for the current context. The no-op runs `work` as it is.
 */
export const span = <T>(
    _name: string,
    _kind: SpanKind,
    _attributes: Attributes,
    work: (span: SpanHandle) => Promise<T>,
    _parent: string | null = null,
): Promise<T> => work(NO_SPAN);

/** Counts one occurrence of a metric of R17-83 or R17-84, such as `esdm_sign_in_total`; the no-op counts nothing. */
export const count = (_metric: string, _labels: Attributes = {}): void => {};

/** Moves an up-down gauge of R17-83 by `delta`, such as `esdm_streams_open`; the no-op moves nothing. */
export const adjust = (_metric: string, _delta: number, _labels: Attributes = {}): void => {};

/** R17-82: the HTTP span of the request held open past its answer until `end`; the no-op holds nothing. */
export interface HeldSpan extends SpanHandle {
    end(): void;
}

/** R17-82: holds the HTTP span the current request runs in, so a stream's span ends with its connection. */
export const holdSpan = (): HeldSpan => ({ set: () => {}, end: () => {} });

/** R17-86: the fields a log line gets inside a span (`trace_id`, `span_id`); the no-op adds none. */
export const logFields = (): Record<string, string> => ({});

/** R17-86: the log formatter of main.ts and worker.ts, given the JSON one; the no-op keeps it. */
export const logFormatter = <F>(formatter: F): F => formatter;
