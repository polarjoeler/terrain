/** Admin-imported "base" stores — a separate pool from the live discovery feed.
 *
 * Uploaded via /admin, held with published=false until an admin publishes them.
 * Published rows are merged into the dashboard feed by lib/sheets.fetchLeads.
 * Postgres-backed (the base can be large; no Sheet cell-cap risk).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applySchema } from "./ensure-schema";
import { db as sharedDb } from "./db";
import type { Lead } from "./leads";
import { cleanPayments } from "./payments-taxonomy";
import { applyOverrides } from "./overrides";
import { VISIBLE_MARKETS } from "./markets";
import { normalizeCcy, revExpr } from "./fx.ts";

let _ready: Promise<void> | null = null;

function db() {
  return sharedDb();
}
function ensure() {
  if (!_ready) {
    const ddl = readFileSync(join(process.cwd(), "lib", "schema.sql"), "utf8");
    // Guarded: _ready is per lambda instance, so a cold start would otherwise replay every
    // ALTER/CREATE in schema.sql and stall the hot table while a visitor waits on the page.
    _ready = applySchema(db(), ddl).then(() => undefined);
  }
  return _ready;
}

/* ---- CSV parsing (RFC-4180-ish: quotes, embedded commas/newlines) --------- */

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const t = text.replace(/\r\n?/g, "\n");
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inQuotes) {
      if (c === '"') {
        if (t[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

// Map flexible CSV headers to our fields.
const ALIASES: Record<string, string> = {
  domain: "domain", url: "domain", website: "domain", store: "domain",
  name: "name", "store name": "name", title: "name",
  country: "country", market: "country",
  email: "email", "contact email": "email",
  products: "product_count", "product count": "product_count", product_count: "product_count",
  "price min": "price_min", price_min: "price_min",
  "price max": "price_max", price_max: "price_max",
  currency: "currency",
  theme: "theme",
  plus: "plus", "shopify plus": "plus",
  payments: "payments", "payment providers": "payments",
  "first product": "first_product_at", first_product_at: "first_product_at",
  "first seen": "first_seen", first_seen: "first_seen",
};

const cleanDomain = (v: string) =>
  v.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");

export type ImportResult = { inserted: number; skipped: number; total: number };

export async function importCsv(text: string, source = "csv"): Promise<ImportResult> {
  await ensure();
  const rows = parseCsv(text);
  if (rows.length < 2) return { inserted: 0, skipped: 0, total: 0 };

  const header = rows[0].map((h) => ALIASES[h.trim().toLowerCase()] ?? "");
  const di = header.indexOf("domain");
  if (di === -1) throw new Error("CSV needs a 'domain' (or url/website) column");

  let inserted = 0, skipped = 0;
  for (const r of rows.slice(1)) {
    const domain = cleanDomain(r[di] ?? "");
    if (!domain || !domain.includes(".")) { skipped++; continue; }
    const get = (field: string) => {
      const idx = header.indexOf(field);
      return idx >= 0 ? (r[idx] ?? "").trim() : "";
    };
    const num = (s: string) => (s && !Number.isNaN(Number(s)) ? Number(s) : null);
    const plus = /^(true|yes|1|plus)$/i.test(get("plus"));
    await db()`
      INSERT INTO imported_stores (
        domain, name, country, product_count, price_min, price_max, currency,
        email, theme, plus, payments, first_product_at, first_seen, source, published
      ) VALUES (
        ${domain}, ${get("name") || null}, ${get("country").toUpperCase() || null},
        ${num(get("product_count"))}, ${num(get("price_min"))}, ${num(get("price_max"))},
        ${normalizeCcy(get("currency"))}, ${get("email") || null}, ${get("theme") || null},
        ${plus}, ${get("payments") || null}, ${get("first_product_at") || null},
        ${get("first_seen") || null}, ${source}, false
      )
      ON CONFLICT (domain) DO NOTHING
    `;
    inserted++;
  }
  return { inserted, skipped, total: rows.length - 1 };
}

export async function counts(): Promise<{ pending: number; published: number }> {
  await ensure();
  const r = await db()`
    SELECT
      count(*) FILTER (WHERE NOT published)::int AS pending,
      count(*) FILTER (WHERE published)::int AS published
    FROM imported_stores`;
  return { pending: r[0].pending, published: r[0].published };
}

export async function listPending(limit = 20): Promise<{ domain: string; name: string | null }[]> {
  await ensure();
  const r = await db()`
    SELECT domain, name FROM imported_stores WHERE NOT published
    ORDER BY created_at DESC LIMIT ${limit}`;
  return r.map((x) => ({ domain: x.domain as string, name: (x.name as string) ?? null }));
}

/** Markets a push may reach — the same customer-visible set browseQuery enforces.
 *
 *  This gate was missing, and its absence was not cosmetic. We hold stores GLOBALLY (the CT tailer
 *  is global) and show customers Africa only; every other customer query filters to that set,
 *  while outreachWhere filtered on `published` alone. Measured on the live DB: 75,505 contactable
 *  Shopify stores answered an unfiltered push against 19,782 in the visible set — 55,723 rows the
 *  product does not expose anywhere else, among them 11,554 US, 9,290 CA, 5,796 JP and 18,846 with
 *  no country at all. Japan matters most: ~90% of our JP Shopify coverage is imported StoreCensus
 *  data, which is benchmark, NOT stock to resell, so a push was the one door that could have sent
 *  it to a customer's sender.
 *
 *  It also quietly broke the headline number. The reachable share is computed over this same
 *  predicate, and an unbounded denominator showed customers "3,377 of 75,505 reach a person (4%)"
 *  where the honest figure for the markets they can actually use is 3,342 of 19,782 (17%) — only
 *  35 reachable rows ever lay outside. The gate costs almost nothing real and fixes both.
 *
 *  Applied to admins too. Pushing is the surface that hands data to a third party, and the
 *  benchmark-not-stock rule is about the data's provenance, not about who clicked. */
export const OUTREACH_MARKETS: readonly string[] = VISIBLE_MARKETS;

/** Contactable leads (have an email) for outreach push, optionally filtered by
 *  market + a curated cohort tag. Shaped for the integration adapters. */
export type OutreachOpts = {
  country?: string;
  tag?: string;
  /** The plan's platform ceiling (lib/plans.platformsFor). null/absent = unscoped (admin only). */
  platforms?: string[] | null;
  /** "reachable" (the default) keeps only addresses that reach a person and are not a known
   *  bounce. "all" includes the generic info@/hello@ queue — a deliberate, warned opt-in. */
  quality?: OutreachQuality;
  limit?: number;
};
export type OutreachQuality = "reachable" | "all";

/** Contacts worth sending to, highest estimated revenue first.
 *
 *  Two rules here are load-bearing and easy to undo by accident:
 *
 *  1. **Never `contact_email_guess`.** The address below is the PUBLISHED one — `contact_email`
 *     once the contact lane has actually checked the store, else the imported `email`. The guess
 *     column holds derived `first@domain` addresses from the LinkedIn/web hunt; they are kept
 *     separate precisely because they are unverified, and for group-owned chains (an exec at the
 *     holding company's domain) the guess is wrong by construction. A guess belongs in a CSV a
 *     human reviews, never in an automated send.
 *  2. **`contact_mx_ok IS NOT FALSE`, not `= true`.** FALSE means the domain publishes no MX at
 *     all — a guaranteed bounce. NULL means unchecked, which is most of the base; reading NULL as
 *     undeliverable would silently drop almost everything.
 *  3. **Reachability is reachesAPerson(), not contact_type alone** — see the note on it below.
 *
 *  The default `quality: "reachable"` is a deliberate product decision, not a performance one:
 *  on the measured ZA top-1000 only ~17% of contactable stores reach a person and ~74% are a
 *  generic queue, so an unfiltered push into a sending tool burns the customer's domain on
 *  bounces. Widening to "all" is the caller's explicit choice.
 */
export async function outreachLeads(opts: OutreachOpts = {}): Promise<
  { email: string; company: string | null; website: string }[]
> {
  await ensure();
  const { country, tag, platforms, quality = "reachable", limit } = opts;
  const rows = await db()<{ email: string; company: string | null; website: string }[]>`
    SELECT CASE WHEN contact_checked_at IS NOT NULL THEN COALESCE(contact_email, email) ELSE email END AS email,
           name AS company, domain AS website FROM imported_stores
    WHERE ${outreachWhere({ country, tag, platforms, quality })}
    ORDER BY estimated_monthly_sales DESC NULLS LAST
    ${typeof limit === "number" ? db()`LIMIT ${Math.max(0, Math.floor(limit))}` : db()``}`;
  return rows.map((r) => ({ email: r.email, company: r.company, website: r.website }));
}

/** How many leads a cohort holds at each quality bar — so the UI can say "174 of 1,000 reach a
 *  person" before anyone spends a send. One query, two counts. */
export async function outreachCounts(
  opts: Omit<OutreachOpts, "quality" | "limit"> = {},
): Promise<{ reachable: number; all: number }> {
  await ensure();
  const [r] = await db()<{ reachable: string; all: string }[]>`
    SELECT count(*) FILTER (WHERE ${reachesAPerson()}) AS reachable,
           count(*) AS all
    FROM imported_stores
    WHERE ${outreachWhere({ ...opts, quality: "all" })}`;
  return { reachable: Number(r?.reachable ?? 0), all: Number(r?.all ?? 0) };
}

/** "This address reaches a person" — the bar a cold send should clear.
 *
 *  NOT simply `contact_type IN ('named','role_targeted')`. That column means two different things
 *  depending on who wrote it. The contact-enrich classifier derives it FROM the published address,
 *  which is what we want. The LinkedIn/web decision-maker hunt then overwrites it to 'named' to
 *  record that a HUMAN WAS FOUND, while deliberately leaving the published address alone and
 *  parking the person's derived address in contact_email_guess. So a hunt row can read 'named'
 *  while the address we would actually send to is still info@ — measured on 59 published rows,
 *  e.g. toolcraft.co.za (Steven Cresswell found, contact_email still info@toolcraft.co.za).
 *  Pushing those tells the customer they are writing to a named owner when they are writing to
 *  the shop queue.
 *
 *  contact_source is the clean discriminator: the hunt stamps 'linkedin' / 'web-hunt', the
 *  classifier stamps the page it read. Excluding hunt rows leaves only 4 of 6,134 classifier
 *  'named' rows with a generic-looking local part (0.07% — the classifier's own residual error),
 *  so this is sufficient on its own and needs no copy of the classifier's role-word vocabulary
 *  here. One list, in scripts/contact-enrich.mjs. role_targeted is unaffected (0 hunt rows).
 *
 *  A function, not a const: a module-level db() would run at import time, before the pool is
 *  configured, and would reuse one fragment across connections.
 */
const reachesAPerson = () => db()`contact_type IN ('named','role_targeted')
      AND contact_mx_ok IS NOT FALSE
      AND (contact_source IS NULL OR contact_source NOT IN ('linkedin','web-hunt'))`;

/** Shared predicate, so the count and the push can never disagree about what a lead is. */
function outreachWhere(opts: Omit<OutreachOpts, "limit">) {
  const { country, tag, platforms, quality = "reachable" } = opts;
  return db()`published AND (live_status IS NULL OR live_status NOT IN ('dead','migrated'))
      AND country = ANY(${db().array([...OUTREACH_MARKETS])})
      AND COALESCE(CASE WHEN contact_checked_at IS NOT NULL THEN contact_email END, email) IS NOT NULL
      AND COALESCE(CASE WHEN contact_checked_at IS NOT NULL THEN contact_email END, email) <> ''
      ${country ? db()`AND country = ${country}` : db()``}
      ${platforms?.length ? db()`AND platform = ANY(${db().array(platforms)})` : db()``}
      ${quality === "reachable" ? db()`AND ${reachesAPerson()}` : db()``}
      ${tag ? db()`AND domain IN (SELECT domain FROM store_tags WHERE tag = ${tag})` : db()``}`;
}

/** Which of these domains are already in imported_stores (published or pending)?
 *  Powers the "new vs duplicate" check on screenshot/CSV import. */
export async function existingDomains(domains: string[]): Promise<string[]> {
  const clean = [...new Set(domains.map((d) => cleanDomain(d)).filter((d) => d && d.includes(".")))];
  if (!clean.length) return [];
  await ensure();
  const rows = await db()<{ domain: string }[]>`
    SELECT domain FROM imported_stores WHERE domain = ANY(${db().array(clean)})`;
  return rows.map((r) => r.domain);
}

export type ManagerStore = {
  domain: string;
  name: string | null;
  country: string | null;
  estMonthlySales: number | null;
  plus: boolean;
};

/** Light list of all published live stores for the admin lead manager. */
export async function managerStores(): Promise<ManagerStore[]> {
  await ensure();
  const rows = await db()`
    SELECT domain, name, country, estimated_monthly_sales, plus
    FROM imported_stores
    WHERE published AND (live_status IS NULL OR live_status NOT IN ('dead', 'migrated'))
    ORDER BY estimated_monthly_sales DESC NULLS LAST, created_at DESC`;
  return rows.map((r) => ({
    domain: r.domain as string,
    name: (r.name as string) ?? null,
    country: (r.country as string) ?? null,
    estMonthlySales: r.estimated_monthly_sales != null ? Number(r.estimated_monthly_sales) : null,
    plus: Boolean(r.plus),
  }));
}

export type PendingStore = {
  domain: string;
  name: string | null;
  country: string | null;
  category: string | null;
  productCount: number | null;
  estMonthlySales: number | null;
  source: string | null;
  createdAt: string;
};

/** Full pending list for the review page (newest first). */
export async function pendingStores(limit = 500, offset = 0): Promise<PendingStore[]> {
  await ensure();
  const r = await db()`
    SELECT domain, name, country, category, product_count, estimated_monthly_sales,
           source, created_at
    FROM imported_stores WHERE NOT published
    ORDER BY created_at DESC, estimated_monthly_sales DESC NULLS LAST
    LIMIT ${limit} OFFSET ${offset}`;
  return r.map((x) => ({
    domain: x.domain as string,
    name: (x.name as string) ?? null,
    country: (x.country as string) ?? null,
    category: (x.category as string) ?? null,
    productCount: x.product_count != null ? Number(x.product_count) : null,
    estMonthlySales: x.estimated_monthly_sales != null ? Number(x.estimated_monthly_sales) : null,
    source: (x.source as string) ?? null,
    createdAt: new Date(x.created_at as string).toISOString(),
  }));
}

/** Publish pending stores into the live feed — all, or just the given domains. */
export async function publishPending(domains?: string[]): Promise<number> {
  await ensure();
  const r = domains && domains.length
    ? await db()`UPDATE imported_stores SET published = true
        WHERE NOT published AND domain = ANY(${db().array(domains)}) RETURNING domain`
    : await db()`UPDATE imported_stores SET published = true WHERE NOT published RETURNING domain`;
  return r.length;
}

/** Discard pending stores — all, or just the given domains. */
export async function clearPending(domains?: string[]): Promise<number> {
  await ensure();
  const r = domains && domains.length
    ? await db()`DELETE FROM imported_stores
        WHERE NOT published AND domain = ANY(${db().array(domains)}) RETURNING domain`
    : await db()`DELETE FROM imported_stores WHERE NOT published RETURNING domain`;
  return r.length;
}

/** Published imported stores as Lead[], to merge into the dashboard feed. */
export type Liveness = {
  total: number;
  checked: number;
  active: number;
  migrated: number;
  dead: number;
  survival: number | null; // % of checked stores still live
};

/** Verified-liveness / churn summary of the imported SA store base. */
export async function importedLiveness(): Promise<Liveness> {
  await ensure();
  const [r] = await db()`
    SELECT
      COUNT(*)::int total,
      COUNT(*) FILTER (WHERE live_checked_at IS NOT NULL)::int checked,
      COUNT(*) FILTER (WHERE live_status = 'active')::int active,
      COUNT(*) FILTER (WHERE live_status = 'migrated')::int migrated,
      COUNT(*) FILTER (WHERE live_status = 'dead')::int dead
    FROM imported_stores WHERE published`;
  const checked = Number(r?.checked ?? 0);
  const active = Number(r?.active ?? 0);
  return {
    total: Number(r?.total ?? 0),
    checked,
    active,
    migrated: Number(r?.migrated ?? 0),
    dead: Number(r?.dead ?? 0),
    survival: checked ? Math.round((100 * active) / checked) : null,
  };
}

/** AI-enrichment health for the /admin dashboard (read-only; the sweep itself
 *  runs from the Mac cron, not the web app). */
export type AiEnrichmentStatus = {
  live: number;
  categorised: number;
  uncategorised: number;
  aiEnriched: number;
  lowInfo: number; // swept but nothing to classify (parked/empty stores)
  lastRun: string | null;
};

export async function aiEnrichmentStatus(): Promise<AiEnrichmentStatus> {
  await ensure();
  const [r] = await db()`
    SELECT
      COUNT(*) FILTER (WHERE live)::int                                 AS live,
      COUNT(*) FILTER (WHERE live AND category IS NOT NULL)::int        AS categorised,
      COUNT(*) FILTER (WHERE live AND category IS NULL)::int            AS uncategorised,
      COUNT(*) FILTER (WHERE ai_enriched_at IS NOT NULL)::int           AS ai_enriched,
      COUNT(*) FILTER (WHERE ai_enriched_at IS NOT NULL
                       AND category IS NULL)::int                       AS low_info,
      MAX(ai_enriched_at)                                              AS last_run
    FROM (
      SELECT category, ai_enriched_at,
             (published AND (live_status IS NULL
                             OR live_status NOT IN ('dead', 'migrated'))) AS live
      FROM imported_stores
    ) s`;
  return {
    live: Number(r?.live ?? 0),
    categorised: Number(r?.categorised ?? 0),
    uncategorised: Number(r?.uncategorised ?? 0),
    aiEnriched: Number(r?.ai_enriched ?? 0),
    lowInfo: Number(r?.low_info ?? 0),
    lastRun: r?.last_run ? new Date(r.last_run as string).toISOString() : null,
  };
}

export async function publishedLeads(country?: string, platform?: string): Promise<Lead[]> {
  await ensure();
  // Explicit columns only — never SELECT * here: the `raw` jsonb is large and
  // this runs on every dashboard/homepage load.
  const rows = await db()`
    SELECT domain, name, product_count, price_min, price_max,
           -- Best address, not the raw import: once contact-enrich has visited a store,
           -- contact_email is the top of the ranked set it found, the imported address
           -- included. Mirrors bestEmailSql in lib/browse.ts and bestEmail() in the drawer.
           CASE WHEN contact_checked_at IS NOT NULL THEN COALESCE(contact_email, email) ELSE email END AS email,
           contact_type, contact_name, contact_role, whatsapp, contact_form_url,
           first_product_at, plus, first_seen, discovered_at, created_at, country, currency, payments, theme,
           category, estimated_monthly_sales, ${db().unsafe(revExpr())} AS est_usd, products_sold, city, plan,
           description, technologies, instagram, facebook, tiktok,
           instagram_followers, facebook_followers
    FROM imported_stores
    WHERE published
      -- Exclude verified-dead / migrated-off-Shopify stores: they aren't leads.
      AND (live_status IS NULL OR live_status NOT IN ('dead', 'migrated'))
      ${country ? db()`AND country = ${country}` : db()``}
      ${platform && platform !== "all" ? db()`AND lower(platform) = ${platform.toLowerCase()}` : db()``}
    ORDER BY estimated_monthly_sales DESC NULLS LAST, created_at DESC`;
  const str = (v: unknown) => (v ? String(v) : null);
  const numOrNull = (v: unknown) => (v != null && v !== "" ? Number(v) : null);
  const mapped: Lead[] = rows.map((r) => ({
    domain: r.domain as string,
    name: (r.name as string) ?? (r.domain as string),
    productCount: (r.product_count as number) ?? null,
    priceMin: r.price_min != null ? Number(r.price_min) : null,
    priceMax: r.price_max != null ? Number(r.price_max) : null,
    email: (r.email as string) ?? null,
    contactType: str(r.contact_type),
    contactName: str(r.contact_name),
    contactRole: str(r.contact_role),
    whatsapp: str(r.whatsapp),
    contactFormUrl: str(r.contact_form_url),
    firstProductAt: (r.first_product_at as string) ?? null,
    plus: Boolean(r.plus),
    firstSeen: (r.first_seen as string) ?? "",
    addedAt: r.created_at ? new Date(r.created_at as string).toISOString().slice(0, 10) : null,
    discoveredAt: r.discovered_at ? new Date(r.discovered_at as string).toISOString().slice(0, 10) : null,
    country: (r.country as string) ?? null,
    currency: (r.currency as string) ?? null,
    payments: r.payments ? cleanPayments((r.payments as string).split(";")) : [],
    theme: (r.theme as string) ?? null,
    finalUrl: null,
    category: str(r.category),
    estMonthlySales: numOrNull(r.estimated_monthly_sales),
    estMonthlyUsd: numOrNull(r.est_usd),
    productsSold: numOrNull(r.products_sold),
    city: str(r.city),
    plan: str(r.plan),
    description: str(r.description),
    technologies: str(r.technologies),
    instagram: str(r.instagram),
    facebook: str(r.facebook),
    tiktok: str(r.tiktok),
    instagramFollowers: numOrNull(r.instagram_followers),
    facebookFollowers: numOrNull(r.facebook_followers),
  }));
  // Manual admin corrections win over the source and survive re-enrichment.
  return applyOverrides(mapped);
}

/** A South African store? (the tracked universe). Cert-transparency finds carry
 *  a country/TLD we can trust; anything .za or flagged ZA counts. */
function isZa(l: Lead): boolean {
  const d = (l.domain || "").toLowerCase();
  const c = (l.country || "").toLowerCase();
  return d.endsWith(".za") || c === "za" || c.includes("south africa");
}

/** Sync the cert-transparency discovery feed (Sheet) into Postgres so it's the
 *  complete store universe:
 *   - backfill discovered_at (= Sheet first_seen, the genuine "found" date) and
 *     first_product_at onto existing rows WITHOUT clobbering their enrichment;
 *   - insert freshly-found ZA stores that aren't in Postgres yet (published, so
 *     they surface immediately; the AI/enrichment passes fill them in later).
 *  Idempotent: safe to run on every pipeline pass. */
export async function syncFromSheet(): Promise<{
  live: boolean;
  updated: number;
  inserted: number;
  skippedNonZa: number;
}> {
  await ensure();
  const { fetchSheetLeadsRaw } = await import("./sheets");
  const { leads, live } = await fetchSheetLeadsRaw();
  if (!live || !leads.length) return { live, updated: 0, inserted: 0, skippedNonZa: 0 };

  const zaLeads = leads.filter(isZa);
  const skippedNonZa = leads.length - zaLeads.length;

  const existing = new Set(
    (await db()<{ domain: string }[]>`SELECT domain FROM imported_stores`).map((r) => r.domain),
  );
  const date = (s: string | null | undefined) => (s && s.length >= 8 ? s.slice(0, 10) : null);

  // Rows to upsert. On conflict we only touch the discovery dates so the richer
  // StoreLeads enrichment (size, social, category) is never overwritten.
  const rows = zaLeads.map((l) => ({
    domain: l.domain,
    name: l.name,
    country: "ZA",
    email: l.email ?? null,
    theme: l.theme ?? null,
    plus: l.plus,
    payments: (l.payments ?? []).join(";") || null,
    product_count: l.productCount,
    price_min: l.priceMin,
    price_max: l.priceMax,
    currency: normalizeCcy(l.currency),
    first_seen: date(l.firstSeen),
    first_product_at: date(l.firstProductAt),
    discovered_at: date(l.firstSeen),
    published: true,
    source: "discovery",
  }));

  let updated = 0;
  let inserted = 0;
  const cols = [
    "domain", "name", "country", "email", "theme", "plus", "payments",
    "product_count", "price_min", "price_max", "currency", "first_seen",
    "first_product_at", "discovered_at", "published", "source",
  ] as const;
  // Batch to stay under the per-statement timeout.
  for (let i = 0; i < rows.length; i += 400) {
    const batch = rows.slice(i, i + 400);
    await db()`
      INSERT INTO imported_stores ${db()(batch, ...cols)}
      ON CONFLICT (domain) DO UPDATE SET
        discovered_at    = COALESCE(EXCLUDED.discovered_at, imported_stores.discovered_at),
        first_product_at = COALESCE(EXCLUDED.first_product_at, imported_stores.first_product_at)`;
    for (const r of batch) (existing.has(r.domain) ? (updated++) : (inserted++));
  }
  return { live, updated, inserted, skippedNonZa };
}
