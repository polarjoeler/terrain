/** POST /api/oauth/token — swap an authorization code (with its PKCE verifier) or a refresh token for
 *  tokens. Form-encoded per RFC 6749; JSON is accepted too, since some clients send it. */

import { NextResponse } from "next/server";
import { originFromRequest } from "@/lib/auth";
import { exchange } from "@/lib/oauth";
import { CORS, oauthError, preflight } from "@/lib/oauth-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function basicAuth(req: Request): { id: string; secret: string } | null {
  const m = /^Basic\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const i = decoded.indexOf(":");
  if (i < 0) return null;
  return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
}

export async function POST(req: Request) {
  try {
    const type = req.headers.get("content-type") ?? "";
    const form = type.includes("application/json")
      ? new URLSearchParams(Object.entries((await req.json()) as Record<string, string>).map(([k, v]) => [k, String(v)]))
      : new URLSearchParams(await req.text());
    const tokens = await exchange(form, basicAuth(req), originFromRequest(req));
    return NextResponse.json(tokens, { headers: { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" } });
  } catch (e) {
    return oauthError(e);
  }
}
export const OPTIONS = preflight;
