/** RFC 9728 protected-resource metadata for /api/mcp. Served at the root and at the path-suffixed
 *  address (/.well-known/oauth-protected-resource/api/mcp); MCP clients try one or the other. */

import { NextResponse } from "next/server";
import { originFromRequest } from "@/lib/auth";
import { CORS, preflight, protectedResourceMetadata } from "@/lib/oauth-http";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return NextResponse.json(protectedResourceMetadata(originFromRequest(req)), { headers: { ...CORS, "Cache-Control": "public, max-age=3600" } });
}
export const OPTIONS = preflight;
