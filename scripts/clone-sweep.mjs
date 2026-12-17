/** Clone sweep — which ZA/KE/NG stores host another store's catalogue.
 *
 *  Reads every store_catalog_fp row (from the local copy kept by lib/fp-cache.mjs), builds an in-memory inverted
 *  index of image and SKU hashes, and scores each pair that shares enough of them with the Brand
 *  Audit weights (lib/radar/catalog.ts: image 34 / sku 26 / handle 22 / title 18, ×(1+0.15·price
 *  mirror), containment vs the smaller catalogue). Results upsert into catalog_matches, keeping
 *  first_seen_at — how long a clone has been up is takedown evidence.
 *
 *  Three things a raw overlap score gets wrong, handled here:
 *   - Same operator: sister stores share a catalogue legitimately. Pairs in one store group
 *     (store_group_members) or on the same site are skipped.
 *   - Mirror sites: one shop behind several domains (www + apex, a .africa next to a .co.za) has
 *     the identical catalogue AND the identical first-product date — the same products were
 *     published once. A scraped clone imports the catalogue later, so its dates move. Rows are
 *     collapsed per site, and pairs whose earliest product falls on the same day are skipped.
 *     (Measured 11-07 on 2,328 catalogues: most 100-score pairs were mirrors, not clones.)
 *   - Stockists: a reseller carrying 40 of a brand's 50 products scores high against the smaller
 *     catalogue. `kind` separates them: 'clone' when most of the YOUNGER store's own catalogue came
 *     from the other one, 'stockist' when it's a sliver of a bigger, multi-source catalogue.
 *  Images/SKUs present in more than HUB stores (theme demo photos, supplier stock shots) never
 *  generate candidates.
 *   - Theme demo catalogues: a WordPress theme's one-click demo import ships ~12-40 sample
 *     products, and brochure sites (accounting firms, golf clubs, churches) leave them live. Each
 *     pack sits on ~20 sites, under HUB, so the pair scores 100. Measured 11-19: ~1,020 of 1,576
 *     stored matches were this shape. When the smaller catalogue is small and nearly every product
 *     the pair shares is also on DEMO_FAN+ other sites, the pair is boilerplate, not a copy: it is
 *     skipped (unless one domain looks like the other's brand name), any stored row for it is deleted, and the sites are listed in logs/demo-catalogues.tsv
 *     (a demo catalogue is also a sign the site doesn't really sell).
 *
 *   node --env-file=.env.local scripts/clone-sweep.mjs [--dry-run]
 */
import fs from "node:fs";
import postgres from "postgres";
import { scorePair, siteOf as site } from "./lib/catalog-fp.mjs";
import { loadFingerprints } from "./lib/fp-cache.mjs";
import { lookalikeSignal } from "../lib/radar/clone-score.mjs";

const DRY = process.argv.includes("--dry-run");
const HUB = 25;          // a hash in more stores than this is boilerplate, not evidence
const MIN_SHARED = 3;    // shared images + SKUs before a pair is scored at all
const MIN_SCORE = 25;    // PARTIAL and up are kept
const DEMO_MAX_N = 50;   // demo packs are small; a clone of a real brand's catalogue usually isn't
const DEMO_FAN = 5;      // a product on this many sites (pair included) is shared boilerplate
const DEMO_SHARE = 0.8;  // share of the pair's common products that must be boilerplate

// Sorted int-array intersection, returning the shared values.
function common(a, b) {
  const out = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push(a[i]); i++; j++; } else if (a[i] < b[j]) i++; else j++;
  }
  return out;
}

async function main() {
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2, idle_timeout: 20 });
  try {
    await sql`SET statement_timeout = '120s'`;
    const t0 = Date.now();
    const S = [];
    // Fingerprints come from the local copy (scripts/lib/fp-cache.mjs): the full-table read this
    // used to do timed out on every run from 2026-11-30. Names, launch dates and store groups are
    // narrow, so they are read here in pages and joined in memory.
    for (const r of await loadFingerprints({ log: console.log })) S.push({
      domain: r.domain, name: null, n: r.n_products, born: r.earliest_product, group: null,
      img: r.img, sku: r.sku, handle: r.handle, title: r.title, price: r.price,
    });
    const byDomain = new Map(S.map((s) => [s.domain, s]));
    const doms = [...byDomain.keys()];
    for (let i = 0; i < doms.length; i += 500) {
      const rows = await sql`SELECT domain, name, coalesce(first_product_at::date, launched_at::date) AS born,
          activity_tier = 'not_a_store' AS hidden
        FROM imported_stores WHERE domain = ANY(${doms.slice(i, i + 500)})`;
      for (const r of rows) { const s = byDomain.get(r.domain); s.name = r.name; s.born ??= r.born; s.hidden = r.hidden; }
    }
    // A not_a_store row is never a clone or an original: account./mail. hosts and the spare domains
    // fold-redirect-aliases.mjs found forwarding to a shop we list serve that shop's own catalogue,
    // so they would score as a 100% copy of it.
    const kept = S.filter((s) => !s.hidden);
    if (kept.length < S.length) console.log(`Skipped ${S.length - kept.length} fingerprints of not_a_store rows (aliases, account./mail. hosts)`);
    S.length = 0; S.push(...kept);
    for (const r of await sql`SELECT domain, group_id FROM store_group_members`) {
      const s = byDomain.get(r.domain); if (s) s.group = r.group_id;
    }
    // One row per site (www/apex twins and shop./checkout. subdomains are the same shop): keep the bigger catalogue.
    const bySite = new Map();
    for (const s of S) { const k = site(s.domain); const cur = bySite.get(k); if (!cur || s.n > cur.n) bySite.set(k, s); }
    const loaded = S.length;
    S.length = 0; S.push(...bySite.values());
    console.log(`Loaded ${loaded.toLocaleString()} fingerprints (${S.length.toLocaleString()} sites) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    // Inverted index over image + SKU hashes (kept apart: an image hash equal to a SKU hash is chance).
    const index = (kind) => {
      const m = new Map();
      S.forEach((s, i) => { for (const h of s[kind]) { const l = m.get(h); if (l) l.push(i); else m.set(h, [i]); } });
      let hubs = 0;
      for (const [h, l] of m) if (l.length > HUB) { m.delete(h); hubs++; }
      return { m, hubs };
    };
    const IMG = index("img"), SKU = index("sku");
    console.log(`Index: ${IMG.m.size.toLocaleString()} images (${IMG.hubs} boilerplate dropped), ${SKU.m.size.toLocaleString()} SKUs (${SKU.hubs} dropped)`);

    // How many sites carry each handle/title that appears on a small catalogue. Only small
    // catalogues' items are counted, so this stays a few hundred thousand keys, not millions.
    const fan = { handle: new Map(), title: new Map() };
    for (const kind of ["handle", "title"]) {
      const f = fan[kind];
      for (const s of S) if (s.n <= DEMO_MAX_N) for (const h of s[kind]) f.set(h, 0);
      for (const s of S) for (const h of s[kind]) if (f.has(h)) f.set(h, f.get(h) + 1);
    }
    // Boilerplate share of what a pair has in common (handles, else titles when a side has none).
    const demoShare = (a, b) => {
      const kind = a.handle.length && b.handle.length ? "handle" : "title";
      const shared = common(a[kind], b[kind]);
      if (!shared.length) return 0;
      let boiler = 0;
      for (const h of shared) if ((fan[kind].get(h) ?? 0) >= DEMO_FAN) boiler++;
      return boiler / shared.length;
    };
    // Site-level: a small catalogue made almost entirely of boilerplate is a demo import.
    const demoSites = [];
    for (const s of S) {
      if (s.n > DEMO_MAX_N) continue;
      const kind = s.handle.length ? "handle" : "title";
      if (s[kind].length < 3) continue;
      let boiler = 0;
      for (const h of s[kind]) if ((fan[kind].get(h) ?? 0) >= DEMO_FAN) boiler++;
      if (boiler / s[kind].length >= DEMO_SHARE) demoSites.push({ domain: s.domain, n: s.n, share: boiler / s[kind].length });
    }
    console.log(`Demo catalogues: ${demoSites.length.toLocaleString()} small sites are ≥${DEMO_SHARE * 100}% shared boilerplate`);

    const matches = [];
    let scored = 0, sameOp = 0, mirrors = 0;
    const demoPairs = [];
    const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
    for (let i = 0; i < S.length; i++) {
      const a = S[i];
      const counts = new Map();
      for (const idx of [IMG.m, SKU.m]) for (const h of (idx === IMG.m ? a.img : a.sku)) {
        const l = idx.get(h);
        if (l) for (const j of l) if (j > i) counts.set(j, (counts.get(j) ?? 0) + 1);
      }
      for (const [j, c] of counts) {
        if (c < MIN_SHARED) continue;
        const b = S[j];
        if (site(a.domain) === site(b.domain) || (a.group && a.group === b.group)) { sameOp++; continue; }
        if (a.born && b.born && day(a.born) === day(b.born)) { mirrors++; continue; }
        // Exempt look-alike domains: a small brand copied by several clones also looks "shared",
        // and burnt.co.za ← burntstudiospro.co.za is exactly the case Radar exists for.
        if (Math.min(a.n, b.n) <= DEMO_MAX_N && demoShare(a, b) >= DEMO_SHARE
            && !lookalikeSignal(a.domain, b.domain) && !lookalikeSignal(b.domain, a.domain)) { demoPairs.push([a.domain, b.domain]); continue; }
        scored++;
        // Original = the older catalogue (earliest product), else the bigger one.
        const aFirst = a.born && b.born ? a.born <= b.born : a.n >= b.n;
        const [orig, sus] = aFirst ? [a, b] : [b, a];
        const { score, verdict, kind, copied, pm, k, reasons } = scorePair(orig, sus);
        if (score < MIN_SCORE) continue;
        matches.push({
          original: orig.domain, suspect: sus.domain, score, verdict,
          kind, copied_share: Math.round(copied * 1000) / 1000,
          img_n: k.img, sku_n: k.sku, handle_n: k.handle, title_n: k.title, price_mirror: Math.round(pm * 1000) / 1000, reasons,
        });
      }
    }
    matches.sort((x, y) => y.score - x.score);
    const by = (f) => matches.reduce((o, m) => ((o[f(m)] = (o[f(m)] ?? 0) + 1), o), {});
    console.log(`Scored ${scored.toLocaleString()} pairs (${sameOp.toLocaleString()} same-operator, ${mirrors.toLocaleString()} mirror sites, ${demoPairs.length.toLocaleString()} demo-catalogue pairs skipped) → ${matches.length} matches`, by((m) => `${m.kind}/${m.verdict}`));
    try {
      fs.mkdirSync("logs", { recursive: true });
      fs.writeFileSync("logs/demo-catalogues.tsv", "domain\tn_products\tboilerplate_share\n" +
        demoSites.sort((x, y) => y.share - x.share).map((d) => `${d.domain}\t${d.n}\t${d.share.toFixed(2)}`).join("\n") + "\n");
    } catch (e) { console.warn(`could not write logs/demo-catalogues.tsv: ${e.message}`); }
    for (const m of matches.filter((m) => m.kind === "clone").slice(0, 15))
      console.log(`  ${String(m.score).padStart(3)} ${m.verdict.padEnd(7)} ${m.suspect} ← ${m.original} · ${Math.round(m.copied_share * 100)}% of its catalogue · ${m.reasons.slice(0, 2).join(", ")}`);
    if (DRY) return;

    const [{ t }] = await sql`SELECT to_regclass('public.catalog_matches') AS t`;
    if (!t) {
      await sql`CREATE TABLE catalog_matches (
        original text NOT NULL, suspect text NOT NULL,
        score int NOT NULL, verdict text NOT NULL, kind text NOT NULL, copied_share real NOT NULL,
        img_n int NOT NULL, sku_n int NOT NULL, handle_n int NOT NULL, title_n int NOT NULL, price_mirror real NOT NULL,
        reasons text[] NOT NULL,
        first_seen_at timestamptz NOT NULL DEFAULT now(), scanned_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (original, suspect))`;
      await sql`CREATE INDEX catalog_matches_suspect ON catalog_matches (suspect)`;
    }
    // Batched upsert; rows not re-found keep their old scanned_at (a gutted clone stays on record).
    for (let i = 0; i < matches.length; i += 500) {
      const chunk = matches.slice(i, i + 500);
      await sql`INSERT INTO catalog_matches ${sql(chunk, "original", "suspect", "score", "verdict", "kind", "copied_share", "img_n", "sku_n", "handle_n", "title_n", "price_mirror", "reasons")}
        ON CONFLICT (original, suspect) DO UPDATE SET score = EXCLUDED.score, verdict = EXCLUDED.verdict, kind = EXCLUDED.kind,
          copied_share = EXCLUDED.copied_share, img_n = EXCLUDED.img_n, sku_n = EXCLUDED.sku_n, handle_n = EXCLUDED.handle_n,
          title_n = EXCLUDED.title_n, price_mirror = EXCLUDED.price_mirror, reasons = EXCLUDED.reasons, scanned_at = now()`;
    }
    // Pairs an older sweep kept before a site rule existed (e.g. shop.x.co.za ← x.co.za) aren't
    // re-found, so they'd linger; drop them. Gutted clones on different sites stay on record.
    const stale = (await sql`SELECT original, suspect FROM catalog_matches`).filter((r) => site(r.original) === site(r.suspect));
    for (const r of stale) await sql`DELETE FROM catalog_matches WHERE original = ${r.original} AND suspect = ${r.suspect}`;
    // Pairs stored before the demo-catalogue rule existed are now positively known to be
    // boilerplate, so they go too (unlike a gutted clone, which simply isn't re-found).
    let demoDropped = 0;
    for (let i = 0; i < demoPairs.length; i += 500) {
      const chunk = demoPairs.slice(i, i + 500);
      const r = await sql`DELETE FROM catalog_matches m USING jsonb_to_recordset(${sql.json(chunk.map(([a, b]) => ({ a, b })))}) AS p(a text, b text)
        WHERE (m.original = p.a AND m.suspect = p.b) OR (m.original = p.b AND m.suspect = p.a)`;
      demoDropped += r.count;
    }
    console.log(`✓ Upserted ${matches.length} matches${stale.length ? `, dropped ${stale.length} same-site pairs` : ""}${demoDropped ? `, dropped ${demoDropped} demo-catalogue pairs` : ""} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } finally {
    await sql.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
