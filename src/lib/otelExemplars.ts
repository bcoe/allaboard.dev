/**
 * OTLP exemplars carrying Sentry's trace context.
 *
 * An exemplar is a sample measurement attached to an OTLP data point, carrying
 * the `trace_id` / `span_id` that were active when it was recorded. Sentry uses
 * it to jump from a point on a metric chart to the trace behind it.
 *
 * **Why this is hand-rolled.** As of `@opentelemetry/sdk-metrics` 2.12 the JS
 * SDK ships exemplar filter and reservoir *classes* but never wires them into
 * aggregation: `MetricData` has no exemplar field, and neither OTLP serializer
 * writes one. On top of that, the browser Sentry SDK does not run an OTel
 * tracer or context manager, so OTel's `context.active()` never holds a span
 * even when Sentry has one. So:
 *
 *  1. `meter()` hands out instruments that, beside the normal record, offer the
 *     measurement plus **Sentry's** current trace context to a reservoir here.
 *  2. The exporter serializes with the stock OTLP/JSON serializer, then
 *     `injectExemplars` attaches each series' exemplars to its data point.
 *
 * OTLP/JSON rather than protobuf because the protobuf serializer writes straight
 * to a byte buffer with no hook, whereas a JSON body can be amended. Sentry's
 * OTLP endpoint accepts both encodings.
 */
import * as Sentry from "@sentry/nextjs";
import {
  TraceFlags,
  ValueType,
  type Attributes,
  type Counter,
  type Gauge,
  type Histogram,
  type HrTime,
  type Meter,
  type MetricOptions,
  type UpDownCounter,
} from "@opentelemetry/api";
import { millisToHrTime } from "@opentelemetry/core";
import type { ResourceMetrics } from "@opentelemetry/sdk-metrics";
import {
  JsonMetricsSerializer,
  type ISerializer,
  type IExportMetricsServiceResponse,
} from "@opentelemetry/otlp-transformer";

/**
 * Exemplars kept per series per export interval. The OTel spec's default for
 * sums is a SimpleFixedSize reservoir sized to the CPU count; a browser tab
 * records few measurements, so a small fixed size is plenty.
 */
const RESERVOIR_SIZE = 3;

interface StoredExemplar {
  time: HrTime;
  value: number;
  traceId: string;
  /** Only set when the active Sentry span is sampled, so it names a span Sentry has. */
  spanId?: string;
}

interface Reservoir {
  /** Measurements offered since the reservoir was last emptied (Algorithm R). */
  seen: number;
  exemplars: StoredExemplar[];
}

type Kind = "sum" | "gauge" | "histogram";

const reservoirs = new Map<string, Reservoir>();
let enabled = false;

/**
 * Turns exemplar collection on. Called once the MeterProvider is installed, so
 * that before then (or with no DSN) nothing accumulates that no export drains.
 */
export function enableExemplars() {
  enabled = true;
}

/** Same hashing as sdk-metrics' `hashAttributes`, so keys line up with its series. */
function seriesKey(scope: string, name: string, attributes: Attributes = {}): string {
  const keys = Object.keys(attributes).sort();
  return `${scope}\u0000${name}\u0000${JSON.stringify(keys.map((k) => [k, attributes[k]]))}`;
}

/**
 * The trace a measurement belongs to, read from Sentry rather than OTel.
 *
 * With an active span (a pageload / navigation / interaction still running, or
 * one started via `Sentry.startSpan`) both IDs come from it. Once the idle span
 * has ended, `browserTracingIntegration` copies its trace ID onto the current
 * scope's propagation context; that is the same trace Sentry links errors and
 * logs to, so it is used for the trace ID alone.
 *
 * The span ID is dropped for an unsampled span: Sentry never received it, so
 * an exemplar naming it would be a dead link. The OTLP spec allows `span_id`
 * to be absent for exactly that case.
 */
export function sentryTraceContext(): { traceId: string; spanId?: string } | undefined {
  const span = Sentry.getActiveSpan();
  if (span) {
    const { traceId, spanId, traceFlags } = span.spanContext();
    const sampled = (traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED;
    return { traceId, spanId: sampled ? spanId : undefined };
  }
  const { traceId } = Sentry.getCurrentScope().getPropagationContext();
  return traceId ? { traceId } : undefined;
}

function offer(kind: Kind, scope: string, name: string, value: number, attributes?: Attributes) {
  if (!enabled) return;
  const trace = sentryTraceContext();
  if (!trace) return;

  const key = seriesKey(scope, name, attributes);
  let r = reservoirs.get(key);
  if (!r) reservoirs.set(key, (r = { seen: 0, exemplars: [] }));

  // The SDK stamps measurements and collection windows with `Date.now()` (ms), not
  // the `performance` clock behind `hrTime()`. The two drift apart by milliseconds,
  // enough to place an exemplar outside its own data point's window, so use the same.
  const exemplar: StoredExemplar = { time: millisToHrTime(Date.now()), value, ...trace };
  r.seen += 1;

  if (kind === "gauge") {
    // A gauge reports its last value, so the only honest exemplar is the last one.
    r.exemplars = [exemplar];
  } else if (r.exemplars.length < RESERVOIR_SIZE) {
    r.exemplars.push(exemplar);
  } else {
    // Reservoir sampling: every measurement in the interval is equally likely to be kept.
    const j = Math.floor(Math.random() * r.seen);
    if (j < RESERVOIR_SIZE) r.exemplars[j] = exemplar;
  }
}

/** Wraps a meter so its synchronous instruments also feed the exemplar reservoir. */
export function withExemplars(meter: Meter, scope: string): Meter {
  return {
    createCounter(name: string, options?: MetricOptions): Counter {
      const inner = meter.createCounter(name, options);
      return {
        add(value, attributes, ctx) {
          inner.add(value, attributes, ctx);
          offer("sum", scope, name, value, attributes);
        },
      };
    },
    createUpDownCounter(name: string, options?: MetricOptions): UpDownCounter {
      const inner = meter.createUpDownCounter(name, options);
      return {
        add(value, attributes, ctx) {
          inner.add(value, attributes, ctx);
          offer("sum", scope, name, value, attributes);
        },
      };
    },
    createHistogram(name: string, options?: MetricOptions): Histogram {
      const inner = meter.createHistogram(name, options);
      return {
        record(value, attributes, ctx) {
          inner.record(value, attributes, ctx);
          offer("histogram", scope, name, value, attributes);
        },
      };
    },
    createGauge(name: string, options?: MetricOptions): Gauge {
      const inner = meter.createGauge(name, options);
      return {
        record(value, attributes, ctx) {
          inner.record(value, attributes, ctx);
          offer("gauge", scope, name, value, attributes);
        },
      };
    },
    // Observable instruments are measured inside a collection callback, with no
    // request or span in flight, so the spec gives them no exemplars.
    createObservableGauge: (...a) => meter.createObservableGauge(...a),
    createObservableCounter: (...a) => meter.createObservableCounter(...a),
    createObservableUpDownCounter: (...a) => meter.createObservableUpDownCounter(...a),
    addBatchObservableCallback: (...a) => meter.addBatchObservableCallback(...a),
    removeBatchObservableCallback: (...a) => meter.removeBatchObservableCallback(...a),
  };
}

// ── Serialization ─────────────────────────────────────────────────────────────

function hrBefore(a: HrTime, b: HrTime): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/** OTLP/JSON encodes fixed64 nanosecond timestamps as decimal strings. */
function hrToNanoString([s, ns]: HrTime): string {
  return s === 0 ? String(ns) : `${s}${String(ns).padStart(9, "0")}`;
}

/** The OTLP/JSON Exemplar message. Trace and span IDs are hex, per the OTLP/JSON spec. */
interface OtlpJsonExemplar {
  timeUnixNano: string;
  asDouble?: number;
  asInt?: number;
  traceId: string;
  spanId?: string;
  filteredAttributes: [];
}

interface OtlpJsonMetric {
  name: string;
  sum?: { dataPoints: { exemplars?: OtlpJsonExemplar[] }[] };
  gauge?: { dataPoints: { exemplars?: OtlpJsonExemplar[] }[] };
  histogram?: { dataPoints: { exemplars?: OtlpJsonExemplar[] }[] };
  exponentialHistogram?: { dataPoints: { exemplars?: OtlpJsonExemplar[] }[] };
}

interface OtlpJsonRequest {
  resourceMetrics: { scopeMetrics: { metrics: OtlpJsonMetric[] }[] }[];
}

/**
 * Attaches reservoir exemplars to the matching data points of an OTLP/JSON
 * request built from `resourceMetrics`, and empties what it attached.
 *
 * The JSON is index-aligned with the SDK's `ResourceMetrics` (the transformer
 * maps it in order), which is what lets each data point be matched by its
 * *SDK* attributes rather than by re-parsing OTLP's `KeyValue` list.
 *
 * Only exemplars recorded inside a point's `[startTime, endTime]` window are
 * attached — with delta temporality that window is exactly the interval the
 * point summarises. A measurement made between collection and serialization
 * belongs to the next interval, so it is kept for the next export.
 */
export function injectExemplars(request: OtlpJsonRequest, resourceMetrics: ResourceMetrics) {
  const jsonScopes = request.resourceMetrics[0]?.scopeMetrics ?? [];
  let latestEnd: HrTime | undefined;

  resourceMetrics.scopeMetrics.forEach((scopeMetrics, si) => {
    const jsonMetrics = jsonScopes[si]?.metrics ?? [];
    scopeMetrics.metrics.forEach((metric, mi) => {
      const json = jsonMetrics[mi];
      if (!json || json.name !== metric.descriptor.name) return;
      const points = (json.sum ?? json.gauge ?? json.histogram ?? json.exponentialHistogram)
        ?.dataPoints;
      if (!points) return;

      const isInt = metric.descriptor.valueType === ValueType.INT;
      metric.dataPoints.forEach((dp, pi) => {
        if (!latestEnd || hrBefore(latestEnd, dp.endTime)) latestEnd = dp.endTime;
        const r = reservoirs.get(
          seriesKey(scopeMetrics.scope.name, metric.descriptor.name, dp.attributes),
        );
        if (!r || !points[pi]) return;

        const inWindow = r.exemplars.filter(
          (e) => !hrBefore(e.time, dp.startTime) && !hrBefore(dp.endTime, e.time),
        );
        if (inWindow.length === 0) return;

        points[pi].exemplars = inWindow.map((e) => ({
          timeUnixNano: hrToNanoString(e.time),
          ...(isInt ? { asInt: Math.round(e.value) } : { asDouble: e.value }),
          traceId: e.traceId,
          ...(e.spanId ? { spanId: e.spanId } : {}),
          filteredAttributes: [],
        }));
      });
    });
  });

  // Drop everything this collection has accounted for, attached or not: an
  // exemplar older than the newest point's end can never match a later point.
  if (!latestEnd) return;
  for (const [key, r] of reservoirs) {
    r.exemplars = r.exemplars.filter((e) => hrBefore(latestEnd!, e.time));
    if (r.exemplars.length === 0) reservoirs.delete(key);
    else r.seen = r.exemplars.length;
  }
}

/** The stock OTLP/JSON serializer, plus exemplars. */
export const ExemplarJsonMetricsSerializer: ISerializer<
  ResourceMetrics,
  IExportMetricsServiceResponse
> = {
  serializeRequest(resourceMetrics) {
    const bytes = JsonMetricsSerializer.serializeRequest(resourceMetrics);
    if (!bytes) return bytes;
    try {
      const request = JSON.parse(new TextDecoder().decode(bytes)) as OtlpJsonRequest;
      injectExemplars(request, resourceMetrics);
      return new TextEncoder().encode(JSON.stringify(request));
    } catch {
      // Exemplars are a nicety; never lose the metrics over them.
      return bytes;
    }
  },
  deserializeResponse: (data) => JsonMetricsSerializer.deserializeResponse(data),
};

/** Test-only: forget all stored exemplars and disable collection. */
export function _resetExemplars() {
  reservoirs.clear();
  enabled = false;
}
