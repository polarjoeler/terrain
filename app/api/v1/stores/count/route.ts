/** GET /api/v1/stores/count — how many stores match a filter. Free; same filters as /stores. */

import { apiRoute } from "@/lib/api-route";
import { countStores, parseFilters, searchParamsToInput } from "@/lib/api-v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return apiRoute(req, "stores/count", async (caller, url) => {
    const filters = parseFilters(searchParamsToInput(url.searchParams));
    const r = await countStores(caller, filters);
    return { body: { count: r.count } };
  });
}
