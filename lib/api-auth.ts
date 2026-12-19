/** The front door for API-key requests (REST API and MCP).
 *
 *  Resolves `Authorization: Bearer trn_live_…` to its seat, then hands that seat to the SAME gate the
 *  website uses (openExportFor in lib/export-gate), through its `api` door. Every API route starts
 *  with openApi() and nothing else — there is no second place that decides what a key may see. */

import { NextResponse } from "next/server";
import { bearerToken, resolveApiKey } from "@/lib/api-keys";
import { resolveAccessToken, resourceMetadataUrl } from "@/lib/oauth";
import { originFromRequest } from "@/lib/auth";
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

/** `oauth`: also accept OAuth access tokens (the MCP server only; tokens are issued for it), and
 *  point 401s at the protected-resource metadata so a connector UI can start the sign-in flow. */
export async function openApi(req: Request, opts: { oauth?: boolean } = {}): Promise<{ ok: false; response: NextResponse } | ({ ok: true } & ApiCaller)> {
  const challenge = (error?: string) => {
    const parts = ['Bearer realm="terrain"'];
    if (opts.oauth) parts.push(`resource_metadata="${resourceMetadataUrl(originFromRequest(req))}"`);
    if (error) parts.push(`error="${error}"`);
    return parts.join(", ");
  };
  const unauthorised = (message: string, error?: string) =>
    apiError(401, "unauthorized", message, { "WWW-Authenticate": challenge(error) });

  const token = bearerToken(req);
  if (!token) {
    return { ok: false, response: unauthorised(opts.oauth
      ? "Connect through your app's connector setup (it signs you in), or send an API key as 'Authorization: Bearer trn_live_…'."
      : "Send your API key as 'Authorization: Bearer trn_live_…'. Create one under Account → API keys.") };
  }

  let owner: { keyId: string; email: string; prefix: string } | null = null;
  if (opts.oauth && token.startsWith("trn_oat_")) {
    const t = await resolveAccessToken(token).catch(() => null);
    if (!t) return { ok: false, response: unauthorised("This sign-in has expired or was disconnected. Reconnect the app.", "invalid_token") };
    // Rate limits and the request log key on the grant, so each connected app is counted on its own.
    owner = { keyId: `oauth:${t.grantId}`, email: t.email, prefix: `oauth:${t.clientName}` };
  } else {
    owner = await resolveApiKey(token).catch(() => null);
    if (!owner) return { ok: false, response: unauthorised("This API key isn't recognised or has been revoked.", "invalid_token") };
  }

  const open = await openExportFor(owner.email, { via: "api" });
  if (!open.ok) {
    // Re-shape the gate's web-style error ({ error: "…" }) into the API's error object.
    const body = await open.response.json().catch(() => ({})) as { error?: string; upgrade?: boolean };
    const code = body.upgrade ? "plan_required" : "forbidden";
    return { ok: false, response: apiError(open.response.status, code, body.error === "no_access" ? "Your subscription isn't active." : body.error ?? "Access denied.") };
  }
  return { ok: true, email: open.email, admin: open.admin, scope: open.scope, plan: open.plan, keyId: owner.keyId, keyPrefix: owner.prefix };
}
