/** Rate limiting and the request log for API keys (REST API and MCP).
 *
 *  Both live in Postgres on purpose: one tiny upsert per call costs nothing extra to run, and at the
 *  volume a handful of Partner seats generate it is nowhere near the DB's limits. If volume ever says
 *  otherwise, the per-minute counter is the piece to move to Redis (a spend call, so Joel decides).
 *
 *    api_usage    — one row per key per minute, `n` = calls that minute. The limit check.
 *    api_requests — one row per call: endpoint, status, rows returned, rows charged, time taken.
 *                   For the ops view and for answering "what did this key do?". */

import { db as sharedDb } from "./db";

function db() {
  return sharedDb();
}

/** Calls per key per clock minute. */
export const RATE_PER_MINUTE = 60;

let _ensured: Promise<void> | null = null;
function ensure(): Promise<void> {
  return (_ensured ??= (async () => {
    const sql = db();
    await sql`CREATE TABLE IF NOT EXISTS api_usage (
      key_id TEXT NOT NULL, minute TIMESTAMPTZ NOT NULL, n INT NOT NULL DEFAULT 0,
      PRIMARY KEY (key_id, minute))`;
    await sql`CREATE TABLE IF NOT EXISTS api_requests (
      id BIGSERIAL PRIMARY KEY, key_id TEXT NOT NULL, owner_email TEXT NOT NULL,
      endpoint TEXT NOT NULL, status INT NOT NULL, rows INT NOT NULL DEFAULT 0,
      charged INT NOT NULL DEFAULT 0, ms INT NOT NULL DEFAULT 0,
      at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    await sql`CREATE INDEX IF NOT EXISTS idx_api_requests_owner_at ON api_requests(owner_email, at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_api_requests_at ON api_requests(at DESC)`;
  })().catch((e) => { _ensured = null; throw e; }));
}

export type RateResult = { ok: boolean; used: number; limit: number; resetSeconds: number };

/** Count this call against the key's current minute. Over the limit → ok:false, and the caller
 *  answers 429 with Retry-After = resetSeconds. The counter still increments on a refused call, so
 *  hammering a limited key doesn't get it through sooner. */
export async function hitRateLimit(keyId: string): Promise<RateResult> {
  await ensure();
  const sql = db();
  const [r] = await sql<{ n: number }[]>`
    INSERT INTO api_usage (key_id, minute, n) VALUES (${keyId}, date_trunc('minute', now()), 1)
    ON CONFLICT (key_id, minute) DO UPDATE SET n = api_usage.n + 1
    RETURNING n`;
  // Old minutes are useless after the fact; sweep them now and then rather than on a schedule.
  if (Math.random() < 0.01) await sql`DELETE FROM api_usage WHERE minute < now() - interval '1 day'`.catch(() => {});
  const resetSeconds = 60 - new Date().getUTCSeconds();
  return { ok: r.n <= RATE_PER_MINUTE, used: r.n, limit: RATE_PER_MINUTE, resetSeconds };
}

/** Calls this key has made in the current minute, without counting one (for /me). */
export async function currentMinuteUsage(keyId: string): Promise<number> {
  await ensure();
  const [r] = await db()<{ n: number }[]>`
    SELECT n FROM api_usage WHERE key_id = ${keyId} AND minute = date_trunc('minute', now())`;
  return r?.n ?? 0;
}

export type RequestLog = {
  keyId: string; email: string; endpoint: string; status: number;
  rows: number; charged: number; ms: number;
};

/** Best-effort: a failed log write never fails the call it describes. */
export async function logApiRequest(r: RequestLog): Promise<void> {
  try {
    await ensure();
    await db()`
      INSERT INTO api_requests (key_id, owner_email, endpoint, status, rows, charged, ms)
      VALUES (${r.keyId}, ${r.email}, ${r.endpoint}, ${r.status}, ${r.rows}, ${r.charged}, ${r.ms})`;
  } catch (e) {
    console.error("api: request log write failed", (e as Error).message);
  }
}
