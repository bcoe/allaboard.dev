/**
 * @jest-environment node
 */
jest.mock("@sentry/nextjs", () => {
  const spans: { name: string; op: string; attributes: Record<string, unknown>; status?: unknown }[] = [];
  return {
    __esModule: true,
    __spans: spans,
    startSpan: (
      options: { name: string; op: string; attributes?: Record<string, unknown> },
      cb: (s: unknown) => unknown,
    ) => {
      const record = { name: options.name, op: options.op, attributes: { ...options.attributes } as Record<string, unknown>, status: undefined as unknown };
      spans.push(record);
      return cb({
        setAttribute: (k: string, v: unknown) => { record.attributes[k] = v },
        setStatus: (s: unknown) => { record.status = s },
      });
    },
  };
});

import * as Sentry from "@sentry/nextjs";
import { runJourney } from "@/lib/server/journey";

type Recorded = { name: string; op: string; attributes: Record<string, unknown>; status?: unknown };
const spans = (Sentry as unknown as { __spans: Recorded[] }).__spans;
const last = () => spans[spans.length - 1];
const json = (status: number) => new Response("{}", { status });

beforeEach(() => { spans.length = 0 });

describe("runJourney", () => {
  it("names the span after the journey and stamps provenance", async () => {
    await runJourney({ journey: "tick" }, async () => json(201));
    expect(last()).toMatchObject({ name: "tick", op: "journey" });
    expect(last().attributes["journey.instrumented_by"]).toBe("sentry-instrument-journeys");
  });

  it("names a step span <journey>.<step>", async () => {
    await runJourney({ journey: "signin", step: "callback" }, async () => json(302));
    expect(last().name).toBe("signin.callback");
  });

  it("marks 2xx/3xx completed with no failure reason", async () => {
    await runJourney({ journey: "tick" }, async () => json(201));
    expect(last().attributes["tick.outcome"]).toBe("completed");
    expect(last().attributes["tick.failure_reason"]).toBeUndefined();
  });

  it("marks 4xx rejected, preferring the handler's reason over the status default", async () => {
    await runJourney({ journey: "tick" }, async (j) => { j.reason("invalid_rating"); return json(400) });
    expect(last().attributes).toMatchObject({ "tick.outcome": "rejected", "tick.failure_reason": "invalid_rating" });
    expect(last().status).toBeUndefined();
  });

  it("falls back to a scrub-safe default reason for an unnamed 401", async () => {
    await runJourney({ journey: "tick" }, async () => json(401));
    expect(last().attributes["tick.failure_reason"]).toBe("not_signed_in");
  });

  it("marks 5xx failed and errors the span", async () => {
    await runJourney({ journey: "tick" }, async (j) => { j.reason("db_error"); return json(500) });
    expect(last().attributes).toMatchObject({ "tick.outcome": "failed", "tick.failure_reason": "db_error" });
    expect(last().status).toEqual({ code: 2, message: "db_error" });
  });

  it("records a thrown error as failed, then rethrows it", async () => {
    await expect(runJourney({ journey: "tick" }, async () => { throw new Error("boom") })).rejects.toThrow("boom");
    expect(last().attributes).toMatchObject({ "tick.outcome": "failed", "tick.failure_reason": "unhandled_exception" });
  });

  it("lets end() override a status that does not tell the truth (a failure redirect)", async () => {
    await runJourney({ journey: "signin", step: "callback" }, async (j) => {
      j.end("failed", "state_mismatch");
      return json(307);
    });
    expect(last().attributes).toMatchObject({ "signin.outcome": "failed", "signin.failure_reason": "state_mismatch" });
  });

  it("sets no outcome on a non-terminal step", async () => {
    await runJourney({ journey: "signin", step: "start", terminal: false, attributes: { flow_id: "f1" } }, async () => json(307));
    expect(last().attributes["signin.flow_id"]).toBe("f1");
    expect(last().attributes["signin.outcome"]).toBeUndefined();
  });

  it("prefixes set() keys and skips null/undefined values", async () => {
    await runJourney({ journey: "logbook_import" }, async (j) => {
      j.set({ imported: 3, source: "aurora", missing: undefined, nothing: null });
      return json(200);
    });
    expect(last().attributes).toMatchObject({ "logbook_import.imported": 3, "logbook_import.source": "aurora" });
    expect(Object.keys(last().attributes)).not.toContain("logbook_import.missing");
    expect(Object.keys(last().attributes)).not.toContain("logbook_import.nothing");
  });

  it("runs step() inside a <journey>.<step> child span", async () => {
    await runJourney({ journey: "tick" }, async (j) => { await j.step("save", async () => 1); return json(201) });
    expect(spans.map((s) => [s.name, s.op])).toEqual([["tick", "journey"], ["tick.save", "journey.step"]]);
  });
});
