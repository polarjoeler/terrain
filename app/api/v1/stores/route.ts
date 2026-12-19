/** GET /api/v1/stores — search stores. Filters as query params (see /api/v1/openapi.json), sort,
 *  limit ≤ 100, cursor paging. Contact details only with include=contacts, and those rows are charged. */

import { apiRoute, wantsContacts } from "@/lib/api-route";
import { parseFilters, searchParamsToInput, searchStores, SEARCH_PARAMS } from "@/lib/api-v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return apiRoute(req, "stores", async (caller, url) => {
    const sp = url.searchParams;
    const filters = parseFilters(searchParamsToInput(sp), { allow: SEARCH_PARAMS });
    const contacts = wantsContacts(url);
    const limit = sp.has("limit") ? Number(sp.get("limit")) : undefined;
    const r = await searchStores(caller, filters, { limit, cursor: sp.get("cursor"), sort: sp.get("sort") ?? undefined, contacts });
    return {
      body: { data: r.data, next_cursor: r.next_cursor, total: r.total, rows_charged: r.contactRows },
      rows: r.data.length,
      charge: r.contactRows,
    };
  });
}
