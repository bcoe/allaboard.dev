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
 */
import { metrics, type Meter } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { AggregationTemporalityPreference } from "@opentelemetry/exporter-metrics-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";

const EXPORT_INTERVAL_MS = 10_000;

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

  const exporter = new OTLPMetricExporter({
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

  // A periodic reader loses whatever accumulated since its last tick when the
  // tab closes. Flush when the page is hidden — the last reliable moment.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void provider?.forceFlush();
  });
}

/** The app's meter. Resolves through the global API, so it is safe to call before init. */
export function meter(): Meter {
  return metrics.getMeter("allaboard-web");
}
