/** Catalog enrichment — capture clean product data from each store's public
 *  /products.json (footprint-free: no cart, no checkout, just a public read).
 *  Fills product_count + avg_product_price (AOV) so the revenue estimator and
 *  Lead Fit Score have real signals instead of the noisy imported figures.
 *
 *  Value-ranked, resumable (skips stores already enriched), bounded worker pool.
 *   node --env-file=.env.local scripts/catalog-enrich.mjs [--limit 3000] [--all] [--country ZA,KE]
 *   node … scripts/catalog-enrich.mjs --dry --limit 5000   # show the queue split, fetch nothing
 *   node … scripts/catalog-enrich.mjs --migrate            # add the refusal back-off columns (once)
 *   node … scripts/catalog-enrich.mjs --recheck --all   # re-enrich rows the old (buggy) pass got wrong
 *   node … scripts/catalog-enrich.mjs --fp --limit 500  # (re)fingerprint ZA/KE/NG catalogues
 *   node … scripts/catalog-enrich.mjs --fp --domains a.co.za,b.co.za  # fingerprint named stores now
 *
 *  Fingerprints (store_catalog_fp, see lib/catalog-fp.mjs) ride on the same products.json download:
 *  a ZA/KE/NG store gets one on its first catalog pass at no extra fetch. --fp is the backfill for
 *  stores checked before fingerprints existed, and the monthly refresh (FP_STALE_DAYS) after that.
 */
import postgres from "postgres";
import { loadProxies, pickProxy, fetchText, closeAgents } from "./lib/proxy-fetch.mjs";
import { futileGuard } from "./lib/fetch-guard.mjs";
import { buildFp, ensureFpTable, upsertFp, deferFp, EMPTY_FP, FP_MARKETS, FP_STALE_DAYS, loadBrandDomains, buildVendors, ensureVendorTable, upsertVendors } from "./lib/catalog-fp.mjs";

const ALL = process.argv.includes("--all");
// --recheck re-runs stores the first pass measured with the two known bugs: product_count pinned at
// the 250 page-limit (no pagination), or an outlier-inflated avg_product_price. Everything else is
// left alone, so the re-run only touches the ~6k broken rows, not the whole fleet.
const RECHECK = process.argv.includes("--recheck");
const FP = process.argv.includes("--fp");
const DRY = process.argv.includes("--dry");   // print the queue it would work, fetch nothing
// --migrate adds the refusal back-off columns (catalog_refusals, catalog_retry_at) and exits. Until
// they exist the lane runs exactly as before, so deploy and migration can happen in either order.
const MIGRATE = process.argv.includes("--migrate");
const li = process.argv.indexOf("--limit");
const LIMIT = ALL ? 0 : li > -1 ? Number(process.argv[li + 1]) : 3000;
// --country ZA,KE,NG,… scopes the backfill to the markets we sell into (the launch metric is
// per-country), so we don't spend the run enriching the globally-banked ccTLD stores first.
const ci = process.argv.indexOf("--country");
const COUNTRIES = ci > -1 ? process.argv[ci + 1].split(",").map((c) => c.trim().toUpperCase()).filter(Boolean) : null;
// --domains a,b (with --fp): fingerprint exactly these stores — a brand and its suspects for a
// pilot check — whatever their market or fingerprint age. Same single polite attempt per store.
const di = process.argv.indexOf("--domains");
const DOMAINS = di > -1 ? process.argv[di + 1].split(",").map((d) => d.trim().toLowerCase()).filter(Boolean) : null;
// Low concurrency + a per-request pause: hitting products.json too fast gets our IP
// HTTP 429'd (Shopify/Cloudflare throttle), which was tanking the hit rate. --recheck is
// pagination-heavy (it targets large catalogues by design), so it paces gentler by default.
// Override with --concurrency N / --pause MS.
const flagNum = (name, dflt) => { const i = process.argv.indexOf(name); return i > -1 ? Number(process.argv[i + 1]) : dflt; };
const POOL = 6;
// --global-share F: the default queue reserves this share of each run for stores OUTSIDE ZA/KE/NG.
// Until 2026-11-30 the queue was ZA/KE/NG-first with nothing reserved, so a global store was dated
// only once Africa's undated pile was empty — it never was, and ~1.6% of the ~50-70k global Shopify
// finds a day got a real launch date on the day they landed. Africa still takes the larger share,
// and whatever it can't fill (its pile runs dry) goes to global, so nothing is left idle.
// Applies only to the default undated queue (not --fp, --recheck or --country).
const GLOBAL_SHARE = Math.min(1, Math.max(0, flagNum("--global-share", 0.35)));
const FOCUS = ["ZA", "KE", "NG"];
const SPLIT = !FP && !RECHECK && !COUNTRIES && LIMIT > 0 && GLOBAL_SHARE > 0;
// Merge two queues in proportion, so a run cut short by its wall-clock cap still did both.
function interleave(a, b) {
  const out = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && i / a.length <= j / b.length)) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out;
}
// Webshare fan-out: when STORE_PROBE_PROXY_FILE points at the fleet, every products.json fetch goes
// out on a RANDOM proxy (one of ~100 IPs), so we're no longer pinned to this machine's single
// Shopify-edge rate budget (see memory: residential-ip-rate-budget / shopify-crawl-rate-ceiling).
// That is the whole point of this lane — it lets us raise concurrency and drop the pause. With NO
// proxy file the pool is empty and behaviour is identical to the old single-IP direct path.
//   STORE_PROBE_PROXY_FILE=~/shopify-radar/proxies.txt node … scripts/catalog-enrich.mjs --country ZA
const PROXIES = loadProxies();
const PROXIED = PROXIES.length > 0;
// --recheck re-probes large-catalogue stores (it selects on product_count>=250), so it paginates
// heavily; direct, concurrent workers never let the shared IP's Shopify-edge throttle recover and
// nearly everything 429s — so DIRECT recheck runs sequentially. Fanned across the fleet, each request
// is a different IP, so concurrency is safe and the pause is just politeness per store.
// --fp takes what Shopify will give at a polite pace: a 429 here is the store saying "not now", so
// the fingerprint lane never retries it in-run (no hopping to another proxy) — it comes back in a few
// days instead (FP_RETRY_DAYS). Lower default concurrency for the same reason.
const CONCURRENCY = flagNum("--concurrency", FP ? (PROXIED ? 6 : 2) : RECHECK ? (PROXIED ? 8 : 1) : (PROXIED ? 24 : 4));
const FP_RETRY_DAYS = 3;
const PAUSE_MS = flagNum("--pause", PROXIED ? 50 : (RECHECK ? 600 : 250));
// Pagination cap: up to 3,000 products/store. Only stores with a full first page ever fetch a
// second, so this adds requests for large catalogues only — keeps the shared IP's Shopify-edge
// rate budget intact (see memory: residential-ip-rate-budget).
const MAX_PAGES = 12;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const round2 = (n) => Math.round(n * 100) / 100;
function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
// AOV = median across products of each product's median variant price. Two robustness wins over the
// old plain mean of every variant: a many-variant product (30 size/colour SKUs) counts ONCE not 30×,
// and a single wholesale/pallet/bundle SKU can't drag the figure up (median ignores the tail). Gift
// cards are excluded — they're not a real basket item. Currency-agnostic (no per-market price cap).
function catalogAov(products) {
  const perProduct = [];
  for (const p of products) {
    const t = `${p.product_type || ""} ${p.title || ""}`.toLowerCase();
    if (t.includes("gift card") || t.includes("gift voucher") || t.includes("egift")) continue;
    const vp = (p.variants ?? []).map((v) => parseFloat(v.price)).filter((n) => n > 0);
    if (vp.length) perProduct.push(median(vp));
  }
  const m = median(perProduct);
  return m != null ? round2(m) : null;
}

// note = null on success; retriable=true means don't mark it done (try again next run:
// rate-limits and transient errors clear), false means terminal (not Shopify / gone).
// Fetch one page as {status, json}; json is parsed (null if unparseable / non-JSON), status 0 = a
// network / proxy-level failure. Backs off IN PLACE on 429/5xx (or a dead proxy) so a transient
// throttle doesn't discard the whole (often multi-page) store. maxBytes is generous because a rich
// 250-product page can be a few MB — the helper's default 700KB cap would truncate it into bad JSON.
async function fetchPage(domain, page) {
  const url = `https://${domain}/products.json?limit=250&page=${page}`;
  for (let attempt = 0; ; attempt++) {
    if (PROXIED) {
      const r = await fetchText(url, { proxy: pickProxy(PROXIES), timeoutMs: 15000, maxBytes: 8_000_000, ua: UA, redirects: 3 });
      const status = r ? r.status : 0;   // null => DNS/TLS/timeout/dead proxy
      if ((status === 0 || status === 429 || status >= 500) && attempt < (FP ? 0 : 3)) { await sleep(1200 * (attempt + 1)); continue; }
      let json = null; if (r) { try { json = JSON.parse(r.text); } catch { /* non-JSON */ } }
      return { status, json };
    }
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(15000), redirect: "follow",
    });
    if ((res.status === 429 || res.status >= 500) && attempt < (FP ? 0 : 3)) { await sleep(1500 * (attempt + 1)); continue; }
    const json = res.ok ? await res.json().catch(() => null) : null;
    return { status: res.status, json };
  }
}

async function fetchCatalog(domain) {
  const all = [];
  const seen = new Set();       // dedupe by product id — robust even if a store ignores ?page
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { status, json } = await fetchPage(domain, page);
      // still throttled/unreachable after retries — redo the whole store next run rather than bank a short count
      if (status === 0 || status === 429 || status >= 500) return { note: `http_${status}`, retriable: true };
      if (status < 200 || status >= 300) { if (page === 1) return { note: `http_${status}`, retriable: false }; break; }
      if (!json || !Array.isArray(json.products)) { if (page === 1) return { note: "not_shopify_json", retriable: false }; break; }
      let added = 0;
      for (const p of json.products) if (!seen.has(p.id)) { seen.add(p.id); all.push(p); added++; }
      // Stop unless this was a full page of NEW products. added===0 means ?page was ignored
      // (same 250 returned) → we already have them all; a short page means the real last page.
      if (json.products.length < 250 || added === 0) break;
      await sleep(PAUSE_MS);
    }
    // Own-sourced launch date: the earliest product's publish date ≈ when the store went live.
    const dates = all.map((p) => p.published_at || p.created_at).filter(Boolean).sort();
    const launched = dates.length ? String(dates[0]).slice(0, 10) : null;
    return { count: all.length, avg: catalogAov(all), launched, products: all, note: null };
  } catch (e) {
    return { note: e.name === "TimeoutError" ? "timeout" : "error", retriable: e.name === "TimeoutError" };
  }
}

async function main() {
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: POOL, idle_timeout: 20 });
  try {
    // Guarded ALTER: a bare ADD COLUMN IF NOT EXISTS still grabs ACCESS EXCLUSIVE on every run, and
    // under lane contention that can jam the hot table (memory: postgres-schema-check-lock). Only lock
    // if the column is genuinely absent.
    const [col] = await sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'imported_stores' AND column_name = 'catalog_checked_at'`;
    if (!col) await sql`ALTER TABLE imported_stores ADD COLUMN catalog_checked_at TIMESTAMPTZ`;
    // Refusal back-off. A retriable failure (429/5xx/timeout, still refused after the in-run
    // retries) used to leave the store untouched, so the same refusing stores headed the ZA/KE/NG
    // queue every run: 2026-11-30, 234 of 260 Africa picks refused vs 56 of 140 global. Now each
    // refusal parks the store 6h × 2^(refusals so far), capped at 14 days, and the queue skips
    // parked stores; an answer (catalogue or terminal) clears both columns.
    const backoffCols = await sql`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'imported_stores' AND column_name IN ('catalog_refusals', 'catalog_retry_at')`;
    const BACKOFF = backoffCols.length === 2;
    if (MIGRATE) {
      if (!BACKOFF) {
        // Nullable, no default: a catalogue-only change, but it still needs ACCESS EXCLUSIVE for a
        // moment, so give up fast rather than queue behind a long lane query and block the table.
        await sql.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '5s'`;
          await tx`ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS catalog_refusals smallint,
                                               ADD COLUMN IF NOT EXISTS catalog_retry_at timestamptz`;
        });
      }
      console.log(BACKOFF ? "back-off columns already present." : "added catalog_refusals + catalog_retry_at.");
      return;
    }
    const notParked = BACKOFF ? sql`AND (catalog_retry_at IS NULL OR catalog_retry_at <= now())` : sql``;
    const clearBackoff = BACKOFF ? sql`, catalog_refusals = NULL, catalog_retry_at = NULL` : sql``;
    await ensureFpTable(sql);
    await ensureVendorTable(sql);
    const brandDomains = FP ? loadBrandDomains() : [];
    let rows = FP && DOMAINS ? await sql`
      SELECT domain, country FROM imported_stores WHERE domain = ANY(${DOMAINS}::text[])` : FP ? await sql`
      -- Fingerprint backfill / refresh: focus-market stores known to have a catalogue whose
      -- fingerprint is missing or stale. Shopify refuses most products.json reads, so the fetches
      -- we do get go to the fraud pilot first: Peach's own merchants and the watchlist brands, then
      -- Shopify Plus + marquee brands, then the rest by sales. Within a tier, stores with no usable
      -- fingerprint yet (never tried, or parked after a 429) come before monthly refreshes.
      SELECT s.domain, s.country FROM imported_stores s
      LEFT JOIN store_catalog_fp f ON f.domain = s.domain
      WHERE s.published AND (s.live_status IS NULL OR s.live_status NOT IN ('dead','migrated'))
        -- an alias hostname (mail./account./staging. of a store we already track) answers
        -- products.json with the PARENT's catalogue, so fingerprinting it mints a guaranteed
        -- duplicate clone match and spends a products.json read to do it
        AND s.activity_tier IS DISTINCT FROM 'not_a_store'
        AND upper(s.country) = ANY(${COUNTRIES ?? FP_MARKETS}) AND s.product_count > 0
        AND lower(s.platform) IS DISTINCT FROM 'woocommerce'
        AND (f.domain IS NULL OR f.fp_at < now() - make_interval(days => ${FP_STALE_DAYS}))
      ORDER BY CASE WHEN s.payments ILIKE '%peach%' OR s.domain = ANY(${brandDomains}::text[]) THEN 0
                    WHEN s.plan ILIKE '%plus%' OR s.source = 'manual_marquee' THEN 1 ELSE 2 END,
               (f.domain IS NULL OR f.n_products < 0) DESC,
               s.estimated_monthly_sales DESC NULLS LAST, s.domain
      ${LIMIT > 0 ? sql`LIMIT ${LIMIT}` : sql``}` : !SPLIT ? await undatedQueue(sql``, LIMIT) : null;
    if (!rows) {
      const focus = await undatedQueue(sql`AND COALESCE(upper(country) = ANY(${FOCUS}), false)`, Math.round(LIMIT * (1 - GLOBAL_SHARE)));
      // Global: confirmed Shopify only (the NULL-platform bucket is mostly banked certs that time out),
      // undated before 'shop_id'-dated (those already carry a usable date), newest finds first so a
      // new store is dated the day it lands, rotating within a day like the main queue.
      const global = await sql`
        SELECT domain, country FROM imported_stores
        WHERE published AND (live_status IS NULL OR live_status NOT IN ('dead','migrated'))
          AND activity_tier IS DISTINCT FROM 'not_a_store'
          AND catalog_checked_at IS NULL AND platform = 'Shopify' ${notParked}
          AND NOT COALESCE(upper(country) = ANY(${FOCUS}), false)
        ORDER BY (launched_at IS NULL OR launched_source = 'cert') DESC,
                 discovered_at::date DESC NULLS LAST, md5(domain || current_date::text)
        LIMIT ${LIMIT - focus.length}`;
      console.log(`queue: ${focus.length.toLocaleString()} ZA/KE/NG + ${global.length.toLocaleString()} global (share ${GLOBAL_SHARE})`);
      rows = interleave(focus, global);
    }
    function undatedQueue(scope, limit) {
      return sql`
      SELECT domain, country FROM imported_stores
      WHERE published AND (live_status IS NULL OR live_status NOT IN ('dead','migrated'))
        AND activity_tier IS DISTINCT FROM 'not_a_store'   -- see the fingerprint query above
        ${RECHECK
          // the two bug signatures: count truncated at the 250 page-limit, or an inflated AOV
          ? sql`AND catalog_checked_at IS NOT NULL AND (product_count >= 250 OR avg_product_price > 2000)`
          : sql`AND catalog_checked_at IS NULL ${notParked}`}
        AND lower(platform) IS DISTINCT FROM 'woocommerce'   -- Woo has its own probe; products.json is Shopify-only
        ${COUNTRIES ? sql`AND country = ANY(${COUNTRIES})` : sql``}
        ${scope}
      -- A 'cert' launched_at is a placeholder (usually a renewal), so it ranks as undated and the
      -- earliest product date replaces it below.
      -- Priority for the LAUNCH metric: catalog-enrich fills launched_at (= earliest product date)
      -- only where it's missing, so stores with NO launch date come first — they're what actually
      -- moves the "new stores launched" count. Confirmed Shopify before unconfirmed (platform NULL),
      -- because the NULL bucket is mostly banked ccTLD certs that aren't stores (they time out and
      -- tank throughput). Recent discoveries first within each group.
      -- ZA-first: the focus markets we sell into lead (the launch metric is per-country and this is
      -- where coverage matters), then stores missing a launch date, then confirmed Shopify before the
      -- unconfirmed NULL bucket (banked ccTLD certs that time out and tank throughput).
      -- COALESCE: a NULL country sorts FIRST under DESC, so 85k not-yet-placed stores headed the queue
      -- ahead of ZA/KE/NG (2026-11-28: 5,521 recent ZA/KE/NG Shopify leads never dated). And within a
      -- discovery day the order rotates (md5 of domain + date): retriable failures stay unstamped, and
      -- a fixed order let the same 1,500 refusing stores head every run (0/1500 from 11-27).
      ORDER BY COALESCE(upper(country) = ANY(ARRAY['ZA','KE','NG']), false) DESC,
               (launched_at IS NULL OR launched_source = 'cert') DESC, COALESCE(platform = 'Shopify', false) DESC,
               discovered_at::date DESC NULLS LAST, md5(domain || current_date::text)
      ${limit > 0 ? sql`LIMIT ${limit}` : sql``}`;
    }
    console.log(`${FP ? "Fingerprinting" : "Catalog-enriching"} ${rows.length.toLocaleString()} stores (concurrency ${CONCURRENCY}${PROXIED ? `, fanned across ${PROXIES.length} proxies` : ", DIRECT single-IP"})…`);

    if (DRY) {
      const by = {};
      for (const r of rows) { const c = String(r.country ?? "none").toUpperCase(); by[c] = (by[c] || 0) + 1; }
      console.log("dry run — top countries:", Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([c, n]) => `${c} ${n}`).join(" · "));
      console.log("first 10:", rows.slice(0, 10).map((r) => r.domain).join(", "));
      return;
    }
    let i = 0, ok = 0, done = 0, fps = 0, throttled = 0, finished = false, stopped = false;
    const guard = futileGuard();
    // What each worker is waiting on. If every worker ends up awaiting a promise that holds no socket
    // or timer, Node empties its event loop and exits 0 mid-run with no error (5,000-store run on
    // 2026-11-30 stopped at ~2,200 that way), so say where they were stuck and exit non-zero.
    const phase = [];
    process.on("beforeExit", () => {
      if (finished) return;
      console.error(`\n!! event loop drained at ${done}/${rows.length} — workers were waiting on:`);
      for (const [w, p] of phase.entries()) console.error(`   worker ${w}: ${p}`);
      process.exit(2);
    });
    async function worker(_, w) {
      while (i < rows.length) {
        const { domain, country } = rows[i++];
        phase[w] = `fetch ${domain}`;
        const r = await fetchCatalog(domain);
        phase[w] = `db ${domain} (${r.note ?? "ok"})`;
        const wantFp = FP || FP_MARKETS.includes(String(country ?? "").toUpperCase());
        if (r.note == null) {
          await sql`UPDATE imported_stores SET product_count = ${r.count},
                    avg_product_price = COALESCE(${r.avg}, avg_product_price),
                    launched_at = COALESCE(${r.launched}, launched_at),
                    -- launched_at just became the earliest product date, so label it as such (it used
                    -- to keep a prior 'cert' label, which the launch keys then ignored).
                    launched_source = CASE WHEN ${r.launched}::text IS NOT NULL THEN 'earliest_product' ELSE launched_source END,
                    -- A valid products.json IS proof of Shopify — confirm any store still unlabeled.
                    platform = COALESCE(platform, 'Shopify'),
                    catalog_checked_at = now() ${clearBackoff}
                    WHERE domain = ${domain}`;
          if (wantFp) {
            phase[w] = `upsertFp ${domain}`;
            await upsertFp(sql, domain, buildFp(r.products), r.launched); fps++;
            phase[w] = `upsertVendors ${domain}`;
            await upsertVendors(sql, domain, buildVendors(r.products));   // brand index (store_vendors)
          }
          ok++;
        } else if (!r.retriable) {
          // Terminal (not Shopify / gone) — mark done so we don't keep trying it.
          await sql`UPDATE imported_stores SET catalog_checked_at = now() ${clearBackoff} WHERE domain = ${domain}`;
          if (wantFp) await upsertFp(sql, domain, EMPTY_FP, null);
        } else if (FP) {
          // Throttled / transient: park it for FP_RETRY_DAYS (an existing fingerprint is kept), so
          // the same refusing stores don't head every run's batch.
          await deferFp(sql, domain, FP_STALE_DAYS - FP_RETRY_DAYS); throttled++;
        } else {
          // retriable (429/5xx/timeout): leave catalog_checked_at NULL so it comes back, but park it
          // first (see BACKOFF) so chronic refusers stop heading every run. RHS reads the OLD count:
          // 6h, 12h, 1d, 2d, 4d, 8d, then 14d.
          if (BACKOFF) await sql`UPDATE imported_stores SET catalog_refusals = LEAST(COALESCE(catalog_refusals, 0) + 1, 30),
              catalog_retry_at = now() + LEAST(interval '6 hours' * power(2, COALESCE(catalog_refusals, 0)), interval '14 days')
              WHERE domain = ${domain}`;
          throttled++;
        }
        // "Not Shopify" is an answer too. Refused, silent and broken all count as none (429 to the guard).
        if (guard(r.retriable ? 429 : 200).act === "stop") { stopped = true; i = rows.length; }   // the rest stay queued
        if (++done % 200 === 0) process.stdout.write(`\r  ${done}/${rows.length}  (${ok} with catalog)`);
        phase[w] = "sleep";
        await sleep(PAUSE_MS);
      }
      phase[w] = "idle (queue empty)";
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    finished = true;
    if (stopped) console.log(`\nStopped early: over 80% of the last 100 stores refused or didn't answer. ${(rows.length - done).toLocaleString()} left for later runs.`);
    console.log(`\n✓ Done. ${ok}/${done} returned a product catalogue; ${fps} fingerprinted${FP ? `, ${throttled} throttled (retry in ${FP_RETRY_DAYS}d)` : `, ${throttled} refused or unreachable (${BACKOFF ? "parked, retry in 6h–14d" : "retry next run"})`}.`);
  } finally {
    await sql.end();
    closeAgents();   // keep-alive proxy sockets would otherwise hold the process open
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
