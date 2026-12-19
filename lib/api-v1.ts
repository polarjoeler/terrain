/** The data behind the public API (REST /api/v1 now, MCP next). One module, so both surfaces read
 *  exactly the same rows through exactly the same gates.
 *
 *  Visibility is never decided here. Every search goes through buildWhere (published, a visible market,
 *  the plan's platform ceiling via scopeFilters), and a single store goes through getLeadDetail's
 *  viewer gate — the same two places the website uses.
 *
 *  The DB is the throttle (pooler ~25 connections, ~2 heavy writers), so:
 *    - the facet aggregate (aggregateQuery) is never run from here. Counts and filter values come
 *      from what is already cached; a count that isn't cached is a plain count(*);
 *    - every live query runs inside a transaction with an 8s statement timeout, and a key may run one
 *      search at a time (a transaction-scoped advisory lock, so nothing to clean up after a crash).
 *
 *  Metering: a row is charged only when it is returned WITH contact details (include=contacts) and
 *  actually carries one. Firmographic rows — domain, platform, apps, revenue band — are free, as on
 *  Store Leads. */

import { db as sharedDb } from "./db";
import {
  ORDER, bestEmailSql, cachedAggregate, countQuery, rowPickQuery, sideTables, slimReady,
  type BrowseFilters, type BrowseResult, type SortKey, type Src,
} from "./browse";
import { VISIBLE_MARKETS } from "./markets";
import { usdSqlExpr, bandSqlExpr, toUsd } from "./fx";
import { scopeFilters } from "./export-gate";
import { getLeadDetail } from "./lead-detail";
import { appList } from "./apps-canon";
import { socialUrl } from "./social";
import { getSubscriber, usageFor } from "./subscriptions";
import { planOf } from "./plans";
import { currentMinuteUsage, RATE_PER_MINUTE } from "./api-usage";

function db() {
  return sharedDb();
}

export const MAX_LIMIT = 100;
/** Rows per MCP search_stores call: an assistant pays for every row in context, so fewer than REST. */
export const MCP_MAX_LIMIT = 25;
/** How deep a cursor may page (offset + limit). Offset paging gets slower the deeper it goes; past
 *  this the answer is a narrower filter, not page 101. */
export const MAX_DEPTH = 10_000;
const STATEMENT_TIMEOUT = "8s";

/** A failure the route turns into an API error. */
export class ApiFail extends Error {
  constructor(public status: number, public code: string, message: string, public retryAfter?: number) {
    super(message);
  }
}

/* ---- filters ----------------------------------------------------------------------------------- */

const LIST_PARAMS = {
  country: "country", platform: "platform", category: "category", city: "city", theme: "theme",
  band: "band", payment: "payment", shipping: "shipping", app: "app", plugin: "plugin", tech: "tech",
  activity: "activity", hosting: "hosting", email_provider: "emailProvider", dns_tool: "dnsTool",
  contact_type: "contactType", not_trading: "notTrading",
} as const satisfies Record<string, keyof BrowseFilters>;
const BOOL_PARAMS = {
  plus: "plus", has_email: "hasEmail", reachable_contact: "reachableContact", deliverable: "deliverable",
  has_whatsapp: "hasWhatsapp", no_payment: "noPayment", grouped: "grouped", hide_not_trading: "hideNotTrading",
} as const satisfies Record<string, keyof BrowseFilters>;
const DAY_PARAMS = {
  launched_days: "launchedDays", discovered_days: "discoveredDays", migrated_days: "migratedDays",
} as const satisfies Record<string, keyof BrowseFilters>;
const OTHER_PARAMS = ["q", "sort", "status", "tier", "limit", "cursor", "include"] as const;

export const FILTER_PARAM_NAMES = [
  ...Object.keys(LIST_PARAMS), ...Object.keys(BOOL_PARAMS), ...Object.keys(DAY_PARAMS), "q", "status", "tier",
];
export const SORT_KEYS = Object.keys(ORDER) as SortKey[];

/** A plain-object view of filters, so the MCP tools (typed params) and the REST query string feed the
 *  one parser. Lists may be arrays or comma-separated strings. */
export type FilterInput = Record<string, string | string[] | number | boolean | undefined>;

export function searchParamsToInput(sp: URLSearchParams): FilterInput {
  const out: FilterInput = {};
  for (const k of new Set(sp.keys())) {
    const all = sp.getAll(k);
    out[k] = all.length > 1 ? all : all[0];
  }
  return out;
}

const asList = (v: FilterInput[string]): string[] =>
  (Array.isArray(v) ? v : String(v ?? "").split(","))
    .map((x) => String(x).trim()).filter(Boolean);

const asBool = (k: string, v: FilterInput[string]): boolean => {
  if (typeof v === "boolean") return v;
  const s = String(v).toLowerCase();
  if (["true", "1", "yes"].includes(s)) return true;
  if (["false", "0", "no"].includes(s)) return false;
  throw new ApiFail(400, "bad_request", `${k} must be true or false.`);
};

/** Validate and translate API filter input into BrowseFilters. Unknown names are an error, not
 *  silently ignored: an ignored typo returns the whole market, which is the worst possible answer
 *  to "Shopify Plus stores in Kenya that use Paystack". */
export function parseFilters(input: FilterInput, opts: { allow?: readonly string[] } = {}): BrowseFilters {
  const allowed = new Set<string>([...FILTER_PARAM_NAMES, ...(opts.allow ?? [])]);
  const f: BrowseFilters = {};
  for (const [k, raw] of Object.entries(input)) {
    if (raw === undefined || raw === "") continue;
    if (!allowed.has(k)) {
      throw new ApiFail(400, "bad_request", `Unknown parameter '${k}'. Valid filters: ${FILTER_PARAM_NAMES.join(", ")}.`);
    }
    if (k in LIST_PARAMS) {
      const list = asList(raw);
      if (list.length > 50) throw new ApiFail(400, "bad_request", `${k}: at most 50 values.`);
      if (list.some((x) => x.length > 100)) throw new ApiFail(400, "bad_request", `${k}: values are at most 100 characters.`);
      const key = LIST_PARAMS[k as keyof typeof LIST_PARAMS];
      (f as Record<string, unknown>)[key] = k === "country" ? list.map((c) => c.toUpperCase()) : list;
    } else if (k in BOOL_PARAMS) {
      if (asBool(k, raw)) (f as Record<string, unknown>)[BOOL_PARAMS[k as keyof typeof BOOL_PARAMS]] = true;
    } else if (k in DAY_PARAMS) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 3650) throw new ApiFail(400, "bad_request", `${k} must be a whole number of days, 1–3650.`);
      (f as Record<string, unknown>)[DAY_PARAMS[k as keyof typeof DAY_PARAMS]] = n;
    } else if (k === "q") {
      const q = String(raw).trim();
      if (q.length > 100) throw new ApiFail(400, "bad_request", "q is at most 100 characters.");
      if (q) f.q = q;
    } else if (k === "status") {
      const s = String(raw);
      if (s !== "migrated" && s !== "dead") throw new ApiFail(400, "bad_request", "status must be 'migrated' or 'dead' (omit it for live stores).");
      f.status = s;
    } else if (k === "tier") {
      const t = String(raw);
      if (t !== "top100" && t !== "top500") throw new ApiFail(400, "bad_request", "tier must be 'top100' or 'top500'.");
      f.tier = t;
    }
    // sort / limit / cursor / include are read by the caller.
  }
  return f;
}

export const SEARCH_PARAMS = OTHER_PARAMS;

/* ---- cursor ------------------------------------------------------------------------------------ */

export const encodeCursor = (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString("base64url");
export function decodeCursor(c: string | undefined | null): number {
  if (!c) return 0;
  try {
    const o = (JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as { o?: unknown }).o;
    if (typeof o === "number" && Number.isInteger(o) && o >= 0 && o < MAX_DEPTH) return o;
  } catch { /* fall through */ }
  throw new ApiFail(400, "bad_request", "cursor is invalid. Pass back next_cursor exactly as you received it.");
}

/* ---- shared helpers ---------------------------------------------------------------------------- */

type Sql = ReturnType<typeof db>;

/** Run `work` in a transaction with the statement timeout and, when `lockKey` is set, the one-search-
 *  per-key lock. A timeout becomes a 503 with a retry hint rather than a held connection. */
async function guarded<T>(lockKey: string | null, work: (tx: Sql) => Promise<T>): Promise<T> {
  const sql = db();
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
      if (lockKey) {
        const [l] = await tx<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${"api-search:" + lockKey})) AS ok`;
        if (!l.ok) throw new ApiFail(429, "concurrent_search", "This key already has a search running. Wait for it to finish, then retry.", 2);
      }
      return work(tx as unknown as Sql);
    })) as T;
  } catch (e) {
    if (e instanceof ApiFail) throw e;
    if ((e as { code?: string }).code === "57014") {
      throw new ApiFail(503, "timeout", "That query took too long. Narrow the filters (a country or platform helps most) and retry.", 5);
    }
    throw e;
  }
}

const day = (v: unknown) => (v == null ? null : new Date(v as string).toISOString().slice(0, 10));
const num = (v: unknown) => (v == null ? null : Number(v));
const split = (v: unknown) => (v == null ? [] : String(v).split(";").map((x) => x.trim()).filter(Boolean));
/** Drop nulls, empty strings and empty arrays: small outputs matter most to an AI caller. */
function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== "" && !(Array.isArray(v) && v.length === 0))) as Partial<T>;
}

const LAUNCH_SQL = `COALESCE((CASE WHEN first_product_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN left(first_product_at,10)::date END), (CASE WHEN launched_source IS DISTINCT FROM 'cert' THEN launched_at END))`;

/* ---- search ------------------------------------------------------------------------------------ */

export type SearchOpts = { limit?: number; cursor?: string | null; sort?: string; contacts?: boolean };
export type ApiStore = Record<string, unknown>;
export type SearchResult = {
  data: ApiStore[]; next_cursor: string | null;
  /** Matching stores, when the count is already cached; null when it would need a scan (call /stores/count). */
  total: number | null;
  /** Rows returned that carried contact details — what was charged against the monthly allowance. */
  charged: number;
};

export async function searchStores(
  caller: { keyId: string; scope: string[] | null },
  filters: BrowseFilters,
  opts: SearchOpts,
): Promise<Omit<SearchResult, "charged"> & { contactRows: number }> {
  const limit = opts.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new ApiFail(400, "bad_request", `limit must be 1–${MAX_LIMIT}.`);
  const sort = (opts.sort ?? "sales") as SortKey;
  if (!SORT_KEYS.includes(sort)) throw new ApiFail(400, "bad_request", `sort must be one of: ${SORT_KEYS.join(", ")}.`);
  const offset = decodeCursor(opts.cursor);
  const take = Math.min(limit, MAX_DEPTH - offset);
  const f = scopeFilters(filters, caller.scope);

  const side = await sideTables();
  const src: Src = (await slimReady()) ? "store_browse" : "imported_stores";
  const usd = usdSqlExpr();

  const rows = await guarded(caller.keyId, async (tx) => {
    const picked = (await rowPickQuery(tx, f, side, src, VISIBLE_MARKETS, tx.unsafe(ORDER[sort]), take + 1, offset))
      .map((r) => r.domain as string);
    const page = picked.slice(0, take);
    if (!page.length) return { page: [], more: false, got: [] as Record<string, unknown>[] };
    const got = await tx<Record<string, unknown>[]>`
      SELECT domain, name, category, country, city, platform, plus, activity_tier,
             ${tx.unsafe(usd)}::int AS usd, ${tx.unsafe(bandSqlExpr())} AS band,
             product_count, avg_product_price, currency, payments, apps, technologies, plugins,
             crux_rank, crux_rank_month, ${tx.unsafe(LAUNCH_SQL)} AS launched_on, discovered_at,
             instagram, facebook, tiktok, live_status, migrated_from, migrated_at,
             ${tx.unsafe(bestEmailSql)} AS email, contact_type, contact_name, contact_role,
             whatsapp, contact_phone, contact_mx_ok, linkedin
      FROM imported_stores WHERE domain = ANY(${page})`;
    return { page, more: picked.length > take, got };
  });

  const at = new Map(rows.page.map((d, i) => [d, i]));
  let contactRows = 0;
  const data = rows.got
    .sort((a, b) => (at.get(a.domain as string) ?? 0) - (at.get(b.domain as string) ?? 0))
    .map((r) => {
      const contacts = opts.contacts ? contactBlock(r) : null;
      if (contacts) contactRows++;
      return compact({
        domain: r.domain, name: r.name, country: r.country, city: r.city, platform: r.platform,
        category: r.category, plus: r.plus ? true : null, activity: r.activity_tier,
        status: r.live_status === "dead" || r.live_status === "migrated" ? r.live_status : null,
        revenue_band: r.band, est_monthly_sales_usd: num(r.usd),
        product_count: num(r.product_count),
        aov_usd: (() => { const a = toUsd(num(r.avg_product_price), (r.currency as string) ?? null, (r.country as string) ?? null); return a == null ? null : Math.round(a); })(),
        traffic_rank: num(r.crux_rank), traffic_rank_month: r.crux_rank_month,
        payments: split(r.payments), apps: appList((r.apps as string) ?? null), technologies: split(r.technologies),
        plugins: split(r.plugins),
        launched_at: day(r.launched_on), discovered_at: day(r.discovered_at),
        migrated_from: r.migrated_from, migrated_at: day(r.migrated_at),
        instagram: socialUrl(r.instagram as string, "instagram"), facebook: socialUrl(r.facebook as string, "facebook"),
        tiktok: socialUrl(r.tiktok as string, "tiktok"),
        contacts,
      });
    });

  const nextOffset = offset + take;
  const next_cursor = rows.more && nextOffset < MAX_DEPTH ? encodeCursor(nextOffset) : null;
  const cached = await cachedAggregate(f).catch(() => null);
  return { data, next_cursor, total: cached?.total ?? null, contactRows };
}

/** The contact fields for one row, or null when it has none (so it isn't charged). The inferred
 *  first@domain guess is deliberately never included: it is unverified, and an API consumer would
 *  send to it as if it were real. */
function contactBlock(r: Record<string, unknown>): Record<string, unknown> | null {
  const c = compact({
    email: r.email, type: r.contact_type, name: r.contact_name, role: r.contact_role,
    deliverable: r.contact_mx_ok == null ? null : Boolean(r.contact_mx_ok),
    whatsapp: r.whatsapp, phone: r.contact_phone,
    linkedin: socialUrl(r.linkedin as string, "linkedin"),
  });
  return c.email || c.whatsapp || c.phone ? c : null;
}

/* ---- count ------------------------------------------------------------------------------------- */

export async function countStores(caller: { keyId: string; scope: string[] | null }, filters: BrowseFilters): Promise<{ count: number; cached: boolean }> {
  const f = scopeFilters(filters, caller.scope);
  const hit = await cachedAggregate(f).catch(() => null);
  if (hit) return { count: hit.total, cached: true };
  const side = await sideTables();
  const src: Src = (await slimReady()) ? "store_browse" : "imported_stores";
  const n = await guarded(caller.keyId, async (tx) => (await countQuery(tx, f, side, src))[0].n);
  return { count: n, cached: false };
}

/* ---- one store --------------------------------------------------------------------------------- */

export async function getStore(caller: { scope: string[] | null }, rawDomain: string, opts: { contacts?: boolean }): Promise<{ store: ApiStore; contactRows: number } | null> {
  const domain = rawDomain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!/^[a-z0-9.-]{3,253}$/.test(domain)) throw new ApiFail(400, "bad_request", "Pass a bare domain, like example.co.za.");
  // Customers and admins alike get the customer view: the API sells what browse shows, never the
  // unpublished rows an admin can open in the drawer.
  const d = await getLeadDetail(domain, { platforms: caller.scope });
  if (!d) return null;
  const [rev] = await db()<{ usd: number | null }[]>`
    SELECT ${db().unsafe(usdSqlExpr())}::int AS usd FROM imported_stores WHERE domain = ${d.domain}`;

  const contacts = opts.contacts ? contactBlock({
    email: d.contact_checked_at ? (d.contact_email || d.email) : d.email,
    contact_type: d.contact_type, contact_name: d.contact_name, contact_role: d.contact_role,
    contact_mx_ok: d.contact_mx_ok, whatsapp: d.whatsapp, contact_phone: d.contact_phone, linkedin: d.linkedin,
  }) : null;
  const withForm = contacts && d.contact_form_url ? { ...contacts, contact_form: d.contact_form_url } : contacts;

  const aov = toUsd(num(d.avg_product_price), d.currency, d.country);
  const store = compact({
    domain: d.domain, name: d.name, country: d.country, city: d.city, category: d.category,
    platform: d.platform, platform_version: d.platform_version, theme: d.theme,
    plus: d.plus ? true : null, activity: d.activity_tier,
    status: d.live_status === "dead" || d.live_status === "migrated" ? d.live_status : "live",
    not_trading: d.notTrading?.reason ?? null,
    hosting: d.hosting_provider,
    revenue_band: d.revenue_band, est_monthly_sales_usd: rev?.usd ?? null,
    product_count: num(d.product_count), aov_usd: aov == null ? null : Math.round(aov), currency: d.currency,
    traffic_rank: num(d.crux_rank), traffic_rank_month: d.crux_rank_month, traffic_trend: d.crux_trend,
    payments: split(d.payments), shipping: split([d.shipping_providers, d.logistics_apps].filter(Boolean).join(";")),
    free_shipping: d.free_shipping ?? null,
    apps: appList(d.apps), plugins: split(d.plugins), technologies: split(d.technologies),
    email_provider: d.dns?.emailProvider ?? null, dns_tools: d.dns?.tools ?? [],
    brands: d.brands?.brands.slice(0, 20).map((b) => b.vendor) ?? [],
    brand_count: d.brands?.total ?? null,
    // Size of the operator's group only. The sibling list isn't exposed here until it is gated to
    // the same visibility rule as the store itself.
    group: d.group ? { id: d.group.groupId, sites: d.group.sites } : null,
    built_by: d.builtBy?.confirmed ? { name: d.builtBy.name, website: d.builtBy.website } : null,
    instagram: socialUrl(d.instagram, "instagram"), instagram_followers: num(d.instagram_followers),
    facebook: socialUrl(d.facebook, "facebook"), facebook_followers: num(d.facebook_followers),
    tiktok: socialUrl(d.tiktok, "tiktok"),
    launched_at: day(d.first_product_at && /^\d{4}-\d{2}-\d{2}/.test(d.first_product_at) ? d.first_product_at : d.launched_source !== "cert" ? d.launched_at : null),
    discovered_at: day(d.discovered_at),
    migrated_from: d.migrated_from, migrated_at: day(d.migrated_at),
    contacts: withForm,
  });
  return { store, contactRows: withForm ? 1 : 0 };
}

/* ---- filter values ----------------------------------------------------------------------------- */

const FACET_OF: Record<string, keyof BrowseResult["facets"]> = {
  country: "country", platform: "platform", category: "category", city: "city", theme: "theme",
  band: "band", payment: "payment", shipping: "shipping", app: "apps", plugin: "plugins", tech: "tech",
  activity: "activity", hosting: "hosting", email_provider: "emailProvider", dns_tool: "dnsTool",
  contact_type: "contactType", not_trading: "notTrading",
};
export const FILTER_KINDS = Object.keys(FACET_OF);

/** The most common values of one filter (top 40 by store count), from the cached facets only.
 *  `country`/`platform` narrow it (e.g. the apps used in Kenya). `app` values exist for Shopify only. */
export async function filterValues(caller: { scope: string[] | null }, kind: string, narrow: BrowseFilters): Promise<{ value: string; count: number }[]> {
  const facet = FACET_OF[kind];
  if (!facet) throw new ApiFail(404, "not_found", `Unknown filter '${kind}'. One of: ${FILTER_KINDS.join(", ")}.`);
  const f: BrowseFilters = {};
  if (narrow.country?.length) f.country = narrow.country;
  if (narrow.platform?.length) f.platform = narrow.platform;
  if (kind === "app") f.platform = ["Shopify"];
  const agg = await cachedAggregate(scopeFilters(f, caller.scope)).catch(() => null);
  if (!agg) {
    throw new ApiFail(503, "not_cached", "Filter values for that combination aren't cached yet. Retry without the country/platform narrowing, or in a few minutes.", 60);
  }
  return agg.facets[facet] ?? [];
}

/* ---- account ----------------------------------------------------------------------------------- */

/** What /me and the MCP my_usage tool report: plan, platforms, this month's rows, the rate limit. */
export async function accountInfo(caller: { email: string; admin: boolean; scope: string[] | null; keyId: string; keyPrefix: string }) {
  const sub = caller.admin ? null : await getSubscriber(caller.email).catch(() => null);
  const u = usageFor(sub);
  const used = await currentMinuteUsage(caller.keyId).catch(() => 0);
  return {
    email: caller.email,
    key: { prefix: caller.keyPrefix },
    plan: caller.admin ? { key: "admin", label: "Admin" } : { key: u.plan.key, label: planOf(sub?.plan).label },
    platforms: caller.scope ?? "all",
    usage: caller.admin ? null : { month: new Date().toISOString().slice(0, 7), rowsUsed: u.used, rowLimit: u.limit, rowsRemaining: u.remaining },
    rateLimit: { perMinute: RATE_PER_MINUTE, usedThisMinute: used },
  };
}
