/**
 * Journey spans: one span per run of a user flow, carrying how it ended.
 *
 * Automatic instrumentation records requests and queries but cannot know that
 * `POST /api/climbs/:id/ticks` is "logging a climb", or whether a 400 there
 * means the climber was turned away. A journey span names the flow and puts a
 * string-enum outcome on it, so "what fraction of tick attempts failed, and
 * why" is one query in Trace Explorer:
 *
 *   span.op:journey span.description:tick  →  group by tick.outcome, tick.failure_reason
 *
 * Every attribute is prefixed by the journey name (`tick.outcome`,
 * `signup.failure_reason`) and every failure reason is a coded value, never an
 * exception message.
 *
 * **Keep keys and values clear of Sentry's scrub list** (`auth`, `token`,
 * `password`, `secret`, …): Sentry replaces matching values with `[Filtered]`
 * server-side, so nothing fails until someone looks at a dashboard full of
 * them. That is why the 401 reason is `not_signed_in`, not `unauthenticated`.
 */
import * as Sentry from "@sentry/nextjs";
import type { Span } from "@sentry/nextjs";

type AttrValue = string | number | boolean;
type Attrs = Record<string, AttrValue | null | undefined>;

/** Fallback failure reasons, used when a handler returns an error status without naming one. */
const DEFAULT_REASON: Record<number, string> = {
  400: "invalid_request",
  401: "not_signed_in",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "too_large",
  429: "rate_limited",
};

export interface Journey {
  /** Set `<journey>.<key>` attributes on the journey span. `null`/`undefined` are skipped. */
  set(attrs: Attrs): void;
  /** Name why the run is about to end unsuccessfully; read when the response is classified. */
  reason(code: string): void;
  /**
   * Set the outcome explicitly. Needed where the HTTP status does not tell the
   * truth — e.g. the OAuth callback, which reports every failure as a redirect.
   */
  end(outcome: string, reason?: string): void;
  /** Run `fn` inside a `<journey>.<name>` child span. */
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

interface JourneyOptions {
  /** Business name of the flow, also the attribute prefix: `tick`, `signup`. */
  journey: string;
  /** For a journey split across requests: the step this request is (`callback`). */
  step?: string;
  /** Attributes set when the span opens (unprefixed keys get the journey prefix). */
  attributes?: Attrs;
  /**
   * `false` for a step that is not where the run ends (e.g. the redirect to
   * Google). It gets no outcome, so it never counts as a completed run.
   */
  terminal?: boolean;
}

function classify(status: number): "completed" | "rejected" | "failed" {
  if (status < 400) return "completed";
  if (status < 500) return "rejected";
  return "failed";
}

/**
 * Run a route handler body as one journey span. The outcome is derived from the
 * response status (2xx/3xx completed, 4xx rejected, 5xx failed) unless the
 * handler sets it with `journey.end()`, and a thrown error is recorded as
 * `failed` before it propagates — every path out of the handler sets one.
 */
export function runJourney<T extends Response>(
  options: JourneyOptions,
  fn: (journey: Journey) => Promise<T>,
): Promise<T> {
  const { journey: name, step, attributes = {}, terminal = true } = options;
  const prefix = (key: string) => `${name}.${key}`;

  return Sentry.startSpan(
    {
      name: step ? `${name}.${step}` : name,
      op: "journey",
      attributes: {
        // Provenance: records which tool specified this instrumentation. A
        // constant; safe to delete without breaking any query.
        "journey.instrumented_by": "sentry-instrument-journeys",
      },
    },
    async (span: Span) => {
      let reason: string | undefined;
      let explicit: string | undefined;

      const set = (attrs: Attrs) => {
        for (const [key, value] of Object.entries(attrs)) {
          if (value !== null && value !== undefined) span.setAttribute(prefix(key), value);
        }
      };
      set(attributes);

      const finish = (outcome: string, status?: number) => {
        if (!terminal) return;
        span.setAttribute(prefix("outcome"), outcome);
        if (outcome === "completed") return;
        const code =
          reason ??
          (status !== undefined ? DEFAULT_REASON[status] : undefined) ??
          (status !== undefined && status >= 500 ? "server_error" : "unknown");
        span.setAttribute(prefix("failure_reason"), code);
        if (outcome === "failed") span.setStatus({ code: 2, message: code });
      };

      const journey: Journey = {
        set,
        reason: (code) => { reason = code },
        end: (outcome, code) => {
          explicit = outcome;
          if (code) reason = code;
        },
        step: (stepName, stepFn) =>
          Sentry.startSpan({ name: prefix(stepName), op: "journey.step" }, stepFn),
      };

      try {
        const res = await fn(journey);
        finish(explicit ?? classify(res.status), res.status);
        return res;
      } catch (err) {
        reason ??= "unhandled_exception";
        finish("failed");
        throw err;
      }
    },
  );
}
