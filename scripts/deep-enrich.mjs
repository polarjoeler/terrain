/**
 * Deep enrichment — ONE homepage fetch per store → theme + plugins/tech + subscription signals, and
 * BANK the cleaned page text for later (free, local) LLM passes (business model, expert/editorial
 * mentions). Fetch is decoupled from analysis: we pay the fetch once, store the text, then re-run
 * regex/LLM over the banked text forever without re-touching the store.
 *
 * PHASE 1 — non-Shopify only (Woo/Wix/Magento/BASE/…). Those are fetched from the stores' OWN
 * servers, so there is NO shared Shopify-edge rate budget — safe to run at normal concurrency.
 * Shopify stores are served from Shopify's edge (rate-limited) and are handled separately (a
 * distributed/proxied fetch lane); pass --platform shopify to opt in once that's wired.
 *
 *   node --env-file=.env.local scripts/deep-enrich.mjs [--country ZA] [--limit 2000] [--concurrency 8] [--dry]
 *   node --env-file=.env.local scripts/deep-enrich.mjs --platform woocommerce --dry   # preview one CMS
 *   node --env-file=.env.local scripts/deep-enrich.mjs --platform shopify --order priority   # biggest first
 *
 * Extraction lives in lib/storefront-stack.mjs, shared with contact-enrich (which reads the same
 * stack off the homepage it already fetches, and stamps deep_enriched_at so this lane skips it).
 * Shopify stores now yield their theme (Shopify.theme schema_name) and raw app signals too; the
 * signals are stored once `--migrate-app-signals` has added the app_signals column.
 *
 * Non-destructive: theme fills only when empty; plugins/technologies/subscription_tools UNION with
 * existing (never drop a StoreLeads/probe value). Banks homepage_text + stamps deep_enriched_at on every
 * answer; a THROTTLED fetch (429/430) stamps nothing, so the store stays queued. This machine leaves it
 * alone for 20 hours first (lib/throttle-wait.mjs), so the same few stores can't hold the head of the queue.
 */
import postgres from "postgres";
import { looksOdoo, odooInfoApps, ODOO_INFO_PATH } from "./lib/platform-addons.mjs";
import { readStack, mergeStack, joinOrNull } from "./lib/storefront-stack.mjs";
import { readWaiting, saveWaiting } from "./lib/throttle-wait.mjs";

const DRY = process.argv.includes("--dry");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const LIMIT = Number(arg("--limit", 2000));
const CONC = Number(arg("--concurrency", 8));
const REPROBE_DAYS = Number(arg("--reprobe-days", 90));
const cArg = arg("--country", null);
const platArg = (arg("--platform", null) || "").toLowerCase() || null;
// Queue order for a single --platform run. `newest` (default) = freshest discoveries first.
// `priority` = biggest stores first by the shared size score (store_priority.account_score, see
// scripts/build-priority.mjs). Two machines on two IPs can share one Shopify backlog this way with
// almost no overlap: Lucy takes it newest-first, Rex priority-first. A store both happen to pick
// costs one wasted fetch; both stamp deep_enriched_at, so nothing is written twice wrongly.
const ORDER_ARG = (arg("--order", "newest") || "newest").toLowerCase();
if (!["newest", "priority"].includes(ORDER_ARG)) { console.error(`--order must be newest|priority (got ${ORDER_ARG})`); process.exit(2); }
// Targeted re-scrape of a named set (e.g. the marquee giants), bypassing the platform/country/reprobe
// gates — it fetches exactly these domains whatever their platform or last-enriched date.
const DOMAINS = (arg("--domains", "") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
// Default scope = the 27 customer-visible African markets (lib/markets.ts VISIBLE_MARKETS). JP was
// dropped 2026-11-23 (Joel: "shift away from Japan") — it took ~35% of the Shopify deep-scan budget
// for a market the dashboard doesn't show. Pass --country JP to scan it on purpose.
const MARKETS = "AO,BW,CI,CM,DZ,EG,ET,GH,KE,LS,LY,MA,MU,MW,MZ,NA,NG,RW,SN,SO,SZ,TN,TZ,UG,ZA,ZM,ZW".split(",");
const countries = cArg ? cArg.split(",").map((c) => c.trim().toUpperCase()) : MARKETS;

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const clean = (d) => (d || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

// A throttle is NOT an answer about the store. 429 is the edge's rate limit; 430 is Shopify's
// "security rejection" for the same thing. Until 2026-12-02 these fell into "unreachable" and the
// store was STAMPED deep_enriched_at with nothing written, so it sat out the whole --reprobe-days
// window (90 days) with no data — and the run's "unreachable" figure hid how hard the IP was
// being throttled, which is the one number needed to step the daily volume up safely.
const THROTTLE = new Set([429, 430]);
// Stop the run after this many throttles in a row: the IP's budget is spent, and every further
// request only extends the clamp (memory: shopify-crawl-rate-ceiling). Nothing is lost — throttled
// rows are left unstamped and picked up again after their wait.
const MAX_THROTTLE_STREAK = Number(arg("--max-throttle-streak", 10));
const WAIT_FILE = new URL("../.data/deep-enrich-throttled.json", import.meta.url).pathname;

// → { html, status, reason }  reason ∈ ok | throttled | frozen | http | not_html | net
async function getPage(domain, ms = 12000, path = "/") {
  try {
    const r = await fetch(`https://${clean(domain)}${path}`, { headers: { "User-Agent": UA }, redirect: "follow", signal: AbortSignal.timeout(ms) });
    if (THROTTLE.has(r.status)) return { html: null, status: r.status, reason: "throttled" };
    if (r.status === 402) return { html: null, status: 402, reason: "frozen" }; // Shopify: store frozen for an unpaid bill
    if (!r.ok) return { html: null, status: r.status, reason: "http" };
    const ct = r.headers.get("content-type") || "";
    if (!/html/i.test(ct)) return { html: null, status: r.status, reason: "not_html" };
    return { html: (await r.text()).slice(0, 3_000_000), status: r.status, reason: "ok" }; // cap pathological pages (a Wix viewer model runs to ~3 MB; its app list sits past 1.5 MB on some)
  } catch { return { html: null, status: null, reason: "net" }; }
}
const getHtml = async (domain, ms, path) => (await getPage(domain, ms, path)).html;

/* ---- extractors: scripts/lib/storefront-stack.mjs (shared with contact-enrich) ---- */

async function main() {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL not set (--env-file=.env.local)"); process.exit(2); }
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: CONC + 1,
    connection: { statement_timeout: 120000, idle_in_transaction_session_timeout: 120000, lock_timeout: 3000 } });
  const ddl = async (q) => { try { await q; } catch (e) { if (!/already exists/i.test(e?.message || "")) throw e; } };
  const hasCol = async (c) => (await sql`SELECT 1 FROM information_schema.columns
    WHERE table_name='imported_stores' AND column_name=${c} LIMIT 1`).length > 0;
  try {
    // A no-op ADD COLUMN IF NOT EXISTS STILL grabs ACCESS EXCLUSIVE and, behind a live writer, queues —
    // jamming every other query on the table (the lock-jam class). So skip the ALTER when the column is
    // already there (the normal case); the short lock_timeout above makes even a needed ALTER fail fast
    // rather than freeze the table. Critical now that a 2nd machine (Lucy/Rain) runs this concurrently.
    if (!(await hasCol("homepage_text"))) await ddl(sql`ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS homepage_text TEXT`);
    if (!(await hasCol("deep_enriched_at"))) await ddl(sql`ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS deep_enriched_at TIMESTAMPTZ`);
    // app_signals (raw Shopify app embeds + ScriptTag hosts, see lib/storefront-stack.mjs) is created
    // ONLY by an explicit --migrate-app-signals run: a prod schema change is a deliberate step, not a
    // side effect of a cron. Until the column exists everything else is still read and written; the
    // app signals just aren't stored.
    if (process.argv.includes("--migrate-app-signals")) {
      if (!(await hasCol("app_signals"))) await ddl(sql`ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS app_signals TEXT`);
      console.log("app_signals column present."); return;
    }
    const HAS_APP_SIGNALS = await hasCol("app_signals");
    // A Shopify row is read WITH apps/app_signals so mergeStack can fold the app names it finds into
    // `apps` (and take back ones it added that have since gone). Without them it never writes apps.
    const appCols = HAS_APP_SIGNALS ? sql`, apps, app_signals` : sql``;

    // Default scope: every non-Shopify CMS (own-domain fetch, no Shopify-edge budget).
    const platFilter = platArg
      ? sql`AND LOWER(platform) = ${platArg}`
      : sql`AND platform IS NOT NULL AND LOWER(platform) <> 'shopify'`;
    const waiting = Object.keys(readWaiting(WAIT_FILE));
    // Shopify stores scanned before the stack reader existed (#223, 3 Dec 2026) have no theme or app
    // reading of ours; they are due now rather than at their 90-day rescan. They queue BEHIND stores
    // never scanned at all (the ORDER BY below), so they only use budget the new stores leave.
    const STACK_DUE = sql`LOWER(platform) = 'shopify' AND deep_enriched_at < '2026-12-03' AND app_signals IS NULL`;
    // Skip stores another lane has seen closed SINCE their last scan, within 30 days: Shopify's
    // /meta.json said frozen / not connected / off Shopify, the homepage answered 402/403/404/423, or
    // the liveness check missed. Measured on 36,348 Africa Shopify scans (2026-12-10): 1,460 carried
    // such a reading beforehand and 91% of them were unreachable, so each skip saves a fetch from the
    // per-IP budget. They stay due: a newer good reading, or 30 days, lets them back in.
    const SEEN_CLOSED = sql`(
         (meta_live_result IN ('frozen_402','not_connected','dns_off_shopify')
           AND meta_live_checked_at > now() - interval '30 days'
           AND meta_live_checked_at > COALESCE(deep_enriched_at, '-infinity'))
      OR (storefront_http IN (402, 403, 404, 423)
           AND storefront_checked_at > now() - interval '30 days'
           AND storefront_checked_at > COALESCE(deep_enriched_at, '-infinity'))
      OR (live_miss > 0
           AND live_checked_at > now() - interval '30 days'
           AND live_checked_at > COALESCE(deep_enriched_at, '-infinity')))`;
    const whereCond = sql`published AND (live_status IS NULL OR live_status NOT IN ('dead','migrated'))
      AND NOT COALESCE(${SEEN_CLOSED}, false)
      ${platFilter}
      AND UPPER(country) = ANY(${countries})
      AND (deep_enriched_at IS NULL OR deep_enriched_at < now() - (${REPROBE_DAYS} || ' days')::interval
        ${HAS_APP_SIGNALS ? sql`OR (${STACK_DUE})` : sql``})
      ${waiting.length ? sql`AND domain <> ALL(${waiting})` : sql``}`;
    // Prioritise FRESH discoveries (discovered_at DESC) — value-ordering buried brand-new no-revenue
    // stores, so they stayed bare. For a single --platform the plain ORDER BY uses idx_imported_discovered
    // (index scan, no sort), fast on the busy DB. For the default multi-CMS run we round-robin ACROSS
    // CMSs: rank each store within its own platform by freshness, then order by that rank first — so every
    // CMS's freshest stores enrich before any CMS's deep tail. Without this, WooCommerce (~11.6k un-enriched
    // vs ~1.8k for every other CMS combined) keeps jumping the queue with fresh discoveries and starves the
    // small platforms (Wix/Magento/Ecwid/…) for days. The candidate set is already filtered to published
    // non-Shopify (~14k rows), so the window-sort is cheap.
    const rows = DOMAINS.length
      ? await sql`
          SELECT domain, platform, theme, plugins, technologies, subscription_tools ${appCols}
          FROM imported_stores WHERE domain = ANY(${DOMAINS})`
      : platArg
      ? await sql`
          SELECT domain, platform, theme, plugins, technologies, subscription_tools ${appCols}
          FROM imported_stores WHERE ${whereCond}
          ORDER BY (deep_enriched_at IS NULL) DESC, ${ORDER_ARG === "priority"
            ? sql`(SELECT p.account_score FROM store_priority p WHERE p.domain = imported_stores.domain) DESC NULLS LAST,`
            : sql``} discovered_at DESC NULLS LAST
          LIMIT ${LIMIT}`
      : await sql`
          WITH cand AS (
            SELECT domain, platform, theme, plugins, technologies, subscription_tools ${appCols}, discovered_at,
                   ROW_NUMBER() OVER (PARTITION BY LOWER(platform) ORDER BY discovered_at DESC NULLS LAST) AS rn
            FROM imported_stores WHERE ${whereCond})
          SELECT domain, platform, theme, plugins, technologies, subscription_tools ${appCols}
          FROM cand
          ORDER BY rn ASC, discovered_at DESC NULLS LAST
          LIMIT ${LIMIT}`;
    if (!rows.length) { console.log("Nothing to deep-enrich — all matching stores done within the window."); return; }
    console.log(`Deep-enriching ${rows.length} store(s) at concurrency ${CONC}${DRY ? " [DRY]" : ""}…${waiting.length && !DOMAINS.length ? ` (${waiting.length} throttled lately, left for later)` : ""}\n`);

    let idx = 0, checked = 0, ok = 0, unreachable = 0, subs = 0, gained = 0;
    let throttled = 0, streak = 0, stopped = false, appsAdded = 0, appsRemoved = 0;
    const throttledNow = [];
    const why = { frozen: 0, http: 0, not_html: 0, net: 0 };
    async function worker() {
      while (idx < rows.length && !stopped) {
        const r = rows[idx++];
        checked++;
        const p = await getPage(r.domain);
        if (p.reason === "throttled") {
          throttled++; throttledNow.push(r.domain);
          // Left UNSTAMPED on purpose: the store was never asked, so it stays in the queue.
          if (++streak >= MAX_THROTTLE_STREAK && !stopped) {
            stopped = true;
            console.log(`!! ${streak} throttled in a row (last HTTP ${p.status}) — stopping; the IP's budget is spent for now.`);
          }
          continue;
        }
        streak = 0;
        const h = p.html;
        if (!h) {
          unreachable++; why[p.reason]++;
          if (!DRY) {
            await sql`UPDATE imported_stores SET deep_enriched_at = now() WHERE domain = ${clean(r.domain)}`.catch(() => {});
            // A 402 is Shopify saying the store is frozen. Bank it where verify-liveness's FROZEN-FIRST
            // queue looks (storefront_http, as contact-enrich does) so the lane re-checks it and
            // churns it if it is still frozen — this lane never writes live_status itself.
            if (p.reason === "frozen") await sql`UPDATE imported_stores SET storefront_http = 402, storefront_checked_at = now()
              WHERE domain = ${clean(r.domain)}`.catch(() => {});
          }
          continue;
        }
        ok++;
        // Odoo's /website/info app list: one extra GET, only on pages that are Odoo. Everything else
        // (theme incl. Shopify's, add-ons, tech, subscriptions, Shopify app signals, banked text)
        // comes from this one page via the shared reader.
        const odoo = looksOdoo(h, r.platform) ? odooInfoApps(await getHtml(r.domain, 12000, ODOO_INFO_PATH)) : [];
        const s = readStack(h, { platform: r.platform, domain: clean(r.domain), extraPlugins: odoo });
        const m = mergeStack(r, s);
        if (s.subs.length) subs++;
        if (m.plugins.length > (r.plugins || "").split(";").filter(Boolean).length) gained++;
        if (DRY) {
          if (checked <= 12) console.log(`● ${clean(r.domain)} [${r.platform}] theme=${m.theme || "-"} plugins=${m.plugins.length}${m.plugins.length ? " (" + m.plugins.slice(0, 6).join("; ") + ")" : ""} tech=${m.technologies.length} apps=${s.appSignals.length}${s.subs.length ? " SUB→" + s.subs.join(",") : ""}`);
        } else {
          await sql`UPDATE imported_stores SET
            theme = ${m.theme},
            plugins = ${joinOrNull(m.plugins)},
            technologies = ${joinOrNull(m.technologies)},
            subscription_tools = ${joinOrNull(m.subscription_tools)},
            homepage_text = ${m.homepage_text},
            ${HAS_APP_SIGNALS ? sql`app_signals = ${joinOrNull(m.app_signals)},` : sql``}
            ${m.apps !== undefined ? sql`apps = ${m.apps},` : sql``}
            deep_enriched_at = now()
          WHERE domain = ${clean(r.domain)}`.catch(() => {});
          appsAdded += m.appsAdded.length; appsRemoved += m.appsRemoved.length;
        }
        if (checked % 25 === 0 || checked === rows.length) console.log(`— ${checked}/${rows.length}  (${ok} scanned, ${unreachable} unreachable, ${throttled} throttled, ${subs} subscription)`);
      }
    }
    await Promise.all(Array.from({ length: CONC }, worker));
    if (throttledNow.length && !DRY) try { saveWaiting(WAIT_FILE, throttledNow); } catch (e) { console.error(`!! could not save the throttled list: ${e.message}`); }
    const pct = checked ? ((100 * throttled) / checked).toFixed(1) : "0.0";
    console.log(`\nDone${DRY ? " [DRY — no writes]" : ""}. ${checked} checked · ${ok} scanned · ${unreachable} unreachable · ${throttled} throttled (${pct}%) · ${gained} gained add-ons · ${subs} with a subscription signal.`);
    if (appsAdded || appsRemoved) console.log(`  Shopify apps: ${appsAdded} added, ${appsRemoved} gone since the last reading (removed from apps).`);
    console.log(`  unreachable by cause: ${why.frozen} frozen (402) · ${why.http} other HTTP error · ${why.not_html} not HTML · ${why.net} network/DNS/timeout`);
    if (throttled && throttled / checked > 0.1) console.log(`  !! throttled above 10% — this IP is near its ceiling; do not raise --limit.`);
  } finally { await sql.end(); }
}
main().catch((e) => { console.error("failed:", e.message); process.exit(1); });
