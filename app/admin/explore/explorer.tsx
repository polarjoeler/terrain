"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { saveListAction } from "@/app/(app)/lists/actions";
import { marketLabel } from "@/lib/markets";
import { isOpenSource, platformLabel } from "@/lib/platforms";
import { NOT_TRADING, emailProviderLabel, notTradingLabel } from "@/lib/store-signals";
import { scoreColor } from "@/lib/revenue";
import { socialUrl } from "@/lib/social";
import { bandTone, REVENUE_BANDS, bandDisplay, floorBand, type RevenueBand } from "@/lib/fx";
// Value import from a LEAF module, never from lib/browse.ts: this is a client component and
// that module pulls in postgres, which fails the bundle (tsc cannot see it; the build can).
import { ROW_CAP } from "@/lib/browse-limits";
import { openingSort } from "@/lib/opening-sort";
import type { BrowseResult, BrowseFilters, Facet as FacetData } from "@/lib/browse";
import { browse } from "./browse-action";
import { LeadDrawer } from "./lead-drawer";

const PAGE = 60;
// Opens on "score" (best leads first) unless the view is about what's new — see lib/opening-sort.ts.
type SortKey = "new" | "score" | "sales" | "sales_asc" | "name" | "name_desc" | "traffic" | "catalog";

// Recency = how recently WE first tracked the store (discoveredAt), so "new this
// week/month/year" means newly-discovered leads. Windows are nested, so it's a
// single-select control, not multi-toggle.
type RecencyKey = "" | "7d" | "30d" | "365d";
const RECENCY_OPTS: { key: RecencyKey; label: string; days: number }[] = [
  { key: "7d", label: "New this week", days: 7 },
  { key: "30d", label: "New this month", days: 30 },
  { key: "365d", label: "New this year", days: 365 },
];
// Launch recency = when the store actually STARTED SELLING (launchedAt). This is
// the one people mean by "new stores"; discovery above is when we first saw it.
// Both exist because they answer different questions, and they are independent
// single-selects — nested windows, so not multi-toggle.
type LaunchKey = "" | "7d" | "30d" | "90d" | "365d";
const LAUNCH_OPTS: { key: LaunchKey; label: string; days: number }[] = [
  { key: "7d", label: "Launched this week", days: 7 },
  { key: "30d", label: "Launched this month", days: 30 },
  { key: "90d", label: "Launched this quarter", days: 90 },
  { key: "365d", label: "Launched this year", days: 365 },
];
// A real Shopify theme name is short and word-like (Dawn, Debut, Focal, Shrine PRO).
// The imported `theme` field is polluted with release notes / version strings for
// some stores ("[2.2.0]… oct release", "checkout (do not change)") — drop those.
const isCleanTheme = (t: string) => /^[A-Za-z][A-Za-z &'-]{1,24}$/.test(t.trim());

// Merge theme rows that are the same name apart from case/whitespace ("Dawn" + "dawn" + "Dawn ")
// into one row: summed count, best-cased label. The browse filter already matches theme
// case/whitespace-insensitively (btrim + ILIKE), so the merged label still selects every variant —
// this is display-only.
function mergeThemes(values: [string, number][]): [string, number][] {
  const label = new Map<string, string>();
  const best = new Map<string, number>();
  const total = new Map<string, number>();
  for (const [v, n] of values) {
    if (!isCleanTheme(v)) continue;
    const name = v.trim().replace(/\s+/g, " ");
    const key = name.toLowerCase();
    total.set(key, (total.get(key) ?? 0) + n);
    if (!best.has(key) || n > best.get(key)!) { best.set(key, n); label.set(key, name); }
  }
  return [...total.entries()].map(([k, n]) => [label.get(k)!, n] as [string, number]).sort((a, b) => b[1] - a[1]);
}

// WooCommerce activity tier — the "is this a REAL store or a stale build" reveal.
// Ordered strongest-first in the facet; labeled for humans in the rail.
const ACTIVITY_ORDER: Record<string, number> = { selling: 0, active: 1, dormant: 2, not_a_store: 3 };
const ACTIVITY_LABEL: Record<string, string> = {
  selling: "Selling (has sales/reviews)", active: "Active (live, stocked)",
  dormant: "Dormant (built, not selling)", not_a_store: "Not a store",
};

// Store logo. Favicons are built for LIGHT backgrounds, so on our dark table the
// dark/transparent ones muddy into the UI — we sit them on a white tile with a
// little padding so every logo reads cleanly. Google's service returns a generic
// globe (as a 200) for domains it doesn't know, which we can't detect, but its
// hard failures fall back to a colored monogram so we never show a broken image.
const MONO_TINTS = ["bg-mint/25 text-mint", "bg-lilac/25 text-lilac", "bg-orange/25 text-orange", "bg-cyan/25 text-cyan"];
function Logo({ domain, name }: { domain: string; name: string | null }) {
  const [failed, setFailed] = useState(false);
  const label = (name || domain).replace(/^www\./, "");
  const initial = (label.match(/[A-Za-z0-9]/)?.[0] ?? "•").toUpperCase();
  const tint = MONO_TINTS[[...domain].reduce((a, c) => a + c.charCodeAt(0), 0) % MONO_TINTS.length];
  if (failed) {
    return <div className={`grid h-6 w-6 shrink-0 place-items-center rounded text-[11px] font-bold ${tint}`}>{initial}</div>;
  }
  return (
    <img
      src={`https://www.google.com/s2/favicons?sz=64&domain=${domain}`}
      alt=""
      width={24}
      height={24}
      className="h-6 w-6 shrink-0 rounded bg-white object-contain p-0.5 ring-1 ring-black/5"
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

function ScoreRing({ score }: { score: number }) {
  const c = scoreColor(score);
  const r = 13, circ = 2 * Math.PI * r;
  return (
    <div className="relative h-8 w-8">
      <svg viewBox="0 0 32 32" className="h-8 w-8 -rotate-90">
        <circle cx="16" cy="16" r={r} fill="none" stroke="var(--color-cream)" strokeOpacity="0.12" strokeWidth="3" />
        <circle cx="16" cy="16" r={r} fill="none" stroke={c} strokeWidth="3" strokeLinecap="round"
          strokeDasharray={circ} strokeDashoffset={circ * (1 - score / 100)} />
      </svg>
      <span className="absolute inset-0 grid place-items-center text-[11px] font-semibold tabular-nums" style={{ color: c }}>{score}</span>
    </div>
  );
}

// Contact-quality facet: best contact first, so the rail reads as a quality ladder.
const CONTACT_LABEL: Record<string, string> = {
  named: "Named person", role_targeted: "Decision-maker role", role_generic: "Generic inbox",
  form_only: "Form only", none: "No contact found",
};
const CONTACT_ORDER: Record<string, number> = { named: 0, role_targeted: 1, role_generic: 2, form_only: 3, none: 4 };

function Facet({ title, values, selected, onToggle, label, defaultOpen = true }: { title: string; values: [string, number][]; selected: Set<string>; onToggle: (v: string) => void; label?: (v: string) => string; defaultOpen?: boolean }) {
  // Collapsed by default for secondary facets to keep the rail compact — but auto-open if it already
  // holds a selection, so active filters are never hidden.
  const [open, setOpen] = useState(selected.size > 0 ? true : defaultOpen);
  const [expand, setExpand] = useState(false);
  const shown = expand ? values : values.slice(0, 6);
  return (
    <div className="border-b border-cream/10 py-3">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between text-xs font-semibold uppercase tracking-wide text-cream/50">
        {title}<span className="text-cream/30">{open ? "–" : "+"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-1">
          {shown.map(([v, n]) => (
            <button key={v} onClick={() => onToggle(v)}
              className={`flex w-full items-center justify-between rounded-lg px-2 py-1 text-left text-sm transition ${selected.has(v) ? "bg-cyan/15 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
              <span className="flex items-center gap-1.5 truncate">
                <span className={`h-3 w-3 shrink-0 rounded border ${selected.has(v) ? "border-cyan bg-cyan" : "border-cream/25"}`} />
                <span className="truncate">{label ? label(v) : title === "Country" ? marketLabel(v) : v}</span>
              </span>
              <span className="ml-2 shrink-0 text-xs tabular-nums text-cream/35">{n.toLocaleString()}</span>
            </button>
          ))}
          {values.length > 6 && (
            <button onClick={() => setExpand((e) => !e)} className="px-2 text-xs text-cream/45 hover:text-cream">
              {expand ? "Show less" : `+${values.length - 6} more`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Clickable column header. `keys` are the sorts it cycles through: [desc, asc] for two-way columns
 *  (Revenue high→low then low→high; Store A→Z then Z→A), or one key for one-way ones. */
function SortTh({ label, keys, sort, onSort }: { label: string; keys: SortKey[]; sort: SortKey; onSort: (k: SortKey) => void }) {
  const i = keys.indexOf(sort);
  const next = keys[(i + 1) % keys.length];
  const arrow = i < 0 ? "" : keys[0] === "name" ? (i === 0 ? " A→Z" : " Z→A") : i === 0 ? " ↓" : " ↑";
  return (
    <th className="px-4 py-3" aria-sort={i < 0 ? "none" : (keys[0] === "name") === (i === 0) ? "ascending" : "descending"}>
      <button type="button" onClick={() => onSort(i < 0 ? keys[0] : next)}
        className={`uppercase tracking-wide transition hover:text-cream ${i >= 0 ? "text-cyan" : ""}`} title={`Sort by ${label.toLowerCase()}`}>
        {label}{arrow}
      </button>
    </th>
  );
}

// Collapsible wrapper for the non-facet filter groups (Newly discovered, Launched) so every
// filter section in the rail collapses, not just the facets.
function Section({ title, children, defaultOpen = true }: { title: string; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="mt-4 border-b border-cream/10 pb-3">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center justify-between text-xs font-semibold uppercase tracking-wide text-cream/50">
        {title}<span className="text-cream/30">{open ? "–" : "+"}</span>
      </button>
      {open && <div className="mt-2 space-y-1">{children}</div>}
    </div>
  );
}

// Drill-through: insights data points link here with a facet pre-applied
// (e.g. /dashboard?payment=Paystack), and these seed the Explorer's filters.
export type ExploreInitial = {
  q?: string; country?: string[]; category?: string[]; band?: string[];
  theme?: string[]; city?: string[]; payment?: string[]; shipping?: string[];
  activity?: string[];    // seed Woo activity tier (selling/active/dormant) from a deep link
  recency?: RecencyKey;   // seed "newly discovered this week" (7d) etc. from a deep link
  launched?: LaunchKey;   // seed "launched this week" etc. from a deep link
  noPayment?: boolean;    // seed "no payment gateway detected yet" — prospect list
  // The rest let a Saved list restore the whole view (not just a single-facet deep link).
  platform?: string[]; apps?: string[]; plugins?: string[]; tech?: string[]; hosting?: string[];
  plus?: boolean; email?: boolean; tier?: string; sort?: string;
  reachable?: boolean; contactType?: string[];   // contact-quality view, restorable by a Saved list
  whatsapp?: boolean;                            // "reachable on WhatsApp" view
  verifiedGuess?: boolean;                       // "verified personal address" view
  grouped?: boolean; group?: string; groupLabel?: string;   // store groups: multi-store operators / one group
  emailProvider?: string[]; dnsTool?: string[];   // DNS scan (store_dns): mailbox provider, tools in SPF/DKIM/TXT
  notTrading?: string[]; hideNotTrading?: boolean;   // checkout probe: why there was nothing to buy
  // Terminal-state deep links (Overview "Migrations" / "Went dark" chips) — SSR-only, no UI control.
  status?: "migrated" | "dead"; checkedDays?: number;
  /** "Replatformed in the last N days" — live leads that moved platform, not a terminal state. */
  migratedDays?: number;
};

export type ExportUsage = {
  used: number;
  /** null = unmetered (Intelligence, Partner) — we count, we don't refuse. */
  limit: number | null;
  remaining: number | null;
  planLabel: string;
  /** The server refuses export for this seat (a trial on a metered plan) — the button is disabled
   *  to say so before the click. Resolved by exportEntitlement, never from the status here. */
  blocked?: boolean;
  /** Trial seat — labels the allowance as the trial's. A trial on an unmetered plan DOES export,
   *  metered at TRIAL_EXPORT_ROWS, so this must not gate the button on its own. */
  trial?: boolean;
};

export function Explorer({ initialData, initial, showStats, usage: usageProp }: {
  initialData: BrowseResult; initial?: ExploreInitial;
  /** Render the live stat tiles above the table. The dashboard turns this on;
   *  /admin/explore leaves it off (it has its own header). */
  showStats?: boolean;
  /** This seat's export allowance, resolved server-side. Omitted for admins, who
   *  export unmetered. */
  usage?: ExportUsage;
}) {
  const [q, setQ] = useState(initial?.q ?? "");
  // The search box updates `q` instantly (responsive input), but the heavy work — the full
  // filter+sort and all 11 facet counts, each a scan of every loaded row — keys off this DEBOUNCED
  // value, so it runs once ~220ms after typing stops instead of ~13× on every keystroke.
  const [qDebounced, setQDebounced] = useState(initial?.q ?? "");
  useEffect(() => { const t = setTimeout(() => setQDebounced(q), 220); return () => clearTimeout(t); }, [q]);
  const [country, setCountry] = useState<Set<string>>(new Set(initial?.country));
  const [category, setCategory] = useState<Set<string>>(new Set(initial?.category));
  const [band, setBand] = useState<Set<string>>(new Set(initial?.band));
  const [theme, setTheme] = useState<Set<string>>(new Set(initial?.theme));
  const [city, setCity] = useState<Set<string>>(new Set(initial?.city));
  const [payment, setPayment] = useState<Set<string>>(new Set(initial?.payment));
  const [shipping, setShipping] = useState<Set<string>>(new Set(initial?.shipping));
  const [app, setApp] = useState<Set<string>>(new Set(initial?.apps));
  const [plugin, setPlugin] = useState<Set<string>>(new Set(initial?.plugins));
  const [tech, setTech] = useState<Set<string>>(new Set(initial?.tech));   // cross-platform vendor fingerprints (technologies)
  const [platform, setPlatform] = useState<Set<string>>(new Set(initial?.platform));
  const [activity, setActivity] = useState<Set<string>>(new Set(initial?.activity)); // Woo: selling/active/dormant
  const [hosting, setHosting] = useState<Set<string>>(new Set(initial?.hosting));
  const [emailProvider, setEmailProvider] = useState<Set<string>>(new Set(initial?.emailProvider));
  const [dnsTool, setDnsTool] = useState<Set<string>>(new Set(initial?.dnsTool));
  // "Not trading" (checkout probe): pick reasons to see only those stores, or hide the definite ones.
  // The two are exclusive — turning one on clears the other, so the list never silently empties.
  const [notTrading, setNotTrading] = useState<Set<string>>(new Set(initial?.notTrading));
  const [hideNotTrading, setHideNotTrading] = useState(initial?.hideNotTrading ?? false);
  const [plusOnly, setPlusOnly] = useState(initial?.plus ?? false);
  const [emailOnly, setEmailOnly] = useState(initial?.email ?? false);
  // "Reaches a person" — a named address or a decision-maker's role mailbox. The filter the
  // generic-mailbox complaint is really asking for.
  const [reachableOnly, setReachableOnly] = useState(initial?.reachable ?? false);
  const [whatsappOnly, setWhatsappOnly] = useState(initial?.whatsapp ?? false);
  // Separate from reachableOnly on purpose: that one means the merchant PUBLISHED a human
  // address, this one means we GUESSED it from the owner's name and a verifier confirmed the
  // mailbox accepts mail. Deliverability is proven, attribution is still our inference.
  const [verifiedGuessOnly, setVerifiedGuessOnly] = useState(initial?.verifiedGuess ?? false);
  const [contactType, setContactType] = useState<Set<string>>(new Set(initial?.contactType));
  const [noPaymentOnly, setNoPaymentOnly] = useState(initial?.noPayment ?? false); // no gateway detected yet
  const [tier, setTier] = useState<"" | "top100" | "top500">((initial?.tier as "" | "top100" | "top500") ?? ""); // curated Top 100 / Top 500
  // Store groups: "runs other stores" toggle, and one group's stores (from a row badge or the drawer).
  const [groupedOnly, setGroupedOnly] = useState(initial?.grouped ?? false);
  const [group, setGroup] = useState<{ id: string; label: string } | null>(initial?.group ? { id: initial.group, label: initial.groupLabel ?? "this group" } : null);
  const [recency, setRecency] = useState<RecencyKey>(initial?.recency ?? "");
  const [launched, setLaunched] = useState<LaunchKey>(initial?.launched ?? "");
  const [sort, setSort] = useState<SortKey>(openingSort(initial) as SortKey);
  const changeSort = (k: SortKey) => { setSort(k); setLimit(PAGE); };
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState<string | null>(null); // domain open in the detail drawer
  const [picked, setPicked] = useState<Set<string>>(new Set());   // ticked rows for selective export
  const togglePick = (domain: string) => setPicked((prev) => { const n = new Set(prev); n.has(domain) ? n.delete(domain) : n.add(domain); return n; });
  const [data, setData] = useState<BrowseResult>(initialData);
  const [loading, setLoading] = useState(false);
  // Export allowance, kept live: every export response carries the new figure, so the
  // customer sees what a download cost without a reload.
  const [usage, setUsage] = useState<ExportUsage | undefined>(usageProp);
  const [exportMsg, setExportMsg] = useState("");

  const toggle = (set: React.Dispatch<React.SetStateAction<Set<string>>>) => (v: string) =>
    set((prev) => { const n = new Set(prev); n.has(v) ? n.delete(v) : n.add(v); return n; });

  // Server-driven: filtering, sorting, paging and all 11 facet counts run in SQL (lib/browse.ts via
  // the browse() action), so the client holds one ~60-row page + true counts over the whole table,
  // not ~13k rows re-scanned on every keystroke. The search box updates `q` instantly; the fetch keys
  // off the DEBOUNCED value so typing doesn't spam the server. Every other filter/sort/page change
  // refetches directly. Counts are now correct over the full dataset, not a top-by-revenue slice.
  const filters = useMemo<BrowseFilters>(() => ({
    q: qDebounced || undefined,
    country: country.size ? [...country] : undefined,
    platform: platform.size ? [...platform] : undefined,
    category: category.size ? [...category] : undefined,
    band: band.size ? [...band] : undefined,
    theme: theme.size ? [...theme] : undefined,
    city: city.size ? [...city] : undefined,
    payment: payment.size ? [...payment] : undefined,
    shipping: shipping.size ? [...shipping] : undefined,
    app: app.size ? [...app] : undefined,
    plugin: plugin.size ? [...plugin] : undefined,
    tech: tech.size ? [...tech] : undefined,
    activity: activity.size ? [...activity] : undefined,
    hosting: hosting.size ? [...hosting] : undefined,
    emailProvider: emailProvider.size ? [...emailProvider] : undefined,
    dnsTool: dnsTool.size ? [...dnsTool] : undefined,
    notTrading: notTrading.size ? [...notTrading] : undefined,
    hideNotTrading: hideNotTrading || undefined,
    plus: plusOnly || undefined,
    hasEmail: emailOnly || undefined,
    reachableContact: reachableOnly || undefined,
    hasWhatsapp: whatsappOnly || undefined,
    verifiedGuess: verifiedGuessOnly || undefined,
    contactType: contactType.size ? [...contactType] : undefined,
    noPayment: noPaymentOnly || undefined,
    tier: tier || undefined,
    grouped: groupedOnly || undefined,
    group: group?.id,
    launchedDays: launched ? LAUNCH_OPTS.find((o) => o.key === launched)?.days : undefined,
    discoveredDays: recency ? RECENCY_OPTS.find((o) => o.key === recency)?.days : undefined,
    // Held from props rather than state ON PURPOSE. status/checkedDays are SSR-only, so those deep
    // links evaporate the moment a facet changes; the replatformed cohort has to survive that,
    // because its value IS the combination — "replatformed in the last 90 days AND on Peach AND
    // reaches a person" is the query, and losing the first term silently answers a different one.
    migratedDays: initial?.migratedDays,
    sort,
    limit,
  }), [qDebounced, country, platform, category, band, theme, city, payment, shipping, app, plugin, tech, activity, hosting, emailProvider, dnsTool, notTrading, hideNotTrading, plusOnly, emailOnly, reachableOnly, whatsappOnly, verifiedGuessOnly, contactType, noPaymentOnly, tier, groupedOnly, group, launched, recency, initial?.migratedDays, sort, limit]);

  // Rows past the server's single-request ceiling, fetched by OFFSET and appended.
  //
  // THE BUG THIS FIXES. "Load more" only ever grew `limit`, and lib/browse.ts clamps one request
  // to ROW_CAP rows. So at 1,000 loaded, every further click re-ran the SAME query, got the SAME
  // 1,000 rows back, and left the button reading "N left" forever — the last page of any filter
  // set between 1,001 and 1,060 rows was simply unreachable. (PAGE is 60, so the client was asking
  // for 1,020 and being handed 1,000.) `total` is the true aggregate count and never clamped,
  // which is why the button's arithmetic kept promising rows it could not deliver.
  //
  // Paging by offset is what the server was already built for: every entry in ORDER ends in
  // `domain ASC` precisely so "LIMIT/OFFSET paging over a tied order" cannot serve one row twice
  // and another never. It is also cheaper than the growing window, which re-shipped every row
  // already on screen on each click.
  const [tail, setTail] = useState<BrowseResult["rows"]>([]);
  const [paging, setPaging] = useState(false);

  // initialData is SSR'd for the initial filters, so skip the very first run. A liveness guard keeps
  // an earlier slow reply from clobbering a newer one (facet toggles fire in quick succession).
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) { firstRun.current = false; return; }
    let live = true;
    setLoading(true);
    // Any filter, sort or window change invalidates the appended tail — it was paged against the
    // previous query's ordering, so keeping it would interleave two different result sets.
    setTail([]);
    browse(filters).then((res) => {
      if (!live) return;
      if (!("error" in res)) setData(res);
      setLoading(false);
    }).catch(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [filters]);

  const rows = useMemo(() => (tail.length ? [...data.rows, ...tail] : data.rows), [data.rows, tail]);

  /** One more page. Below the cap this keeps growing the window exactly as before (which also
   *  refreshes the rows already shown); at the cap it switches to offset paging and appends. */
  async function loadMore() {
    if (rows.length < ROW_CAP) { setLimit((s) => s + PAGE); return; }
    if (paging) return;
    setPaging(true);
    try {
      const res = await browse({ ...filters, limit: PAGE, offset: rows.length });
      if (!("error" in res)) {
        // De-duplicate defensively. The order is total, so this should never fire — but a store
        // edited between two page fetches can shift, and a repeated row would collide on the
        // table's `key={l.domain}`.
        const seen = new Set(rows.map((r) => r.domain));
        const fresh = res.rows.filter((r) => !seen.has(r.domain));
        if (fresh.length) setTail((t) => [...t, ...fresh]);
      }
    } finally { setPaging(false); }
  }
  // Facet data (server `{value,count}[]`) → the `[value,count][]` shape the <Facet> rail renders.
  const fv = (f: FacetData): [string, number][] => f.map((x) => [x.value, x.count] as [string, number]);
  const bandOrder = new Map(REVENUE_BANDS.map((b, i) => [b as string, i]));
  const facets = {
    country: fv(data.facets.country),
    platform: fv(data.facets.platform),
    activity: fv(data.facets.activity).sort((a, b) => (ACTIVITY_ORDER[a[0]] ?? 9) - (ACTIVITY_ORDER[b[0]] ?? 9)),
    hosting: fv(data.facets.hosting),
    category: fv(data.facets.category),
    band: fv(data.facets.band).sort((a, b) => (bandOrder.get(a[0]) ?? 9) - (bandOrder.get(b[0]) ?? 9)),
    theme: mergeThemes(fv(data.facets.theme)),
    city: fv(data.facets.city),
    payment: fv(data.facets.payment),
    shipping: fv(data.facets.shipping),
    apps: fv(data.facets.apps),
    plugins: fv(data.facets.plugins),
    tech: fv(data.facets.tech),
    emailProvider: fv(data.facets.emailProvider ?? []),
    dnsTool: fv(data.facets.dnsTool ?? []),
    // Definite reasons first (frozen, password page, not accepting orders), then the soft ones.
    notTrading: fv(data.facets.notTrading ?? []).sort((a, b) => Number(!!NOT_TRADING[b[0]]?.hard) - Number(!!NOT_TRADING[a[0]]?.hard) || b[1] - a[1]),
    contactType: fv(data.facets.contactType).sort((a, b) => (CONTACT_ORDER[a[0]] ?? 9) - (CONTACT_ORDER[b[0]] ?? 9)),
  };

  // Launch dates only populate once a snapshot carries them; hide the Launched control until then.
  const hasLaunchData = Object.values(data.recency.launched).some((n) => n > 0);
  const launchCount = (k: LaunchKey) => (k ? data.recency.launched[LAUNCH_OPTS.find((o) => o.key === k)!.days] ?? 0 : 0);
  const recencyCount = (k: RecencyKey) => (k ? data.recency.discovered[RECENCY_OPTS.find((o) => o.key === k)!.days] ?? 0 : 0);

  // Stat tiles read true counts over the WHOLE filtered set (from the aggregate), not the page.
  const liveStats = {
    shown: data.total,
    // "New this week" = stores newly DISCOVERED in the last 7d (the number that actually moves
    // week to week). Launch-dated counts are still thin while catalog-dating backfills, so the
    // headline tile reads discovery, not launches.
    fresh: data.recency.discovered[7] ?? 0,
    plus: data.stats.plus,
    email: data.stats.email,
    reachable: data.stats.reachable,
    willBounce: data.stats.willBounce,
    operators: data.stats.operators,
    whatsapp: data.stats.whatsapp,
    whatsappReachOnly: data.stats.whatsappOnly,
    verifiedGuess: data.stats.verifiedGuess,
  };

  const clearAll = () => { setQ(""); setCountry(new Set()); setCategory(new Set()); setBand(new Set()); setTheme(new Set()); setCity(new Set()); setPayment(new Set()); setShipping(new Set()); setApp(new Set()); setPlatform(new Set()); setActivity(new Set()); setHosting(new Set()); setEmailProvider(new Set()); setDnsTool(new Set()); setNotTrading(new Set()); setHideNotTrading(false); setPlusOnly(false); setEmailOnly(false); setReachableOnly(false); setWhatsappOnly(false); setVerifiedGuessOnly(false); setContactType(new Set()); setNoPaymentOnly(false); setTier(""); setGroupedOnly(false); setGroup(null); setRecency(""); setLaunched(""); setLimit(PAGE); };
  const activeCount = country.size + platform.size + activity.size + hosting.size + emailProvider.size + dnsTool.size + notTrading.size + (hideNotTrading ? 1 : 0) + category.size + band.size + theme.size + city.size + payment.size + shipping.size + app.size + (plusOnly ? 1 : 0) + (emailOnly ? 1 : 0) + (reachableOnly ? 1 : 0) + (whatsappOnly ? 1 : 0) + (verifiedGuessOnly ? 1 : 0) + contactType.size + (noPaymentOnly ? 1 : 0) + (tier ? 1 : 0) + (groupedOnly ? 1 : 0) + (group ? 1 : 0) + (recency ? 1 : 0) + (launched ? 1 : 0) + (q ? 1 : 0);

  // Export the FULL filtered set from the server (every matching row + full field set), not just the
  // page on screen — this also closes the old unmetered client-side export. POST the active filters.
  const [exporting, setExporting] = useState(false);
  // How many rows THIS click would export: the ticked rows, or the whole filtered set.
  const pendingRows = picked.size > 0 ? picked.size : data.total;
  const exportBlocked = !!usage?.blocked; // a trial on a metered plan — the server refuses too
  // Never invite a customer to dump the WHOLE catalogue: with no filter and nothing ticked there is
  // nothing to export yet. They narrow the view (or tick rows) first, then export that.
  const needsScope = picked.size === 0 && activeCount === 0;
  // A large filtered export is a deliberate act, so ask once before it spends the allowance.
  const confirmBig = () => picked.size > 0 || data.total <= 1000 ||
    window.confirm(`Export all ${data.total.toLocaleString()} leads matching these filters?\n\nTip: tick rows to export just those.`);
  const overAllowance = usage?.remaining != null && pendingRows > usage.remaining;
  // Metered plans show what's left; unmetered ones show what's been used. Both read from the
  // plan, so adding a tier needs no change here.
  const usageLabel = !usage
    ? null
    : usage.blocked
      ? `Export unlocks on a paid plan · ${usage.planLabel} trial`
      : usage.limit == null
        ? `${usage.used.toLocaleString()} leads exported this month · ${usage.planLabel}`
        : `${(usage.remaining ?? 0).toLocaleString()} of ${usage.limit.toLocaleString()} leads left this month · ${usage.planLabel}${usage.trial ? " trial" : ""}`;

  // Both export surfaces report what the download cost and what is left.
  const noteRemaining = (rows: string | null, remaining: string | null) => {
    const n = Number(rows);
    setUsage((u) => {
      if (!u) return u;
      const used = Number.isFinite(n) ? u.used + n : u.used;
      const left = remaining == null || remaining === "unmetered" ? null : Number(remaining);
      return { ...u, used, remaining: left == null || Number.isNaN(left) ? u.remaining : left };
    });
  };

  const exportCsv = async () => {
    if (needsScope || !confirmBig()) return;
    setExporting(true);
    setExportMsg("");
    try {
      // Ticked rows → export just those; nothing ticked → the whole filtered set.
      const body = picked.size > 0 ? { domains: [...picked] } : filters;
      const res = await fetch("/api/explore-export", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        // The server is the only authority on quota; surface its exact wording (it names
        // how many rows are left) rather than guessing client-side.
        const j = await res.json().catch(() => ({}));
        setExportMsg(j.error ?? "Export failed");
        if (j.quota && typeof j.remaining === "number") {
          setUsage((u) => (u ? { ...u, remaining: j.remaining, used: (u.limit ?? 0) - j.remaining } : u));
        }
        return;
      }
      noteRemaining(res.headers.get("X-Export-Rows"), res.headers.get("X-Export-Remaining"));
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `terrain-leads-${picked.size > 0 ? picked.size : data.total}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } finally { setExporting(false); }
  };

  // Export the same filtered set straight into a Google Sheet the user has shared with our service
  // account (so it lands live in their Drive, not a download). Sheet URL is remembered per browser.
  const [sheetBusy, setSheetBusy] = useState(false);
  const exportSheet = async () => {
    if (needsScope || !confirmBig()) return;
    const SA = "shopify-radar@shopify-radar-503921.iam.gserviceaccount.com";
    const saved = (() => { try { return localStorage.getItem("terrainSheetUrl") || ""; } catch { return ""; } })();
    const sheet = window.prompt(`Paste a Google Sheet URL to export into.\n\nFirst share the sheet (Editor) with:\n${SA}`, saved);
    if (!sheet || !sheet.trim()) return;
    setSheetBusy(true);
    try {
      const body = { sheet: sheet.trim(), filters: picked.size > 0 ? { domains: [...picked] } : filters };
      const res = await fetch("/api/leads/export-sheet", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setExportMsg(j.error || "Export failed"); return; }
      if (typeof j.rows === "number") noteRemaining(String(j.rows), j.remaining == null ? "unmetered" : String(j.remaining));
      try { localStorage.setItem("terrainSheetUrl", sheet.trim()); } catch { /* private window */ }
      window.open(j.url as string, "_blank");
    } finally { setSheetBusy(false); }
  };

  // Saved lists — capture the whole current view (the exact shape the Explorer re-seeds from).
  const currentView = (): ExploreInitial => {
    const arr = (s: Set<string>) => (s.size ? [...s] : undefined);
    return {
      q: q || undefined, country: arr(country), category: arr(category), band: arr(band),
      theme: arr(theme), city: arr(city), payment: arr(payment), shipping: arr(shipping),
      activity: arr(activity), platform: arr(platform), apps: arr(app), plugins: arr(plugin), tech: arr(tech), hosting: arr(hosting),
      plus: plusOnly || undefined, email: emailOnly || undefined, tier: tier || undefined,
      reachable: reachableOnly || undefined, whatsapp: whatsappOnly || undefined,
      verifiedGuess: verifiedGuessOnly || undefined, contactType: arr(contactType),
      recency: recency || undefined, launched: launched || undefined, noPayment: noPaymentOnly || undefined,
      grouped: groupedOnly || undefined, group: group?.id, groupLabel: group?.label,
      emailProvider: arr(emailProvider), dnsTool: arr(dnsTool), notTrading: arr(notTrading), hideNotTrading: hideNotTrading || undefined,
      sort,   // always stored: a list keeps its order if the default changes again
    };
  };
  const [saving, setSaving] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [listName, setListName] = useState("");
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const saveList = async () => {
    if (!listName.trim() || saving) return;
    setSaving(true); setSavedMsg(null);
    const r = await saveListAction(listName.trim(), currentView() as Record<string, unknown>, data.total);
    setSaving(false);
    if (r.ok) { setSavedMsg(`Saved “${listName.trim()}”`); setSaveOpen(false); setListName(""); setTimeout(() => setSavedMsg(null), 2600); }
  };

  // Platform-aware filter visibility: Shopify-only controls (Plus, the Shopify app-store facet) show
  // only when Shopify is in the filter; Hosting shows only for self-hosted platforms, since for SaaS
  // platforms (Shopify/Wix) the host is always the vendor and tells you nothing.
  // Platform values come in mixed case ('shopify' from discovery, 'Wix' from imports), so compare
  // case-insensitively — otherwise selecting "Shopify" wouldn't reveal the Plus / Apps controls.
  const shopifySelected = [...platform].some((p) => p.toLowerCase() === "shopify");
  const wooSelected = [...platform].some((p) => p.toLowerCase() === "woocommerce");
  const openSourceSelected = [...platform].some(isOpenSource);

  return (
    <div className="flex min-h-screen gap-0">
      {/* filter rail */}
      <aside className="w-64 shrink-0 border-r border-cream/10 px-4 py-5">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold text-cream">Filters {activeCount > 0 && <span className="ml-1 rounded-full bg-cyan/20 px-1.5 text-xs text-cyan">{activeCount}</span>}</span>
          {activeCount > 0 && <button onClick={clearAll} className="text-xs text-cream/45 hover:text-cream">Clear all</button>}
        </div>
        {/* Country + CMS are the primary filters — they lead the rail, and keep all options visible
            (countryFacet/platformFacet) so you can multi-select across them. */}
        <Facet title="Country" values={facets.country} selected={country} onToggle={toggle(setCountry)} />
        {(facets.platform.length > 1 || platform.size > 0) && <Facet title="CMS / platform" values={facets.platform} selected={platform} onToggle={toggle(setPlatform)} label={platformLabel} />}

        {/* Quick toggles. Shopify-specific controls appear only when Shopify is in the platform filter. */}
        <div className="mt-3 space-y-1">
          {shopifySelected && (
            <button onClick={() => setPlusOnly((p) => !p)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${plusOnly ? "bg-lilac/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
              <span className={`h-3 w-3 rounded border ${plusOnly ? "border-lilac bg-lilac" : "border-cream/25"}`} /> Shopify Plus only
            </button>
          )}
          <button onClick={() => setEmailOnly((p) => !p)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${emailOnly ? "bg-mint/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
            <span className={`h-3 w-3 rounded border ${emailOnly ? "border-mint bg-mint" : "border-cream/25"}`} /> Has email
          </button>
          <button onClick={() => setReachableOnly((p) => !p)} title="A named person's address, or a decision-maker's role mailbox — not the info@ queue" className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${reachableOnly ? "bg-mint/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
            <span className={`h-3 w-3 rounded border ${reachableOnly ? "border-mint bg-mint" : "border-cream/25"}`} /> Reaches a person
          </button>
          {/* Sits next to "Reaches a person" because in our markets it is the same claim on a
              different channel — not a weaker one. Tick both for stores reachable either way;
              tick this with a Contact-quality facet of role_generic/form_only/none for the ones
              where WhatsApp is the ONLY way in. */}
          <button onClick={() => setWhatsappOnly((p) => !p)} title="A WhatsApp number published on the storefront — the channel an SA owner-operator actually answers" className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${whatsappOnly ? "bg-mint/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
            <span className={`h-3 w-3 rounded border ${whatsappOnly ? "border-mint bg-mint" : "border-cream/25"}`} /> On WhatsApp
          </button>
          {/* Third way in, weakest claim of the three, so it is its own tick rather than part of
              "Reaches a person": the verifier proved the mailbox accepts mail, it did not prove the
              person behind it is the one we named. Only ~88 stores carry one today. */}
          <button onClick={() => setVerifiedGuessOnly((p) => !p)} title="A personal address we inferred from the owner's name, then confirmed deliverable with a verifier — the mailbox is real, the person behind it is our inference" className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${verifiedGuessOnly ? "bg-mint/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
            <span className={`h-3 w-3 rounded border ${verifiedGuessOnly ? "border-mint bg-mint" : "border-cream/25"}`} /> Verified personal address
          </button>
          <button onClick={() => setNoPaymentOnly((p) => !p)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${noPaymentOnly ? "bg-orange/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
            <span className={`h-3 w-3 rounded border ${noPaymentOnly ? "border-orange bg-orange" : "border-cream/25"}`} /> Checked · no gateway yet
          </button>
          <button onClick={() => { setHideNotTrading((p) => !p); setNotTrading(new Set()); }} title="Hide stores the checkout probe found frozen by Shopify, behind a password page, or not accepting orders" className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${hideNotTrading ? "bg-orange/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
            <span className={`h-3 w-3 rounded border ${hideNotTrading ? "border-orange bg-orange" : "border-cream/25"}`} /> Hide stores not trading
          </button>
          <button onClick={() => setGroupedOnly((p) => !p)} title="The same operator runs other stores too — one conversation covers several" className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${groupedOnly ? "bg-cyan/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
            <span className={`h-3 w-3 rounded border ${groupedOnly ? "border-cyan bg-cyan" : "border-cream/25"}`} /> Runs other stores
          </button>
          {/* Curated Top 100 / Top 500 — mutually exclusive (Top 100 is the elite subset). */}
          <div className="flex gap-1 pt-1">
            <button onClick={() => setTier((t) => (t === "top100" ? "" : "top100"))}
              className={`flex-1 rounded-lg px-2 py-1.5 text-sm transition ${tier === "top100" ? "bg-cyan/20 font-medium text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>Top 100</button>
            <button onClick={() => setTier((t) => (t === "top500" ? "" : "top500"))}
              className={`flex-1 rounded-lg px-2 py-1.5 text-sm transition ${tier === "top500" ? "bg-cyan/20 font-medium text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>Top 500</button>
          </div>
        </div>

        {/* Newly discovered — when WE first saw it. The key control for new stores. Single-select. */}
        <Section title="Newly discovered">
          {RECENCY_OPTS.map((o) => {
            const on = recency === o.key;
            return (
              <button key={o.key} onClick={() => { setRecency(on ? "" : o.key); setLimit(PAGE); }}
                className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-sm ${on ? "bg-cyan/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
                <span className="flex items-center gap-2">
                  <span className={`h-3 w-3 rounded-full border ${on ? "border-cyan bg-cyan" : "border-cream/25"}`} />
                  {o.label}
                </span>
                <span className="text-xs text-cream/40">{recencyCount(o.key).toLocaleString()}</span>
              </button>
            );
          })}
        </Section>

        {/* Launched — when the store started selling. Single-select (nested windows). */}
        {hasLaunchData && (
          <Section title="Launched">
            {LAUNCH_OPTS.map((o) => {
              const on = launched === o.key;
              return (
                <button key={o.key} onClick={() => { setLaunched(on ? "" : o.key); setLimit(PAGE); }}
                  className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-sm ${on ? "bg-orange/20 text-cream" : "text-cream/70 hover:bg-cream/[0.05]"}`}>
                  <span className="flex items-center gap-2">
                    <span className={`h-3 w-3 rounded-full border ${on ? "border-orange bg-orange" : "border-cream/25"}`} />
                    {o.label}
                  </span>
                  <span className="text-xs tabular-nums text-cream/40">{launchCount(o.key).toLocaleString()}</span>
                </button>
              );
            })}
          </Section>
        )}

        {/* Secondary facets — collapsed by default to keep the rail compact (they auto-open when they
            hold a selection). WooCommerce-specific controls (Woo activity) show only when WooCommerce
            is selected; Hosting only for self-hosted platforms; the Shopify app facet only for Shopify;
            City only once a country is chosen (city lists are meaningless across every market at once). */}
        {wooSelected && facets.activity.length > 0 && <Facet title="Woo activity" values={facets.activity} selected={activity} onToggle={toggle(setActivity)} label={(v) => ACTIVITY_LABEL[v] ?? v} defaultOpen={false} />}
        {openSourceSelected && facets.hosting.length > 1 && <Facet title="Hosting" values={facets.hosting} selected={hosting} onToggle={toggle(setHosting)} defaultOpen={false} />}
        {/* Band keys are the canonical (ZAR-named) buckets, but every store is banded off its USD-normalised
            revenue, so the filter already works across currencies — label it in USD, the one scale every
            market shares. The row pill still shows the store's own currency beside the USD figure. */}
        <Facet title="Revenue (USD / month)" values={facets.band} selected={band} onToggle={toggle(setBand)} defaultOpen={false}
          label={(v) => (v === "New" ? "No estimate yet" : bandDisplay(v as RevenueBand, null).usd)} />
        <Facet title="Category" values={facets.category} selected={category} onToggle={toggle(setCategory)} defaultOpen={false} />
        <Facet title="Theme" values={facets.theme} selected={theme} onToggle={toggle(setTheme)} defaultOpen={false} />
        {facets.contactType.length > 0 && <Facet title="Contact quality" values={facets.contactType} selected={contactType} onToggle={toggle(setContactType)} label={(v) => CONTACT_LABEL[v] ?? v} defaultOpen={false} />}
        {(facets.emailProvider.length > 0 || emailProvider.size > 0) && <Facet title="Email provider" values={facets.emailProvider} selected={emailProvider} onToggle={toggle(setEmailProvider)} label={(v) => emailProviderLabel(v)} defaultOpen={false} />}
        <Facet title="Payment" values={facets.payment} selected={payment} onToggle={toggle(setPayment)} defaultOpen={false} />
        <Facet title="Shipping" values={facets.shipping} selected={shipping} onToggle={toggle(setShipping)} defaultOpen={false} />
        {shopifySelected && <Facet title="Apps" values={facets.apps} selected={app} onToggle={toggle(setApp)} defaultOpen={false} />}
        {facets.plugins.length > 0 && <Facet title="Plugins" values={facets.plugins} selected={plugin} onToggle={toggle(setPlugin)} defaultOpen={false} />}
        {facets.tech.length > 0 && <Facet title="Technologies" values={facets.tech} selected={tech} onToggle={toggle(setTech)} defaultOpen={false} />}
        {(facets.dnsTool.length > 0 || dnsTool.size > 0) && <Facet title="Tools in DNS" values={facets.dnsTool} selected={dnsTool} onToggle={toggle(setDnsTool)} defaultOpen={false} />}
        {(facets.notTrading.length > 0 || notTrading.size > 0) && <Facet title="Not trading" values={facets.notTrading} selected={notTrading}
          onToggle={(v) => { setHideNotTrading(false); toggle(setNotTrading)(v); }} label={notTradingLabel} defaultOpen={false} />}
        {country.size > 0 && <Facet title="City" values={facets.city} selected={city} onToggle={toggle(setCity)} defaultOpen={false} />}
      </aside>

      {/* main */}
      <main className="min-w-0 flex-1 px-5 py-5">
        {showStats && (
          <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
            <div className="rounded-3xl bg-mint p-5 text-ink">
              <div className="font-display text-4xl tabular-nums">+{liveStats.fresh.toLocaleString()}</div>
              <div className="mt-1 text-xs font-semibold uppercase tracking-wide opacity-70">New this week</div>
            </div>
            <div className="rounded-3xl bg-lilac p-5 text-ink">
              <div className="font-display text-4xl tabular-nums">{liveStats.plus.toLocaleString()}</div>
              <div className="mt-1 text-xs font-semibold uppercase tracking-wide opacity-70">Shopify Plus</div>
            </div>
            {/* "Has an email" was never the useful number — a generic inbox counts toward it. This
                tile counts the stores whose contact actually reaches a person, with the email
                total kept underneath for context. */}
            <div className="rounded-3xl border border-cream/15 p-5">
              <div className="font-display text-4xl tabular-nums">{liveStats.reachable.toLocaleString()}</div>
              <div className="mt-1 text-xs font-semibold uppercase tracking-wide text-cream/50">Reaches a person</div>
              <div className="mt-0.5 text-[11px] text-cream/35">
                {liveStats.email.toLocaleString()} with any email
                {liveStats.willBounce > 0 && <> · <span className="text-orange/70">{liveStats.willBounce.toLocaleString()} will bounce</span></>}
              </div>
              {/* The other channel, on the same tile, because it answers the same question the
                  tile is there to answer: how many of these can I actually talk to. Null on an
                  aggregate cached before this shipped (26h TTL), hence the guard. */}
              {liveStats.whatsapp != null && liveStats.whatsapp > 0 && (
                <div className="mt-0.5 text-[11px] text-cream/35">
                  <span className="text-mint/80">{liveStats.whatsapp.toLocaleString()}</span> on WhatsApp
                  {liveStats.whatsappReachOnly != null && liveStats.whatsappReachOnly > 0 && (
                    <span title="No email that reaches a person — WhatsApp is the only way in"> · {liveStats.whatsappReachOnly.toLocaleString()} only there</span>
                  )}
                </div>
              )}
              {/* Same guard as above: undefined on a browse_cache blob written before this shipped. */}
              {liveStats.verifiedGuess != null && liveStats.verifiedGuess > 0 && (
                <div className="mt-0.5 text-[11px] text-cream/35">
                  <span className="text-mint/80">{liveStats.verifiedGuess.toLocaleString()}</span> verified personal address
                </div>
              )}
            </div>
            <div className="rounded-3xl border border-cream/15 p-5">
              <div className="font-display text-4xl tabular-nums">{liveStats.shown.toLocaleString()}</div>
              <div className="mt-1 text-xs font-semibold uppercase tracking-wide text-cream/50">
                {activeCount > 0 ? "Stores matching" : "Stores tracked"}
              </div>
              {liveStats.operators != null && liveStats.operators > 0 && liveStats.operators < liveStats.shown && (
                <div className="mt-0.5 text-[11px] text-cream/35" title="Stores run by the same operator count once">
                  run by <span className="text-cyan/80">{liveStats.operators.toLocaleString()}</span> operators
                </div>
              )}
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <input value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }} placeholder="Search domain or store…"
            className="w-72 rounded-full border border-cream/15 bg-transparent px-4 py-2 text-sm text-cream outline-none placeholder:text-cream/35 focus:border-cream/50" />
          <select value={sort} onChange={(e) => changeSort(e.target.value as SortKey)} className="rounded-full border border-cream/15 bg-transparent px-3 py-2 text-sm text-cream outline-none">
            <option value="score" className="text-ink">Sort: Best leads first</option>
            <option value="new" className="text-ink">Sort: Newest first</option>
            <option value="sales" className="text-ink">Sort: Revenue (high → low)</option>
            <option value="sales_asc" className="text-ink">Sort: Revenue (low → high)</option>
            <option value="traffic" className="text-ink">Sort: Traffic (highest first)</option>
            <option value="catalog" className="text-ink">Sort: Catalog (largest first)</option>
            <option value="name" className="text-ink">Sort: Name (A → Z)</option>
            <option value="name_desc" className="text-ink">Sort: Name (Z → A)</option>
          </select>
          <span className="text-sm text-cream/50">
            <b className="text-cream">{data.total.toLocaleString()}</b> of {data.universe.toLocaleString()} leads
            {loading && <span className="ml-1 text-cream/35">· updating…</span>}
          </span>
          {group && (
            <button onClick={() => setGroup(null)} className="inline-flex items-center gap-1.5 rounded-full border border-cyan/30 bg-cyan/10 px-3 py-1 text-xs text-cyan hover:bg-cyan/20" title="Clear the group filter">
              <span className="text-[10px]">✦</span> {group.label} <span className="text-cyan/60">✕</span>
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {savedMsg && <span className="text-xs text-mint">{savedMsg}</span>}
            {picked.size > 0 && (
              <button onClick={() => setPicked(new Set())} className="text-xs text-cream/50 hover:text-cream">Clear selection</button>
            )}
            <div className="relative">
              <button onClick={() => setSaveOpen((o) => !o)} className="rounded-full border border-cream/15 px-4 py-2 text-sm text-cream/75 transition hover:border-cream/40 hover:text-cream">☆ Save list</button>
              {saveOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setSaveOpen(false)} />
                  <div className="absolute right-0 z-20 mt-2 w-64 rounded-2xl border border-cream/12 bg-ink-deep p-3 shadow-2xl">
                    <div className="text-xs font-medium uppercase tracking-wide text-cream/45">Save this view</div>
                    <p className="mt-1 text-[11px] leading-snug text-cream/40">Saves the current filters as a reusable list ({data.total.toLocaleString()} leads right now).</p>
                    <input autoFocus value={listName} onChange={(e) => setListName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && saveList()} placeholder="e.g. ZA new WooCommerce"
                      className="mt-2 w-full rounded-xl border border-cream/15 bg-cream/[0.03] px-3 py-2 text-sm text-cream placeholder:text-cream/30 outline-none focus:border-mint/60" />
                    <div className="mt-2 flex justify-end gap-2">
                      <button onClick={() => { setSaveOpen(false); setListName(""); }} className="rounded-full px-3 py-1.5 text-xs text-cream/50 hover:text-cream">Cancel</button>
                      <button onClick={saveList} disabled={!listName.trim() || saving} className="rounded-full bg-mint px-4 py-1.5 text-xs font-semibold text-ink transition hover:brightness-105 disabled:opacity-50">{saving ? "Saving…" : "Save"}</button>
                    </div>
                  </div>
                </>
              )}
            </div>
            <button onClick={exportCsv} disabled={exporting || overAllowance || exportBlocked || needsScope}
              title={exportBlocked ? "Export unlocks on a paid plan" : needsScope ? "Filter the list or tick rows to export" : undefined}
              className={`rounded-full px-4 py-2 text-sm font-medium transition disabled:opacity-50 ${picked.size > 0 ? "bg-mint text-ink hover:brightness-105" : "border border-cream/20 text-cream/80 hover:text-cream"}`}>
              {exporting ? "Exporting…" : picked.size > 0 ? `Export ${picked.size} selected → CSV` : needsScope ? "Export → CSV" : `Export ${data.total.toLocaleString()} filtered → CSV`}
            </button>
            <button onClick={exportSheet} disabled={sheetBusy || overAllowance || exportBlocked || needsScope} title={exportBlocked ? "Export unlocks on a paid plan" : needsScope ? "Filter the list or tick rows to export" : "Export the filtered set into a Google Sheet"} className="rounded-full border border-cream/20 px-4 py-2 text-sm font-medium text-cream/80 transition hover:text-cream disabled:opacity-60">
              {sheetBusy ? "Exporting…" : "→ Google Sheets"}
            </button>
          </div>
        </div>

        {/* Export allowance. Shown next to the buttons rather than buried in /account, because
            this is the moment the number matters. Over-allowance disables both surfaces and says
            what to do instead — a refusal after a 40k-row query wastes everyone's time. */}
        {(usageLabel || exportMsg || needsScope) && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            {usageLabel && <span className="text-cream/45">{usageLabel}</span>}
            {needsScope && <span className="text-cream/40">Filter the list or tick rows to export.</span>}
            {overAllowance && usage?.remaining != null && (
              <span className="text-orange/90">
                That&rsquo;s {pendingRows.toLocaleString()} rows and {usage.remaining.toLocaleString()} left — tick up to {usage.remaining.toLocaleString()} rows, or narrow the filters.
              </span>
            )}
            {exportMsg && <span className="text-orange">{exportMsg}</span>}
          </div>
        )}

        <div className={`mt-4 overflow-x-auto rounded-2xl border border-cream/10 transition-opacity ${loading ? "opacity-60" : ""}`}>
          <table className="w-full min-w-[980px] text-left text-sm">
            <thead className="border-b border-cream/10 text-xs uppercase tracking-wide text-cream/40">
              <tr>
                <th className="w-8 px-3 py-3">
                  <input type="checkbox" aria-label="Select all loaded"
                    checked={rows.length > 0 && rows.every((r) => picked.has(r.domain))}
                    onChange={(e) => setPicked((prev) => {
                      const n = new Set(prev);
                      if (e.target.checked) rows.forEach((r) => n.add(r.domain)); else rows.forEach((r) => n.delete(r.domain));
                      return n;
                    })} />
                </th>
                <SortTh label="Store" keys={["name", "name_desc"]} sort={sort} onSort={changeSort} />
                <th className="px-4 py-3">Platform</th><th className="px-4 py-3">Category</th><th className="px-4 py-3">Market</th>
                <SortTh label="Revenue" keys={["sales", "sales_asc"]} sort={sort} onSort={changeSort} />
                <SortTh label="Traffic" keys={["traffic"]} sort={sort} onSort={changeSort} />
                <SortTh label="Catalog" keys={["catalog"]} sort={sort} onSort={changeSort} />
                <SortTh label="Fit" keys={["score"]} sort={sort} onSort={changeSort} />
                <th className="px-4 py-3">Contacts</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => {
                // Curated cohorts get a display floor so marquee stores never read too small.
                const b = floorBand(l.band, l.top100 ? "top100" : l.top500 ? "top500" : null);
                const bd = bandDisplay(b, l.country);
                return (
                  <tr key={l.domain} onClick={() => setSelected(l.domain)} className={`cursor-pointer border-t border-cream/[0.07] transition hover:bg-cream/[0.05] ${picked.has(l.domain) ? "bg-cyan/[0.06]" : ""}`} title="View all known data">
                    <td className="w-8 px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" aria-label={`Select ${l.name ?? l.domain}`} checked={picked.has(l.domain)} onChange={() => togglePick(l.domain)} />
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2.5">
                        <div className="shrink-0"><Logo domain={l.domain} name={l.name} /></div>
                        <div className="min-w-0 max-w-[260px]">
                          <div className="flex items-center gap-1.5 font-medium text-cream">
                            <span className="truncate">{l.name ?? l.domain}</span>
                            {l.plus && <span className="shrink-0 rounded bg-lilac/20 px-1 py-0.5 text-[8px] font-bold text-lilac">PLUS</span>}
                            {l.groupId && l.groupSites != null && (
                              <button type="button" onClick={(e) => { e.stopPropagation(); setGroup({ id: l.groupId!, label: `${l.name ?? l.domain}'s group` }); setLimit(PAGE); }}
                                title={`The same operator runs ${l.groupSites} stores — show them all`}
                                className="shrink-0 rounded bg-cyan/15 px-1 py-0.5 text-[8px] font-bold text-cyan hover:bg-cyan/25">✦ {l.groupSites} STORES</button>
                            )}
                            {l.notTrading && NOT_TRADING[l.notTrading]?.hard && (
                              <span title={NOT_TRADING[l.notTrading].hint} className="shrink-0 rounded bg-orange/20 px-1 py-0.5 text-[8px] font-bold uppercase text-orange">{NOT_TRADING[l.notTrading].short}</span>
                            )}
                            {l.activityTier && l.activityTier !== "not_a_store" && (
                              <span className={`shrink-0 rounded px-1 py-0.5 text-[8px] font-bold uppercase ${l.activityTier === "selling" ? "bg-mint/20 text-mint" : l.activityTier === "active" ? "bg-cyan/20 text-cyan" : "bg-orange/20 text-orange"}`}>{l.activityTier}</span>
                            )}
                          </div>
                          {/* External site link — stop the row's drawer-open when clicked. */}
                          <a href={`https://${l.domain}`} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="block truncate font-mono text-xs text-cream/40 hover:underline">{l.domain}</a>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-cream/70">{l.platform ? platformLabel(l.platform) : "—"}</td>
                    <td className="px-4 py-2.5 text-cream/60">{l.category ?? "—"}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-cream/70">{l.country ? marketLabel(l.country) : "—"}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${bandTone(b)}`}>{bd.local}</span>
                      <span className="ml-1 text-xs text-cream/30">{bd.usd}</span>
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      {l.cruxRank == null
                        ? <span className="text-xs text-cream/30">unranked</span>
                        : <span className="flex items-baseline gap-1.5">
                            <span className="rounded-full border border-cream/15 bg-cream/5 px-2 py-0.5 text-xs font-medium text-cream/80">{rankLabel(l.cruxRank)}</span>
                            {l.cruxTrend && l.cruxTrend !== "flat"
                              ? <span className={trendTone(l.cruxTrend)} title={`${l.cruxTrend} vs the previous CrUX month`}>{trendGlyph(l.cruxTrend)}</span>
                              : null}
                            {l.cruxRankMonth
                              ? <span className="text-[11px] text-cream/35" title="CrUX month this ranking is from">{monthLabel(l.cruxRankMonth)}</span>
                              : null}
                          </span>}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-xs text-cream/50">
                      {l.productCount != null ? `${l.productCount >= 250 ? "250+" : l.productCount} products` : <span className="text-cream/25">—</span>}
                      {l.aovUsd != null && <span className="text-cream/30"> · ${Math.round(l.aovUsd)} AOV</span>}
                    </td>
                    <td className="px-4 py-2.5"><ScoreRing score={l.score} /></td>
                    <td className="px-4 py-2.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs" onClick={(e) => e.stopPropagation()}>
                        {l.contactName && <span className="text-cream/70" title={l.contactRole ?? undefined}>👤 {l.contactName}</span>}
                        {l.email ? <a href={`mailto:${l.email}`} className="text-cyan hover:underline">✉ {l.email.length > 22 ? l.email.slice(0, 22) + "…" : l.email}</a>
                          : l.contactEmailGuess
                            ? <span className="inline-flex items-center gap-1"><a href={`mailto:${l.contactEmailGuess}`} className="text-cyan/70 hover:underline">✉ {l.contactEmailGuess.length > 22 ? l.contactEmailGuess.slice(0, 22) + "…" : l.contactEmailGuess}</a><span className="rounded-full bg-orange/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-orange">pending</span></span>
                            : <span className="text-cream/25">no email</span>}
                        {/* Was captured on every crawl and shown nowhere but the CSV. For a store
                            with no email at all this is the whole contact, so it renders even when
                            the email is missing — and as a wa.me link, which opens the chat. */}
                        {l.whatsapp && <a href={`https://wa.me/${l.whatsapp.replace(/[^\d]/g, "")}`} target="_blank" rel="noopener noreferrer" title={`WhatsApp ${l.whatsapp}`} className="text-mint/80 hover:text-mint">WA</a>}
                {/* Same normalisation as the drawer (lib/social.ts): the stored value is a URL as
                    often as a handle, and the old concatenation made a dead link of every URL.
                    FB and TT were never linked at all — they are now, for free. */}
                        {socialUrl(l.instagram, "instagram") && <a href={socialUrl(l.instagram, "instagram")!} target="_blank" rel="noopener noreferrer" className="text-cream/40 hover:text-cream" title="Instagram">IG</a>}
                        {socialUrl(l.facebook, "facebook") && <a href={socialUrl(l.facebook, "facebook")!} target="_blank" rel="noopener noreferrer" className="text-cream/40 hover:text-cream" title="Facebook">FB</a>}
                        {socialUrl(l.tiktok, "tiktok") && <a href={socialUrl(l.tiktok, "tiktok")!} target="_blank" rel="noopener noreferrer" className="text-cream/40 hover:text-cream" title="TikTok">TT</a>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {rows.length < data.total && (
          <div className="mt-4 text-center">
            <button onClick={loadMore} disabled={loading || paging} className="rounded-full border border-cream/15 px-5 py-2 text-sm text-cream/70 hover:border-cream/40 disabled:opacity-50">
              {loading || paging ? "Loading…" : `Load more (${(data.total - rows.length).toLocaleString()} left)`}
            </button>
          </div>
        )}
      </main>

      <LeadDrawer domain={selected} onClose={() => setSelected(null)} onOpen={setSelected}
        onShowGroup={(id, label) => { setGroup({ id, label }); setLimit(PAGE); setSelected(null); }} />
    </div>
  );
}

/** CrUX ranks are log10 BUCKETS (1000 = "in the top 1,000 origins for this country"), not an
 *  exact position — label them as such so nobody reads 50000 as 50,000th. */
function rankLabel(rank: number): string {
  if (rank >= 1_000_000) return "top 1M";
  if (rank >= 1_000) return `top ${rank / 1_000}k`;
  return `top ${rank}`;
}
/** "202608" -> "Aug '26". This is the freshness of the ranking, not of our record. */
function monthLabel(m: string): string {
  if (!/^\d{6}$/.test(m)) return m;
  const mm = Number(m.slice(4, 6));
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[mm - 1] ?? m.slice(4, 6)} '${m.slice(2, 4)}`;
}
const trendGlyph = (t: string) => (t === "up" ? "▲" : t === "down" ? "▼" : t === "new" ? "✦" : "");
const trendTone = (t: string) =>
  t === "up" ? "text-[11px] text-emerald-400" : t === "down" ? "text-[11px] text-rose-400" : "text-[11px] text-sky-400";
