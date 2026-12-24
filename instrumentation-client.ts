import * as Sentry from "@sentry/nextjs";
import "./sentry.client.config";
import { initOtelMetrics } from "@/lib/otelMetrics";

initOtelMetrics();

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
