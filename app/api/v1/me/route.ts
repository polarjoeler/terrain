/** GET /api/v1/me — who this API key is, its plan, this month's usage and the rate limit.
 *  The cheapest authenticated call: use it to check a key works. */

import { apiRoute } from "@/lib/api-route";
import { getSubscriber, usageFor } from "@/lib/subscriptions";
import { planOf } from "@/lib/plans";
import { currentMinuteUsage, RATE_PER_MINUTE } from "@/lib/api-usage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return apiRoute(req, "me", async (caller) => {
    const sub = caller.admin ? null : await getSubscriber(caller.email).catch(() => null);
    const u = usageFor(sub);
    const used = await currentMinuteUsage(caller.keyId).catch(() => 0);
    return {
      body: {
        email: caller.email,
        key: { prefix: caller.keyPrefix },
        plan: caller.admin ? { key: "admin", label: "Admin" } : { key: u.plan.key, label: planOf(sub?.plan).label },
        platforms: caller.scope ?? "all",
        usage: caller.admin ? null : { month: new Date().toISOString().slice(0, 7), rowsUsed: u.used, rowLimit: u.limit, rowsRemaining: u.remaining },
        rateLimit: { perMinute: RATE_PER_MINUTE, usedThisMinute: used },
      },
    };
  });
}
