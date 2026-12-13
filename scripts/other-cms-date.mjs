#!/usr/bin/env node
/**
 * Launch dating for stores on platforms other than Shopify and WooCommerce, which have their own
 * lanes (catalog-enrich's earliest product, woo-date's oldest WordPress post). Before this, other-CMS
 * stores found in the last 30 days were ~0% dated. Each platform gets the best signal it exposes:
 *
 *   Bumpa         homepage config `created_at`: the store record's creation day      bumpa_created  (exact)
 *   Squarespace   oldest product `addedOn` in the shop collections                     sq_product_added (exact)
 *                 else the site id (a Mongo ObjectId, so it carries its creation time) sq_site_created  (exact)
 *   Wix           product pages' `createVersion` (µs), min over a sample              wix_product_created
 *   SureCart, WP eCommerce (WordPress plugins)  oldest post/page via wp-json          wp_oldest      (as woo-date)
 *   Self-hosted   oldest Last-Modified of the homepage's own images                     asset_lastmod  (approximate)
 *   (custom, Odoo, PrestaShop, Magento, OpenCart, X-Cart, Shopware, nopCommerce)
 *
 * asset_lastmod is a "built by" date: an image can be re-uploaded later but never before the site
 * existed, so it errs late, never early (checked against Woo uploads paths: same month 45 of 53, the
 * misses all later). A recent date is the risky case, an old site that looks new, so a date inside the
 * last 90 days needs at least 3 dated images, and cache/deploy paths (regenerated on flush) are ignored.
 *
 * Not dated, on purpose: YouCan (reCAPTCHA on every page), EasyOrders/LightFunnels (mostly unreachable),
 * Ecwid (no date exposed), and the Internet Archive (first capture was a year+ off for a third of
 * known-date stores).
 *
 * Writes launched_at + launched_source only where the store has no launch date, or only a cert date.
 * Attempts are remembered in a local state file (no new DB column): nothing found → retried after
 * 45 days, network failure → after 3.
 *
 *   node --env-file=.env.local scripts/other-cms-date.mjs --markets ZA,KE,NG [--limit 600]
 *        [--concurrency 8] [--platform Wix] [--domain example.co.za] [--dry-run] [--state FILE]
 *
 * Hosted platforms (Bumpa, Squarespace, Wix) share one set of servers each, so they go through the
 * proxy fleet (STORE_PROBE_PROXY_FILE) at 2 at a time per platform; self-hosted stores are each their
 * own server and are fetched directly. One honest user agent throughout.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { loadProxies, pickProxy, fetchText, closeAgents } from "./lib/proxy-fetch.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const LIMIT = parseInt(arg("--limit", "600"), 10);
const CONC = parseInt(arg("--concurrency", "8"), 10);
const DRY = process.argv.includes("--dry-run");
const ONLY_PLATFORM = arg("--platform", null);
const ONLY_DOMAIN = arg("--domain", null);
const MARKETS = arg("--markets", "ZA,KE,NG").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const STATE_FILE = arg("--state", path.join(os.homedir(), "storepulse", "logs", "other-cms-date-state.json"));
const UA = "TerrainBot/1.0 (+https://heyterrain.com/about; store check)";

const METHOD = {
  Bumpa: "bumpa", Squarespace: "squarespace", Wix: "wix",
  SureCart: "wp", "WP eCommerce": "wp",
  custom: "assets", Odoo: "assets", PrestaShop: "assets", Magento: "assets", OpenCart: "assets",
  "X-Cart": "assets", Shopware: "assets", nopCommerce: "assets",
};
const HOSTED = new Set(["bumpa", "squarespace", "wix"]);
const PER_PLATFORM = 2;
const RETRY_DAYS = { none: 45, net: 3, dated: 1 };

const DAY = 86400e3;
const today = new Date().toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const plausible = (d) => typeof d === "string" && d >= "2004-01-01" && d <= today;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proxies = loadProxies();

async function get(url, { hosted = false, maxBytes = 1_500_000, method } = {}) {
  const once = () => fetchText(url, { proxy: hosted ? pickProxy(proxies) : null, ua: UA, timeoutMs: 20_000, maxBytes, method });
  // A proxy in the fleet can be dead at any moment: one retry on another before calling it a network failure.
  return (await once()) ?? (hosted && proxies.length ? once() : null);
}

/* ---- per-platform signals: each returns {date, source, ...} | {none, hint?} | {net} ---------- */

async function bumpa(dom) {
  const r = await get(`https://${dom}/`, { hosted: true });
  if (!r) return { net: true };
  const m = /"body_scripts":[^,]*,"created_at":"(\d{4}-\d\d-\d\d)/.exec(r.text);
  return m && plausible(m[1]) ? { date: m[1], source: "bumpa_created" } : { none: true };
}

async function squarespace(dom) {
  const home = await get(`https://${dom}/?format=json`, { hosted: true });
  if (!home) return { net: true };
  const oid = /"website":\{"id":"([0-9a-f]{24})"/.exec(home.text);
  const site = oid ? iso(parseInt(oid[1].slice(0, 8), 16) * 1000) : null;

  let prod = null, items = 0;
  const sm = await get(`https://${dom}/sitemap.xml`, { hosted: true });
  const locs = sm ? [...sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]) : [];
  const collections = [...new Set(locs.filter((u) => u.includes("/p/")).map((u) => u.split("/p/")[0]))].slice(0, 3);
  for (const c of collections) {
    await sleep(400);
    const r = await get(`${c}?format=json`, { hosted: true, maxBytes: 3_000_000 });
    let j = null; try { j = r ? JSON.parse(r.text) : null; } catch { /* not JSON */ }
    for (const it of j?.items ?? []) {
      items++;
      if (typeof it.addedOn === "number") { const d = iso(it.addedOn); if (plausible(d) && (!prod || d < prod)) prod = d; }
    }
  }
  if (prod) return { date: prod, source: "sq_product_added", hint: `${items} products` };
  if (site && plausible(site)) return { date: site, source: "sq_site_created", hint: "no products" };
  return { none: true };
}

async function wix(dom) {
  const sm = await get(`https://${dom}/store-products-sitemap.xml`, { hosted: true });
  if (!sm) return { net: true };
  const urls = sm.status === 200 ? [...sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]) : [];
  if (!urls.length) return { none: true, hint: "no products" };
  const pick = urls.length > 6 ? [...urls.slice(0, 3), ...urls.slice(-3)] : urls;
  let best = null;
  for (const u of pick) {
    await sleep(700);
    const r = await get(u, { hosted: true, maxBytes: 3_000_000 });
    const m = r && /"createVersion":(\d{16})/.exec(r.text);
    if (m) { const d = iso(Number(m[1]) / 1000); if (plausible(d) && (!best || d < best)) best = d; }
  }
  return best ? { date: best, source: "wix_product_created", hint: `${urls.length} products` } : { none: true, hint: `${urls.length} products, undated` };
}

async function wp(dom) {
  let net = false;
  for (const p of ["wp/v2/posts", "wp/v2/pages", "wp/v2/product"]) {
    const r = await get(`https://${dom}/wp-json/${p}?per_page=1&orderby=date&order=asc&_fields=date`, { maxBytes: 200_000 });
    if (!r) { net = true; continue; }
    if (r.status !== 200) continue;
    let a = null; try { a = JSON.parse(r.text); } catch { /* not JSON */ }
    const d = Array.isArray(a) && typeof a[0]?.date === "string" ? a[0].date.slice(0, 10) : null;
    if (plausible(d)) return { date: d, source: "wp_oldest" };
  }
  return net ? { net: true } : { none: true };
}

// Paths regenerated on a cache flush or a deploy: their timestamps say nothing about the site's age.
const VOLATILE = /\/(cache|pub\/static|static\/version\d*|_next\/static)\//i;

async function assets(dom) {
  const r = await get(`https://${dom}/`);
  if (!r) return { net: true };
  if (r.status >= 400) return { none: true, hint: `homepage ${r.status}` };
  const bare = dom.replace(/^www\./, "");
  const base = r.url || `https://${dom}/`;
  const imgs = [];
  for (const m of r.text.matchAll(/(?:src|href|data-src|data-original)=["']([^"']+?\.(?:jpe?g|png|webp|gif))(?:\?[^"']*)?["']/gi)) {
    let u; try { u = new URL(m[1].replace(/&amp;/g, "&"), base); } catch { continue; }
    const h = u.hostname.toLowerCase();
    if ((h === bare || h.endsWith("." + bare)) && !VOLATILE.test(u.pathname) && !imgs.includes(u.href)) imgs.push(u.href);
    if (imgs.length >= 10) break;
  }
  if (!imgs.length) return { none: true, hint: "no own images" };
  const dates = [];
  for (const u of imgs) {
    await sleep(200);
    let h = await get(u, { method: "HEAD", maxBytes: 1 });
    if (h && (h.status >= 400 || !h.lastModified)) h = await get(u, { maxBytes: 1024 });   // some servers refuse HEAD
    const t = h?.status === 200 && h.lastModified ? Date.parse(h.lastModified) : NaN;
    // A timestamp of "now" means the server generates the file per request: no information.
    if (!isNaN(t) && t < Date.now() - 2 * DAY) { const d = iso(t); if (plausible(d)) dates.push(d); }
  }
  if (dates.length < 2) return { none: true, hint: `${dates.length}/${imgs.length} images dated` };
  dates.sort();
  const d = dates[0];
  if (d > iso(Date.now() - 90 * DAY) && dates.length < 3) return { none: true, hint: "recent, too few images" };
  return { date: d, source: "asset_lastmod", hint: `${dates.length}/${imgs.length} images` };
}

const SIGNALS = { bumpa, squarespace, wix, wp, assets };

/* ---- state ----------------------------------------------------------------------------------- */
function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; } }
function saveState(s) {
  if (DRY) return;
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(s));
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
}
const due = (e) => !e || Date.now() - Date.parse(e.at) > (RETRY_DAYS[e.r] ?? 1) * DAY;

/* ---- main ------------------------------------------------------------------------------------ */
async function main() {
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2, idle_timeout: 20,
    connection: { statement_timeout: 120000 } });
  const state = loadState();
  try {
    const platforms = ONLY_PLATFORM ? [ONLY_PLATFORM] : Object.keys(METHOD);
    const cands = ONLY_DOMAIN
      ? await sql`SELECT domain, platform, country FROM imported_stores WHERE domain = ${ONLY_DOMAIN}`
      : await sql`
        SELECT domain, platform, country FROM imported_stores
        WHERE published AND platform = ANY(${platforms}) AND country = ANY(${MARKETS})
          AND activity_tier IS DISTINCT FROM 'not_a_store'
          AND coalesce(live_status, '') NOT IN ('dead', 'migrated')
          AND (launched_at IS NULL OR launched_source = 'cert')
          AND (first_product_at IS NULL OR first_product_at !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}')
        ORDER BY (country IN ('ZA', 'KE', 'NG')) DESC, discovered_at DESC NULLS LAST`;
    const rows = cands.filter((r) => METHOD[r.platform] && (ONLY_DOMAIN || due(state[r.domain]))).slice(0, LIMIT);
    console.log(`other-cms-date: ${rows.length} of ${cands.length} undated stores due (${MARKETS.join(",")}), ` +
      `concurrency ${CONC}, ${proxies.length} proxies for hosted platforms${DRY ? " [DRY RUN]" : ""}`);

    const slots = {};   // per hosted platform: how many in flight
    const tally = {};
    let i = 0, done = 0;
    async function worker() {
      while (i < rows.length) {
        const row = rows[i++];
        const kind = METHOD[row.platform];
        if (HOSTED.has(kind)) { while ((slots[kind] ?? 0) >= PER_PLATFORM) await sleep(250); slots[kind] = (slots[kind] ?? 0) + 1; }
        let res;
        try { res = await SIGNALS[kind](row.domain); } catch (e) { res = { net: true, hint: e.message }; }
        finally { if (HOSTED.has(kind)) slots[kind]--; }

        const t = (tally[row.platform] ??= { tried: 0, dated: 0, none: 0, net: 0 });
        t.tried++;
        let r = res.net ? "net" : res.date ? "dated" : "none";
        if (r === "dated" && !DRY) {
          const w = await sql`UPDATE imported_stores SET launched_at = ${res.date}::date, launched_source = ${res.source}
            WHERE domain = ${row.domain} AND (launched_at IS NULL OR launched_source = 'cert')
              AND (first_product_at IS NULL OR first_product_at !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}')`
            .catch((e) => { console.error(`  ! ${row.domain}: ${e.message}`); return null; });
          if (!w) r = "net";
        }
        t[r]++;
        state[row.domain] = { at: new Date().toISOString(), r, ...(res.source ? { src: res.source, d: res.date } : {}), ...(res.hint ? { hint: res.hint } : {}) };
        if (DRY || ONLY_DOMAIN) console.log(`  ${r === "dated" ? "✓" : "·"} ${row.platform.padEnd(12)} ${row.domain}: ${res.date ? `${res.date} ${res.source}` : r}${res.hint ? ` (${res.hint})` : ""}`);
        if (++done % 100 === 0) { saveState(state); console.log(`  … ${done}/${rows.length}`); }
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, CONC) }, worker));
    saveState(state);
    console.log("\nplatform        tried  dated  none  net");
    for (const [p, t] of Object.entries(tally).sort((a, b) => b[1].tried - a[1].tried))
      console.log(`${p.padEnd(14)} ${String(t.tried).padStart(6)} ${String(t.dated).padStart(6)} ${String(t.none).padStart(5)} ${String(t.net).padStart(4)}`);
  } finally { await sql.end(); closeAgents(); }
}
main().catch((e) => { console.error(e); process.exit(1); });
