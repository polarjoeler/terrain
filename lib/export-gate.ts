/** One gate for every export surface.
 *
 *  Exports used to be gated in each route, which is how /api/explore-export shipped with the
 *  anti-sharing check but no quota and no platform ceiling, while the metered copy sat in an
 *  /api/export nothing called. Any new export surface should call these two functions and
 *  nothing else — there is no third place to forget.
 *
 *  Two stages, because the row count isn't known until the query runs:
 *    openExport()   — identity, access, sharing gate, platform ceiling  (before the query)
 *    chargeExport() — reserve the rows against the monthly quota        (after the count)
 *  Charging after the count means a customer is never billed rows the filter didn't return.
 *
 *  A CSV download is atomic, so it can afford to REFUSE a request that exceeds the month's
 *  allowance. A push to an outreach tool is not: it half-delivers, and a customer whose 12,000
 *  matched leads are refused outright learns nothing useful. So push surfaces additionally call
 *  remainingAllowance() to clamp the query up front, and charge afterwards for what the provider
 *  actually accepted. Both still go through this module — there is still no third place.
 */
import { NextResponse } from "next/server";
import { currentUser, isAdmin } from "@/lib/auth";
import { consumeExportQuota, exportEntitlement, getSubscriber, hasAccess, usageFor } from "@/lib/subscriptions";
import { platformsFor, resolvePlan, type PlanKey } from "@/lib/plans";
import { sharingGate } from "@/lib/sessions";
import { apiEntitlement } from "@/lib/api-keys";
import type { BrowseFilters } from "@/lib/browse";

type Denied = { ok: false; response: NextResponse };
/** `plan` is null for admins, matching `scope: null` — "no plan ceiling applies". Returned so a
 *  surface with its own entitlement (Connections) can check it without a second subscriber read. */
type Opened = { ok: true; email: string; admin: boolean; scope: string[] | null; plan: PlanKey | null };

/** Which door a request came through. `web` = a signed-in browser session (cookie); `api` = an API
 *  key (REST API or MCP), already resolved to its seat by lib/api-auth. */
export type ExportVia = "web" | "api";

/** Access + anti-sharing + the plan's platform ceiling, for the signed-in browser session.
 *  Admins export unscoped. */
export async function openExport(): Promise<Denied | Opened> {
  const email = await currentUser();
  if (!email) {
    return { ok: false, response: NextResponse.json({ error: "Not signed in" }, { status: 401 }) };
  }
  return openExportFor(email, { via: "web" });
}

/** The gate itself, for an identity the caller has already established — a session cookie
 *  (openExport) or an API key (lib/api-auth). One function, so the website and the API cannot
 *  disagree about what a seat may take.
 *
 *  The two doors differ in exactly two places:
 *    - `api` also requires the plan's API entitlement (Partner, not on trial).
 *    - `web` runs the device-count sharing gate. An API key has no browser session to count, so it
 *      skips that; keys are capped per seat and rate-limited instead. */
export async function openExportFor(email: string, opts: { via: ExportVia }): Promise<Denied | Opened> {
  const admin = isAdmin(email);
  let scope: string[] | null = null;
  let plan: PlanKey | null = null;
  if (!admin) {
    const sub = await getSubscriber(email).catch(() => null);
    if (!hasAccess(sub)) {
      return { ok: false, response: NextResponse.json({ error: "no_access" }, { status: 403 }) };
    }
    // The API door is checked first so a Leads/Intelligence key hears "API is on Partner", not an
    // unrelated export refusal.
    if (opts.via === "api") {
      const api = apiEntitlement(sub, false);
      if (!api.allowed) {
        return { ok: false, response: NextResponse.json({ error: api.reason, upgrade: api.upgrade }, { status: 403 }) };
      }
    }
    // Whether a trial may export, and how much, is exportEntitlement's call — not this gate's. A
    // trial on an unmetered plan exports at the entry tier's monthly cap; a trial on a metered one
    // is refused, because that cap is the paid product. Deciding it there rather than here is the
    // point: consumeExportQuota meters against the same answer, so the button, the CSV door and the
    // Sheets door cannot disagree about one seat.
    const ent = exportEntitlement(sub);
    if (!ent.allowed) {
      return {
        ok: false,
        response: NextResponse.json({ error: ent.reason, trial: ent.trial }, { status: 403 }),
      };
    }
    scope = platformsFor(sub?.plan);
    plan = resolvePlan(sub?.plan);
  }
  if (opts.via === "api") return { ok: true, email, admin, scope, plan };

  // Anti-sharing: block bulk export when the seat is signed in from too many devices at once
  // (the classic shared-login signal). Browsing stays open; only exfiltration is gated.
  const gate = await sharingGate(email);
  if (!gate.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `This account is signed in from ${gate.ips} locations (limit ${gate.cap}). Sign out other devices, or contact us to add seats.`, sharing: true },
        { status: 403 },
      ),
    };
  }

  return { ok: true, email, admin, scope, plan };
}

/** Apply the plan's platform ceiling to whatever the client asked for. `planPlatforms` is
 *  intersected with any client `platform` filter in buildWhere, so this can only narrow. */
export const scopeFilters = (f: BrowseFilters, scope: string[] | null): BrowseFilters =>
  scope ? { ...f, planPlatforms: scope } : f;

/** Rows left this month, for surfaces that must CLAMP rather than refuse (see the header).
 *  null = unmetered, so the caller imposes only its own delivery ceiling. */
export async function remainingAllowance(email: string, admin: boolean): Promise<number | null> {
  if (admin) return null;
  const sub = await getSubscriber(email).catch(() => null);
  return usageFor(sub).remaining;
}

/** Reserve `rows` against the monthly allowance. Unmetered plans are counted, never refused. */
export async function chargeExport(
  email: string,
  admin: boolean,
  rows: number,
): Promise<Denied | { ok: true; remaining: number | null; limit: number | null }> {
  if (admin) return { ok: true, remaining: null, limit: null };
  const quota = await consumeExportQuota(email, rows);
  if (!quota.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: quota.reason, remaining: quota.remaining, limit: quota.limit, quota: true },
        { status: 403 },
      ),
    };
  }
  return { ok: true, remaining: quota.remaining, limit: quota.limit };
}
