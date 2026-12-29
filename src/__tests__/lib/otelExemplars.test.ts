/**
 * @jest-environment node
 */
const sentry = {
  activeSpan: undefined as
    | undefined
    | { spanContext: () => { traceId: string; spanId: string; traceFlags: number } },
  scopeTraceId: "" as string,
};

jest.mock("@sentry/nextjs", () => ({
  getActiveSpan: () => sentry.activeSpan,
  getCurrentScope: () => ({ getPropagationContext: () => ({ traceId: sentry.scopeTraceId }) }),
}));

import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import {
  ExemplarJsonMetricsSerializer,
  _resetExemplars,
  enableExemplars,
  withExemplars,
} from "@/lib/otelExemplars";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";

function setup() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });
  const meter = withExemplars(provider.getMeter("test"), "test");
  async function collect(): Promise<ResourceMetrics> {
    exporter.reset();
    await reader.forceFlush();
    return exporter.getMetrics().at(-1)!;
  }
  return { meter, collect };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serialize(rm: ResourceMetrics): any {
  return JSON.parse(new TextDecoder().decode(ExemplarJsonMetricsSerializer.serializeRequest(rm)));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function points(body: any, name: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const m = body.resourceMetrics[0].scopeMetrics[0].metrics.find((x: any) => x.name === name);
  return (m.sum ?? m.gauge ?? m.histogram).dataPoints;
}

beforeEach(() => {
  _resetExemplars();
  enableExemplars();
  sentry.activeSpan = undefined;
  sentry.scopeTraceId = TRACE;
});

it("attaches the active Sentry span's trace and span IDs (hex) to a counter point", async () => {
  const { meter, collect } = setup();
  sentry.activeSpan = { spanContext: () => ({ traceId: TRACE, spanId: SPAN, traceFlags: 1 }) };
  meter.createCounter("page.view").add(1, { route: "/climbs" });

  const [dp] = points(serialize(await collect()), "page.view");
  expect(dp.exemplars).toEqual([
    {
      timeUnixNano: expect.stringMatching(/^\d{19}$/),
      asDouble: 1,
      traceId: TRACE,
      spanId: SPAN,
      filteredAttributes: [],
    },
  ]);
  expect(BigInt(dp.exemplars[0].timeUnixNano)).toBeGreaterThanOrEqual(BigInt(dp.startTimeUnixNano));
  expect(BigInt(dp.exemplars[0].timeUnixNano)).toBeLessThanOrEqual(BigInt(dp.timeUnixNano));
});

it("falls back to the scope's trace ID, without a span ID, when no span is active", async () => {
  const { meter, collect } = setup();
  meter.createHistogram("duration_ms").record(42);

  const [dp] = points(serialize(await collect()), "duration_ms");
  expect(dp.exemplars).toHaveLength(1);
  expect(dp.exemplars[0]).toMatchObject({ traceId: TRACE, asDouble: 42 });
  expect(dp.exemplars[0]).not.toHaveProperty("spanId");
});

it("omits the span ID of an unsampled span", async () => {
  const { meter, collect } = setup();
  sentry.activeSpan = { spanContext: () => ({ traceId: TRACE, spanId: SPAN, traceFlags: 0 }) };
  meter.createCounter("c").add(1);

  const [dp] = points(serialize(await collect()), "c");
  expect(dp.exemplars[0]).not.toHaveProperty("spanId");
});

it("matches exemplars to the series with the same attributes", async () => {
  const { meter, collect } = setup();
  const c = meter.createCounter("page.view");
  c.add(1, { route: "/a" });
  sentry.scopeTraceId = "1".repeat(32);
  c.add(1, { route: "/b" });

  const pts = points(serialize(await collect()), "page.view");
  const byRoute = Object.fromEntries(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pts.map((p: any) => [p.attributes[0].value.stringValue, p.exemplars[0].traceId]),
  );
  expect(byRoute).toEqual({ "/a": TRACE, "/b": "1".repeat(32) });
});

it("keeps only the last measurement as a gauge's exemplar", async () => {
  const { meter, collect } = setup();
  const g = meter.createGauge("queue.backlog");
  g.record(3);
  g.record(7);

  const [dp] = points(serialize(await collect()), "queue.backlog");
  expect(dp.exemplars).toHaveLength(1);
  expect(dp.exemplars[0].asDouble).toBe(7);
});

it("caps exemplars per series and does not repeat them in the next interval", async () => {
  const { meter, collect } = setup();
  const c = meter.createCounter("c");
  for (let i = 0; i < 20; i++) c.add(1);

  expect(points(serialize(await collect()), "c")[0].exemplars).toHaveLength(3);

  c.add(5);
  const next = points(serialize(await collect()), "c")[0];
  expect(next.exemplars).toHaveLength(1);
  expect(next.exemplars[0].asDouble).toBe(5);
});

it("records no exemplar when Sentry has no trace", async () => {
  const { meter, collect } = setup();
  sentry.scopeTraceId = "";
  meter.createCounter("c").add(1);

  expect(points(serialize(await collect()), "c")[0]).not.toHaveProperty("exemplars");
});
