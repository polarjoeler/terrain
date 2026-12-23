/** magento-probe (PROTOTYPE) — payment + confirmation probe for banked Magento / Adobe
 *  Commerce stores.
 *
 *  What we learned building this: unlike Shopify (uniform checkout page) and Woo (uniform
 *  Store API), Magento payment methods live on the CHECKOUT step and its REST/GraphQL cart
 *  endpoints are store-variable — often behind a locale path, a 301, or disabled — so FULL
 *  gateway coverage needs per-store checkout automation (Phase 2). This prototype captures
 *  the cheap, reliable signals now and flags which stores are Phase-2-ready:
 *    1. confirm it's really Magento (many BuiltWith "Magento" labels are stale) + version,
 *    2. homepage-visible EXPRESS gateways (PayPal / Amazon Pay / Apple Pay / Stripe / Adyen
 *       express buttons render on the homepage — a partial but zero-cart payment signal),
 *    3. whether the GraphQL endpoint answers `storeConfig` — the stores where we CAN later
 *       pull available_payment_methods via a guest cart (api_open flag).
 *
 *  Results are BANKED (payments on published=false rows) — not surfaced in insights yet.
 *
 *    node --env-file=.env.local scripts/magento-probe.mjs [--limit 400] [--concurrency 6] [--dry-run]
 *    node --env-file=.env.local scripts/magento-probe.mjs --recheck-built-in --limit 7000 [--before 2026-12-24] [--dry-run]
 */
import postgres from "postgres";
import { workReady } from "./lib/work-ready.mjs";
import { magentoGateways, correctPayments } from "./lib/magento-gateways.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const LIMIT = parseInt(arg("--limit", "400"), 10);
const CONC = parseInt(arg("--concurrency", "6"), 10);
const DRY = process.argv.includes("--dry-run");
// Re-read stores saved with a method Magento ships with, whatever their last check: the one-off clean-up of
// what the probe saved before 2026-12-23 (lib/magento-gateways.mjs). ZA/KE/NG first. --before (default: now)
// leaves out stores checked since then, so an interrupted run can carry on where it stopped.
const RECHECK = process.argv.includes("--recheck-built-in");
const BEFORE = new Date(arg("--before", new Date().toISOString()));
const UA = "Mozilla/5.0 (compatible; terrain-radar/1.0; +magento-probe)";

const MAGENTO_MARK = ["magento_", "data-mage-init", "/pub/static/version", "mage/cookies", "x-magento-init"];
const VER_RE = /"version"\s*:\s*"([0-9.]+)"|Magento\/([0-9.]+)/i;
async function get(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try { return await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": UA }, ...opts }); }
  catch { return null; } finally { clearTimeout(t); }
}

async function mapLimit(items, n, fn) {
  let i = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx]); }
  }));
}

async function probe(domain) {
  const r = await get(`https://${domain}/`);
  if (!r || !r.ok) return { domain, ok: false };
  const html = (await r.text().catch(() => "")).slice(0, 800_000);
  const hay = html.toLowerCase();
  const isMagento = MAGENTO_MARK.some((m) => hay.includes(m));
  const gws = magentoGateways(html);
  if (RECHECK) return { domain, ok: true, isMagento, gateways: gws, html, version: null, apiOpen: false };
  let version = (html.match(VER_RE) || [])[1] || (html.match(VER_RE) || [])[2] || null;
  // Magento hides its version on the homepage (security), so try the canonical /magento_version
  // endpoint too — off on most stores, but the reliable source on the minority that leave it on.
  if (!version) {
    const mv = await get(`https://${domain}/magento_version`);
    if (mv && mv.ok) {
      const body = (await mv.text().catch(() => "")).slice(0, 200);
      const m = body.match(/Magento\/([0-9.]+)/i);
      if (m && body.length < 200) version = m[1];   // guard: real endpoint returns a short string, not a page
    }
  }
  // Is the GraphQL endpoint open? (the stores we can later pull full payment methods from)
  const g = await get(`https://${domain}/graphql`, {
    method: "POST", headers: { "User-Agent": UA, "Content-Type": "application/json" },
    body: JSON.stringify({ query: "{storeConfig{store_code base_currency_code}}" }),
  });
  let apiOpen = false;
  if (g && g.ok) { try { apiOpen = !!(await g.json())?.data?.storeConfig; } catch { /* not json */ } }
  return { domain, ok: true, isMagento, gateways: gws, html, version, apiOpen };
}

async function main() {
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: Math.min(CONC + 1, 6), idle_timeout: 20 });
  try {
    // The due Magento stores are found on store_work (the slim per-store table) and only those rows are
    // read from imported_stores, by primary key, for the sales order — instead of a full scan of
    // imported_stores for one platform. The rule is re-checked on imported_stores, so the pick is the same.
    const due = sql`lower(i.platform) = 'magento'
        AND (i.live_status IS NULL OR i.live_status NOT IN ('dead','migrated'))
        AND (i.payments_checked_at IS NULL OR i.payments_checked_at < now() - interval '30 days')`;
    const rows = RECHECK
      ? await sql`
        SELECT i.domain, i.country, i.payments FROM imported_stores i
        WHERE lower(i.platform) = 'magento' AND i.payments_source IS NULL
          AND (i.live_status IS NULL OR i.live_status NOT IN ('dead','migrated'))
          AND i.payments ~* 'braintree|authorize\\.?net|paypal|amazon pay|google pay|apple pay|klarna'
          AND (i.payments_checked_at IS NULL OR i.payments_checked_at < ${BEFORE})
        ORDER BY (i.country IN ('ZA','KE','NG')) DESC NULLS LAST, i.published DESC, i.domain
        LIMIT ${LIMIT}`
      : await workReady(sql)
      ? await sql`
        SELECT i.domain, i.country, i.payments FROM store_work w JOIN imported_stores i ON i.domain = w.domain
        WHERE w.platform = 'magento' AND w.live AND (w.pay_at IS NULL OR w.pay_at < now() - interval '30 days') AND ${due}
        ORDER BY i.estimated_monthly_sales DESC NULLS LAST
        LIMIT ${LIMIT}`
      : await sql`SELECT i.domain, i.country, i.payments FROM imported_stores i WHERE ${due} ORDER BY i.estimated_monthly_sales DESC NULLS LAST LIMIT ${LIMIT}`;
    console.log(`magento-probe: ${rows.length} Magento stores (conc ${CONC})${DRY ? " [DRY]" : ""}`);

    let confirmed = 0, mismatch = 0, withPay = 0, apiOpen = 0, opened = 0, failed = 0;
    const removed = new Map(), changes = [];
    const tally = new Map();
    await mapLimit(rows, CONC, async ({ domain, country, payments }) => {
      const r = await probe(domain);
      if (!r.ok) return;
      opened++;
      const now = correctPayments(payments, r.html);
      if (now !== payments) {
        const has = new Set((now ?? "").split("; "));
        for (const g of (payments ?? "").split(/\s*[;,]\s*/)) if (g && !has.has(g)) removed.set(g, (removed.get(g) ?? 0) + 1);
        changes.push({ domain, country, was: payments, now });
      }
      if (r.isMagento) confirmed++; else mismatch++;
      if (r.apiOpen) apiOpen++;
      if (r.gateways.length) { withPay++; for (const g of r.gateways) tally.set(g, (tally.get(g) ?? 0) + 1); }
      if (!DRY) {
        // Confirmed Magento graduates to published=true (like Woo after woo_probe) so it surfaces
        // in insights + coverage + leads with its version. Mislabeled rows stay banked (untouched).
        await sql`UPDATE imported_stores SET
          published = ${r.isMagento ? true : sql`published`},
          payments = CASE WHEN payments_source IS NULL AND payments IS NOT DISTINCT FROM ${payments} THEN ${now} ELSE payments END,
          platform_version = COALESCE(${r.version}, platform_version),
          payments_checked_at = now()
          WHERE domain = ${domain}`.catch((e) => { failed++; if (failed <= 3) console.log(`  write failed: ${e.message}`); });
      }
    });
    console.log(`confirmed Magento ${confirmed} · mislabeled ${mismatch} · GraphQL-open (Phase-2 ready) ${apiOpen}`);
    console.log(`homepage express gateways found on ${withPay} stores:`,
      [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join(", ") || "(none)");
    console.log(`opened ${opened} of ${rows.length} · payments changed on ${changes.length} · names removed:`,
      [...removed.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join(", ") || "(none)", failed ? `· ${failed} writes failed` : "");
    if (DRY) for (const c of changes.slice(0, 25)) console.log(`  ${c.domain} [${c.country}]  ${c.was ?? "-"}  →  ${c.now ?? "-"}`);
    console.log("NOTE: homepage express is partial — full Magento gateway coverage needs the guest-cart checkout flow (Phase 2, use the api_open stores).");
  } finally { await sql.end(); }
}
main().catch((e) => { console.error(e); process.exit(1); });
