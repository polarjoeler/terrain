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

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  const caller = await openApi(req);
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
    { status: 405, headers: { Allow: "POST", "Content-Type": "application/json" } });

export const GET = notAllowed;
export const DELETE = notAllowed;
