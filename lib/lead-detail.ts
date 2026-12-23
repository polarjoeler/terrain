/** Full detail for a single store — every field we know — for the lead drawer.
 *  Kept out of the Explorer's bulk payload (that ships ~13k rows); fetched on click. */

import { db as sharedDb } from "./db";
import { getStoreGroup, type StoreGroup } from "./store-groups";
import { getStoreBrands, type StoreBrand } from "./brands";
import { sideTables } from "./browse";
import { bandSqlExpr } from "./fx";
import { hasFieldLocks } from "./field-locks";
import { VISIBLE_MARKETS } from "./markets";

function db() {
  return sharedDb();
}

export type LeadDetail = {
  domain: string; name: string | null; category: string | null;
  country: string | null; city: string | null;
  theme: string | null; platform: string | null; plus: boolean | null; published: boolean | null;
  activity_tier: string | null; activity_score: number | null;   // Woo: real-store reveal
  hosting_provider: string | null; hosting_asn: number | null; platform_version: string | null; plugins: string | null; technologies: string | null;
  payments: string | null; shipping_providers: string | null; free_shipping: boolean | null;
  logistics_apps: string | null; apps: string | null;
  product_count: number | null; avg_product_price: string | null;
  estimated_monthly_sales: string | null; est_revenue_usd: string | null; currency: string | null;
  email: string | null; contact_email: string | null; contact_phone: string | null;
  /** The person behind the store (name/role) + the best-guess personal email and its status —
   *  shown and admin-editable in the drawer. contact_email is the VERIFIED/known address; the guess
   *  is our inferred first@domain for a named decision-maker (kept separate so it never masquerades). */
  contact_name: string | null; contact_role: string | null;
  contact_email_guess: string | null; contact_guess_status: string | null; contact_mx_ok: boolean | null;
  /** Contact quality (scripts/contact-enrich.mjs): the verdict on the best address, the whole ranked
   *  set, where the name came from, and whether the address can receive mail at all. */
  contact_type: string | null; contact_source: string | null; contact_name_source: string | null;
  contact_form_url: string | null; contact_checked_at: string | null;
  contacts: { email: string; kind: string; source: string }[] | null;
  whatsapp: string | null; linkedin: string | null;
  contact_mx_provider: string | null; contact_shared_count: number | null;
  instagram: string | null; facebook: string | null; tiktok: string | null;
  instagram_followers: number | null; facebook_followers: number | null;
  launched_at: string | null; launched_source: string | null;
  first_seen: string | null; first_product_at: string | null; discovered_at: string | null;
  source: string | null; live_status: string | null;
  /** Platform history: where it used to run, and when it left (our last-confirmed-selling estimate
   *  on the old platform). `platform` above is where it runs NOW. */
  migrated_from: string | null; migrated_at: string | null;
  /** CrUX traffic-rank bucket, the CrUX month it is from (so the drawer can show how fresh the
   *  ranking is) and the move since the previous month we hold. */
  crux_rank: number | null; crux_rank_month: string | null; crux_trend: string | null;
  /** The store's revenue band, DERIVED by bandSqlExpr() off revExpr() — the very expression the
   *  Explorer pill, the band filter, the facets and the CSV already use, so the drawer cannot name a
   *  different band than the row that was clicked. It deliberately does NOT read the `revenue_band`
   *  COLUMN: that holds a free-text +/-2x string the ballpark script writes ("R485k-R1.9m"), which
   *  straddles two or three canonical bands and so can never agree with the pill.
   *  `revenue_ballpark_usd` says whether the MODEL priced this store at all, which is what the
   *  drawer gates the ballpark card (and the raw-estimate fallback) on. */
  revenue_band: string | null; revenue_confidence: string | null; revenue_ballpark_usd: string | null;
  /** 'manual' = the figure in estimated_monthly_sales was typed by us, in the store's own currency. */
  revenue_model: string | null;
  /** Columns an admin set by hand and locked against the crawlers (lib/field-locks.ts), or null. */
  locked_fields: string[] | null;
  /** Set by /api/lead: the viewer is an admin (may edit; sees vendor estimates). */
  canEdit?: boolean;
  /** Curated tags (store_tags) — shown + editable in the admin drawer. */
  tags: string[];
  /** Other stores run by the same operator (scripts/build-store-groups.mjs), or null. */
  group: StoreGroup | null;
  /** Brands it sells (store_vendors, from its catalogue), biggest first; total = distinct brands. */
  brands: { brands: StoreBrand[]; total: number } | null;
  /** Who BUILT the store — the best partner edge (scripts/attribute-partners.mjs), or null. This is
   *  Fundi's differentiator: what the crawler actually saw on the page, not what an agency claims.
   *  `confirmed` = a strong signal (self-declared portfolio / linked public credit); weaker signals
   *  (text credit, generator/theme, code comment) surface as unconfirmed until verified. */
  builtBy: { name: string; website: string | null; source: string; confidence: string; confirmed: boolean } | null;
  /** What the store's public DNS says (store_dns, scripts/dns-tech.mjs), or null when not scanned yet.
   *  Hosting is deliberately absent: it is meaningful only for open-source platforms and already sits
   *  on the store row (hosting_provider), where the drawer gates it with isOpenSource(). */
  dns: { emailProvider: string | null; tools: string[]; verified: string[]; checkedAt: string } | null;
  /** Why the checkout probe found nothing to buy (store_not_trading), or null when it did / never looked. */
  notTrading: { reason: string; observedAt: string | null } | null;
};

/** The single best builder→store edge for a store, or null. Confidence-ranked, confirmed first. */
export async function getStoreBuilder(domain: string): Promise<LeadDetail["builtBy"]> {
  const d = domain.trim().toLowerCase().replace(/^www\./, "");
  const [r] = await db()<{ name: string; website_url: string | null; source: string; confidence: string; published: boolean }[]>`
    SELECT sp.name, sp.website_url, ps.source, ps.confidence, ps.published
    FROM partner_stores ps JOIN service_partners sp ON sp.id = ps.partner_id
    WHERE ps.store_domain = ${d}
    ORDER BY ps.published DESC,
      CASE ps.confidence WHEN 'declared' THEN 6 WHEN 'declared_title' THEN 5 WHEN 'public_credit' THEN 4
        WHEN 'comment_credit' THEN 3 WHEN 'theme_author' THEN 2 ELSE 1 END DESC
    LIMIT 1`;
  if (!r || !r.name) return null;
  const website = r.website_url && /^https?:\/\//i.test(r.website_url) ? r.website_url
    : r.website_url ? `https://${r.website_url}` : null;
  return { name: r.name, website, source: r.source, confidence: r.confidence, confirmed: Boolean(r.published) };
}

type SideRaw = {
  dns_raw: { email_provider: string | null; tools: string[] | null; verified: string[] | null; checked_at: string; gone: boolean } | null;
  nt_raw: { reason: string; observed_at: string | null } | null;
};

/** Who is asking, for the visibility gate. `null` = an admin: every row, published or not, any
 *  market. Otherwise a customer, who may see exactly what browse would show them: a PUBLISHED row in
 *  a visible market, on a platform their plan covers (`platforms: null` = every platform, Partner).
 *
 *  Required rather than optional on purpose. Before this, the drawer endpoint fetched any row by
 *  domain, so a subscriber who typed a domain could read unpublished bulk imports (bought data we
 *  don't resell) and stores outside their plan (a Leads seat reading a Woo store). Making every
 *  caller say who it serves means a new surface (the public API) can't inherit that by default. */
export type DetailViewer = { platforms: string[] | null } | null;

export async function getLeadDetail(domain: string, viewer: DetailViewer): Promise<LeadDetail | null> {
  const d = domain.trim().toLowerCase();
  const sql = db();
  // The same three conditions buildWhere() applies to every customer browse — not the live-only or
  // not_a_store defaults, because customers reach dead/migrated/brochure stores through browse's own
  // status and activity facets, and the drawer must open for those rows too. A row outside the gate
  // reads as "not found", so its existence isn't confirmed either.
  const gate = viewer === null ? sql`true` : sql`published
      AND country = ANY(${[...VISIBLE_MARKETS]})
      ${viewer.platforms ? sql`AND platform = ANY(${viewer.platforms})` : sql``}`;
  // The side tables ride along in the one row query (PK lookups), so the drawer pays no extra round
  // trip for them. Left out while a table doesn't exist yet (before its script's --migrate).
  const side = await sideTables();
  const locks = await hasFieldLocks();
  const [r] = await sql<(LeadDetail & SideRaw)[]>`
    SELECT domain, name, category, country, city, theme, platform, plus, published,
           activity_tier, activity_score, hosting_provider, hosting_asn, platform_version, plugins, technologies,
           payments, shipping_providers, free_shipping, logistics_apps, apps,
           product_count, avg_product_price, estimated_monthly_sales, est_revenue_usd, currency,
           email, contact_email, contact_phone,
           contact_name, contact_role, contact_email_guess, contact_guess_status, contact_mx_ok,
           contact_type, contact_source, contact_name_source, contact_form_url, contact_checked_at,
           contacts, whatsapp, linkedin, contact_mx_provider, contact_shared_count,
           instagram, facebook, tiktok, instagram_followers, facebook_followers,
           launched_at, launched_source, first_seen, first_product_at, discovered_at,
           source, live_status, migrated_from, migrated_at,
           crux_rank, crux_rank_month, crux_trend, revenue_confidence, revenue_ballpark_usd, revenue_model,
           ${locks ? sql`locked_fields` : sql`NULL::text[]`} AS locked_fields,
           ${sql.unsafe(bandSqlExpr())} AS revenue_band,
           COALESCE((SELECT array_agg(tag ORDER BY tag) FROM store_tags WHERE store_tags.domain = imported_stores.domain), '{}') AS tags,
           ${side.dns ? sql`(SELECT to_jsonb(x) FROM (SELECT email_provider, tools, verified, checked_at, gone
              FROM store_dns sd WHERE sd.domain = imported_stores.domain) x)` : sql`NULL::jsonb`} AS dns_raw,
           ${side.nt ? sql`(SELECT to_jsonb(x) FROM (SELECT reason, observed_at
              FROM store_not_trading nt WHERE nt.domain = imported_stores.domain) x)` : sql`NULL::jsonb`} AS nt_raw
    FROM imported_stores WHERE domain = ${d} AND ${gate} LIMIT 1`;
  if (!r) return null;
  const { dns_raw: dr, nt_raw: nr } = r;
  delete (r as Partial<SideRaw>).dns_raw;
  delete (r as Partial<SideRaw>).nt_raw;
  r.dns = dr && !dr.gone
    ? { emailProvider: dr.email_provider, tools: dr.tools ?? [], verified: dr.verified ?? [], checkedAt: dr.checked_at }
    : null;
  r.notTrading = nr ? { reason: nr.reason, observedAt: nr.observed_at } : null;
  // Sequential, not Promise.all: the shared pool is small (see memory: postgres-pool-deadlock). A
  // missing or failing group lookup never costs the drawer the rest of the store.
  r.group = await getStoreGroup(d).catch(() => null);
  r.brands = await getStoreBrands(d).catch(() => null);
  r.builtBy = await getStoreBuilder(d).catch(() => null);
  return r;
}
