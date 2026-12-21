#!/usr/bin/env node
/**
 * fold-redirect-aliases: a domain that only forwards to another shop we already list is that
 * shop's alias, not a second lead.
 *
 * Found 2026-12-15: every top "clone" pair in catalog_matches turned out to be a brand's own spare
 * domain. glaxboy.co.za → galxboy.co.za, timberlandsa.com → timberland.co.za,
 * yelowsubtrading.com → yellowsubtrading.co.za, okeya.shop → okea.shop. Shopify serves the
 * primary domain's catalogue on every connected domain, so the alias has its own cert (CT finds
 * it), its own /meta.json, and the same products. So it lands as a second store, gets enriched on
 * its own, is counted twice in the lead list, and shows up in Radar as a 100% "clone".
 *
 * WHO IS CHECKED (read-only):
 *   - same-shop groups: live African leads that share a Shopify shop_id with another live row.
 *     shop_id alone never decides it (memory: one wrong shop_id groups Nick Cave, Polaroid and
 *     LACMA). It only says which domains are worth one homepage fetch.
 *   - catalog_matches clone pairs (COPY/LIKELY), both sides.
 *
 * HOW IT DECIDES: one homepage fetch per domain, following redirects by hand (at most 6 hops)
 * to the host the browser would end on. Domain d is an ALIAS of t when:
 *   - d's registrable name differs from the final host's (http→https or www. hops are not aliases)
 *   - the final host, or its www./bare twin, is a row we hold that is live and not not_a_store
 *   - the two rows agree on country, or one has none. A ZA domain forwarding to a .com with a
 *     different country is a regional storefront: reported, never folded.
 *   - no person has edited d's activity_tier (store_edits): a correction is never overwritten.
 * Anything else (forwards to a site we don't hold, to Instagram, to another country) is only
 * reported.
 *
 * WHAT --execute WRITES, per alias (one transaction each):
 *   alias row   activity_tier = 'not_a_store', not_a_store_checked_at = now(). The same route as
 *               audit-nonstorefront-hosts.mjs: the lead list, insights, store_priority, the
 *               auto-publishers (reconcile-probed, confirm-*) and every crawl lane already skip
 *               the tier, so one field hides it everywhere. The stamp stops
 *               reclassify-not-a-store.mjs from flipping it back (it would: the alias serves a
 *               real catalogue). The row is KEPT, not deleted, so CT and crux-sweep don't re-find
 *               it as new, and it can be undone by setting the tier back.
 *   store_edits 'activity_tier' → 'not_a_store:alias_of:<target>', editor fold-redirect-aliases.
 *   target row  blanks filled from the alias: email, phone, whatsapp and the social links one by
 *               one; the contact_* block (email, name, role, source, type) only as a unit, and only
 *               when the target has no contact_email. Never overwrites a value.
 *               country (with country_source) when the target has none.
 *               published is carried over when the alias was a visible lead and the target is
 *               not, unless a person unpublished the target (latest store_edits 'published' is
 *               false). That is the same OR rule dedupe-www uses; otherwise folding would delete
 *               a lead instead of de-duplicating it.
 *
 * COST: one homepage fetch (2-3 with hops) per domain, ONE at a time with a 2.5s gap, capped by
 * --limit (300) per run, and each verdict cached for 30 days in --state. Most candidates are
 * Shopify, and Rex's own IP carries ~900 Shopify requests a day across every lane: the first live
 * run (600 domains, two at a time, 2026-12-19) drew 576 x 429 and stayed rate-limited afterwards.
 * Ten 429s in a row end the fetch phase for that run. Answers it cannot read (no
 * answer, 429, 5xx) are not cached, so a bad night does not stick.
 *
 *   node --env-file=.env.local scripts/fold-redirect-aliases.mjs                 # dry run
 *   node --env-file=.env.local scripts/fold-redirect-aliases.mjs --limit 300 --csv /tmp/aliases.csv
 *   node --env-file=.env.local scripts/fold-redirect-aliases.mjs --execute
 */
import postgres from "postgres";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const EXECUTE = argv.includes("--execute");
const LIMIT = Number(arg("--limit", 300));
const CSV = arg("--csv", null);
const STATE = arg("--state", `${homedir()}/storepulse/logs/redirect-alias-state.json`);
const RECHECK_DAYS = 30;
const MAX_GROUP = 8;            // a "same shop" of more domains than this is a bad shop_id, not a shop
const GAP_MS = Number(arg("--gap-ms", 2500));   // one fetch at a time; see COST above
const UA = "TerrainBot/1.0 (+https://heyterrain.com/about; store check)";

// Verbatim from lib/markets.ts VISIBLE_MARKETS (dashboard gate = published AND country in these).
const VM = ["ZA","KE","NG","EG","MA","GH","TZ","UG","DZ","TN","CI","SN","MU","MZ","CM","BW","AO","NA",
  "RW","ZM","ET","ZW","LY","MW","SO","LS","SZ"];
const FILL = ["email", "phone", "whatsapp", "instagram", "facebook", "tiktok", "linkedin"];
const CONTACT_BLOCK = ["contact_email", "contact_name", "contact_role", "contact_source", "contact_type", "contact_name_source"];

// Registrable name: last two labels, or three under a two-part public suffix (co.za, com.ng …).
const SFX2 = /\.(co|com|org|net|ac|gov|edu|or|ne|go|sch|mil|info|biz|ltd|plc)\.[a-z]{2}$/;
const apex = (h) => { const p = h.replace(/^www\./, "").split("."); return p.slice(SFX2.test(h) ? -3 : -2).join("."); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// prepare:false is required: DATABASE_URL is the transaction pooler, so a statement prepared on one
// connection may not exist on the next. The 2026-12-20 run died on that ("prepared statement … does
// not exist") after folding 4 of the 110 spare domains it had found.
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1, idle_timeout: 20, connect_timeout: 30 });

function loadState() {
  try { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {}; } catch { return {}; }
}
function saveState(s) { writeFileSync(STATE + ".tmp", JSON.stringify(s)); renameSync(STATE + ".tmp", STATE); }

/** Follow redirects by hand. Returns {final, hops, status} or {error}. */
async function finalHost(domain) {
  let url = `https://${domain}/`, hops = 0;
  for (; hops <= 6; hops++) {
    let r;
    try {
      r = await fetch(url, { redirect: "manual", headers: { "user-agent": UA, accept: "text/html" }, signal: AbortSignal.timeout(15000) });
    } catch (e) {
      if (hops === 0 && url.startsWith("https:")) { url = `http://${domain}/`; continue; }   // no TLS: try plain once
      return { error: "unreachable" };
    }
    try { await r.body?.cancel(); } catch {}
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      url = new URL(r.headers.get("location"), url).href;
      continue;
    }
    if (r.status === 429 || r.status >= 500) return { error: `http${r.status}` };
    return { final: new URL(url).hostname.toLowerCase().replace(/\.$/, ""), hops, status: r.status };
  }
  return { error: "loop" };
}

async function mapPaced(items, conc, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); await sleep(GAP_MS); }
  }));
  return out;
}

async function main() {
  await sql`SET statement_timeout = '300s'`;
  const LIVE = sql`activity_tier IS DISTINCT FROM 'not_a_store' AND coalesce(live_status,'') NOT IN ('dead','migrated')`;

  // 1. Candidates. Same-shop groups among the African lead list.
  const vis = await sql`SELECT shop_id FROM imported_stores
    WHERE published AND country = ANY(${VM}) AND shop_id IS NOT NULL AND ${LIVE}`;
  const ids = [...new Set(vis.map((r) => r.shop_id))];
  const byShop = new Map();
  for (let i = 0; i < ids.length; i += 5000) {
    for (const r of await sql`SELECT domain, shop_id FROM imported_stores
        WHERE shop_id = ANY(${ids.slice(i, i + 5000)}) AND ${LIVE}`) {
      if (!byShop.has(r.shop_id)) byShop.set(r.shop_id, []);
      byShop.get(r.shop_id).push(r.domain);
    }
  }
  const cand = new Set();
  let groups = 0, tooBig = 0;
  for (const doms of byShop.values()) {
    // www./bare twins are dedupe-www's job; only count distinct registrable sites.
    const sites = new Set(doms.map((d) => d.replace(/^www\./, "")));
    if (sites.size < 2) continue;
    if (doms.length > MAX_GROUP) { tooBig++; continue; }
    groups++;
    for (const d of doms) cand.add(d);
  }
  // Clone pairs from Radar.
  const pairs = await sql`SELECT original, suspect FROM catalog_matches
    WHERE kind = 'clone' AND verdict IN ('COPY','LIKELY')`;
  const fromShop = new Set(cand);   // fetched first: these are the duplicate leads
  for (const p of pairs) { cand.add(p.original); cand.add(p.suspect); }
  console.log(`candidates: ${cand.size} domains (${groups} same-shop groups, ${tooBig} groups over ${MAX_GROUP} skipped, ${pairs.length} clone pairs)`);

  // 2. Fetch what is due.
  const state = loadState();
  const now = Date.now();
  const due = [...cand].filter((d) => !state[d] || now - state[d].at > RECHECK_DAYS * 864e5)
    .sort((a, b) => (fromShop.has(b) - fromShop.has(a)) || a.localeCompare(b)).slice(0, LIMIT);
  console.log(`fetching ${due.length} homepages (${cand.size - due.length} already known or over --limit ${LIMIT})…`);
  // A 429 is Shopify telling this IP to slow down: honour it by ending the fetch phase, not by
  // carrying on through the list (the first live run, 2026-12-19, sent 600 and got 576 x 429 while
  // the browser checkout lane was using Rex's Shopify budget). Unanswered domains are simply
  // tried on the next run.
  const BACKOFF_AFTER = 10;
  let failed = 0, run429 = 0, stopped = false;
  const why = {};
  await mapPaced(due, 1, async (d, k) => {
    if (stopped) return;
    const r = await finalHost(d);
    if (r.error) {
      failed++; why[r.error] = (why[r.error] ?? 0) + 1;
      if (r.error === "http429" && ++run429 >= BACKOFF_AFTER && !stopped) {
        stopped = true;
        console.log(`  ${BACKOFF_AFTER} rate-limit answers in a row: stopping fetches for this run`);
      }
      return;
    }
    run429 = 0;
    state[d] = { at: now, final: r.final, hops: r.hops, status: r.status };
    if ((k + 1) % 100 === 0) { saveState(state); console.log(`  …${k + 1}/${due.length}`); }
  });
  saveState(state);
  console.log(`  ${failed} gave no usable answer (not cached, retried next run)`, failed ? why : "");

  // 3. Decide, for every candidate with a cached answer.
  const offsite = [...cand].filter((d) => state[d] && apex(state[d].final) !== apex(d));
  const targetsWanted = [...new Set(offsite.flatMap((d) => {
    const f = state[d].final; const bare = f.replace(/^www\./, "");
    return [f, bare, "www." + bare];
  }))];
  const rowsOf = async (list, cols) => {
    const m = new Map();
    for (let i = 0; i < list.length; i += 2000)
      for (const r of await sql`SELECT ${sql(cols)} FROM imported_stores WHERE domain = ANY(${list.slice(i, i + 2000)})`) m.set(r.domain, r);
    return m;
  };
  const base = ["domain", "country", "published", "activity_tier", "live_status", "name"];
  const held = await rowsOf(targetsWanted, base);
  const self = await rowsOf(offsite, base);
  const edited = new Set((await sql`SELECT DISTINCT domain FROM store_edits
    WHERE field = 'activity_tier' AND domain = ANY(${offsite})`).map((r) => r.domain));

  const verdicts = [];
  for (const d of offsite) {
    const me = self.get(d); if (!me) continue;
    const f = state[d].final, bare = f.replace(/^www\./, "");
    const t = held.get(f) ?? held.get(bare) ?? held.get("www." + bare);
    let v;
    if (me.activity_tier === "not_a_store") v = "already_hidden";
    else if (!t) v = "forwards_off_list";
    else if (t.activity_tier === "not_a_store" || ["dead", "migrated"].includes(t.live_status ?? "")) v = "target_not_live";
    else if (me.country && t.country && me.country.toUpperCase() !== t.country.toUpperCase()) v = "other_country";
    else if (edited.has(d)) v = "human_edited";
    else v = "alias";
    verdicts.push({ domain: d, final: f, target: t?.domain ?? null, verdict: v, tier: me.activity_tier ?? null,
      country: me.country, target_country: t?.country ?? null,
      visible: !!(me.published && VM.includes((me.country ?? "").toUpperCase())),
      target_visible: !!(t?.published && VM.includes((t?.country ?? "").toUpperCase())), name: me.name, target_name: t?.name ?? null });
  }

  const count = (k) => verdicts.reduce((m, r) => (m[r[k]] = (m[r[k]] ?? 0) + 1, m), {});
  const aliases = verdicts.filter((r) => r.verdict === "alias");
  console.log(`\nchecked so far: ${[...cand].filter((d) => state[d]).length} of ${cand.size}; ${offsite.length} forward to another site`);
  console.log("verdicts:", count("verdict"));
  console.log(`aliases that are visible leads today: ${aliases.filter((r) => r.visible).length}` +
    ` · of those, target not a visible lead (published would carry over): ${aliases.filter((r) => r.visible && !r.target_visible).length}`);
  for (const r of aliases.slice(0, 30)) console.log(`  ${r.domain.padEnd(34)} → ${r.target.padEnd(34)} ${r.country ?? "--"}${r.visible ? "  (visible lead)" : ""}`);
  if (aliases.length > 30) console.log(`  … and ${aliases.length - 30} more`);
  for (const r of verdicts.filter((r) => r.verdict === "other_country").slice(0, 10))
    console.log(`  not folded, other country: ${r.domain} (${r.country}) → ${r.target} (${r.target_country})`);

  if (CSV) {
    const cols = ["domain", "final", "target", "verdict", "country", "target_country", "visible", "target_visible", "name", "target_name"];
    const esc = (v) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    writeFileSync(CSV, [cols.join(","), ...verdicts.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n"));
    console.log(`wrote ${CSV}`);
  }

  if (!EXECUTE) { console.log(`\nDRY RUN: nothing written. --execute folds the ${aliases.length} aliases.`); return; }

  // 4. Write.
  const have = new Set((await sql`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'imported_stores'`).map((r) => r.column_name));
  const fill = FILL.filter((c) => have.has(c));
  const block = CONTACT_BLOCK.filter((c) => have.has(c));
  const blank = (c) => `(t."${c}" IS NULL OR t."${c}"::text = '')`;
  const sets = [
    ...fill.map((c) => `"${c}" = CASE WHEN ${blank(c)} THEN a."${c}" ELSE t."${c}" END`),
    ...block.map((c) => `"${c}" = CASE WHEN ${blank("contact_email")} AND a.contact_email IS NOT NULL AND a.contact_email <> '' THEN a."${c}" ELSE t."${c}" END`),
    // A target with no country is invisible however it is published, so it takes the alias's
    // country (and where that came from) as a unit. Only reached when the two cannot disagree.
    ...["country", "country_source"].filter((c) => have.has(c))
      .map((c) => `"${c}" = CASE WHEN ${blank("country")} THEN a."${c}" ELSE t."${c}" END`),
  ];
  let folded = 0, published = 0;
  for (const r of aliases) {
    await sql.begin(async (tx) => {
      if (sets.length) await tx.unsafe(`UPDATE imported_stores t SET ${sets.join(", ")}
        FROM imported_stores a WHERE a.domain = $1 AND t.domain = $2`, [r.domain, r.target]);
      if (r.visible && !r.target_visible) {   // target now has a country if it lacked one
        const [h] = await tx`SELECT new_value FROM store_edits WHERE domain = ${r.target} AND field = 'published'
          ORDER BY edited_at DESC, id DESC LIMIT 1`;
        if (!h || !String(h.new_value).startsWith("false")) {
          const u = await tx`UPDATE imported_stores SET published = true WHERE domain = ${r.target} AND NOT published`;
          if (u.count) {
            published++;
            await tx`INSERT INTO store_edits (domain, editor, field, old_value, new_value)
              VALUES (${r.target}, 'fold-redirect-aliases', 'published', 'false', ${"true:from_alias:" + r.domain})`;
          }
        }
      }
      const u = await tx`UPDATE imported_stores SET activity_tier = 'not_a_store', not_a_store_checked_at = now()
        WHERE domain = ${r.domain} AND activity_tier IS DISTINCT FROM 'not_a_store' RETURNING 1`;
      if (u.length) {
        folded++;
        await tx`INSERT INTO store_edits (domain, editor, field, old_value, new_value)
          VALUES (${r.domain}, 'fold-redirect-aliases', 'activity_tier', ${r.tier}, ${"not_a_store:alias_of:" + r.target})`;
      }
    });
  }
  console.log(`\n✓ folded ${folded} aliases into their shops (tagged not_a_store + stamped + store_edits row);` +
    ` ${published} target shops published because their alias was the visible lead.`);
}

main().then(() => sql.end()).catch(async (e) => { console.error(e); await sql.end(); process.exit(1); });
