/** mine-brand-mentions — fill store_brand_mentions: which known brands each store names on its homepage.
 *
 *  The second source for the brand index, beside store_vendors (catalogue `vendor` fields). It costs
 *  no fetch: it reads imported_stores.homepage_text, already banked for ~57% of published ZA stores.
 *  Matching and the co-occurrence gate live in lib/brand-mentions.mjs (see there for why and the
 *  false-positive shapes). Rows are kept in their OWN table, tagged by where they came from, so an
 *  inference from page text never masquerades as a catalogue fact.
 *
 *  ONE streaming pass in 2,000-row keyset batches, all brands matched in-process. The first prototype
 *  ran one SQL regex per brand = 120 full scans of the 7 GB table on the pooler the web app shares.
 *
 *  Each run REPLACES the rows of every store it scanned, so a store that dropped a brand loses it and
 *  a store whose text changed is re-judged. Stores it did not scan are left alone.
 *
 *    node --env-file=.env.local scripts/mine-brand-mentions.mjs --dry [--country ZA] [--samples 20]
 *    node --env-file=.env.local scripts/mine-brand-mentions.mjs [--country ZA,KE,NG]
 */
import postgres from "postgres";
import { compileBrands, matchBrands, gateEdges } from "./lib/brand-mentions.mjs";
import { vendorKey } from "./lib/catalog-fp.mjs";

const DRY = process.argv.includes("--dry");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const COUNTRIES = arg("--country", "ZA,KE,NG").split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
const SAMPLES = Number(arg("--samples", 0));
const BATCH = 2000;

async function ensureTable(sql) {
  const [{ t }] = await sql`SELECT to_regclass('public.store_brand_mentions') AS t`;
  if (t) return;
  // Derived and fully rebuildable from homepage_text: dropping it loses nothing.
  await sql`CREATE TABLE store_brand_mentions (
    domain text NOT NULL, brand_key text NOT NULL, brand text NOT NULL,
    n_brands int NOT NULL,             -- known brands the store named in total (the gate's evidence)
    snippet text,                      -- the words around the first mention, for a person to check
    mined_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (domain, brand_key))`;
  await sql`CREATE INDEX store_brand_mentions_key ON store_brand_mentions (brand_key)`;
  console.log("created store_brand_mentions");
}

async function main() {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL not set (--env-file=.env.local)"); process.exit(2); }
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2, idle_timeout: 20, connect_timeout: 30,
    connection: { statement_timeout: 120000, lock_timeout: 10000 } });
  try {
    const compiled = compileBrands();
    const stores = [];   // { domain, hits }
    const scanned = [];
    let after = "";
    for (;;) {
      const rows = await sql`
        SELECT domain, homepage_text FROM imported_stores
         WHERE published AND country = ANY(${COUNTRIES})
           AND homepage_text IS NOT NULL AND length(homepage_text) > 200
           AND domain > ${after}
         ORDER BY domain LIMIT ${BATCH}`;
      if (!rows.length) break;
      for (const r of rows) {
        scanned.push(r.domain);
        const hits = matchBrands(r.homepage_text, r.domain, compiled);
        if (hits.length) stores.push({ domain: r.domain, hits });
      }
      after = rows[rows.length - 1].domain;
      process.stdout.write(`\r  scanned ${scanned.length.toLocaleString()} stores in ${COUNTRIES.join(",")}…`);
    }
    process.stdout.write("\n");

    const { kept, stat, templates } = gateEdges(stores);
    const byBrand = new Map();
    for (const e of kept) byBrand.set(e.name, (byBrand.get(e.name) ?? 0) + 1);
    const top = [...byBrand.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
    const raw = [...stat.values()].reduce((a, e) => a + e.g1, 0);
    console.log(`${scanned.length.toLocaleString()} stores scanned · ${stores.length.toLocaleString()} name a known brand · ` +
      `${raw.toLocaleString()} raw mentions → ${kept.length.toLocaleString()} kept after the gate, ` +
      `${new Set(kept.map((e) => e.domain)).size.toLocaleString()} stores, ${byBrand.size} brands; ${templates} spam/template brand lists dropped`);
    console.log("top brands:", top.map(([n, c]) => `${n} ${c}`).join(" · "));

    if (SAMPLES) {
      const pick = kept.filter((_, i) => i % Math.max(1, Math.floor(kept.length / SAMPLES)) === 0).slice(0, SAMPLES);
      console.log("\nsample of kept edges:");
      for (const e of pick) console.log(`  ${e.domain.slice(0, 30).padEnd(31)}${e.name.padEnd(16)}n=${e.nBrands}  …${e.snippet.slice(0, 80)}…`);
    }
    if (DRY) { console.log("\n[DRY] nothing written."); return; }

    await ensureTable(sql);
    const rows = kept.map((e) => ({ domain: e.domain, brand_key: vendorKey(e.name), brand: e.name,
      n_brands: e.nBrands, snippet: e.snippet.slice(0, 200) })).filter((r) => r.brand_key);
    // Replace scanned stores' rows in bounded chunks, never one giant statement.
    for (let i = 0; i < scanned.length; i += 5000) {
      await sql`DELETE FROM store_brand_mentions WHERE domain = ANY(${scanned.slice(i, i + 5000)})`;
    }
    for (let i = 0; i < rows.length; i += 1000) {
      await sql`INSERT INTO store_brand_mentions ${sql(rows.slice(i, i + 1000), "domain", "brand_key", "brand", "n_brands", "snippet")}
                ON CONFLICT (domain, brand_key) DO UPDATE SET brand = EXCLUDED.brand, n_brands = EXCLUDED.n_brands,
                  snippet = EXCLUDED.snippet, mined_at = now()`;
    }
    console.log(`wrote ${rows.length.toLocaleString()} store-brand rows`);
  } finally { await sql.end({ timeout: 5 }); }
}

main().catch((e) => { console.error("failed:", e.message); process.exit(1); });
