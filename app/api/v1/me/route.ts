/** GET /api/v1/me — who this API key is, its plan, this month's usage and the rate limit.
 *  The cheapest authenticated call: use it to check a key works. */

import { apiRoute } from "@/lib/api-route";
import { accountInfo } from "@/lib/api-v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return apiRoute(req, "me", async (caller) => ({ body: await accountInfo(caller) }));
}
