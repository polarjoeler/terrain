/** API keys — how code and AI assistants (REST API, MCP) identify a Terrain seat.
 *
 *  A key is `trn_live_` + 32 random base62 characters. We store only its SHA-256, plus the first
 *  12 characters so the settings page can tell keys apart; the full key is shown once, at creation,
 *  and never again. Hashing (not encrypting, as lib/integrations.ts does for OUTBOUND secrets) is
 *  right here because we only ever need to recognise a key, never read it back.
 *
 *  A key belongs to one seat. It carries no plan or status of its own: every request re-reads the
 *  seat through getSubscriber(), so a cancelled subscription, a removed seat or a downgrade off
 *  Partner turns every key off without anyone having to revoke anything. */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db as sharedDb } from "./db";
import { hasAccess, type Subscriber } from "./subscriptions";
import { planOf, minPlanForApi } from "./plans";

function db() {
  return sharedDb();
}

/** Live (unrevoked) keys one seat may hold at once. Enough for prod + staging + a laptop + an AI
 *  assistant or two; few enough that a leaked-key hunt is short. */
export const MAX_LIVE_KEYS = 5;

const KEY_PREFIX = "trn_live_";
const SHOWN_PREFIX_LEN = KEY_PREFIX.length + 4;   // "trn_live_ab12"
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Once per process, not per request (see lib/tags.ts). schema.sql carries the same DDL; this copy is
// here because the key lookup runs BEFORE anything else has touched the store's ensure().
let _ensured: Promise<void> | null = null;
function ensure(): Promise<void> {
  return (_ensured ??= (async () => {
    const sql = db();
    await sql`CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY, owner_email TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_api_keys_owner ON api_keys(owner_email)`;
  })().catch((e) => { _ensured = null; throw e; }));
}

const hashKey = (raw: string) => createHash("sha256").update(raw, "utf8").digest("hex");
const norm = (email: string) => email.trim().toLowerCase();

/** `n` random base62 characters (≈5.95 bits each). Rejection sampling: 248 = 4 × 62, so bytes ≥ 248
 *  are skipped to keep every character equally likely. Shared with lib/oauth for its tokens. */
export function randomBase62(n: number): string {
  let out = "";
  while (out.length < n) {
    for (const b of randomBytes(48)) {
      if (b < 248) out += BASE62[b % 62];
      if (out.length === n) break;
    }
  }
  return out;
}

/** 32 base62 chars ≈ 190 bits. */
function generateKey(): string {
  return KEY_PREFIX + randomBase62(32);
}

/* ---- entitlement ---------------------------------------------------------- */

export type ApiEntitlement = { allowed: true } | { allowed: false; reason: string; upgrade: boolean };

/** May this seat hold and use API keys? Admins always may.
 *
 *  Partner only (plans.ts `api`). Not on a trial, even a Partner one: a key outlives the browser
 *  session it was made in and is built into other people's systems, which is the paid product
 *  rather than the evaluation of it. A comped Partner seat may — comped is full access. */
export function apiEntitlement(sub: Subscriber | null, admin: boolean): ApiEntitlement {
  if (admin) return { allowed: true };
  if (!sub || !hasAccess(sub)) {
    return { allowed: false, upgrade: false, reason: "Your subscription isn't active." };
  }
  if (!planOf(sub.plan).api) {
    const p = minPlanForApi();
    return { allowed: false, upgrade: true, reason: `API and MCP access is on the ${p.label} plan ($${p.monthlyUsd}/mo).` };
  }
  if (sub.status === "trialing") {
    return { allowed: false, upgrade: true, reason: "API keys unlock when your trial becomes a paid plan." };
  }
  return { allowed: true };
}

/* ---- keys for the settings page -------------------------------------------- */

export type ApiKeyInfo = {
  id: string; name: string; prefix: string;
  createdAt: string; lastUsedAt: string | null;
};

export async function listApiKeys(email: string): Promise<ApiKeyInfo[]> {
  await ensure();
  const rows = await db()<{ id: string; name: string; prefix: string; created_at: Date; last_used_at: Date | null }[]>`
    SELECT id, name, prefix, created_at, last_used_at FROM api_keys
    WHERE owner_email = ${norm(email)} AND revoked_at IS NULL
    ORDER BY created_at DESC`;
  return rows.map((r) => ({
    id: r.id, name: r.name, prefix: r.prefix,
    createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
}

/** Make a key. Returns the full key — the ONLY time it exists outside the caller's hands. The
 *  caller must have checked apiEntitlement first; this only enforces the per-seat count. */
export async function createApiKey(email: string, name: string): Promise<{ key: string; info: ApiKeyInfo }> {
  await ensure();
  const owner = norm(email);
  const label = name.trim().slice(0, 60) || "Untitled key";
  const sql = db();
  const [{ n }] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM api_keys WHERE owner_email = ${owner} AND revoked_at IS NULL`;
  if (n >= MAX_LIVE_KEYS) {
    throw new Error(`You already have ${MAX_LIVE_KEYS} keys. Revoke one you no longer use first.`);
  }
  const key = generateKey();
  const id = randomUUID();
  const prefix = key.slice(0, SHOWN_PREFIX_LEN);
  const [r] = await sql<{ created_at: Date }[]>`
    INSERT INTO api_keys (id, owner_email, name, prefix, key_hash)
    VALUES (${id}, ${owner}, ${label}, ${prefix}, ${hashKey(key)})
    RETURNING created_at`;
  return { key, info: { id, name: label, prefix, createdAt: new Date(r.created_at).toISOString(), lastUsedAt: null } };
}

/** Revoke one of this seat's own keys. Scoped by owner, so an id from someone else matches nothing. */
export async function revokeApiKey(email: string, id: string): Promise<boolean> {
  await ensure();
  const rows = await db()`
    UPDATE api_keys SET revoked_at = now()
    WHERE id = ${id} AND owner_email = ${norm(email)} AND revoked_at IS NULL
    RETURNING id`;
  return rows.length > 0;
}

/* ---- request authentication ------------------------------------------------ */

export type ApiKeyOwner = { keyId: string; email: string; prefix: string };

/** Who a presented key belongs to, or null for an unknown / revoked / malformed key.
 *
 *  `last_used_at` is touched at most once a minute per key, and only by a conditional UPDATE that
 *  matches nothing inside that minute — a busy key costs one cheap read per request, not a write
 *  (the DB is the throttle; see db-contention-limits). */
export async function resolveApiKey(raw: string): Promise<ApiKeyOwner | null> {
  const key = raw.trim();
  if (!key.startsWith(KEY_PREFIX) || key.length !== KEY_PREFIX.length + 32) return null;
  await ensure();
  const sql = db();
  const [r] = await sql<{ id: string; owner_email: string; prefix: string; stale: boolean }[]>`
    SELECT id, owner_email, prefix,
           (last_used_at IS NULL OR last_used_at < now() - interval '1 minute') AS stale
    FROM api_keys WHERE key_hash = ${hashKey(key)} AND revoked_at IS NULL LIMIT 1`;
  if (!r) return null;
  if (r.stale) {
    await sql`UPDATE api_keys SET last_used_at = now()
              WHERE id = ${r.id} AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`
      .catch(() => {});   // bookkeeping only — never fail a request over it
  }
  return { keyId: r.id, email: r.owner_email, prefix: r.prefix };
}

/** The key from an `Authorization: Bearer …` header, or null. */
export function bearerToken(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
  return m ? m[1] : null;
}
