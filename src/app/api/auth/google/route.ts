import { NextRequest, NextResponse } from "next/server";
import { randomBytes, randomUUID } from "crypto";
import { runJourney } from "@/lib/server/journey";
import { SIGNIN_FLOW_COOKIE } from "@/lib/server/session";

export async function GET(req: NextRequest) {
  const flowId = randomUUID();
  // First step of the `signin` journey; the callback is where it ends, so this
  // span carries the flow ID but no outcome.
  return runJourney(
    { journey: "signin", step: "start", terminal: false, attributes: { flow_id: flowId } },
    async () => startGoogleSignin(req, flowId),
  );
}

async function startGoogleSignin(req: NextRequest, flowId: string) {
  const state = randomBytes(16).toString("hex");
  const { origin } = new URL(req.url);

  const params = new URLSearchParams({
    client_id:     process.env.GOOGLE_CLIENT_ID!,
    redirect_uri:  `${origin}/api/auth/callback`,
    response_type: "code",
    scope:         "openid email profile",
    state,
    access_type:   "offline",
    prompt:        "consent",
  });

  const response = NextResponse.redirect(
    `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
  );

  // Short-lived cookie used to verify the state param on return (CSRF protection)
  response.cookies.set("oauth_state", state, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge:   60 * 10, // 10 minutes
    path:     "/",
  });
  response.cookies.set(SIGNIN_FLOW_COOKIE, flowId, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge:   60 * 10,
    path:     "/",
  });

  return response;
}
