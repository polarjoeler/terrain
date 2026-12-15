/** GET /api/v1/me — who this API key is, its plan and this month's usage.
 *  The cheapest authenticated call: use it to check a key works. */

import { NextResponse } from "next/server";
import { openApi } from "@/lib/api-auth";
import { getSubscriber, usageFor } from "@/lib/subscriptions";
import { planOf } from "@/lib/plans";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const caller = await openApi(req);
  if (!caller.ok) return caller.response;

  const sub = caller.admin ? null : await getSubscriber(caller.email).catch(() => null);
  const u = usageFor(sub);
  return NextResponse.json({
    email: caller.email,
    key: { prefix: caller.keyPrefix },
    plan: caller.admin ? { key: "admin", label: "Admin" } : { key: u.plan.key, label: planOf(sub?.plan).label },
    platforms: caller.scope ?? "all",
    usage: caller.admin ? null : { month: new Date().toISOString().slice(0, 7), rowsUsed: u.used, rowLimit: u.limit, rowsRemaining: u.remaining },
  });
}
