/** The one shape every /api/v1 route runs through:
 *
 *    key → seat → plan (openApi)  →  rate limit  →  the handler  →  charge contact rows  →  log
 *
 *  A route supplies only the handler. Nothing here decides what a key may see; that stays in
 *  openApi (lib/api-auth) and the data functions (lib/api-v1). */

import { NextResponse, after } from "next/server";
import { openApi, apiError, type ApiCaller } from "@/lib/api-auth";
import { chargeExport } from "@/lib/export-gate";
import { hitRateLimit, logApiRequest } from "@/lib/api-usage";
import { ApiFail } from "@/lib/api-v1";

export type HandlerResult = {
  body: unknown;
  /** Rows returned (for the log). */
  rows?: number;
  /** Rows to charge against the monthly allowance: those returned WITH contact details. */
  charge?: number;
};

export async function apiRoute(
  req: Request,
  endpoint: string,
  handler: (caller: ApiCaller, url: URL) => Promise<HandlerResult>,
): Promise<NextResponse> {
  const t0 = Date.now();
  const caller = await openApi(req);
  if (!caller.ok) return caller.response;

  const log = (status: number, rows = 0, charged = 0) => {
    const write = () => logApiRequest({ keyId: caller.keyId, email: caller.email, endpoint, status, rows, charged, ms: Date.now() - t0 });
    // after() keeps the log write off the response path; outside a Next request (scripts, tests) it
    // throws, so just write.
    try { after(write); } catch { void write(); }
  };

  const rate = await hitRateLimit(caller.keyId);
  const rateHeaders = {
    "X-RateLimit-Limit": String(rate.limit),
    "X-RateLimit-Remaining": String(Math.max(0, rate.limit - rate.used)),
    "X-RateLimit-Reset": String(rate.resetSeconds),
  };
  if (!rate.ok) {
    log(429);
    return apiError(429, "rate_limited", `Rate limit is ${rate.limit} requests a minute per key. Retry in ${rate.resetSeconds}s.`,
      { ...rateHeaders, "Retry-After": String(rate.resetSeconds) });
  }

  let out: HandlerResult;
  try {
    out = await handler(caller, new URL(req.url));
  } catch (e) {
    if (e instanceof ApiFail) {
      log(e.status);
      return apiError(e.status, e.code, e.message,
        e.retryAfter ? { ...rateHeaders, "Retry-After": String(e.retryAfter) } : rateHeaders);
    }
    console.error(`api ${endpoint}:`, e);
    log(500);
    return apiError(500, "internal", "Something went wrong on our side. Retry shortly.", rateHeaders);
  }

  const charge = out.charge ?? 0;
  let remaining: number | null = null;
  if (charge > 0) {
    const c = await chargeExport(caller.email, caller.admin, charge);
    if (!c.ok) {
      log(403, out.rows ?? 0, 0);
      return apiError(403, "quota_exceeded", "This month's contact-row allowance is used up. Search without include=contacts, or wait for the new month.", rateHeaders);
    }
    remaining = c.remaining;
  }
  log(200, out.rows ?? 0, charge);
  return NextResponse.json(out.body, {
    headers: {
      ...rateHeaders,
      ...(charge > 0 ? { "X-Rows-Charged": String(charge), "X-Rows-Remaining": remaining == null ? "unmetered" : String(remaining) } : {}),
    },
  });
}

/** `include=contacts` (also accepts a comma list for later additions). */
export function wantsContacts(url: URL): boolean {
  const inc = url.searchParams.getAll("include").flatMap((v) => v.split(",")).map((v) => v.trim());
  const bad = inc.filter((v) => v && v !== "contacts");
  if (bad.length) throw new ApiFail(400, "bad_request", `include supports only 'contacts' (got '${bad[0]}').`);
  return inc.includes("contacts");
}
