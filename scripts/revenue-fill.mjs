#!/usr/bin/env node
/** revenue-fill — give stores with no revenue figure the one their peers already carry. Daily, DB only.
 *
 *  Nothing priced a store after revenue-ballpark.mjs was last run by hand, so ~59,000 ZA/KE/NG leads found
 *  since mid-November 2026 showed revenue "New", 22 of them in South Africa's top 1,000 sites. This prices
 *  them from the FROZEN figures (lib/revenue-ladder.mjs explains why a refit is not the way), and moves a
 *  South African store to its new bucket's figure when its traffic rank changes.
 *
 *  Same rules as the model, for live leads only (never a site marked "not a store"): an unranked store only on a commerce platform; outside ZA a
 *  store's own vendor estimate comes first; a figure typed by hand in the drawer always wins.
 *
 *    node --env-file=.env.local scripts/revenue-fill.mjs [--countries ZA,KE] [--dry-run]
 */
import postgres from "postgres";
import { ladderFrom, priced, ZA_LADDER, MODEL, COMMERCE } from "./lib/revenue-ladder.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const DRY = process.argv.includes("--dry-run");
// Verbatim from lib/markets.ts VISIBLE_MARKETS: the only stores a customer sees a figure on.
const VISIBLE_MARKETS = ["ZA", "KE", "NG", "EG", "MA", "GH", "TZ", "UG", "DZ", "TN", "CI", "SN", "MU", "MZ",
  "CM", "BW", "AO", "NA", "RW", "ZM", "ET", "ZW", "LY", "MW", "SO", "LS", "SZ"];
const COUNTRIES = arg("--countries", VISIBLE_MARKETS.join(",")).toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
const BATCH = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1, idle_timeout: 20, connection: { statement_timeout: 120000, lock_timeout: 5000 } });
  try {
    const manual = (await sql`SELECT DISTINCT domain FROM store_edits WHERE field = 'estimated_monthly_sales'`).map((r) => r.domain);
    // What each market's stores without an estimate of their own were given, per bucket.
    const carried = await sql`
      SELECT country, crux_rank AS bucket, revenue_ballpark_usd AS usd, count(*)::int AS n FROM imported_stores
      WHERE country = ANY(${COUNTRIES}) AND country <> 'ZA' AND published AND revenue_model = ${MODEL}
        AND coalesce(estimated_monthly_sales, 0) = 0
      GROUP BY 1, 2, 3`;
    const ladders = { ZA: ZA_LADDER };
    for (const c of COUNTRIES) if (c !== "ZA") ladders[c] = ladderFrom(carried.filter((r) => r.country === c));

    const rows = await sql`
      SELECT domain, country, crux_rank, platform, revenue_model, revenue_ballpark_usd AS usd, estimated_monthly_sales AS vendor
      FROM imported_stores
      WHERE country = ANY(${COUNTRIES}) AND published
        AND activity_tier IS DISTINCT FROM 'not_a_store' AND coalesce(live_status, '') NOT IN ('dead', 'migrated')
        AND (revenue_model IS NULL OR (country = 'ZA' AND revenue_model = ${MODEL}
             AND revenue_ballpark_usd IS DISTINCT FROM (${JSON.stringify(ZA_LADDER)}::text::jsonb ->> coalesce(crux_rank::text, 'un'))::numeric))
        AND (crux_rank IS NOT NULL OR platform = ANY(${COMMERCE}))
        AND domain <> ALL(${manual})`;
    const out = [], tally = {};
    let moved = 0, noFigure = 0;
    for (const r of rows) {
      const bucket = r.crux_rank ?? "un";
      const own = r.country !== "ZA" && Number(r.vendor) > 0 && COMMERCE.includes(r.platform) ? Math.round(Number(r.vendor)) : 0;
      const usd = own || ladders[r.country]?.[bucket];
      if (!usd) { noFigure++; continue; }
      if (Number(r.usd) === usd) continue;
      if (r.revenue_model) moved++; else (tally[r.country] ??= { new: 0, ranked: 0 }).new++;
      if (!r.revenue_model && r.crux_rank) tally[r.country].ranked++;
      out.push({ domain: r.domain, ...priced(r.country, bucket, usd) });
    }
    console.log(`revenue-fill: ${out.length.toLocaleString()} stores to price${DRY ? " · DRY" : ""} · first figure: ${Object.entries(tally).sort((a, b) => b[1].new - a[1].new).map(([c, t]) => `${c} ${t.new.toLocaleString()} (${t.ranked.toLocaleString()} ranked)`).join(", ") || "none"} · ZA moved bucket ${moved} · no peers to copy ${noFigure}`);
    if (DRY) {
      for (const c of ["KE", "NG", "EG", "GH"]) if (ladders[c]) console.log(`  ${c} figures (USD/mo): ${JSON.stringify(ladders[c])}`);
      return;
    }
    out.sort((a, b) => (a.domain < b.domain ? -1 : 1));   // one lock order, whatever else is writing
    let done = 0;
    for (let i = 0; i < out.length; i += BATCH) {
      const b = JSON.stringify(out.slice(i, i + BATCH));
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await sql`
            UPDATE imported_stores i SET
              revenue_ballpark_usd = x.usd, revenue_low_usd = x.low, revenue_high_usd = x.high, revenue_ballpark_zar = x.zar,
              revenue_band = x.band, revenue_model = ${MODEL}, revenue_confidence = x.confidence
            FROM jsonb_to_recordset(${b}::text::jsonb) AS x(domain text, usd numeric, low numeric, high numeric, zar numeric, band text, confidence text)
            WHERE i.domain = x.domain AND i.revenue_model IS DISTINCT FROM 'manual'`;
          done += r.count; break;
        } catch (e) { if (attempt >= 5) throw e; await sleep(3000 * attempt); }
      }
    }
    console.log(`✓ priced ${done.toLocaleString()}`);
  } finally { await sql.end({ timeout: 5 }); }
}
main().catch((e) => { console.error("revenue-fill failed:", e.message); process.exit(1); });
