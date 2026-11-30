/** Brand index — which brands each store sells, from products.json `vendor` (store_vendors, written
 *  by scripts/catalog-enrich.mjs on every catalogue it reads). Three uses:
 *   - a store's drawer: the brands it carries;
 *   - a brand's page: every store carrying it, which one looks official, which are its stockists;
 *   - impersonation: a store that mostly sells brand X, uses X's name, and isn't X's own site —
 *     the Burnt Studios clone pattern (memory: brand-abuse-monitoring).
 *  The table fills as catalogue reads succeed; it starts sparse and grows with the lane. */

import { db } from "./db";
import { VISIBLE_MARKETS } from "./markets";

/** Where we learned a store carries a brand. "catalogue" = its own product data (store_vendors, a
 *  count of products); "site" = it names the brand among several on its homepage (store_brand_mentions,
 *  scripts/mine-brand-mentions.mjs) — an inference, so it is always labelled as one. */
export type BrandSource = "catalogue" | "site";
export type StoreBrand = { key: string; vendor: string; products: number; source: BrandSource };

export type BrandSummary = { key: string; vendor: string; stores: number; products: number };

export type BrandStore = {
  domain: string; name: string | null; country: string | null; platform: string | null;
  /** Products under this brand, and the store's whole catalogue. */
  products: number; catalogue: number | null;
  /** Brand products / catalogue — 1.0 = a single-brand store. */
  share: number;
  /** The site's name or domain spells the brand. */
  namesBrand: boolean;
  role: "official" | "impersonation" | "stockist";
  groupId: string | null;
  /** "both" when the catalogue and the homepage agree. */
  source: BrandSource | "both";
  /** The homepage words that named the brand, for site-sourced rows. */
  snippet: string | null;
};

export type BrandDetail = { key: string; vendor: string; stores: BrandStore[]; official: BrandStore | null };

/** Vendor values that are not a brand. Placeholders are what a theme or importer writes when nobody
 *  filled the field in (Shopify's "My Store" becomes "mysite"); suppliers are print-on-demand and
 *  dropship sources the vendor field names instead of the brand. Placeholders are hidden everywhere;
 *  suppliers are hidden from the brand list only, since "uses Printify" is still true of a store. */
export const PLACEHOLDER_VENDORS = ["not specified", "default", "default vendor", "mysite", "my store", "vendor", "unknown",
  "n a", "na", "none", "no brand", "generic", "other", "brand", "test", "shopify"];
export const SUPPLIER_VENDORS = ["printify", "printful", "eprolo", "cj dropshipping", "cjdropshipping", "spocket", "zendrop",
  "aliexpress", "gelato", "teelaunch", "dsers", "gooten", "customcat"];

/** Store names arrive HTML-escaped from WordPress titles ("Shoes &amp; Slides", "&#8211;"). */
export function cleanName(s: string | null): string | null {
  if (!s) return s;
  return s.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#039;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

const site = (d: string) => d.replace(/^www\./, "");
const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** "steve madden" is spelled by stevemaddenshoes.co.za and by a store named "Steve Madden SA". */
const spells = (key: string, domain: string, name: string | null) => {
  const k = compact(key);
  if (k.length < 4) return false;   // "h and m", "sa" — too short to read anything into
  return compact(site(domain).split(".")[0]).includes(k) || compact(name ?? "").includes(k);
};

// store_brand_mentions is created by the first run of mine-brand-mentions.mjs. Until it exists every
// reader falls back to the catalogue source alone. A positive check is cached for the process.
let mentionsOk = false;
async function mentionsReady(): Promise<boolean> {
  if (mentionsOk) return true;
  const [r] = await db()<{ t: string | null }[]>`SELECT to_regclass('public.store_brand_mentions')::text AS t`;
  mentionsOk = !!r?.t;
  return mentionsOk;
}

export async function getStoreBrands(domain: string, limit = 8): Promise<{ brands: StoreBrand[]; total: number }> {
  const sql = db();
  const d = domain.trim().toLowerCase();
  const site_ = await mentionsReady().catch(() => false);
  const rows = await sql<{ key: string; vendor: string; n_products: number; src: BrandSource; total: number }[]>`
    SELECT key, vendor, n_products, src, count(*) OVER ()::int AS total FROM (
      SELECT vendor_key AS key, vendor, n_products, 'catalogue' AS src
        FROM store_vendors WHERE domain = ${d} AND vendor_key <> ALL(${PLACEHOLDER_VENDORS})
      ${site_ ? sql`UNION ALL
      SELECT m.brand_key, m.brand, 0, 'site' FROM store_brand_mentions m
       WHERE m.domain = ${d}
         AND NOT EXISTS (SELECT 1 FROM store_vendors v WHERE v.domain = m.domain AND v.vendor_key = m.brand_key)` : sql``}
    ) u
    ORDER BY n_products DESC, key LIMIT ${limit}`;
  return {
    brands: rows.map((r) => ({ key: r.key, vendor: r.vendor, products: Number(r.n_products), source: r.src })),
    total: rows[0]?.total ?? 0,
  };
}

/** Brands by how many stores carry them (one per site). `q` matches the brand key. */
export async function listBrands(q?: string, limit = 60): Promise<BrandSummary[]> {
  const sql = db();
  const site_ = await mentionsReady().catch(() => false);
  const like = q ? "%" + q.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").trim() + "%" : null;
  const rows = await sql<{ key: string; vendor: string; stores: number; products: number }[]>`
    SELECT u.key, mode() WITHIN GROUP (ORDER BY u.name) AS vendor,
           count(DISTINCT regexp_replace(u.domain, '^www\\.', ''))::int AS stores, coalesce(sum(u.n), 0)::int AS products
    FROM (
      SELECT domain, vendor_key AS key, vendor AS name, n_products AS n FROM store_vendors
       WHERE vendor_key <> ALL(${[...PLACEHOLDER_VENDORS, ...SUPPLIER_VENDORS]})
      ${site_ ? sql`UNION ALL SELECT domain, brand_key, brand, NULL FROM store_brand_mentions` : sql``}
    ) u JOIN imported_stores s ON s.domain = u.domain
    WHERE s.published AND s.country = ANY(${[...VISIBLE_MARKETS]})
      AND (s.live_status IS NULL OR s.live_status NOT IN ('dead','migrated'))
      ${like ? sql`AND u.key LIKE ${like}` : sql``}
    GROUP BY u.key
    ORDER BY stores DESC, products DESC, u.key
    LIMIT ${limit}`;
  return rows.map((r) => ({ key: r.key, vendor: r.vendor, stores: Number(r.stores), products: Number(r.products) }));
}

export async function getBrand(key: string): Promise<BrandDetail | null> {
  const sql = db();
  const site_ = await mentionsReady().catch(() => false);
  const rows = await sql<{
    domain: string; name: string | null; country: string | null; platform: string | null;
    n_products: number; product_count: number | null; vendor: string; group_id: string | null;
    src: BrandSource; snippet: string | null;
  }[]>`
    SELECT u.domain, s.name, s.country, s.platform, u.n AS n_products, s.product_count, u.vendor, g.group_id, u.src, u.snippet
    FROM (
      SELECT domain, vendor AS vendor, n_products AS n, 'catalogue' AS src, NULL::text AS snippet
        FROM store_vendors WHERE vendor_key = ${key}
      ${site_ ? sql`UNION ALL SELECT domain, brand, 0, 'site', snippet FROM store_brand_mentions WHERE brand_key = ${key}` : sql``}
    ) u JOIN imported_stores s ON s.domain = u.domain
    LEFT JOIN store_group_members g ON g.domain = u.domain
    WHERE s.published AND s.country = ANY(${[...VISIBLE_MARKETS]})
      AND (s.live_status IS NULL OR s.live_status NOT IN ('dead','migrated'))
    ORDER BY (u.src = 'catalogue') DESC, u.n DESC`;
  if (!rows.length) return null;

  // One row per site (www/apex twins are one store).
  // Catalogue rows come first, so a store found both ways keeps its product count and gains the snippet.
  const bySite = new Map<string, BrandStore>();
  for (const r of rows) {
    const prev = bySite.get(site(r.domain));
    if (prev) {
      if (r.src === "site" && prev.source === "catalogue") { prev.source = "both"; prev.snippet = r.snippet; }
      continue;
    }
    const catalogue = r.product_count == null ? null : Number(r.product_count);
    const products = Number(r.n_products);
    bySite.set(site(r.domain), {
      domain: r.domain, name: cleanName(r.name), country: r.country, platform: r.platform, products, catalogue,
      // A homepage mention says nothing about how much of the catalogue the brand is: share 0, never
      // enough to make a store "official" or an "impersonation" on its own.
      share: r.src === "site" ? 0 : catalogue && catalogue > 0 ? Math.min(1, products / catalogue) : 1,
      namesBrand: spells(key, r.domain, r.name), role: "stockist", groupId: r.group_id,
      source: r.src, snippet: r.snippet,
    });
  }
  const stores = [...bySite.values()];

  // Official = the store that spells the brand and sells the most of it, preferring the oldest-
  // established signal we have: the biggest brand catalogue. Its own group (sister sites) is official too.
  const official = stores.filter((s) => s.namesBrand && s.share >= 0.5).sort((a, b) => b.products - a.products)[0] ?? null;
  for (const s of stores) {
    if (official && (s === official || (s.groupId && s.groupId === official.groupId))) s.role = "official";
    // Spells the brand, mostly sells it, and isn't the official site or its operator → the clone pattern.
    else if (official && s.namesBrand && s.share >= 0.5) s.role = "impersonation";
  }
  // Display name: the catalogue's spelling when we have one, else the brand list's.
  return { key, vendor: rows.find((r) => r.src === "catalogue")?.vendor ?? rows[0].vendor, stores, official };
}

export type CatalogueCopy = {
  suspect: string; score: number; verdict: string; kind: string;
  copiedShare: number; reasons: string[]; firstSeenAt: string;
};

/** Stores the weekly clone sweep (scripts/clone-sweep.mjs → catalog_matches) found hosting this
 *  store's catalogue. Clones first, then stockists. */
export async function getCatalogueCopies(domain: string, limit = 20): Promise<CatalogueCopy[]> {
  const d = domain.trim().toLowerCase();
  const rows = await db()<{ suspect: string; score: number; verdict: string; kind: string; copied_share: number; reasons: string[]; first_seen_at: Date }[]>`
    SELECT suspect, score, verdict, kind, copied_share, reasons, first_seen_at
    FROM catalog_matches WHERE original IN (${d}, ${"www." + site(d)}, ${site(d)})
    ORDER BY (kind = 'clone') DESC, score DESC LIMIT ${limit}`;
  return rows.map((r) => ({
    suspect: r.suspect, score: Number(r.score), verdict: r.verdict, kind: r.kind,
    copiedShare: Number(r.copied_share), reasons: r.reasons ?? [], firstSeenAt: new Date(r.first_seen_at).toISOString().slice(0, 10),
  }));
}

/** How much of the visible base the index covers: stores with at least one brand row, and brands.
 *  Shown on the customer page so a missing brand reads as "not read yet", never "nobody sells it". */
export async function brandCoverage(): Promise<{ stores: number; brands: number }> {
  const sql = db();
  const site_ = await mentionsReady().catch(() => false);
  const [r] = await sql<{ stores: number; brands: number }[]>`
    SELECT count(DISTINCT regexp_replace(u.domain, '^www\\.', ''))::int AS stores, count(DISTINCT u.key)::int AS brands
    FROM (
      SELECT domain, vendor_key AS key FROM store_vendors
       WHERE vendor_key <> ALL(${[...PLACEHOLDER_VENDORS, ...SUPPLIER_VENDORS]})
      ${site_ ? sql`UNION ALL SELECT domain, brand_key FROM store_brand_mentions` : sql``}
    ) u JOIN imported_stores s ON s.domain = u.domain
    WHERE s.published AND s.country = ANY(${[...VISIBLE_MARKETS]})
      AND (s.live_status IS NULL OR s.live_status NOT IN ('dead','migrated'))`;
  return { stores: Number(r?.stores ?? 0), brands: Number(r?.brands ?? 0) };
}
