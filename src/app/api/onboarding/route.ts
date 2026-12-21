import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { getIronSession } from "iron-session";
import { cookies } from "next/headers";
import db from "@/lib/server/db";
import { sessionOptions, type SessionData } from "@/lib/server/session";
import { runJourney, type Journey } from "@/lib/server/journey";

function toHandle(displayName: string): string {
  return displayName
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 30);
}

/**
 * Terminal step of the `signup` journey, which begins when the OAuth callback
 * ends `signin` with `needs_onboarding`. Correlated across the two requests by
 * `signup.account_id` (the oauth_accounts row the callback created).
 */
export async function POST(req: NextRequest) {
  return runJourney({ journey: "signup", step: "onboarding" }, (journey) => onboard(journey, req));
}

async function onboard(journey: Journey, req: NextRequest) {
  const session = await getIronSession<SessionData>(await cookies(), sessionOptions);
  journey.set({ account_id: session.oauthAccountId });

  if (!session.oauthAccountId) {
    journey.reason("not_signed_in");
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }
  if (session.userId) {
    journey.reason("already_onboarded");
    return NextResponse.json({ error: "Already onboarded" }, { status: 400 });
  }

  const { displayName, boardId } =
    await req.json() as { displayName: string; boardId: string };

  if (!displayName?.trim() || !boardId) {
    journey.reason("missing_fields");
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  const handle = toHandle(displayName);
  if (handle.length < 2) {
    journey.reason("name_too_short");
    return NextResponse.json({ error: "Display name too short" }, { status: 400 });
  }

  // Re-check handle availability (client debounce is UX only — always verify server-side)
  const existing = await db("users").where({ handle }).first();
  if (existing) {
    journey.reason("name_taken");
    return NextResponse.json({ error: "That name is already taken" }, { status: 409 });
  }

  const board = await db("boards").where({ id: boardId }).first();
  if (!board) {
    journey.reason("invalid_board");
    return NextResponse.json({ error: "Invalid board" }, { status: 400 });
  }

  const oauthAccount = await db("oauth_accounts")
    .where({ id: session.oauthAccountId })
    .first();
  if (!oauthAccount) {
    journey.reason("account_missing");
    return NextResponse.json({ error: "OAuth account not found" }, { status: 400 });
  }

  journey.set({ home_board: board.name });

  // Create the user row
  await journey.step("create_user", () => db("users").insert({
    id:                   handle,
    handle,
    display_name:         displayName.trim(),
    avatar_color:         "bg-orange-500",
    bio:                  "",
    home_board:           board.name,
    home_board_angle:     40,
    email:                oauthAccount.email,
    profile_picture_url:  oauthAccount.profile_picture_url ?? null,
  }));

  // Attach the new account's identity to the request scope so this and any
  // later logs in the request carry user.id.
  Sentry.getIsolationScope().setUser({ id: handle });

  // Audit event: a new account was created (who, and when). Useful for tracing
  // signups and answering "when was this account set up?".
  Sentry.logger.info("User account created", {
    action: "create", resource: "user", user_id: handle,
  });

  // Link oauth_accounts → users
  await db("oauth_accounts")
    .where({ id: session.oauthAccountId })
    .update({ user_id: handle, updated_at: new Date() });

  // Promote the session to a fully authenticated state
  session.userId = handle;
  await session.save();

  return NextResponse.json({ ok: true });
}
