/**
 * Local copy of store_catalog_fp, so clone-sweep doesn't read the whole table every day.
 *
 * Why: from 2026-11-30 every clone-sweep run timed out loading the ~71k non-empty fingerprints
 * (~835 int4s each, TOASTed, 236MB with the table). On 12-15, 300 full rows took 11s through the
 * session pooler and 33s through the transaction pooler, while Rex's link ran at ~3MB/s, so the
 * cost is the database reading them off disk. A full read can't finish inside one statement
 * timeout, and a timed-out read could even leave node exiting 0 with nothing printed.
 *
 * So: a v8-serialised file on the machine (Int32Arrays as-is). The first run seeds it in small
 * keyset pages and saves as it goes, so a capped run resumes where it stopped. Later runs fetch only
 * rows with fp_at past the last sync (every writer stamps fp_at = now() when it changes a
 * catalogue; sitemap-fp's "park" rows carry a future fp_at and n_products <= 0, which just drops
 * them). Deletes (dedupe-www drops www rows) are caught by a narrow domain-list read.
 *
 *   const rows = await loadFingerprints({ log: console.log });  // [{domain, n_products, img, ...}]
 */
import postgres from "postgres";
import v8 from "node:v8";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

const COLS = ["img", "sku", "handle", "title", "price"];
export const FP_CACHE = process.env.FP_CACHE_FILE || `${homedir()}/storepulse/logs/catalog-fp-cache.v8`;

function save(path, c) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + ".tmp", v8.serialize(c));
  renameSync(path + ".tmp", path);
}

const toRow = (r) => ({
  domain: r.domain, n_products: r.n_products, earliest_product: r.earliest_product,
  ...Object.fromEntries(COLS.map((k) => [k, Int32Array.from(r[k] ?? [])])),
});

/** Retry a page a few times: one slow read shouldn't lose a run. */
async function page(fn, tries = 3) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) { if (i >= tries) throw e; await new Promise((r) => setTimeout(r, 5000 * i)); }
  }
}

export async function loadFingerprints({ path = FP_CACHE, pageSize = 250, log = () => {}, maxSeedMs = 50 * 60e3 } = {}) {
  // The session pooler (:5432) moved these wide rows ~3x faster than the transaction pooler (:6543).
  const url = process.env.DATABASE_URL.replace(":6543/", ":5432/");
  const sql = postgres(url, { prepare: false, max: 1, idle_timeout: 20, connection: { statement_timeout: 120000 } });
  const t0 = Date.now();
  let c = existsSync(path) ? v8.deserialize(readFileSync(path)) : { syncedAt: null, seedAfter: "", seeded: false, rows: new Map() };
  try {
    if (!c.seeded) {
      // Seed (or resume the seed) in key order; remember when it started so the delta covers it.
      c.seedStartedAt ??= new Date();
      let n = 0;
      while (true) {
        const batch = await page(() => sql`SELECT domain, n_products, img, sku, handle, title, price, earliest_product
          FROM store_catalog_fp WHERE n_products > 0 AND domain > ${c.seedAfter} ORDER BY domain LIMIT ${pageSize}`);
        if (!batch.length) { c.seeded = true; c.syncedAt = c.seedStartedAt; break; }
        for (const r of batch) c.rows.set(r.domain, toRow(r));
        c.seedAfter = batch[batch.length - 1].domain;
        n += batch.length;
        if (n % (pageSize * 20) === 0) { save(path, c); log(`fp cache: seeded ${c.rows.size.toLocaleString()} so far (${((Date.now() - t0) / 1000).toFixed(0)}s)`); }
        if (Date.now() - t0 > maxSeedMs) { save(path, c); throw new Error(`fp cache seed paused at ${c.rows.size} rows; the next run resumes it`); }
      }
      log(`fp cache: seed complete, ${c.rows.size.toLocaleString()} fingerprints`);
    }

    // Delta since the last sync, with an hour's overlap for clock skew and in-flight writes.
    const since = new Date(new Date(c.syncedAt).getTime() - 3600e3);
    const started = new Date();
    let changed = 0, dropped = 0;
    for (let after = "";;) {
      const batch = await page(() => sql`SELECT domain, n_products, img, sku, handle, title, price, earliest_product
        FROM store_catalog_fp WHERE fp_at > ${since} AND domain > ${after} ORDER BY domain LIMIT ${pageSize}`);
      if (!batch.length) break;
      for (const r of batch) {
        if (r.n_products > 0) { c.rows.set(r.domain, toRow(r)); changed++; }
        else if (c.rows.delete(r.domain)) dropped++;
      }
      after = batch[batch.length - 1].domain;
    }

    // Deletions: the current list of non-empty domains is narrow and cheap to read.
    const live = new Set();
    for (let after = "";;) {
      const b = await page(() => sql`SELECT domain FROM store_catalog_fp WHERE n_products > 0 AND domain > ${after} ORDER BY domain LIMIT 20000`);
      if (!b.length) break;
      for (const r of b) live.add(r.domain);
      after = b[b.length - 1].domain;
    }
    for (const d of c.rows.keys()) if (!live.has(d)) { c.rows.delete(d); dropped++; }
    // Rows in the DB the copy lacks (e.g. written with a back-dated fp_at): fetch them by name.
    const lacking = [...live].filter((d) => !c.rows.has(d));
    for (let i = 0; i < lacking.length; i += pageSize) {
      const b = await page(() => sql`SELECT domain, n_products, img, sku, handle, title, price, earliest_product
        FROM store_catalog_fp WHERE domain = ANY(${lacking.slice(i, i + pageSize)}) AND n_products > 0`);
      for (const r of b) { c.rows.set(r.domain, toRow(r)); changed++; }
    }
    const missing = lacking.length;

    c.syncedAt = started;
    save(path, c);
    log(`fp cache: ${c.rows.size.toLocaleString()} fingerprints · ${changed} changed · ${dropped} dropped${missing ? ` · ${missing} back-filled by name` : ""} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    return [...c.rows.values()];
  } finally {
    await sql.end({ timeout: 5 });
  }
}
