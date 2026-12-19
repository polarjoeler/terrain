/** Full detail for one store (every field we know), for the lead drawer.
 *  GET /api/lead?domain=example.co.za — gated to a signed-in subscriber, and to the rows that
 *  subscriber could find in browse (published, visible market, within their plan's platforms). */

import { NextResponse } from "next/server";
import { currentUser, isAdmin } from "@/lib/auth";
import { getSubscriber, hasAccess } from "@/lib/subscriptions";
import { platformsFor } from "@/lib/plans";
import { getLeadDetail, type DetailViewer } from "@/lib/lead-detail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const email = await currentUser();
  if (!email) return NextResponse.json({ error: "Not authorised" }, { status: 401 });
  const admin = isAdmin(email);
  let viewer: DetailViewer = null;
  if (!admin) {
    const sub = await getSubscriber(email).catch(() => null);
    if (!hasAccess(sub)) return NextResponse.json({ error: "No access" }, { status: 403 });
    viewer = { platforms: platformsFor(sub?.plan) };
  }

  const domain = new URL(req.url).searchParams.get("domain")?.trim().toLowerCase();
  if (!domain) return NextResponse.json({ error: "domain required" }, { status: 400 });

  const detail = await getLeadDetail(domain, viewer).catch(() => null);
  if (!detail) return NextResponse.json({ error: "not found" }, { status: 404 });
  // Which fields an admin hand-locked is admin bookkeeping, not something a customer needs to see.
  return NextResponse.json({ ...detail, locked_fields: admin ? detail.locked_fields : null, canEdit: admin });
}
