/** RFC 8414 authorization-server metadata: where MCP clients register, send users to sign in, and get tokens. */

import { NextResponse } from "next/server";
import { originFromRequest } from "@/lib/auth";
import { CORS, authorizationServerMetadata, preflight } from "@/lib/oauth-http";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return NextResponse.json(authorizationServerMetadata(originFromRequest(req)), { headers: { ...CORS, "Cache-Control": "public, max-age=3600" } });
}
export const OPTIONS = preflight;
