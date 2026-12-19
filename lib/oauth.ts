/** OAuth 2.1 for the MCP server, so claude.ai, ChatGPT and other connector UIs can add Terrain by
 *  signing in rather than pasting an API key.
 *
 *  Terrain is both the authorization server and the resource server. The flow, per the MCP
 *  authorization spec:
 *    1. The client finds us via /.well-known/oauth-protected-resource → /.well-known/oauth-authorization-server.
 *    2. It registers itself (dynamic client registration, /api/oauth/register) and gets a client_id.
 *    3. It sends the user to /oauth/authorize (PKCE S256, required). The user signs in with the normal
 *       magic link if needed, and approves on our consent page.
 *    4. It swaps the code for tokens at /api/oauth/token, then calls /api/mcp with the access token.
 *
 *  Tokens: a 1-hour access token and a 30-day refresh token that rotates on every use. Both are stored
 *  as SHA-256 only, like API keys. Each approval is a "grant", which the user sees and can revoke under
 *  Account. Presenting a refresh token that was already used revokes the whole grant: that only happens
 *  when a token was copied.
 *
 *  A token carries no plan of its own. Every MCP request still goes through openExportFor's API door,
 *  so a lapsed subscription or a move off Partner turns connected apps off the same way it does keys. */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { db as sharedDb } from "./db";
import { randomBase62 } from "./api-keys";

function db() {
  return sharedDb();
}

export const ACCESS_TTL_S = 60 * 60;            // 1 hour
export const REFRESH_TTL_S = 30 * 24 * 60 * 60; // 30 days
const CODE_TTL_S = 5 * 60;                      // authorization codes: 5 minutes, single use
export const SCOPE = "terrain";

const ACCESS_PREFIX = "trn_oat_";
const REFRESH_PREFIX = "trn_ort_";
const CODE_PREFIX = "trn_oac_";

const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const norm = (email: string) => email.trim().toLowerCase();

let _ensured: Promise<void> | null = null;
function ensure(): Promise<void> {
  return (_ensured ??= (async () => {
    const sql = db();
    await sql`CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY, secret_hash TEXT, client_name TEXT NOT NULL,
      redirect_uris TEXT[] NOT NULL, auth_method TEXT NOT NULL DEFAULT 'none',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, owner_email TEXT NOT NULL,
      redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, resource TEXT,
      expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ)`;
    await sql`CREATE TABLE IF NOT EXISTS oauth_grants (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, owner_email TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_oauth_grants_owner ON oauth_grants(owner_email)`;
    await sql`CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, kind TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id)`;
  })().catch((e) => { _ensured = null; throw e; }));
}

/** An OAuth error in RFC 6749's shape. */
export class OAuthError extends Error {
  constructor(public error: string, public description: string, public status = 400) {
    super(description);
  }
}

/* ---- URLs ------------------------------------------------------------------------------------- */

/** The MCP server's canonical URL on this origin: what tokens are issued for (RFC 8707 resource). */
export const mcpResource = (origin: string) => `${origin}/api/mcp`;
export const resourceMetadataUrl = (origin: string) => `${origin}/.well-known/oauth-protected-resource/api/mcp`;

/** A `resource` the client sent must name our MCP server. Absent is fine (older clients). */
export function checkResource(resource: string | null | undefined, origin: string): string | null {
  if (!resource) return null;
  const want = mcpResource(origin);
  if (resource.replace(/\/+$/, "") !== want) {
    throw new OAuthError("invalid_target", `This server only issues tokens for ${want}.`);
  }
  return want;
}

/** Redirect URIs a client may register: https anywhere, or http on the loopback interface only
 *  (desktop and CLI clients listen on localhost). No fragments, no credentials in the URL. */
export function validRedirectUri(u: string): boolean {
  let url: URL;
  try { url = new URL(u); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/* ---- clients (dynamic registration, RFC 7591) ------------------------------------------------- */

export type OAuthClient = { clientId: string; clientName: string; redirectUris: string[]; authMethod: string };

export async function registerClient(input: {
  redirect_uris?: unknown; client_name?: unknown; token_endpoint_auth_method?: unknown;
  grant_types?: unknown; response_types?: unknown;
}): Promise<OAuthClient & { clientSecret: string | null; createdAt: Date }> {
  const uris = Array.isArray(input.redirect_uris) ? input.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10) throw new OAuthError("invalid_redirect_uri", "Register 1–10 redirect_uris.");
  const bad = uris.find((u) => u.length > 500 || !validRedirectUri(u));
  if (bad) throw new OAuthError("invalid_redirect_uri", `Redirect URI not allowed: ${bad.slice(0, 120)}. Use https, or http on localhost.`);
  const method = input.token_endpoint_auth_method == null ? "none" : String(input.token_endpoint_auth_method);
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
    throw new OAuthError("invalid_client_metadata", "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.");
  }
  const grants = Array.isArray(input.grant_types) ? input.grant_types.map(String) : ["authorization_code"];
  if (grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    throw new OAuthError("invalid_client_metadata", "Only authorization_code and refresh_token grants are supported.");
  }
  const responses = Array.isArray(input.response_types) ? input.response_types.map(String) : ["code"];
  if (responses.some((r) => r !== "code")) throw new OAuthError("invalid_client_metadata", "Only response_type code is supported.");

  const name = (typeof input.client_name === "string" && input.client_name.trim() ? input.client_name.trim() : "An app").slice(0, 80);
  const clientId = `trn_client_${randomBase62(24)}`;
  const secret = method === "none" ? null : `trn_cs_${randomBase62(40)}`;
  await ensure();
  const [r] = await db()<{ created_at: Date }[]>`
    INSERT INTO oauth_clients (client_id, secret_hash, client_name, redirect_uris, auth_method)
    VALUES (${clientId}, ${secret ? hash(secret) : null}, ${name}, ${uris}, ${method})
    RETURNING created_at`;
  return { clientId, clientName: name, redirectUris: uris, authMethod: method, clientSecret: secret, createdAt: r.created_at };
}

export async function getClient(clientId: string | null | undefined): Promise<OAuthClient | null> {
  if (!clientId || !clientId.startsWith("trn_client_") || clientId.length > 60) return null;
  await ensure();
  const [r] = await db()<{ client_id: string; client_name: string; redirect_uris: string[]; auth_method: string }[]>`
    SELECT client_id, client_name, redirect_uris, auth_method FROM oauth_clients WHERE client_id = ${clientId}`;
  return r ? { clientId: r.client_id, clientName: r.client_name, redirectUris: r.redirect_uris, authMethod: r.auth_method } : null;
}

/** Confidential clients must prove their secret at the token endpoint; public ones (method none) can't. */
async function authenticateClient(clientId: string, secret: string | null): Promise<OAuthClient> {
  await ensure();
  const [r] = await db()<{ client_id: string; client_name: string; redirect_uris: string[]; auth_method: string; secret_hash: string | null }[]>`
    SELECT client_id, client_name, redirect_uris, auth_method, secret_hash FROM oauth_clients WHERE client_id = ${clientId}`;
  if (!r) throw new OAuthError("invalid_client", "Unknown client.", 401);
  if (r.auth_method !== "none") {
    const ok = secret && r.secret_hash && timingSafeEqual(Buffer.from(hash(secret)), Buffer.from(r.secret_hash));
    if (!ok) throw new OAuthError("invalid_client", "Client authentication failed.", 401);
  }
  return { clientId: r.client_id, clientName: r.client_name, redirectUris: r.redirect_uris, authMethod: r.auth_method };
}

/* ---- authorization codes ---------------------------------------------------------------------- */

export type AuthorizeRequest = {
  client: OAuthClient; redirectUri: string; state: string | null;
  codeChallenge: string; resource: string | null;
};

/** Validate an /oauth/authorize request. Errors about the client or redirect URI must be shown to the
 *  user, never redirected (the redirect target can't be trusted yet); `redirectable` errors may go
 *  back to the client. */
export async function parseAuthorize(p: URLSearchParams, origin: string): Promise<
  { ok: true; req: AuthorizeRequest } | { ok: false; show: string } | { ok: false; redirect: string }
> {
  const client = await getClient(p.get("client_id"));
  if (!client) return { ok: false, show: "This app isn't registered with Terrain. Remove the connector and add it again." };
  const redirectUri = p.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : "");
  if (!client.redirectUris.includes(redirectUri)) return { ok: false, show: "This app asked to return to an address it didn't register, so Terrain stopped here." };

  const state = p.get("state");
  const back = (error: string, description: string) => {
    const u = new URL(redirectUri);
    u.searchParams.set("error", error);
    u.searchParams.set("error_description", description);
    if (state) u.searchParams.set("state", state);
    u.searchParams.set("iss", origin);
    return { ok: false as const, redirect: u.toString() };
  };
  if (p.get("response_type") !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  const challenge = p.get("code_challenge") ?? "";
  if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return back("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  }
  let resource: string | null;
  try { resource = checkResource(p.get("resource"), origin); }
  catch (e) { return back("invalid_target", (e as Error).message); }
  return { ok: true, req: { client, redirectUri, state, codeChallenge: challenge, resource } };
}

/** The user approved: mint a single-use code and return the URL to send them back to. */
export async function issueCode(req: AuthorizeRequest, email: string, origin: string): Promise<string> {
  await ensure();
  const code = CODE_PREFIX + randomBase62(40);
  await db()`
    INSERT INTO oauth_codes (code_hash, client_id, owner_email, redirect_uri, code_challenge, resource, expires_at)
    VALUES (${hash(code)}, ${req.client.clientId}, ${norm(email)}, ${req.redirectUri}, ${req.codeChallenge}, ${req.resource},
            now() + ${CODE_TTL_S} * interval '1 second')`;
  if (Math.random() < 0.05) await db()`DELETE FROM oauth_codes WHERE expires_at < now() - interval '1 day'`.catch(() => {});
  const u = new URL(req.redirectUri);
  u.searchParams.set("code", code);
  if (req.state) u.searchParams.set("state", req.state);
  u.searchParams.set("iss", origin);
  return u.toString();
}

export function deniedRedirect(req: AuthorizeRequest, origin: string): string {
  const u = new URL(req.redirectUri);
  u.searchParams.set("error", "access_denied");
  u.searchParams.set("error_description", "The user declined.");
  if (req.state) u.searchParams.set("state", req.state);
  u.searchParams.set("iss", origin);
  return u.toString();
}

/* ---- tokens ----------------------------------------------------------------------------------- */

export type TokenResponse = {
  access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string;
};

async function mintTokens(grantId: string): Promise<TokenResponse> {
  const access = ACCESS_PREFIX + randomBase62(40);
  const refresh = REFRESH_PREFIX + randomBase62(40);
  const sql = db();
  await sql`
    INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES
      (${hash(access)}, ${grantId}, 'access', now() + ${ACCESS_TTL_S} * interval '1 second'),
      (${hash(refresh)}, ${grantId}, 'refresh', now() + ${REFRESH_TTL_S} * interval '1 second')`;
  if (Math.random() < 0.02) await sql`DELETE FROM oauth_tokens WHERE expires_at < now() - interval '1 day'`.catch(() => {});
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
}

const pkceOk = (verifier: string, challenge: string) =>
  /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && createHash("sha256").update(verifier).digest("base64url") === challenge;

/** The token endpoint's logic. `form` is the request body, `basic` any client_secret_basic credentials. */
export async function exchange(form: URLSearchParams, basic: { id: string; secret: string } | null, origin: string): Promise<TokenResponse> {
  await ensure();
  const clientId = basic?.id ?? form.get("client_id") ?? "";
  if (!clientId) throw new OAuthError("invalid_client", "client_id is required.", 401);
  const client = await authenticateClient(clientId, basic?.secret ?? form.get("client_secret"));
  const sql = db();
  const grantType = form.get("grant_type");

  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    // Burn the code first (atomically), then check it. A code presented twice never works twice.
    const [c] = await sql<{ client_id: string; owner_email: string; redirect_uri: string; code_challenge: string; resource: string | null; live: boolean }[]>`
      UPDATE oauth_codes SET used_at = now()
      WHERE code_hash = ${hash(code)} AND used_at IS NULL
      RETURNING client_id, owner_email, redirect_uri, code_challenge, resource, (expires_at > now()) AS live`;
    if (!c || !c.live || c.client_id !== client.clientId) throw new OAuthError("invalid_grant", "The authorization code is invalid, expired or already used.");
    if ((form.get("redirect_uri") ?? c.redirect_uri) !== c.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri doesn't match the authorization request.");
    if (!pkceOk(form.get("code_verifier") ?? "", c.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed.");
    const resource = checkResource(form.get("resource"), origin);
    if (resource && c.resource && resource !== c.resource) throw new OAuthError("invalid_target", "resource doesn't match the authorization request.");

    const grantId = randomUUID();
    await sql`INSERT INTO oauth_grants (id, client_id, owner_email) VALUES (${grantId}, ${client.clientId}, ${c.owner_email})`;
    return mintTokens(grantId);
  }

  if (grantType === "refresh_token") {
    const raw = form.get("refresh_token") ?? "";
    const [t] = await sql<{ grant_id: string; used: boolean; live: boolean; client_id: string; revoked: boolean }[]>`
      SELECT t.grant_id, (t.used_at IS NOT NULL) AS used, (t.expires_at > now()) AS live,
             g.client_id, (g.revoked_at IS NOT NULL) AS revoked
      FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
      WHERE t.token_hash = ${hash(raw)} AND t.kind = 'refresh'`;
    if (!t || t.revoked || !t.live || t.client_id !== client.clientId) throw new OAuthError("invalid_grant", "The refresh token is invalid, expired or revoked.");
    // Rotation: each refresh token works once. Seeing one again means it was copied, so end the grant.
    const [burned] = await sql`UPDATE oauth_tokens SET used_at = now() WHERE token_hash = ${hash(raw)} AND used_at IS NULL RETURNING 1`;
    if (t.used || !burned) {
      await revokeGrantById(t.grant_id);
      throw new OAuthError("invalid_grant", "This refresh token was already used, so the connection has been revoked. Reconnect the app.");
    }
    return mintTokens(t.grant_id);
  }

  throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
}

/** An MCP request's bearer token → the seat it acts for, or null. */
export async function resolveAccessToken(raw: string): Promise<{ grantId: string; email: string; clientName: string } | null> {
  if (!raw.startsWith(ACCESS_PREFIX) || raw.length !== ACCESS_PREFIX.length + 40) return null;
  await ensure();
  const sql = db();
  const [r] = await sql<{ grant_id: string; owner_email: string; client_name: string; stale: boolean }[]>`
    SELECT t.grant_id, g.owner_email, COALESCE(c.client_name, 'App') AS client_name,
           (g.last_used_at IS NULL OR g.last_used_at < now() - interval '1 minute') AS stale
    FROM oauth_tokens t
    JOIN oauth_grants g ON g.id = t.grant_id AND g.revoked_at IS NULL
    LEFT JOIN oauth_clients c ON c.client_id = g.client_id
    WHERE t.token_hash = ${hash(raw)} AND t.kind = 'access' AND t.expires_at > now()`;
  if (!r) return null;
  if (r.stale) await sql`UPDATE oauth_grants SET last_used_at = now() WHERE id = ${r.grant_id}`.catch(() => {});
  return { grantId: r.grant_id, email: r.owner_email, clientName: r.client_name };
}

/* ---- connected apps (Account page) ------------------------------------------------------------ */

export type ConnectedApp = { id: string; name: string; redirectHost: string | null; createdAt: string; lastUsedAt: string | null };

export async function listConnectedApps(email: string): Promise<ConnectedApp[]> {
  await ensure();
  const rows = await db()<{ id: string; client_name: string | null; redirect_uris: string[] | null; created_at: Date; last_used_at: Date | null }[]>`
    SELECT g.id, c.client_name, c.redirect_uris, g.created_at, g.last_used_at
    FROM oauth_grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id
    WHERE g.owner_email = ${norm(email)} AND g.revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > now())
    ORDER BY g.created_at DESC`;
  return rows.map((r) => {
    let host: string | null = null;
    try { host = r.redirect_uris?.[0] ? new URL(r.redirect_uris[0]).host : null; } catch { /* leave null */ }
    return {
      id: r.id, name: r.client_name ?? "App", redirectHost: host,
      createdAt: new Date(r.created_at).toISOString(),
      lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    };
  });
}

async function revokeGrantById(id: string): Promise<void> {
  const sql = db();
  await sql`UPDATE oauth_grants SET revoked_at = now() WHERE id = ${id} AND revoked_at IS NULL`;
  await sql`DELETE FROM oauth_tokens WHERE grant_id = ${id}`;
}

/** Disconnect one of this seat's own apps. Scoped by owner, so someone else's grant id matches nothing. */
export async function revokeConnectedApp(email: string, id: string): Promise<boolean> {
  await ensure();
  const [r] = await db()`SELECT 1 FROM oauth_grants WHERE id = ${id} AND owner_email = ${norm(email)} AND revoked_at IS NULL`;
  if (!r) return false;
  await revokeGrantById(id);
  return true;
}
