#!/usr/bin/env node
/**
 * Production AI enrichment: synthesise a category + one-line description for
 * stores that lack them (primarily newly-discovered stores that came in without
 * StoreLeads' rich fields), and fill socials/contact the site exposes for free.
 *
 *   node --env-file=.env.local scripts/ai-enrich.mjs               # next 200 by value
 *   node --env-file=.env.local scripts/ai-enrich.mjs --limit 50
 *   node --env-file=.env.local scripts/ai-enrich.mjs --all         # everything unenriched
 *   node --env-file=.env.local scripts/ai-enrich.mjs --dry         # gather only, no AI, no writes
 *
 * Design notes:
 *  - Resumable: sets ai_enriched_at once processed, so a store is never
 *    re-fetched or re-charged on a later run (even low-info stores get stamped).
 *  - Never clobbers existing data: every write is COALESCE(existing, new), so
 *    StoreLeads categories/descriptions and manual corrections survive.
 *  - Cheap model (Haiku) — ~$0.001/store. Website fetch is free; only the
 *    category+description step costs anything, and we skip it for empty stores.
 */

import postgres from "postgres";
import { workReady } from "./lib/work-ready.mjs";
import { storeBasics, isStandInName } from "./lib/store-basics.mjs";
import { readStack, mergeStack, joinOrNull } from "./lib/storefront-stack.mjs";
import { loadProxies, pickProxy, fetchText, closeAgents } from "./lib/proxy-fetch.mjs";
import { retryLedger } from "./lib/retry-ledger.mjs";

// LLM backend. LOCAL-FIRST: if LOCAL_LLM_URL is set (an OpenAI-compatible endpoint, e.g. Ollama's
// http://localhost:11434/v1), enrichment runs there at $0. The paid Anthropic API is used ONLY when
// ALLOW_PAID_ENRICH=1 is explicitly set — so a run can never silently bill. With neither, it errors
// out. (Joel's directive: enrichment is local/free by default; ask before paying.)
const LOCAL_LLM_URL = process.env.LOCAL_LLM_URL || "";      // e.g. http://localhost:11434/v1
const LOCAL_LLM_MODEL = process.env.LOCAL_LLM_MODEL || "qwen2.5:7b";
const ALLOW_PAID = process.env.ALLOW_PAID_ENRICH === "1";
const MODEL = "claude-haiku-4-5-20251001";
const DRY = process.argv.includes("--dry");
const ALL = process.argv.includes("--all");
const limArg = process.argv.indexOf("--limit");
// --all lifts the default cap; an explicit --limit still wins. (Before 2026-11-30 --all ignored
// --limit, so the cron's "--all --limit 6000" batches selected the whole backlog, 1.89M stores, in
// one run that lasted weeks: its focus-first order and deadline never applied again, and stores
// discovered after the selection, African ones included, waited for the whole list to finish.)
const LIMIT = limArg > -1 ? Number(process.argv[limArg + 1]) : ALL ? null : 200;
// --country KE,NG restricts enrichment to those markets (new imports rank last by
// sales, so a plain --limit run never reaches them). Comma-separated, case-insensitive.
const cIdx = process.argv.indexOf("--country");
const COUNTRIES = cIdx > -1 && process.argv[cIdx + 1] ? process.argv[cIdx + 1].toUpperCase().split(",") : null;
// Stores in flight at once (each = a products.json + homepage fetch, then one LLM call). The cron sets
// AI_ENRICH_CONC; it used to be ignored (hard-coded 5).
const CONCURRENCY = Math.max(1, Number(process.env.AI_ENRICH_CONC) || 5);

const TAXONOMY = [
  "Apparel", "Home & Garden", "Beauty & Fitness", "Food & Drink", "Sports",
  "Health", "Electronics", "Computers", "Business & Industrial", "Toys & Games",
  "Arts & Entertainment", "Jewellery & Accessories", "Pets", "Automotive",
  "Books & Media", "Baby & Kids", "Office", "Travel & Outdoor", "Other",
];

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const clean = (d) => d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");

// Pages go through the Webshare fleet the cron names in STORE_PROBE_PROXY_FILE. Until 2026-12-21 the
// variable was exported but never read here: every fetch left on Rex's own line, Shopify answered 429,
// and ~87% of new Shopify stores were stamped done with nothing saved (14 of 15 direct requests were
// refused; 131 of 150 of the same stores opened through the fleet). No file = direct, as before.
const PROXIES = loadProxies();
const get = async (url, maxBytes) => {
  const once = () => fetchText(url, { proxy: pickProxy(PROXIES), timeoutMs: PROXIES.length ? 15000 : 8000, maxBytes, ua: UA });
  return (await once()) ?? (PROXIES.length ? await once() : null);   // a null is usually a dead proxy
};
// "Try again later" as opposed to an answer: rate-limited, a server error, or nothing at all.
const isTransient = (r) => !r || r.status === 429 || r.status >= 500;
const LEDGER = retryLedger(process.env.AI_ENRICH_LEDGER || "logs/ai-enrich-retry.json");

const SOCIALS = {
  instagram: /(?:instagram\.com)\/([A-Za-z0-9_.]+)/i,
  facebook: /(?:facebook\.com)\/([A-Za-z0-9_.\-]+)/i,
  tiktok: /tiktok\.com\/@([A-Za-z0-9_.]+)/i,
};
const JUNK = new Set(["sharer", "share", "intent", "tr", "plugins", "channel", "watch",
  "embed", "user", "c", "results", "hashtag", "p", "pin", "policy", "help"]);

function extractSocials(html) {
  const out = {};
  for (const [net, re] of Object.entries(SOCIALS)) {
    const m = html.match(re);
    if (m && m[1] && !JUNK.has(m[1].toLowerCase().split("/")[0])) out[net] = m[1];
  }
  return out;
}

async function gather({ domain, platform, name: storedName, has_email }) {
  const d = clean(domain);
  // Homepage first: if it doesn't open there is nothing to describe, and the catalogue isn't fetched.
  const home = await get(`https://${d}/`, 1_500_000);
  if (isTransient(home)) return { domain: d, retry: true };
  let types = new Set(), titles = [], nProducts = 0;
  // Only Shopify serves /products.json. 50 products are plenty: we read their types and 8 titles.
  const pj = home.status === 200 && ["", "shopify"].includes((platform || "").toLowerCase())
    ? await get(`https://${d}/products.json?limit=50`, 5_000_000) : null;
  if (pj?.status === 200) {
    try {
      const items = JSON.parse(pj.text).products || [];
      nProducts = items.length;
      for (const p of items) {
        if (p.product_type) types.add(p.product_type);
        if (p.title && titles.length < 8) titles.push(p.title);
      }
    } catch { /* ignore */ }
  }
  let title = "", metaDesc = "", socials = {}, name = null, email = null, html = "";
  if (home.status === 200) {
    html = home.text;
    title = (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || "").trim().slice(0, 160);
    metaDesc = (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i)?.[1]
      || html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)/i)?.[1]
      || "").trim().slice(0, 300);
    socials = extractSocials(html);
    // The store's own name and address. Shopify stores get up to three small extra pages for what the
    // homepage didn't say (lib/store-basics.mjs). `domain` keeps a marketplace path.
    ({ name, email } = await storeBasics({ domain, platform, html, get: (u) => get(u, 1_500_000),
      needName: isStandInName(storedName, domain), needEmail: !has_email }));
  }
  return { domain: d, title, metaDesc, types: [...types].slice(0, 10), titles, nProducts, socials, name, email, html };
}

// Nothing to classify from: no catalogue and no descriptive copy. Skip the AI
// call (save money, avoid guessed categories) but still record socials/email.
const lowInfo = (g) => g.nProducts === 0 && !g.metaDesc && !g.title;

function buildPrompt(g) {
  return `Store: ${g.domain}
Title: ${g.title || "(none)"}
Meta description: ${g.metaDesc || "(none)"}
Product types: ${g.types.join(", ") || "(none)"}
Sample products: ${g.titles.join(", ") || "(none)"}

Classify this store into exactly one category from this list:
${TAXONOMY.join(", ")}

Then write a single concise sentence (max 18 words) describing what the store sells, in a neutral factual tone.
Respond with ONLY minified JSON: {"category":"...","description":"..."}`;
}

// Extract {category, description} from raw model text, tolerant of a local model wrapping the JSON.
function parseEnrichment(text) {
  const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? text);
  const category = TAXONOMY.includes(parsed.category) ? parsed.category : null;
  const description = typeof parsed.description === "string" ? parsed.description.slice(0, 200) : null;
  return { category, description };
}

// Local (OpenAI-compatible, e.g. Ollama) — $0.
async function askLocal(g) {
  const res = await fetch(`${LOCAL_LLM_URL.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: LOCAL_LLM_MODEL,
      messages: [{ role: "user", content: buildPrompt(g) }],
      max_tokens: 200, temperature: 0.2,
      response_format: { type: "json_object" },   // Ollama/OpenAI honour this; ignored harmlessly otherwise
    }),
  });
  if (!res.ok) throw new Error(`local LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return parseEnrichment(data.choices?.[0]?.message?.content ?? "");
}

// Paid Anthropic — ONLY when explicitly opted in (ALLOW_PAID_ENRICH=1).
async function askClaude(g) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 200, messages: [{ role: "user", content: buildPrompt(g) }] }),
  });
  if (!res.ok) throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return parseEnrichment(data.content?.[0]?.text ?? "");
}

// Backend router — local-first, paid only on explicit opt-in, else refuse.
async function askLLM(g) {
  if (LOCAL_LLM_URL) return askLocal(g);
  if (ALLOW_PAID) return askClaude(g);
  throw new Error("no LLM backend: set LOCAL_LLM_URL (local, free) or ALLOW_PAID_ENRICH=1 (paid Anthropic)");
}

// The homepage is already in hand, so read what the store runs off it too (theme, add-ons, tech,
// Shopify app names) — the deep scan's reader, at no extra request. This is how stores outside the
// deep scan's markets, and every new discovery, get a stack. Not banked: homepage_text (too big to keep
// for every store worldwide) and deep_enriched_at (the deep scan still owns that clock and the text).
function stackSet(sql, row, html) {
  if (!html || !STACK_COLS) return sql``;
  const m = mergeStack(row, readStack(html, { platform: row.platform, domain: row.domain }));
  return sql`
      theme              = ${m.theme},
      plugins            = ${joinOrNull(m.plugins)},
      technologies       = ${joinOrNull(m.technologies)},
      subscription_tools = ${joinOrNull(m.subscription_tools)},
      app_signals        = ${joinOrNull(m.app_signals)},
      ${m.apps !== undefined ? sql`apps = ${m.apps},` : sql``}`;
}
let STACK_COLS = false;

async function processStore(sql, row) {
  const g = await gather(row);
  if (g.retry) {
    if (DRY) { console.log(`~ ${g.domain}  didn't open`); return { ai: 0, retry: 1 }; }
    if (LEDGER.fail(row.domain)) await sql`UPDATE imported_stores SET ai_enriched_at = now() WHERE domain = ${row.domain}`;
    return { ai: 0, retry: 1 };
  }
  LEDGER.clear(row.domain);
  let category = null, description = null;
  if (!DRY && !lowInfo(g)) {
    try { ({ category, description } = await askLLM(g)); }
    catch (e) { console.log(`  ! ${g.domain}: AI failed (${e.message})`); }
  }
  if (DRY) {
    console.log(`● ${g.domain}  [${g.nProducts}p]  ${g.metaDesc ? "meta✓" : "meta✗"}  socials:${Object.keys(g.socials).length}  name:${g.name ?? "-"}  email:${g.email ? "✓" : "-"}  ${lowInfo(g) ? "LOW-INFO (would skip AI)" : ""}`);
    return { ai: 0 };
  }
  await sql`
    UPDATE imported_stores SET
      category    = COALESCE(category, ${category}),
      description = COALESCE(description, ${description}),
      instagram   = COALESCE(instagram, ${g.socials.instagram ?? null}),
      facebook    = COALESCE(facebook, ${g.socials.facebook ?? null}),
      tiktok      = COALESCE(tiktok, ${g.socials.tiktok ?? null}),
      email       = COALESCE(NULLIF(email, ''), ${g.email}),
      -- discovery stores the domain as the name; only that stand-in (or a blank) is replaced
      name        = CASE WHEN ${g.name}::text IS NOT NULL AND lower(btrim(coalesce(name, ''))) IN ('', lower(domain), 'www.' || lower(domain))
                         THEN ${g.name}::text ELSE name END,
      ${stackSet(sql, row, g.html)}
      ai_enriched_at = now()
    WHERE domain = ${row.domain}`;
  const tag = category ? `${category}` : lowInfo(g) ? "low-info→skipped" : "no-category";
  console.log(`✓ ${g.domain}  →  ${tag}${description ? `  · "${description.slice(0, 60)}"` : ""}`);
  return { ai: category ? 1 : 0 };
}

async function main() {
  if (!DRY && !LOCAL_LLM_URL && !ALLOW_PAID) {
    console.error("No LLM backend. Set LOCAL_LLM_URL (local, free — e.g. http://localhost:11434/v1)\n"
      + "or ALLOW_PAID_ENRICH=1 to use the paid Anthropic API. Or run with --dry.");
    process.exit(2);
  }
  if (!DRY) console.log(LOCAL_LLM_URL ? `backend: LOCAL ${LOCAL_LLM_MODEL} @ ${LOCAL_LLM_URL}` : `backend: PAID Anthropic ${MODEL}`);
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: Math.min(CONCURRENCY, 4) + 1,   // one short UPDATE per store; never a pool per worker (pooler ~25 conns total)
    // Per-connection timeouts: a wedged write self-terminates in ≤2min instead of holding a row lock
    // for ages and freezing the table behind a queued ALTER (the 2026-10-29 lock jam).
    connection: { statement_timeout: 120000, idle_in_transaction_session_timeout: 120000, lock_timeout: 5000 } });
  try {
    // ADD COLUMN IF NOT EXISTS still takes a brief ACCESS EXCLUSIVE lock on the hot table even as a
    // no-op. Harmless once per run, but a tight batch loop (the continuous cron) would acquire it every
    // couple of minutes and can queue behind/ahead of long discovery reads — so the cron runs this once
    // up front and sets SKIP_SCHEMA_ENSURE for the per-batch invocations.
    if (!process.env.SKIP_SCHEMA_ENSURE) {
      // Only ALTER when genuinely missing — a no-op ADD COLUMN still takes ACCESS EXCLUSIVE.
      const [{ present }] = await sql`SELECT EXISTS(SELECT 1 FROM information_schema.columns
        WHERE table_name='imported_stores' AND column_name='ai_enriched_at') present`;
      if (!present) await sql`ALTER TABLE imported_stores ADD COLUMN IF NOT EXISTS ai_enriched_at TIMESTAMPTZ`;
    }
    STACK_COLS = !process.env.AI_ENRICH_NO_STACK && (await sql`SELECT 1 FROM information_schema.columns
      WHERE table_name = 'imported_stores' AND column_name = 'app_signals' LIMIT 1`).length > 0;
    const COLS = sql`i.domain, i.platform, i.name, coalesce(i.contact_email, i.email, '') <> '' AS has_email ${STACK_COLS ? sql`, i.theme, i.plugins, i.technologies, i.subscription_tools, i.apps, i.app_signals` : sql``}`;
    const WAITING = LEDGER.waiting();   // failed to open in the last 20h: not again yet
    const DUE = sql`i.published
        AND (i.live_status IS NULL OR i.live_status NOT IN ('dead', 'migrated'))
        AND i.ai_enriched_at IS NULL
        AND (i.category IS NULL OR i.description IS NULL)
        ${WAITING.length ? sql`AND NOT (i.domain = ANY(${WAITING}))` : sql``}
        ${COUNTRIES ? sql`AND UPPER(i.country) = ANY(${COUNTRIES})` : sql``}`;
    // Prioritise FRESH discoveries: value-ordering (estimated_monthly_sales DESC) left new no-revenue
    // stores bare (category/email near 0% on this week's stores), so newest first (discovered_at DESC).
    // The due stores are found on store_work (published, live, never AI-read: ~100k rows), and only those
    // are read from imported_stores, by primary key. Walking imported_stores' own queue index instead
    // meant stepping over ~295k published-but-dead rows at its newest end on every pick (2026-12-08),
    // a cost that grows with every store that dies. The full rule is re-checked on imported_stores.
    const rows = await workReady(sql)
      ? await sql`
        SELECT ${COLS} FROM store_work w JOIN imported_stores i ON i.domain = w.domain
        WHERE w.published AND w.live AND w.ai_at IS NULL
          ${COUNTRIES ? sql`AND w.country = ANY(${COUNTRIES})` : sql``}
          AND ${DUE}
        ORDER BY w.discovered_at DESC NULLS LAST
        ${LIMIT ? sql`LIMIT ${LIMIT}` : sql``}`
      : await sql`SELECT ${COLS} FROM imported_stores i WHERE ${DUE}
        ORDER BY i.discovered_at DESC NULLS LAST ${LIMIT ? sql`LIMIT ${LIMIT}` : sql``}`;

    if (!rows.length) {
      console.log(`Nothing to enrich${WAITING.length ? ` (${WAITING.length} waiting for another try)` : " — all live stores already have category + description"}.`);
      if (WAITING.length) process.exitCode = 3;   // tells the cron's loop to stop instead of asking again at once
      return;
    }
    console.log(`Enriching ${rows.length} store(s)${DRY ? " [DRY]" : ""} at concurrency ${CONCURRENCY}, ${PROXIES.length ? `${PROXIES.length} proxies` : "direct"}…\n`);

    // A worker pool, not lockstep batches: each worker takes the next store as soon as it finishes,
    // so one slow site no longer holds up the stores beside it.
    let done = 0, aiCount = 0, next = 0, retry = 0;
    const worker = async () => {
      while (next < rows.length) {
        const r = rows[next++];
        const res = await processStore(sql, r).catch((e) => { console.log(`  ! ${r.domain}: ${e.message}`); return { ai: 0 }; });
        done++; aiCount += res.ai; retry += res.retry ?? 0;
        if (!DRY && done % 200 === 0) LEDGER.save();
        if (done % 25 === 0 || done === rows.length) console.log(`— ${done}/${rows.length} (${aiCount} categorised)`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker));
    console.log(`\nDone. ${done} processed, ${aiCount} categorised via AI, ${retry} didn't open (${LEDGER.size()} kept for another try).`);
  } finally { if (!DRY) LEDGER.save(); closeAgents(); await sql.end(); }
}

main().catch((e) => { console.error("failed:", e.message); process.exit(1); });
