/** POST /api/oauth/authorize — the consent form's decision. Re-validates the whole request (the form's
 *  hidden fields are just the original query string), requires the session, re-checks the plan, then
 *  sends the user back to the app with a code (or access_denied). */

import { NextResponse } from "next/server";
import { currentUser, isAdmin, originFromRequest } from "@/lib/auth";
import { getSubscriber } from "@/lib/subscriptions";
import { apiEntitlement } from "@/lib/api-keys";
import { deniedRedirect, issueCode, parseAuthorize } from "@/lib/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const page = (msg: string, status = 400) =>
  new NextResponse(`<!doctype html><meta charset="utf-8"><title>Terrain</title><p style="font-family:system-ui;padding:2rem">${msg}</p>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

export async function POST(req: Request) {
  const origin = originFromRequest(req);
  // The session cookie is SameSite=Lax, so a cross-site POST arrives without it anyway; checking
  // Origin as well means a forged approval fails even if that ever changes.
  // Compared by host: behind a proxy the scheme we infer and the one the browser reports can differ.
  const from = req.headers.get("origin");
  let sameSite = true;
  try { sameSite = !from || new URL(from).host === new URL(origin).host; } catch { sameSite = false; }
  if (!sameSite) return page("This approval didn't come from Terrain's own page, so it was ignored.", 403);

  const form = await req.formData();
  const decision = form.get("decision");
  const params = new URLSearchParams();
  for (const [k, v] of form.entries()) if (k !== "decision" && typeof v === "string") params.set(k, v);

  const parsed = await parseAuthorize(params, origin);
  if (!parsed.ok) return "redirect" in parsed ? NextResponse.redirect(parsed.redirect, 303) : page(parsed.show);

  if (decision !== "allow") return NextResponse.redirect(deniedRedirect(parsed.req, origin), 303);

  const email = await currentUser();
  if (!email) return NextResponse.redirect(`${origin}/login?next=${encodeURIComponent(`/oauth/authorize?${params.toString()}`)}`, 303);
  const sub = isAdmin(email) ? null : await getSubscriber(email).catch(() => null);
  if (!apiEntitlement(sub, isAdmin(email)).allowed) return NextResponse.redirect(deniedRedirect(parsed.req, origin), 303);

  return NextResponse.redirect(await issueCode(parsed.req, email, origin), 303);
}
