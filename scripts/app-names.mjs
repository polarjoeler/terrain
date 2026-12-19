/**
 * app-names — Shopify app names from the signals we already hold. Fetches no store.
 *
 * The storefront reader (scripts/lib/storefront-stack.mjs) keeps each Shopify homepage's raw app
 * signals in app_signals and folds the ones the dictionary (lib/shopify-app-dict.ts) can name into
 * `apps`, as https://apps.shopify.com/<key> links the Explorer already reads. This script:
 *
 *   --apply   re-folds every store's stored signals through the CURRENT dictionary. Run it after
 *             editing the dictionary, and once after deploy for the stores read before app names
 *             existed. Only the links we added are ever removed; imported app names are never touched.
 *             Writes in batches of --batch (500), one at a time, with --pause ms (250) between.
 *   --learn   proposes dictionary entries from co-occurrence: a folder or ScriptTag host that sits on
 *             the same pages as one app's own handle (shopify://apps/<handle>/blocks/) is probably
 *             that app. Prints proposals; writes nothing. Edit the dictionary by hand, then --apply.
 *   --known   prints the folder names now on --min (3) or more stores that the dictionary doesn't list,
 *             as JSON to add to `known`. A folder on one or two stores is usually a custom app named
 *             after that shop, so it stays hidden.
 *   --status  how many stores carry signals, and how many have app names from us.
 *
 *   node --env-file=.env.local scripts/app-names.mjs --status
 *   node --env-file=.env.local scripts/app-names.mjs --apply [--dry] [--limit N] [--country ZA,KE,NG]
 *   node --env-file=.env.local scripts/app-names.mjs --learn [--min 15]
 */
import postgres from "postgres";
import { mergeApps, folderKey, hostKey, folderCandidate } from "./lib/storefront-stack.mjs";
import { APP_DICT } from "../lib/shopify-app-dict.ts";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const arg = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : d; };
const DRY = has("--dry");
const LIMIT = Number(arg("--limit", 0)) || 0;
const BATCH = Number(arg("--batch", 500));
const PAUSE = Number(arg("--pause", 250));
const MIN = Number(arg("--min", has("--known") ? 3 : 15));
const COUNTRIES = arg("--country", "") ? arg("--country", "").toUpperCase().split(",") : null;

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2,
  connection: { statement_timeout: 180000, lock_timeout: 5000, idle_in_transaction_session_timeout: 120000 } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tokens = (raw) => (raw || "").split(";").map((t) => t.trim()).filter(Boolean);
const scope = () => sql`app_signals IS NOT NULL AND LOWER(platform) = 'shopify'
  ${COUNTRIES ? sql`AND UPPER(country) = ANY(${COUNTRIES})` : sql``}`;

async function status() {
  const [r] = await sql`SELECT count(*)::int signals,
      count(*) FILTER (WHERE app_signals LIKE '%wrote:%')::int named,
      count(*) FILTER (WHERE app_signals LIKE '%app:%')::int with_blocks
    FROM imported_stores WHERE ${scope()}`;
  console.log(`Shopify stores with app signals: ${r.signals} · with app names from us: ${r.named} · with an app's own handle on the page: ${r.with_blocks}`);
}

async function apply() {
  // One pass for the keys (a single scan of the table), then work by primary key.
  const all = await sql`SELECT domain FROM imported_stores WHERE ${scope()} ORDER BY domain ${LIMIT ? sql`LIMIT ${LIMIT}` : sql``}`;
  console.log(`app-names --apply: ${all.length} store(s) with signals${DRY ? " [DRY]" : ""}`);
  let changed = 0, added = 0, removed = 0, seen = 0;
  for (let i = 0; i < all.length; i += BATCH) {
    const doms = all.slice(i, i + BATCH).map((r) => r.domain);
    const rows = await sql`SELECT domain, apps, app_signals FROM imported_stores WHERE domain = ANY(${doms})`;
    const updates = [];
    for (const r of rows) {
      seen++;
      const raw = tokens(r.app_signals).filter((t) => !t.startsWith("wrote:"));
      const m = mergeApps(r.apps, r.app_signals, raw);
      const signals = [...raw, ...m.wrote].join(";") || null;
      if (m.apps === (r.apps || null) && signals === (r.app_signals || null)) continue;
      changed++; added += m.added.length; removed += m.removed.length;
      if (DRY && changed <= 10) console.log(`● ${r.domain}  +${m.added.join(",") || "-"}  −${m.removed.join(",") || "-"}`);
      updates.push([r.domain, m.apps, signals]);
    }
    if (!DRY && updates.length) {
      // One statement per batch. Only rows whose app_signals is still what we read are written, so a
      // lane that re-read the store meanwhile wins.
      const snap = new Map(rows.map((r) => [r.domain, r.app_signals]));
      await sql`UPDATE imported_stores s SET apps = v.apps, app_signals = v.sig
        FROM (SELECT * FROM unnest(${updates.map((u) => u[0])}::text[], ${updates.map((u) => u[1])}::text[], ${updates.map((u) => u[2])}::text[],
                                   ${updates.map((u) => snap.get(u[0]))}::text[]) AS t(domain, apps, sig, was)) v
        WHERE s.domain = v.domain AND s.app_signals IS NOT DISTINCT FROM v.was`;
    }
    console.log(`— ${Math.min(i + BATCH, all.length)}/${all.length}  (${changed} changed, +${added} app names, −${removed} gone)`);
    if (PAUSE) await sleep(PAUSE);
  }
  console.log(`\nDone${DRY ? " [DRY — no writes]" : ""}. ${seen} read · ${changed} changed · ${added} app names added · ${removed} removed.`);
}

async function learn() {
  const rows = await sql`SELECT app_signals FROM imported_stores WHERE ${scope()} AND app_signals LIKE '%app:%'`;
  console.log(`app-names --learn: ${rows.length} store(s) whose page names at least one app by its own handle\n`);
  const nKey = new Map();             // candidate (folder:/host:) -> stores
  const nHandle = new Map();          // app handle -> stores
  const pair = new Map();             // candidate -> Map(handle -> stores)
  for (const r of rows) {
    const t = tokens(r.app_signals);
    const handles = new Set(t.filter((x) => x.startsWith("app:")).map((x) => x.slice(4)));
    const cands = new Set();
    for (const x of t) {
      if (x.startsWith("embed:")) { const f = (x.split(":")[2] || ""); if (f) cands.add(`folder:${f.replace(/(-\d+(\.\d+)*)+$/, "")}`); }
      else if (x.startsWith("script:")) cands.add(`host:${x.slice(7)}`);
    }
    for (const h of handles) nHandle.set(h, (nHandle.get(h) || 0) + 1);
    for (const c of cands) {
      nKey.set(c, (nKey.get(c) || 0) + 1);
      const m = pair.get(c) || new Map(); pair.set(c, m);
      for (const h of handles) m.set(h, (m.get(h) || 0) + 1);
    }
  }
  const N = rows.length;
  const props = [];
  for (const [c, n] of nKey) {
    if (n < MIN) continue;
    const [h, k] = [...(pair.get(c) || new Map())].sort((a, b) => b[1] - a[1])[0] || [];
    if (!h) continue;
    const share = k / n, base = (nHandle.get(h) || 0) / N, lift = base ? share / base : 0;
    const [kind, name] = [c.slice(0, c.indexOf(":")), c.slice(c.indexOf(":") + 1)];
    const current = kind === "folder" ? folderKey(name) : hostKey(name);
    if (share >= 0.8 && lift >= 5 && current !== (APP_DICT.handles[h] ?? h)) props.push({ kind, name, handle: h, n, share, lift, current });
  }
  props.sort((a, b) => b.n - a.n);
  console.log(`Proposed (share ≥80% of the candidate's pages, ≥5× the app's base rate, ≥${MIN} stores):`);
  for (const p of props) console.log(`  ${p.kind.padEnd(6)} ${p.name.padEnd(44)} → ${p.handle.padEnd(34)} ${p.n} stores · ${(p.share * 100).toFixed(0)}% · lift ${p.lift.toFixed(0)}× · now ${p.current ?? "(hidden)"}`);
  const unnamed = [...nHandle].filter(([h]) => !APP_DICT.names[APP_DICT.handles[h] ?? h]).sort((a, b) => b[1] - a[1]).slice(0, 30);
  console.log(`\nMost common app handles with no display name yet (title-cased until named):`);
  for (const [h, n] of unnamed) console.log(`  ${h.padEnd(44)} ${n}`);
  const all = await sql`SELECT app_signals FROM imported_stores WHERE ${scope()}`;
  const hosts = new Map();
  for (const r of all) for (const x of tokens(r.app_signals)) if (x.startsWith("script:") && !hostKey(x.slice(7))) hosts.set(x.slice(7), (hosts.get(x.slice(7)) || 0) + 1);
  console.log(`\nMost common ScriptTag hosts the dictionary can't name (hidden):`);
  for (const [h, n] of [...hosts].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`  ${h.padEnd(50)} ${n}`);
}

async function known() {
  const rows = await sql`SELECT app_signals FROM imported_stores WHERE ${scope()}`;
  const c = new Map();
  for (const r of rows) {
    const ks = new Set(tokens(r.app_signals).filter((x) => x.startsWith("embed:")).map((x) => folderCandidate(x.split(":")[2])).filter(Boolean));
    for (const k of ks) c.set(k, (c.get(k) || 0) + 1);
  }
  const add = [...c].filter(([k, n]) => n >= MIN && !(k in APP_DICT.folders) && !APP_DICT.known.includes(k)).sort((a, b) => b[1] - a[1]);
  console.error(`${add.length} folder name(s) on ≥${MIN} stores not yet listed (of ${c.size} candidates):`);
  console.log(JSON.stringify(add.map(([k]) => k).sort()));
}

try {
  if (has("--known")) await known();
  else if (has("--apply")) await apply();
  else if (has("--learn")) await learn();
  else await status();
} finally { await sql.end(); }
