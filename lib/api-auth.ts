/** The front door for API-key requests (REST API and MCP).
 *
 *  Resolves `Authorization: Bearer trn_live_…` to its seat, then hands that seat to the SAME gate the
 *  website uses (openExportFor in lib/export-gate), through its `api` door. Every API route starts
 *  with openApi() and nothing else — there is no second place that decides what a key may see. */

import { NextResponse } from "next/server";
import { bearerToken, resolveApiKey } from "@/lib/api-keys";
import { openExportFor } from "@/lib/export-gate";
import type { PlanKey } from "@/lib/plans";

export type ApiCaller = {
  email: string; admin: boolean;
  /** Plan platform ceiling — pass to scopeFilters(). null = every platform. */
  scope: string[] | null;
  plan: PlanKey | null;
  keyId: string; keyPrefix: string;
};

/** JSON error in the API's one shape: `{ error: { code, message } }`. */
export function apiError(status: number, code: string, message: string, headers?: Record<string, string>) {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

const UNAUTHORISED = (message: string) =>
  apiError(401, "unauthorized", message, { "WWW-Authenticate": 'Bearer realm="terrain"' });

export async function openApi(req: Request): Promise<{ ok: false; response: NextResponse } | ({ ok: true } & ApiCaller)> {
  const token = bearerToken(req);
  if (!token) return { ok: false, response: UNAUTHORISED("Send your API key as 'Authorization: Bearer trn_live_…'. Create one under Account → API keys.") };

  const owner = await resolveApiKey(token).catch(() => null);
  if (!owner) return { ok: false, response: UNAUTHORISED("This API key isn't recognised or has been revoked.") };

  const open = await openExportFor(owner.email, { via: "api" });
  if (!open.ok) {
    // Re-shape the gate's web-style error ({ error: "…" }) into the API's error object.
    const body = await open.response.json().catch(() => ({})) as { error?: string; upgrade?: boolean };
    const code = body.upgrade ? "plan_required" : "forbidden";
    return { ok: false, response: apiError(open.response.status, code, body.error === "no_access" ? "Your subscription isn't active." : body.error ?? "Access denied.") };
  }
  return { ok: true, email: open.email, admin: open.admin, scope: open.scope, plan: open.plan, keyId: owner.keyId, keyPrefix: owner.prefix };
}
