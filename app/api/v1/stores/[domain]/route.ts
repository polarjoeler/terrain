/** GET /api/v1/stores/{domain} — everything visible about one store. include=contacts adds its
 *  contact details and charges one row when it has any. 404 for a store the key can't see, so its
 *  existence isn't confirmed either. */

import { apiRoute, wantsContacts } from "@/lib/api-route";
import { ApiFail, getStore } from "@/lib/api-v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ domain: string }> }) {
  const { domain } = await params;
  return apiRoute(req, "stores/{domain}", async (caller, url) => {
    const r = await getStore(caller, decodeURIComponent(domain), { contacts: wantsContacts(url) });
    if (!r) throw new ApiFail(404, "not_found", `No store '${domain}' in your plan's data.`);
    return { body: { data: r.store }, rows: 1, charge: r.contactRows };
  });
}
