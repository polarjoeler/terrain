/** HTTP helpers shared by the OAuth routes: discovery documents, CORS, RFC 6749 error bodies. */

import { NextResponse } from "next/server";
import { OAuthError, SCOPE, mcpResource } from "./oauth";

/** Discovery, registration and token calls may come from browser-based MCP clients. Bearer tokens,
 *  not cookies, so a wildcard origin exposes nothing. */
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
};

export const preflight = () => new NextResponse(null, { status: 204, headers: CORS });

export function oauthError(e: unknown): NextResponse {
  const err = e instanceof OAuthError ? e : new OAuthError("server_error", "Something went wrong. Try again.", 500);
  if (!(e instanceof OAuthError)) console.error("oauth:", e);
  return NextResponse.json({ error: err.error, error_description: err.description },
    { status: err.status, headers: { ...CORS, "Cache-Control": "no-store" } });
}

/** RFC 9728: what protects /api/mcp and where to get a token for it. */
export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResource(origin),
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Terrain",
    resource_documentation: `${origin}/docs/mcp`,
  };
}

/** RFC 8414: how to talk to Terrain's authorization server. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${origin}/docs/mcp`,
  };
}
