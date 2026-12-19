/** GET /api/v1/openapi.json — the API description. Public: no key needed. */

import { NextResponse } from "next/server";
import { openApiSpec } from "@/lib/api-openapi";

export const dynamic = "force-static";

export function GET() {
  return NextResponse.json(openApiSpec(), { headers: { "Access-Control-Allow-Origin": "*" } });
}
