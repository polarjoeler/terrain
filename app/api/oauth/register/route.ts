/** POST /api/oauth/register — dynamic client registration (RFC 7591). Open, as MCP clients expect:
 *  registering grants nothing. A client is only an identity for the consent screen, and every token
 *  still needs a signed-in user to approve it. */

import { NextResponse } from "next/server";
import { registerClient, OAuthError } from "@/lib/oauth";
import { CORS, oauthError, preflight } from "@/lib/oauth-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return oauthError(new OAuthError("invalid_client_metadata", "Send the registration as JSON.")); }
  try {
    const c = await registerClient(body);
    return NextResponse.json({
      client_id: c.clientId,
      ...(c.clientSecret ? { client_secret: c.clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(c.createdAt.getTime() / 1000),
      client_name: c.clientName,
      redirect_uris: c.redirectUris,
      token_endpoint_auth_method: c.authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }, { status: 201, headers: { ...CORS, "Cache-Control": "no-store" } });
  } catch (e) {
    return oauthError(e);
  }
}
export const OPTIONS = preflight;
