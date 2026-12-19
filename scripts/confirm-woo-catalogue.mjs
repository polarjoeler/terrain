/** confirm-woo-catalogue — the publish path for banked WooCommerce sites, decided by their catalogue.
 *
 *  16.5k live WooCommerce sites in ZA alone sat at published=false, 12.4k of them never checked for
 *  activity at all (2026-11-24). A 100-site sample: 28 have a product catalogue, 21 sell online. This
 *  lane asks each one's public Store API for one page of products (ONE request, the store's own host,
 *  never the Shopify edge, no paid API) and publishes only when lib/woo-confirm.mjs says "store":
 *  >= MIN_BUYABLE buyable, priced products, not a theme demo, priced in the market's currency.
 *
 *  Quote-only catalogues (real products, no online checkout) also publish since 2026-11-26, as leads
 *  with payments_source 'no_checkout' (a known answer, not a payments gap), through the same homepage,
 *  holding-page and name checks. --recheck-quotes re-asks sites already stamped, once, so the ones
 *  banked as quote-only before that change get their publish.
 *
 *  Demos, one-product sites and missing Store APIs stay banked and are stamped
 *  (cms_confirm_at, the shared confirm-lane clock) so they are asked again in 30 days, not every run.
 *  Unreachable sites come back in 7.
 *
 *  POOLS (--pool, default woo,unlabelled,hidden). The December 2026 benchmark found proven stores we held
 *  but did not show, sitting where no publish lane looked:
 *    woo         unpublished platform='WooCommerce'
 *    unlabelled  unpublished with no platform, 'WordPress' or 'X-Cart' (46k in ZA/KE/NG: old BuiltWith
 *                imports, WordPress finds whose shop was never seen, and a bad X-Cart signature)
 *    hidden      PUBLISHED Woo stores an old homepage check labelled not_a_store, which lib/browse.ts hides
 *                (toolz.ng: 3,337 products). A pass only lifts the label.
 *
 *  CLOSED STORE API. About half of these shops block or remove the Store API (pethero.co.za, 3,744
 *  products). They get confirm-custom's strict homepage test instead: a cart action, two or more prices in
 *  the market's currency, not a non-retail trade, a name that belongs to the domain. If the homepage shows
 *  no prices, /shop/ is read once.
 *
 *  NEVER republishes a person's decision: a row whose latest store_edits 'published' edit is a false
 *  (the card-capture fakes, the Springbok clones, Radar confirmations) is excluded from the queue.
 *  Every publish writes its own store_edits row, so the lane is auditable and reversible.
 *
 *    node --env-file=.env.local scripts/confirm-woo-catalogue.mjs --dry [--country ZA] [--limit 200]
 *    node --env-file=.env.local scripts/confirm-woo-catalogue.mjs [--country ZA,KE,NG] [--limit 1500] [--concurrency 6]
 *    node --env-file=.env.local scripts/confirm-woo-catalogue.mjs --domains a.co.za,b.co.za --dry
 */
import postgres from "postgres";
import { judgeCatalogue, isHoldingPage, tidyName } from "./lib/woo-confirm.mjs";
import { extractName, badName, decodeHtml } from "./confirm-other-cms.mjs";
import { judge, pickName, matchesDomain } from "./confirm-custom.mjs";
import { classify } from "./lib/storefront-classify.mjs";

const DRY = process.argv.includes("--dry");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const LIMIT = Number(arg("--limit", 1500));
const CONC = Number(arg("--concurrency", 6));
const PAUSE_MS = Number(arg("--pause", 400));
const COUNTRIES = arg("--country", "ZA,KE,NG").split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
const RECHECK_QUOTES = process.argv.includes("--recheck-quotes");
const POOLS = new Set(arg("--pool", "woo,unlabelled,hidden").split(",").map((p) => p.trim()).filter(Boolean));
for (const p of POOLS) if (!["woo", "unlabelled", "hidden"].includes(p)) { console.error(`unknown --pool ${p}`); process.exit(2); }
// Re-ask rows stamped before this date, whatever their retry clock says (one-off, after a rule change).
const RECHECK_BEFORE = arg("--recheck-before", null);
const DOMAINS = arg("--domains", null)?.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean) ?? null;
const EDITOR = "lane:confirm-woo-catalogue";
// Same rule as confirm-other-cms: staging/API/dev hosts are never a lead in their own right.
const NON_PROD_HOST = String.raw`^(dev|stg|stage|staging|test|uat|qa|preview|sandbox|api|admin|cms)[-.]|[-.](stg|staging|dev|uat|sandbox)[-.]`;
const UA = "TerrainBot/1.0 (+https://heyterrain.com/about; store check)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bare = (h) => String(h ?? "").toLowerCase().replace(/^www\./, "");

/** One page of the catalogue. Returns { products } or { error, permanent }. */
async function fetchCatalogue(domain) {
  try {
    const r = await fetch(`https://${domain}/wp-json/wc/store/v1/products?per_page=20`, {
      headers: { "User-Agent": UA, Accept: "application/json" }, redirect: "follow", signal: AbortSignal.timeout(15000) });
    // 404 / 401 / 403: the Store API is absent or closed — a fact about the site, not a blip.
    if ([401, 403, 404, 410].includes(r.status)) return { error: `HTTP ${r.status}`, permanent: true };
    if (!r.ok) return { error: `HTTP ${r.status}`, permanent: false };
    // Another domain's catalogue is that domain's lead, not this one's (habits.co.za → basique.co.za).
    if (bare(new URL(r.url).host) !== bare(domain)) return { error: `redirects to ${new URL(r.url).host}`, offsite: true };
    if (!(r.headers.get("content-type") ?? "").includes("json")) return { error: "non-JSON", permanent: true };
    const products = await r.json();
    return Array.isArray(products) ? { products } : { error: "not a list", permanent: true };
  } catch (e) {
    return { error: e?.name === "TimeoutError" ? "timeout" : String(e?.cause?.code ?? e?.message ?? e).slice(0, 40), permanent: false };
  }
}

/** One page of the site itself, or { fail }. */
async function page(domain, path = "/") {
  try {
    const r = await fetch(`https://${domain}${path}`, { headers: { "User-Agent": UA }, redirect: "follow", signal: AbortSignal.timeout(12000) });
    if (bare(new URL(r.url).host) !== bare(domain)) return { fail: "redirect_offsite" };
    const ct = r.headers.get("content-type") || "";
    if (!r.ok || !/html/i.test(ct)) return { fail: "home_unreachable" };
    return { html: decodeHtml(await r.arrayBuffer(), ct).slice(0, 1_200_000) };
  } catch { return { fail: "home_unreachable" }; }
}

/** The store's name. A held name that matches the domain, then one the page gives that does, then the held
 *  name anyway, the page's own, and last an og:site_name that is just the domain minus its suffix
 *  ("RadicalRefurbs.co.za"). "Home - BIJOU SA" loses its page label. Until 2026-12-03 only the held name
 *  and og:site_name/title were tried, and stores with a full priced catalogue were dropped as no_name. */
const unlabel = (n) => String(n ?? "").replace(/^(home|homepage|welcome|shop|store)\s*[-|–—:*]\s*/i, "").replace(/\s*[-|–—:]\s*(home|homepage)$/i, "") || null;
export function storeName(held, html, domain) {
  const og = html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']{2,80})["']/i)?.[1]?.trim();
  const fromDomain = og && bare(og) === bare(domain) ? og.replace(/^www\./i, "").split(".")[0] : null;
  const mine = unlabel(held);
  for (const cand of [mine && mine.length <= 40 && matchesDomain(mine, domain) ? mine : null, pickName(html, domain), mine, unlabel(extractName(html)), fromDomain]) {
    const t = tidyName(cand);
    if (t && !badName(t, domain)) return t;
  }
  return null;
}

/** Businesses that put bookable or payable things in a shop cart without being a shop: a hotel's rooms, an
 *  insurer's policies, a course's fees, a charity's donations. Read on the name and <title> only, where the
 *  trade is stated; a description mentions schools and travel on plenty of real shops. Applied to the
 *  unlabelled and hidden pools, whose rows have no platform or an old not_a_store label against them. */
const SERVICE = new RegExp(String.raw`\b(?:hotels?|villas?|lodges?|guest ?houses?|accommodation|resorts?|safaris?|tours?|travels?|car hire|bus bookings?|` +
  String.raw`insurance|assurance|brokers?|attorneys?|law (?:firm|chambers)|bank|loans?|finance|financial|universit(?:y|ies)|colleges?|academy|courses?|training|exams?|past papers|` +
  String.raw`schools?(?! (?:wear|uniforms?|shoes|suppl|books|bags|stationery))|churche?s?|ministr(?:y|ies)|spca|foundation|charity|ngo|association|institute|council|society|` +
  String.raw`e?-?tickets?|hospitals?|clinics?|web ?hosting|domain registration|news|newspaper|magazine|radio|jobs|vacancies|recruitment|real estate|propert(?:y|ies))\b`, "i");
export function serviceTrade(name, html) {
  const title = html.match(/<title[^>]*>([^<]{0,200})/i)?.[1] ?? "";
  return (`${name ?? ""} ${title}`.match(SERVICE) ?? [])[0] ?? null;
}

/** A site with no readable Store API: confirm-custom's homepage rules, then /shop/ if only prices or the
 *  cart are missing. Returns { verdict: "storefront", name, platform } or { verdict: why }. */
async function judgeStorefront(domain, country) {
  const home = await page(domain);
  if (home.fail) return { verdict: home.fail };
  if (isHoldingPage(home.html)) return { verdict: "holding_page" };
  let v = judge(home.html, domain, country), via = "homepage";
  if (!v.ok && ["no_local_prices", "no_commerce_action"].includes(v.why)) {
    const shop = await page(domain, "/shop/");
    if (shop.html) { const both = judge(home.html + shop.html, domain, country); if (both.ok) { v = both; via = "/shop/"; } }
  }
  if (!v.ok) return { verdict: v.why };
  return { verdict: "storefront", name: v.name, html: home.html, via };
}

async function main() {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL not set (--env-file=.env.local)"); process.exit(2); }
  // prepare:false + per-statement timeouts: the pooler drops prepared statements, and a lost reply must
  // not freeze the lane (the 3.6-day hang in woo-catalog-fp, 14→18 Nov).
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 3, idle_timeout: 20, connect_timeout: 30,
    connection: { statement_timeout: 120000, lock_timeout: 10000 } });
  try {
    // A person's decision is final for this lane (see header): no row whose latest edit of the field this
    // lane would change was made by someone else and says no.
    const notHumanNo = sql`NOT EXISTS (
        SELECT 1 FROM (SELECT DISTINCT ON (domain) domain, new_value FROM store_edits
                        WHERE field = 'published' ORDER BY domain, edited_at DESC, id DESC) h
         WHERE h.domain = s.domain AND h.new_value LIKE 'false%')
      AND NOT EXISTS (SELECT 1 FROM store_edits t WHERE t.domain = s.domain AND t.field = 'activity_tier' AND t.editor NOT LIKE 'lane:%')`;
    const pools = [
      POOLS.has("woo") && sql`(NOT s.published AND lower(s.platform) = 'woocommerce')`,
      POOLS.has("unlabelled") && sql`(NOT s.published AND s.activity_tier IS DISTINCT FROM 'not_a_store'
                                      AND (s.platform IS NULL OR s.platform IN ('', 'WordPress', 'X-Cart')))`,
      POOLS.has("hidden") && sql`(s.published AND s.activity_tier = 'not_a_store' AND lower(s.platform) = 'woocommerce')`,
    ].filter(Boolean).reduce((x, y) => sql`${x} OR ${y}`);
    const due = RECHECK_BEFORE ? sql`(s.cms_confirm_at IS NULL OR s.cms_confirm_at < ${RECHECK_BEFORE}::timestamptz)`
      : RECHECK_QUOTES ? sql`s.cms_confirm_at IS NOT NULL`
      : sql`(s.cms_confirm_at IS NULL OR s.cms_confirm_at < now() -
              CASE WHEN s.live_status = 'active' THEN interval '30 days' ELSE interval '7 days' END)`;
    const cols = sql`s.domain, s.country, s.name, s.platform, s.published`;
    const rows = DOMAINS
      // Named domains skip the queue rules but NOT the human-decision guard.
      ? await sql`SELECT ${cols} FROM imported_stores s WHERE s.domain = ANY(${DOMAINS})
          AND (NOT s.published OR s.activity_tier = 'not_a_store') AND ${notHumanNo}`
      : await sql`
        SELECT ${cols}
          FROM imported_stores s
         WHERE (${pools})
           AND upper(s.country) = ANY(${COUNTRIES})
           AND (s.live_status IS NULL OR s.live_status NOT IN ('dead', 'migrated'))
           AND s.domain NOT LIKE 'www.%'
           AND s.domain !~* ${NON_PROD_HOST}
           AND ${due}
           AND ${notHumanNo}
         ORDER BY s.cms_confirm_at NULLS FIRST, s.crux_rank NULLS LAST, s.product_count DESC NULLS LAST, s.domain
         LIMIT ${LIMIT}`;

    console.log(`Checking ${rows.length.toLocaleString()} banked or hidden site(s) in ${DOMAINS ? "named domains" : COUNTRIES.join(",")} ` +
      `at concurrency ${CONC}${DRY ? " [DRY — no writes]" : ""}…`);
    const tally = {}; const shown = []; let published = 0, i = 0;

    const worker = async () => {
      while (i < rows.length) {
        const r = rows[i++];
        const got = await fetchCatalogue(r.domain);
        let verdict, detail = "";
        if (got.error) {
          verdict = got.offsite ? "redirect_offsite" : got.permanent ? "no_store_api" : "unreachable";
          detail = got.error;
        } else {
          const j = judgeCatalogue(got.products, r.country);
          verdict = j.verdict;
          detail = `${j.buyable}/${j.products} buyable${j.currency ? ` in ${j.currency}` : ""}${j.placeholder ? `, ${j.placeholder} placeholder` : ""}`;
        }

        let name = null, html = null;
        const viaApi = verdict === "store" || verdict === "quote_only";
        if (viaApi) {
          const home = await page(r.domain);
          if (home.fail) { verdict = home.fail; detail += ", homepage did not load"; }
          else if (isHoldingPage(home.html)) { verdict = "holding_page"; detail += ", coming-soon/maintenance page"; }
          else {
            html = home.html;
            name = storeName(r.name, html, r.domain);
            if (!name) { verdict = "no_name"; detail += ", no usable name"; }
          }
        } else if (verdict === "no_store_api") {
          const sf = await judgeStorefront(r.domain, r.country);
          if (sf.verdict === "storefront") { verdict = "storefront"; name = sf.name; html = sf.html; detail = `cart and local prices on ${sf.via} (Store API ${detail})`; }
          else { verdict = `no_api:${sf.verdict}`; }
        }
        if (html && (r.published || String(r.platform ?? "").toLowerCase() !== "woocommerce" || verdict === "storefront")) {
          const trade = serviceTrade(name, html);
          if (trade) { verdict = "service_trade"; detail += `, ${trade.toLowerCase()}`; }
        }
        const kind = verdict;
        const publish = verdict === "store" || verdict === "quote_only" || verdict === "storefront";
        // The catalogue came from WooCommerce itself; a storefront pass reads the platform off the page.
        const platform = !publish ? null : viaApi ? "WooCommerce"
          : String(r.platform ?? "").toLowerCase() === "woocommerce" ? r.platform : classify(html).platform ?? "custom";
        tally[verdict] = (tally[verdict] ?? 0) + 1;
        if (publish) published++;
        if (publish || (DRY && shown.length < 15)) shown.push(`${verdict.padEnd(14)} ${r.domain.padEnd(36)} ${detail}${publish ? `  "${name}"${platform !== r.platform ? ` [${r.platform ?? "no platform"} → ${platform}]` : ""}${r.published ? " (was hidden)" : ""}` : ""}`);

        if (!DRY) {
          // Liveness belongs to verify-liveness (memory: liveness-column-ownership). Only a publish
          // asserts it, exactly as confirm-other-cms does; every other outcome just stamps the clock.
          if (publish) {
            const quote = kind === "quote_only";
            await sql.begin(async (q) => {
              // A buyable catalogue outranks an older homepage-based 'not_a_store' / empty activity label:
              // lib/browse.ts hides not_a_store from the lead list, so leaving it would publish a store
              // nobody can see (10 of the first 26 publishes, 2026-11-25). 'active' = selling products,
              // no order evidence; selling/dormant labels from the Woo probe are kept.
              await q`UPDATE imported_stores SET published = true, name = ${name}, platform = ${platform}, live_status = 'active',
                        live_checked_at = now(), cms_confirm_at = now(),
                        activity_tier = CASE WHEN activity_tier IS NULL OR activity_tier = 'not_a_store' THEN 'active' ELSE activity_tier END
                        ${quote ? q`, payments_source = CASE WHEN COALESCE(payments, '') = '' THEN 'no_checkout' ELSE payments_source END,
                                     payments_checked_at = CASE WHEN COALESCE(payments, '') = '' THEN now() ELSE payments_checked_at END` : q``}
                      WHERE domain = ${r.domain} AND published = ${r.published}`;
              const why = kind === "storefront" ? `storefront: ${detail}` : `Woo ${quote ? "quote catalogue, no online checkout" : "catalogue"}: ${detail}`;
              await q`INSERT INTO store_edits (domain, editor, field, old_value, new_value)
                      VALUES (${r.domain}, ${EDITOR}, ${r.published ? "activity_tier" : "published"}, ${r.published ? "not_a_store" : "false"}, ${`${r.published ? "active" : "true"} (${why})`})`;
              if (platform !== r.platform) await q`INSERT INTO store_edits (domain, editor, field, old_value, new_value)
                      VALUES (${r.domain}, ${EDITOR}, 'platform', ${r.platform}, ${platform})`;
            }).catch((e) => console.log(`!! write failed ${r.domain}: ${e.message}`));
          } else {
            await sql`UPDATE imported_stores SET cms_confirm_at = now() WHERE domain = ${r.domain}`.catch((e) => console.log(`!! stamp failed ${r.domain}: ${e.message}`));
          }
        }
        await sleep(PAUSE_MS);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONC, rows.length) }, worker));

    console.log(shown.join("\n"));
    console.log(`\nDone${DRY ? " [DRY]" : ""}. ${rows.length} checked · ${published} ${DRY ? "would be " : ""}published · ` +
      Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · "));
  } finally { await sql.end({ timeout: 5 }); }
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error("failed:", e.message); process.exit(1); });
