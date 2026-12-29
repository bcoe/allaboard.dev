/**
 * Application metrics via the off-the-shelf OpenTelemetry metrics SDK,
 * exported over OTLP straight to Sentry's OTLP metrics endpoint.
 *
 * Client-only: every metric the app emits today is recorded in the browser.
 * Imported once from `instrumentation-client.ts`; components call `meter`.
 *
 * Two things Sentry's OTLP endpoint requires that OTel does not default to:
 *  - **Delta temporality.** OTel defaults to cumulative; Sentry rejects it for
 *    counters and histograms. The `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`
 *    env var does not exist in a browser, so it is set on the exporter here.
 *  - **`x-sentry-auth` header** carrying the project's public key. The key is
 *    read from the DSN rather than duplicated, so rotating the DSN rotates both.
 *
 * Data points carry **exemplars** with Sentry's active trace ID, which the OTel
 * JS SDK cannot produce on its own; see `otelExemplars.ts`.
 */
import { metrics, type Meter } from "@opentelemetry/api";
import {
  AggregationTemporalityPreference,
  OTLPMetricExporterBase,
  type OTLPMetricExporterOptions,
} from "@opentelemetry/exporter-metrics-otlp-http";
import { createLegacyOtlpBrowserExportDelegate } from "@opentelemetry/otlp-exporter-base/browser-http";
import { MetricsExporterMetricsHelper } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { ExemplarJsonMetricsSerializer, enableExemplars, withExemplars } from "./otelExemplars";

const EXPORT_INTERVAL_MS = 10_000;
const METER_NAME = "allaboard-web";

/**
 * The stock browser OTLP/HTTP metric exporter, built the way
 * `@opentelemetry/exporter-metrics-otlp-http` builds its own, but with a
 * serializer that adds exemplars. Same transport, retries and timeouts.
 */
class SentryOtlpMetricExporter extends OTLPMetricExporterBase {
  constructor(config: OTLPMetricExporterOptions & { url: string; headers: Record<string, string> }) {
    super(
      createLegacyOtlpBrowserExportDelegate(
        config,
        ExemplarJsonMetricsSerializer,
        "otlp_http_metric_exporter",
        MetricsExporterMetricsHelper,
        undefined,
        "v1/metrics",
        { "Content-Type": "application/json" },
      ),
      config,
    );
  }
}

/** `https://<key>@o<org>.ingest.us.sentry.io/<project>` → OTLP metrics URL + key. */
function otlpTargetFromDsn(dsn: string | undefined) {
  if (!dsn) return null;
  try {
    const url = new URL(dsn);
    const projectId = url.pathname.replace(/^\//, "");
    if (!url.username || !projectId) return null;
    return {
      endpoint: `${url.protocol}//${url.host}/api/${projectId}/integration/otlp/v1/metrics`,
      publicKey: url.username,
    };
  } catch {
    return null;
  }
}

let provider: MeterProvider | undefined;

export function initOtelMetrics() {
  if (provider || typeof window === "undefined") return;

  const target = otlpTargetFromDsn(process.env.NEXT_PUBLIC_SENTRY_DSN);
  if (!target) return; // no DSN → metrics become no-ops via the global API

  const exporter = new SentryOtlpMetricExporter({
    url: target.endpoint,
    headers: { "x-sentry-auth": `sentry sentry_key=${target.publicKey}` },
    temporalityPreference: AggregationTemporalityPreference.DELTA,
  });

  provider = new MeterProvider({
    resource: resourceFromAttributes({
      "service.name": "allaboard-web",
      "deployment.environment.name": process.env.NODE_ENV ?? "development",
    }),
    readers: [
      new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: EXPORT_INTERVAL_MS,
      }),
    ],
  });
  metrics.setGlobalMeterProvider(provider);
  enableExemplars();

  // A periodic reader loses whatever accumulated since its last tick when the
  // tab closes. Flush when the page is hidden — the last reliable moment.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void provider?.forceFlush();
  });
}

/**
 * The app's meter. Resolves through the global API, so it is safe to call before
 * init. Synchronous instruments from it record an exemplar with Sentry's
 * current trace context alongside each measurement.
 */
export function meter(): Meter {
  return withExemplars(metrics.getMeter(METER_NAME), METER_NAME);
}
