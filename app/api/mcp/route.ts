/** POST /api/mcp — Terrain's MCP server (Streamable HTTP, stateless, JSON responses).
 *
 *  Same front door as the REST API: the bearer key goes through openApi (Partner plan, active seat)
 *  and the per-key rate limit before any MCP message is read. Each request builds a fresh server
 *  bound to that caller (lib/mcp-server), so there's no session to store between requests.
 *
 *  GET (a server-to-client event stream) and DELETE (ending a session) have no meaning without
 *  sessions, so they answer 405, which the protocol allows. */

import { NextResponse } from "next/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { openApi, apiError } from "@/lib/api-auth";
import { hitRateLimit } from "@/lib/api-usage";
import { buildMcpServer } from "@/lib/mcp-server";

// Browser-based MCP clients need CORS, and must be able to read WWW-Authenticate to find the sign-in
// flow. Auth is a bearer token, never a cookie, so a wildcard origin exposes nothing.
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, Retry-After",
};
function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  return withCors(await handle(req));
}

async function handle(req: Request): Promise<Response> {
  const caller = await openApi(req, { oauth: true });
  if (!caller.ok) return caller.response;

  const rate = await hitRateLimit(caller.keyId);
  if (!rate.ok) {
    return apiError(429, "rate_limited", `Rate limit is ${rate.limit} requests a minute per key. Retry in ${rate.resetSeconds}s.`,
      { "Retry-After": String(rate.resetSeconds) });
  }

  const server = buildMcpServer(caller);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close().catch(() => {});
  }
}

const notAllowed = () =>
  new NextResponse(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless; use POST." }, id: null }),
    { status: 405, headers: { ...CORS, Allow: "POST", "Content-Type": "application/json" } });

export const GET = notAllowed;
export const DELETE = notAllowed;
export const OPTIONS = () => new NextResponse(null, { status: 204, headers: CORS });
