/** web-liveness — opens the homepage of every visible NON-Shopify African lead about every two weeks.
 *
 *    node --env-file=.env.local scripts/web-liveness.mjs --dry [--country KE,NG] [--limit 300]
 *    node --env-file=.env.local scripts/web-liveness.mjs [--limit 1200] [--concurrency 12] [--recheck-days 14]
 *
 *  WHY: verify-liveness and meta-liveness are Shopify only, and focus-liveness asks DNS. The contact crawl does
 *  record storefront_http, but nothing acted on it. See lib/web-alive.mjs for the rules and the measurement.
 *
 *  QUEUE: sites with an open miss due a second look (RETRY_DAYS), then sites whose last recorded answer was an
 *  error, then never opened, then oldest. None of them are on Shopify, so this spends none of that budget.
 *
 *  SHARED SERVERS: hosted platforms put thousands of shops on one address, so each name is looked up first and one
 *  address gets one visit at a time, a pause between, at most PER_SERVER a run, and none once it stops answering.
 *
 *  Path stores (selar.com/m/<seller>) are left out: they all sit on one host, and selar-enrich reads them.
 *
 *  COLUMNS (memory: liveness-column-ownership): storefront_http / storefront_checked_at on every answer;
 *  live_miss is the shared counter (an alive answer resets it); live_checked_at is stamped on a MISS only, so
 *  focus-liveness's DNS look (14 days) can't wipe the miss before our second look (5 days). Never last_alive_at
 *  or verified_checked_at. Deaths go through lib/churn.mjs.
 *
 *  OTHER LANES' MISSES: woo-checkout-probe and focus-liveness raise live_miss too, often hours before we get here.
 *  A site with an open miss waits until that miss is RETRY_DAYS old, so one bad day can't supply both.
 *
 *  OUR OWN OUTAGE: results are written 100 at a time, and a batch where more than a fifth of the sites that
 *  were fine last time did not answer is thrown away and stops the run: that is our line, not a fifth of African
 *  commerce dying at once. */
import postgres from "postgres";
import { logChurn } from "./lib/churn.mjs";
import { dnsTrouble, resolveStore } from "./lib/dns-state.mjs";
import { batchHealth, judgeHome, missesNeeded, mixBatches, politeOpener, RETRY_DAYS, spreadServers } from "./lib/web-alive.mjs";

const DRY = process.argv.includes("--dry");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const LIMIT = Number(arg("--limit", 1200));
const CONC = Number(arg("--concurrency", 12));
const RECHECK = Number(arg("--recheck-days", 14));
const BATCH = 100;
const failedBefore = (r) => r.miss > 0 || r.was >= 500 || [402, 404, 410].includes(r.was);
// Verbatim from lib/markets.ts VISIBLE_MARKETS.
const VISIBLE = ["ZA", "KE", "NG", "EG", "MA", "GH", "TZ", "UG", "DZ", "TN", "CI", "SN", "MU", "MZ", "CM", "BW", "AO", "NA", "RW", "ZM", "ET", "ZW", "LY", "MW", "SO", "LS", "SZ"];
const COUNTRIES = arg("--country", VISIBLE.join(",")).toUpperCase().split(",").map((c) => c.trim()).filter((c) => VISIBLE.includes(c));
const UA = "TerrainBot/1.0 (+https://heyterrain.com/about; store check)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** https, then www, then plain http: a lapsed certificate or a missing www record is not a dead shop. */
async function open(domain) {
  let error = "no answer";
  for (const url of [`https://${domain}/`, ...(domain.startsWith("www.") ? [] : [`https://www.${domain}/`]), `http://${domain}/`]) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow", signal: AbortSignal.timeout(15000) });
      return { status: r.status, html: (await r.text()).slice(0, 400_000), url: r.url, domain };
    } catch (e) { error = String(e?.cause?.code ?? e?.name ?? e).slice(0, 40); }
  }
  return { error };
}

async function main() {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL not set (--env-file=.env.local)"); process.exit(2); }
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2, idle_timeout: 20, connect_timeout: 30,
    connection: { statement_timeout: 120000, lock_timeout: 10000 } });
  const tally = { alive: 0, unknown: 0, broken: 0, gone: 0 }; let dead = 0, firstMiss = 0, recovered = 0, done = 0, skipped = 0, refused = 0;
  try {
    const due = await sql`
      SELECT domain, country, COALESCE(live_miss, 0) AS miss, storefront_http AS was
        FROM imported_stores
       WHERE published AND lower(platform) <> 'shopify' AND position('/' in domain) = 0 AND country = ANY(${COUNTRIES})
         AND COALESCE(live_status, '') NOT IN ('dead', 'migrated')
         AND COALESCE(activity_tier, '') <> 'not_a_store'
         AND (COALESCE(live_miss, 0) = 0 OR live_checked_at IS NULL OR live_checked_at < now() - make_interval(days => ${RETRY_DAYS}::int))
         AND (storefront_checked_at IS NULL
              OR storefront_checked_at < now() - make_interval(days => ${RECHECK}::int)
              OR ((COALESCE(live_miss, 0) > 0 OR storefront_http >= 500 OR storefront_http IN (402, 404, 410))
                  AND storefront_checked_at < now() - make_interval(days => ${RETRY_DAYS}::int)))
       ORDER BY (COALESCE(live_miss, 0) > 0) DESC, (storefront_http >= 500 OR storefront_http IN (402, 404, 410)) DESC NULLS LAST,
                storefront_checked_at NULLS FIRST
       LIMIT ${LIMIT * 4}`;       // more than we open: a platform at the front of the queue is cut to PER_SERVER
    let n = 0; await Promise.all(Array.from({ length: 40 }, async () => {
      while (n < due.length) { const r = due[n++]; const { ips, failed } = await resolveStore(r.domain); r.server = [...ips].sort()[0] ?? null; r.noAnswer = failed; } }));
    const noAnswer = due.filter((r) => r.noAnswer).length;
    if (dnsTrouble(noAnswer, due.length)) { console.error(`!! ${noAnswer}/${due.length} lookups failed — that is our line. Nothing opened.`); process.exitCode = 1; return; }
    const rows = spreadServers(due.filter((r) => !r.noAnswer), LIMIT);        // our lookup failed: leave the store as it was
    const opener = politeOpener(open);
    console.log(`web-liveness: ${rows.length.toLocaleString()} non-Shopify lead(s) due in ${COUNTRIES.length} market(s), conc ${CONC}${DRY ? " [DRY — no writes]" : ""}`);

    for (const batch of mixBatches(rows, failedBefore, BATCH)) {
      const look = async (list, conc) => { let i = 0; await Promise.all(Array.from({ length: Math.min(conc, list.length) }, async () => {
        while (i < list.length) { const r = list[i++]; const g = await opener.visit(r); if (!g.refused || !r.got) r.got = g; r.v = judgeHome(r.got); } })); };
      await look(batch, CONC);
      const again = batch.filter((r) => r.v.state === "gone" || r.v.state === "broken");
      if (again.length) { await sleep(5000); await look(again, 4); }              // a blip doesn't survive a second, slower try

      // A server that went silent on us says nothing about the shops on it. Nothing is saved for them.
      const judged = batch.filter((r) => !r.got.refused && !(r.got.error && opener.shut(r.server)));
      refused += batch.length - judged.length;
      const health = batchHealth(judged, failedBefore);
      if (health === "outage") {
        console.error(`!! ${judged.filter((r) => r.got.error).length}/${judged.length} sites did not answer — that is our connection, not theirs. Batch discarded, stopping.`);
        process.exitCode = 1; break;
      }
      const deaths = [];
      for (const r of judged) {
        if (health === "too_few" && r.got.error) { skipped++; continue; }         // can't rule out our own line: leave it queued
        const { state, why } = r.v; tally[state]++; done++;
        const failed = state === "gone" || state === "broken";
        const miss = failed ? r.miss + 1 : state === "alive" ? 0 : r.miss;
        const dies = failed && miss >= missesNeeded(state);
        if (dies) { dead++; deaths.push(r.domain); } else if (failed) firstMiss++;
        if (state === "alive" && r.miss > 0) recovered++;
        if (failed) console.log(`  ${dies ? "DEAD" : `miss ${miss}/${missesNeeded(state)}`}  ${r.country} ${r.domain}  ${why}${r.was ? ` (was ${r.was})` : ""}`);
        if (DRY) continue;
        await sql`UPDATE imported_stores SET storefront_http = ${r.got.status ?? null}, storefront_checked_at = now(), live_miss = ${miss}
            ${failed ? sql`, live_checked_at = now()` : sql``} ${dies ? sql`, live_status = 'dead'` : sql``}
          WHERE domain = ${r.domain}`;
      }
      if (deaths.length && !DRY) await logChurn(sql, deaths, "dead");
    }
    console.log(`\nDone${DRY ? " [DRY]" : ""}. ${done} opened · ${tally.alive} alive · ${tally.unknown} behind a wall (no verdict) · ${tally.broken} broken · ${tally.gone} gone` +
      ` · ${dead} marked dead · ${firstMiss} awaiting another look · ${recovered} recovered${skipped ? ` · ${skipped} left for a bigger batch` : ""}` +
      (refused ? ` · ${refused} on servers that stopped answering us (${opener.shutServers().join(", ")}), left as they were` : ""));
  } finally { await sql.end({ timeout: 5 }); }
}
main().catch((e) => { console.error("failed:", e.message); process.exit(1); });
