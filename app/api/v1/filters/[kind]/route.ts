/** GET /api/v1/filters/{kind} — the most common values of one filter (top 40 by store count), so a
 *  caller (or an AI) can use real app / payment / platform names instead of guessing. Optional
 *  country / platform narrow the list. Free. */

import { apiRoute } from "@/lib/api-route";
import { filterValues, parseFilters, searchParamsToInput, ApiFail } from "@/lib/api-v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params;
  return apiRoute(req, "filters/{kind}", async (caller, url) => {
    const input = searchParamsToInput(url.searchParams);
    const extra = Object.keys(input).filter((k) => k !== "country" && k !== "platform");
    if (extra.length) throw new ApiFail(400, "bad_request", `Only country and platform narrow filter values (got '${extra[0]}').`);
    const values = await filterValues(caller, kind, parseFilters(input));
    return { body: { kind, data: values } };
  });
}
