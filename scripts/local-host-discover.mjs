/**
 * local-host-discover — find KE/NG shops our certificate feed can't, by looking at their neighbours.
 *
 * Why: the 12-02 coverage benchmark missed ~45% of Kenyan/Nigerian shops, nearly all small
 * WooCommerce or custom builds, and half of them on .com, which ct_tail only keeps for Shopify.
 * Small local shops cluster on a few shared servers (Truehost/Leaseweb-style boxes host 70-117 of
 * our visible Kenyan shops EACH), so a reverse-IP lookup of a server we already know hosts shops
 * lists its other tenants, .com ones included. One pilot lookup (84.16.251.118, 12-15) gave 256
 * domains new to us, ~15 of them real Kenyan shops.
 *
 * Steps, per run:
 *   1. Server map: resolve every visible self-hosted KE/NG store (A record, public resolvers), group
 *      by IP. Servers with >= --min-stores of them, minus CDN/builder ranges, are "shared hosts".
 *      Cached in the state file for 7 days.
 *   2. Reverse-IP each shared host not looked up in the last 60 days, via HackerTarget's free
 *      keyless API (~20 lookups/day per IP, 500 names per answer). We stop at the quota header.
 *   3. Apex-normalise the names, drop anything we hold or already checked (90-day retry).
 *   4. Homepage check, politely: every candidate of one lookup sits on the SAME server, so at most
 *      2 fetches in flight per server with a gap between them. WooCommerce sites are confirmed
 *      through the Store API (products + currency); others need cart markup and >= 2 local prices.
 *   5. Land each shop published=false, source='local_host_rip', with country from its own prices
 *      (KES -> KE, NGN -> NG; a .ke/.ng domain priced otherwise keeps its ccTLD). Publishing stays
 *      with the existing lanes: WooCommerce -> woo-checkout-probe (Africa first) -> reconcile-probed;
 *      custom -> confirm-custom.
 *
 *   node --env-file=.env.local scripts/local-host-discover.mjs [--markets KE,NG] [--lookups 15]
 *        [--min-stores 5] [--ip 1.2.3.4] [--dry-run] [--state PATH]
 */
import postgres from "postgres";
import { Resolver } from "dns/promises";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { dirname } from "path";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const MARKETS = arg("markets", "KE,NG").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const LOOKUPS = +arg("lookups", 15);
const MIN_STORES = +arg("min-stores", 5);
const ONE_IP = arg("ip", "");
const DRY = process.argv.includes("--dry-run");
const STATE = arg("state", `${homedir()}/storepulse/logs/local-host-state.json`);
const UA = "TerrainBot/1.0 (+https://heyterrain.com/about; store check)";
const DAY = 86400e3;

const SELF_HOSTED = ["WooCommerce", "custom", "OpenCart", "PrestaShop", "Magento", "Odoo", "SureCart",
  "WP eCommerce", "Bagisto", "Shopware", "X-Cart", "WordPress", "nopCommerce"];
const CUR2C = { KES: "KE", NGN: "NG", GHS: "GH", ZAR: "ZA", UGX: "UG", TZS: "TZ", RWF: "RW" };
const PRICE = { KE: /(?:KSh|Ksh|KES|Kshs)\.?\s?[\d,]{2,}/g, NG: /(?:₦|&#8358;|NGN)\s?[\d,]{2,}/g };
// CDN / builder / big-cloud front ends: their tenants are the whole world, not local shops.
const CDN = [["104.16.0.0", 12], ["172.64.0.0", 13], ["188.114.96.0", 20], ["162.158.0.0", 15],
  ["198.185.159.0", 24], ["198.49.23.0", 24], ["216.198.79.0", 24], ["76.76.21.0", 24], ["64.29.17.0", 24],
  ["185.230.60.0", 22], ["23.227.38.0", 24], ["75.2.0.0", 16], ["99.83.0.0", 16], ["13.248.0.0", 16],
  ["3.33.0.0", 16], ["15.197.0.0", 16], ["34.0.0.0", 8], ["35.0.0.0", 8], ["151.101.0.0", 16],
  ["192.0.78.0", 24], ["185.199.108.0", 22]];
const ip2n = (ip) => ip.split(".").reduce((a, b) => a * 256 + +b, 0);
const isCdn = (ip) => CDN.some(([base, bits]) => (ip2n(ip) >>> (32 - bits)) === (ip2n(base) >>> (32 - bits)));

const JUNK = /^(autodiscover|mail|webmail|cpanel|webdisk|cpcalendars|cpcontacts|ftp|www|whm|ns\d*|smtp|pop|imap|mx|staging|dev|test|old|demo|\d+)\./;
const SFX2 = /\.(co|or|ac|go|ne|sc|me|info|com|org|net|edu|gov|mil|sch|name|mobi)\.(ke|ng)$/;
const apex = (h) => { let x = h; for (let i = 0; i < 3; i++) x = x.replace(JUNK, ""); const p = x.split(".");
  return SFX2.test(x) ? p.slice(-3).join(".") : p.slice(-2).join("."); };
const ccTld = (d) => (d.endsWith(".ke") ? "KE" : d.endsWith(".ng") ? "NG" : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
state.ips ??= {}; state.seen ??= {};
const saveState = () => { if (DRY) return; mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE + ".tmp", JSON.stringify(state)); renameSync(STATE + ".tmp", STATE); };

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2, idle_timeout: 15,
  connection: { statement_timeout: 120000 } });

async function get(url, ms = 15000) {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,application/json" }, redirect: "follow",
    signal: AbortSignal.timeout(ms) });
  const body = (await r.text()).slice(0, 600000);
  return { ok: r.ok, status: r.status, url: r.url, body };
}

// ---- 1. shared-host map ---------------------------------------------------------------------
async function serverMap() {
  if (state.map && Date.now() - state.map.at < 7 * DAY) return state.map.ips;
  const rows = await sql`SELECT domain, country FROM imported_stores
    WHERE published AND country = ANY(${MARKETS}) AND platform = ANY(${SELF_HOSTED})
      AND activity_tier IS DISTINCT FROM 'not_a_store' AND coalesce(live_status,'') NOT IN ('dead','migrated')`;
  const res = new Resolver(); res.setServers(["8.8.8.8", "1.1.1.1"]);
  const by = {}; const q = rows.map((r) => r.domain.replace(/^www\./, ""));
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (let d; (d = q.shift()); ) {
      try { const [ip] = await res.resolve4(d); if (ip && !isCdn(ip)) by[ip] = (by[ip] || 0) + 1; } catch {}
    }
  }));
  const ips = Object.entries(by).filter(([, n]) => n >= MIN_STORES).sort((a, b) => b[1] - a[1]);
  state.map = { at: Date.now(), stores: rows.length, ips };
  console.log(`server map: ${rows.length} visible self-hosted ${MARKETS.join("/")} stores → ${ips.length} shared hosts with ≥${MIN_STORES}`);
  return ips;
}

// ---- 2. reverse IP ------------------------------------------------------------------------
let quotaLeft = Infinity;
async function reverseIp(ip) {
  const r = await fetch(`https://api.hackertarget.com/reverseiplookup/?q=${ip}`, { headers: { "user-agent": UA },
    signal: AbortSignal.timeout(40000) });
  const q = r.headers.get("x-api-quota"), c = r.headers.get("x-api-count");
  if (q != null && c != null) quotaLeft = Math.max(0, +q - +c);
  const body = await r.text();
  if (!r.ok || /API count exceeded|error|invalid/i.test(body.slice(0, 200))) throw new Error(`hackertarget: ${body.slice(0, 120)}`);
  return body.split("\n").map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s));
}

// ---- 4. classify one site -----------------------------------------------------------------
function nameFrom(html, d) {
  const og = html.match(/property=["']og:site_name["'][^>]*content=["']([^"']{2,80})/i)?.[1];
  const t = html.match(/<title[^>]*>([^<]{2,160})<\/title>/i)?.[1];
  const dec = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, "&")
    .replace(/&rsquo;|&lsquo;/g, "'").replace(/&ndash;/g, "–").replace(/&mdash;/g, "—").replace(/&nbsp;/g, " ");
  const raw = dec(og || t || "").split(/\s[|–—:-]\s/)[0].replace(/\s+/g, " ").replace(/[\s|:–—-]+$/, "").trim();
  return raw && raw.length <= 60 && !/^(home|shop|welcome|index)$/i.test(raw) ? raw : null;
}
function detectCms(h) {
  if (/woocommerce|wc-block|\/wp-json\/wc\//i.test(h)) return "WooCommerce";
  if (/catalog\/view\/theme|route=product\//i.test(h)) return "OpenCart";
  if (/prestashop/i.test(h)) return "PrestaShop";
  if (/data-mage-init|Magento_/i.test(h)) return "Magento";
  if (/\/web\/assets\/|odoo\.define|data-oe-model/i.test(h)) return "Odoo";
  if (/\/vendor\/webkul\/|bagisto/i.test(h)) return "Bagisto";
  if (/cdn\.shopify\.com/i.test(h)) return "Shopify";
  return null;
}
async function check(d) {
  const home = await get(`https://${d}/`).catch(() => get(`http://${d}/`));
  if (!home.ok) return { v: `http${home.status}` };
  const finalHost = new URL(home.url).hostname.replace(/^www\./, "");
  if (apex(finalHost) !== d) return { v: "redirect", to: finalHost };
  const h = home.body, cms = detectCms(h);
  const cart = /add[_-]to[_-]cart|single_add_to_cart|data-product_id|addtocart|product-price/i.test(h);
  const prices = Object.fromEntries(Object.entries(PRICE).map(([c, re]) => [c, (h.match(re) || []).length]));
  const name = nameFrom(h, d);
  if (cms === "Shopify") return { v: "shopify" };          // Shopify on a local box: CT already covers it
  if (cms === "WooCommerce") {
    const api = await get(`https://${d}/wp-json/wc/store/v1/products?per_page=3`, 12000).catch(() => null);
    let list = null; try { list = api?.ok ? JSON.parse(api.body) : null; } catch {}
    if (Array.isArray(list)) {
      if (!list.length) return { v: "woo_empty" };
      // Country only from a local currency. A .co.ke/.or.ke site pricing in USD was, in the 12-15
      // dry run, a tour operator, an NGO or a county office: not a shop selling to Kenyans.
      const cur = list[0]?.prices?.currency_code?.toUpperCase() || null;
      if (cur && !CUR2C[cur]) return { v: `foreign_${cur}` };
      return { v: "store", platform: "WooCommerce", currency: cur, country: CUR2C[cur] || null, name, how: cur ? "store_api" : "tld" };
    }
    // Store API off (old Woo or blocked): fall back to the homepage, which must show a cart and local prices.
    const top = Object.entries(prices).sort((a, b) => b[1] - a[1])[0];
    if (cart && top[1] >= 2) return { v: "store", platform: "WooCommerce", currency: top[0] === "KE" ? "KES" : "NGN", country: top[0], name, how: "homepage" };
    return { v: "woo_unconfirmed" };
  }
  const top = Object.entries(prices).sort((a, b) => b[1] - a[1])[0];
  if (cart && top[1] >= 2) return { v: "store", platform: cms || "custom", currency: top[0] === "KE" ? "KES" : "NGN", country: top[0], name, how: "homepage" };
  return { v: "not_store" };
}

// ---- main ---------------------------------------------------------------------------------
const tally = {}; const landed = [];
try {
  const map = ONE_IP ? [[ONE_IP, 0]] : await serverMap();
  const due = map.filter(([ip]) => ONE_IP || !state.ips[ip] || Date.now() - state.ips[ip].at > 60 * DAY).slice(0, LOOKUPS);
  console.log(`${due.length} shared hosts due a lookup (of ${map.length}); lookup budget ${LOOKUPS}${DRY ? " [DRY RUN]" : ""}`);

  // Do the lookups first (cheap, sequential), then check sites three servers at a time.
  const batches = [];
  for (const [ip, n] of due) {
    if (quotaLeft <= 0) { console.log("reverse-IP quota used up for today; stopping lookups"); break; }
    let names;
    try { names = await reverseIp(ip); } catch (e) { console.log(`  ${ip}: ${e.message}`); break; }
    state.ips[ip] = { at: Date.now(), names: names.length, ours: n };
    const ap = [...new Set(names.map(apex))].filter((d) => d.includes(".") && !/\.(gov|go|ac|edu|sch|mil)\./.test(d + "."));
    const held = new Set((await sql`SELECT domain FROM imported_stores WHERE domain = ANY(${ap.flatMap((d) => [d, "www." + d])})`)
      .map((r) => r.domain.replace(/^www\./, "")));
    const fresh = ap.filter((d) => !held.has(d) && !(state.seen[d] && Date.now() - state.seen[d].at < 90 * DAY));
    console.log(`  ${ip} (${n} of ours): ${names.length} names → ${ap.length} sites, ${held.size} held, ${fresh.length} to check${names.length >= 500 ? " (answer capped at 500)" : ""}`);
    batches.push({ ip, fresh });
    await sleep(2000);
  }
  saveState();

  const work = [...batches];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let b; (b = work.shift()); ) {
      const q = [...b.fresh];
      await Promise.all([0, 1].map(async () => {
        for (let d; (d = q.shift()); ) {
          let r;
          try { r = await check(d); } catch { r = { v: "unreachable" }; }
          if (r.v === "store") {
            const cc = ccTld(d);
            if (!r.country && cc) r.country = cc;
            if (r.country && !MARKETS.includes(r.country)) r.v = `store_${r.country}`;
            else if (!r.country) r.v = "store_no_country";
          }
          tally[r.v] = (tally[r.v] || 0) + 1;
          state.seen[d] = { at: Date.now(), v: r.v };
          if (r.v === "store") landed.push({ d, ...r, ip: b.ip });
          await sleep(700);
        }
      }));
    }
  }));

  if (landed.length && !DRY) {
    const rows = landed.map((s) => ({ domain: s.d, name: s.name, platform: s.platform, published: false,
      source: "local_host_rip", country: s.country, country_source: s.how === "store_api" || s.how === "homepage" ? "storefront" : "tld",
      currency: s.currency && /^[A-Z]{3}$/.test(s.currency) ? s.currency : null, live_status: "active",
      discovered_at: new Date() }));
    const cols = ["domain", "name", "platform", "published", "source", "country", "country_source", "currency", "live_status", "discovered_at"];
    let n = 0;
    for (let i = 0; i < rows.length; i += 200) {
      const res = await sql`INSERT INTO imported_stores ${sql(rows.slice(i, i + 200), ...cols)} ON CONFLICT (domain) DO NOTHING`;
      n += res.count;
    }
    console.log(`landed ${n} new shops (published=false, source=local_host_rip)`);
  }
  saveState();
  console.log("verdicts:", JSON.stringify(tally));
  const by = {}; for (const s of landed) { const k = `${s.country} ${s.platform}`; by[k] = (by[k] || 0) + 1; }
  console.log("shops found:", JSON.stringify(by));
  for (const s of landed.slice(0, 40)) console.log(`  ${s.country} ${s.platform.padEnd(11)} ${s.d}  ${s.currency || ""} ${s.name || ""}`);
} finally {
  await sql.end();
}
