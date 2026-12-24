"use client";

import { useEffect, useRef, useState } from "react";
import { marketLabel, marketFlag } from "@/lib/markets";
import type { LeadDetail } from "@/lib/lead-detail";
import { normalizeTechStack } from "@/lib/tech-stack";
import { isOpenSource } from "@/lib/platforms";
import { socialUrl, socialLabel } from "@/lib/social";
import { NOT_TRADING, dnsStackTools, emailProviderLabel } from "@/lib/store-signals";
import { REVENUE_BANDS, bandMidpointLocal, bandDisplay, revenueBand, floorBand, toUsd, type RevenueBand } from "@/lib/fx";
import { updateStore, unlockStoreField, type StorePatch } from "./store-edit-action";

const fmtDate = (v: string | null) => (v ? new Date(v).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : null);
const fmtMonth = (v: string | null) => (v ? new Date(v).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" }) : null);
// Launch dates from StoreLeads are month-precision (stored as first-of-month), so show
// "Dec 2016" not "1 Dec 2016" — don't imply a day we don't actually have. Own-sourced
// (earliest_product) dates are day-precise and shown in full.
// Month-only where the source is approximate: StoreLeads' created month, and asset_lastmod (the
// oldest image's Last-Modified, a "built by" date that can only err late).
const fmtLaunch = (v: string | null, source: string | null) =>
  source === "storeleads_created" ? fmtMonth(v) : source === "asset_lastmod" && v ? `by ${fmtMonth(v)}` : fmtDate(v);
const chips = (v: string | null) => (v ? v.split(";").map((x) => x.trim()).filter(Boolean) : []);

// Choose which email to display. Once contact-enrich has visited a store, `contact_email` IS the
// considered answer: the best of every address found across its contact surface, each one
// domain-checked and classified, with the imported `email` in the same ranking. Before that pass
// reaches a store the old rule holds: the imported `email` is authoritative (a personal gmail there
// is a real owner contact), and a scraped address is trusted only when its domain matches the
// store's. Mirrors bestEmailSql in lib/browse.ts, so the list, the export and the drawer agree.
const emailDomain = (e: string | null): string | null => {
  const m = /@([a-z0-9.-]+\.[a-z]{2,})/i.exec(e ?? "");
  return m ? m[1].toLowerCase() : null;
};
const sameOrg = (emailDom: string | null, storeDomain: string | null): boolean => {
  if (!emailDom || !storeDomain) return false;
  const sd = storeDomain.toLowerCase().replace(/^www\./, "");
  return emailDom === sd || emailDom.endsWith("." + sd) || sd.endsWith("." + emailDom);
};
const bestEmail = (d: LeadDetail): string | null => {
  if (d.contact_checked_at && d.contact_email) return d.contact_email;
  if (d.email) return d.email;
  if (d.contact_email && sameOrg(emailDomain(d.contact_email), d.domain)) return d.contact_email;
  return null;
};

// What kind of contact this is, best to worst, and blunt about the bad end: a buyer should see
// "generic inbox" before they spend a send on it, not after.
const CONTACT_META: Record<string, { label: string; tone: string; hint: string }> = {
  named: { label: "Named person", tone: "bg-mint/15 text-mint", hint: "The address reaches an identifiable person" },
  role_targeted: { label: "Decision-maker role", tone: "bg-cyan/15 text-cyan", hint: "owner@ / accounts@ / press@, a mailbox someone senior reads" },
  role_generic: { label: "Generic inbox", tone: "bg-orange/15 text-orange", hint: "info@ / hello@ / support@, goes to a queue" },
  form_only: { label: "Form only", tone: "bg-cream/10 text-cream/60", hint: "No address published; there is a contact form" },
  none: { label: "No contact found", tone: "bg-cream/10 text-cream/45", hint: "Nothing published on the pages we could reach" },
};
const NAME_SOURCE_LABEL: Record<string, string> = {
  copy: "from the site's copy", jsonld: "from the site's structured data",
  atom: "from the blog feed author", llm: "inferred by the local model", "llm-remine": "inferred by the local model", manual: "entered by hand",
  linkedin: "from LinkedIn", web: "from a web search",
};
const GUESS_LABEL: Record<string, string> = {
  verified: "pattern inferred · verified deliverable",
  catch_all: "pattern inferred · domain accepts all mail",
};
const ContactBadge = ({ type }: { type: string }) => {
  const m = CONTACT_META[type] ?? { label: type, tone: "bg-cream/10 text-cream/60", hint: "" };
  return <span title={m.hint} className={`rounded-full px-2 py-0.5 text-xs font-semibold ${m.tone}`}>{m.label}</span>;
};
const waLink = (n: string) => `https://wa.me/${n.replace(/[^\d]/g, "")}`;

type Field = [label: string, value: React.ReactNode];
const present = (v: React.ReactNode) => !(v == null || v === "" || (Array.isArray(v) && v.length === 0));

const PLAT_TONE: Record<string, string> = { shopify: "text-cyan bg-cyan/10", woocommerce: "text-lilac bg-lilac/10" };
const platTone = (p: string | null) => PLAT_TONE[(p ?? "").toLowerCase()] ?? "text-mint bg-mint/10";
const platName = (p: string | null) => { const l = (p ?? "").toLowerCase(); return l === "woocommerce" ? "WooCommerce" : l === "shopify" || !l ? "Shopify" : p!.charAt(0).toUpperCase() + p!.slice(1); };
const cleanMarket = (iso: string) => marketLabel(iso).replace(/^[^\p{L}]+/u, "");

// "Built by" provenance — which public signal the builder→store edge came from (attribute-partners.mjs).
const BUILDER_SOURCE: Record<string, string> = {
  portfolio: "portfolio", footer: "site credit", comment: "code comment", generator: "generator", theme: "theme credit",
};
const builderSourceLabel = (s: string) => BUILDER_SOURCE[s] ?? s;

function Chips({ items, tone = "cream", start, title }: { items: string[]; tone?: string; start?: boolean; title?: string }) {
  const c = tone === "mint" ? "bg-mint/15 text-mint" : tone === "cyan" ? "bg-cyan/15 text-cyan" : tone === "lilac" ? "bg-lilac/15 text-lilac"
    : tone === "outline" ? "border border-lilac/35 text-lilac/90" : "bg-cream/10 text-cream/70";
  return (
    <span className={`flex flex-wrap gap-1 ${start ? "" : "justify-end"}`}>
      {items.map((i) => <span key={i} title={title} className={`rounded-full px-2 py-0.5 text-xs ${c}`}>{i}</span>)}
    </span>
  );
}

/** Tools found only in the store's DNS records — the ones the page scan didn't already list. */
const techKey = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, "");
function dnsOnlyTools(stack: string[], dnsTools: string[]): string[] {
  const seen = new Set(stack.map(techKey));
  return dnsStackTools(dnsTools).filter((t) => !seen.has(techKey(t)));
}

// Woo activity tier badge — the "real store vs stale build" reveal, color-coded by strength.
const TIER_META: Record<string, { label: string; tone: string }> = {
  selling: { label: "Selling", tone: "bg-mint/20 text-mint" },
  active: { label: "Active", tone: "bg-cyan/20 text-cyan" },
  dormant: { label: "Dormant", tone: "bg-orange/20 text-orange" },
  not_a_store: { label: "Not a store", tone: "bg-cream/10 text-cream/45" },
};
function TierBadge({ tier, score }: { tier: string; score: number | null }) {
  const m = TIER_META[tier] ?? { label: tier, tone: "bg-cream/10 text-cream/60" };
  return (
    <span className="flex items-center justify-end gap-1.5">
      <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${m.tone}`}>{m.label}</span>
      {score != null && <span className="font-mono text-xs text-cream/35">{score}/100</span>}
    </span>
  );
}

/** A Terrain card of label/value rows. Renders nothing when every value is empty, so a store we
 *  know little about gets a short drawer instead of a wall of blank headings. */
function Card({ title, fields, children }: { title: string; fields?: Field[]; children?: React.ReactNode }) {
  const rows = (fields ?? []).filter(([, v]) => present(v));
  if (!rows.length && !children) return null;
  return (
    <section className="rounded-2xl border border-cream/10 bg-cream/[0.02] p-4">
      <h3 className="mb-1.5 font-display text-base text-cream">{title}</h3>
      {rows.length > 0 && (
        <dl className="divide-y divide-cream/[0.06]">
          {rows.map(([label, value]) => (
            <div key={label} className="flex items-baseline justify-between gap-4 py-2">
              <dt className="shrink-0 text-xs text-cream/45">{label}</dt>
              <dd className="min-w-0 text-right text-sm text-cream/85">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {children}
    </section>
  );
}

const ACCENT: Record<string, { text: string; bar: string }> = {
  mint: { text: "text-mint", bar: "bg-mint" }, cyan: { text: "text-cyan", bar: "bg-cyan" },
  lilac: { text: "text-lilac", bar: "bg-lilac" }, orange: { text: "text-orange", bar: "bg-orange" },
};
/** Headline figure tile — the Overview StatChip look, for values that are already formatted. */
function Stat({ label, value, sub, accent }: { label: string; value: string; sub?: React.ReactNode; accent: keyof typeof ACCENT }) {
  const a = ACCENT[accent];
  return (
    <div className="relative min-w-0 overflow-hidden rounded-2xl border border-cream/10 bg-cream/[0.025] p-3.5">
      <div className={`flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wide ${a.text}`}>
        <span className={`h-1.5 w-1.5 rounded-full ${a.bar}`} />{label}
      </div>
      <div className="mt-1.5 truncate font-display text-xl font-bold leading-tight tabular-nums text-cream">{value}</div>
      {sub && <div className="mt-0.5 truncate text-[11px] text-cream/45">{sub}</div>}
      <span className={`absolute inset-x-0 bottom-0 h-[3px] ${a.bar} opacity-90`} />
    </div>
  );
}

/** Slide-in panel showing EVERY field we know about one store. */
export function LeadDrawer({ domain, onClose, onOpen, onShowGroup }: {
  domain: string | null; onClose: () => void; onOpen?: (domain: string) => void;
  /** Filter the Explorer to this group's stores. */
  onShowGroup?: (groupId: string, label: string) => void;
}) {
  const [data, setData] = useState<LeadDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!domain) return;
    setData(null); setErr(null); setLoading(true);
    const ac = new AbortController();
    fetch(`/api/lead?domain=${encodeURIComponent(domain)}`, { signal: ac.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status === 404 ? "No record found" : "Couldn't load"))))
      .then((d: LeadDetail) => setData(d))
      .catch((e) => { if (e.name !== "AbortError") setErr(e.message); })
      .finally(() => setLoading(false));
    return () => ac.abort();
  }, [domain]);

  // Close on Escape.
  useEffect(() => {
    if (!domain) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [domain, onClose]);

  // --- Admin manual edit (this drawer only renders under the admin-gated /admin/explore) ---
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  // Text fields, keyed by the imported_stores column they write (see StorePatch). Every one of them
  // must be in getLeadDetail's SELECT, or the form opens blank and saving wipes the stored value.
  type TextKey = "name" | "country" | "platform" | "category" | "city" | "contact_name" | "contact_role" | "contact_email"
    | "contact_phone" | "whatsapp" | "contact_form_url" | "linkedin" | "instagram" | "facebook" | "tiktok"
    | "payments" | "shipping_providers" | "technologies" | "plugins" | "apps" | "theme" | "currency" | "product_count" | "launched_at";
  const TEXT_KEYS: TextKey[] = ["name", "country", "platform", "category", "city", "contact_name", "contact_role", "contact_email",
    "contact_phone", "whatsapp", "contact_form_url", "linkedin", "instagram", "facebook", "tiktok",
    "payments", "shipping_providers", "technologies", "plugins", "apps", "theme", "currency", "product_count", "launched_at"];
  const FORM_GROUPS: { title: string; fields: [TextKey | "revenue" | "tagsText", string, string?][] }[] = [
    { title: "Store", fields: [["name", "Name"], ["country", "Country (ISO2)", "ZA"], ["city", "City"], ["platform", "Platform", "Shopify"], ["category", "Category"], ["revenue", "Monthly sales (est.)", "in the store's currency"], ["tagsText", "Tags", "comma-separated"]] },
    { title: "Contact", fields: [["contact_name", "Name"], ["contact_role", "Role"], ["contact_email", "Email"], ["contact_phone", "Phone", "+27…"], ["whatsapp", "WhatsApp", "+27…"], ["contact_form_url", "Contact form URL"]] },
    { title: "Social", fields: [["linkedin", "LinkedIn", "URL"], ["instagram", "Instagram", "handle or URL"], ["facebook", "Facebook", "handle or URL"], ["tiktok", "TikTok", "handle or URL"]] },
    // Crawler-owned: these stick only because saving locks them (lib/field-locks.ts).
    { title: "Payments & tech", fields: [["payments", "Payments", "PayFast; Yoco"], ["shipping_providers", "Shipping", "The Courier Guy; Bob Go"],
      ["technologies", "Technologies", "Klaviyo; Google Analytics"], ["plugins", "Plugins", "WordPress/Woo plugins"], ["apps", "Apps", "Shopify apps"],
      ["theme", "Theme", "Dawn"], ["currency", "Currency", "ZAR"], ["product_count", "Products", "number"], ["launched_at", "Launched", "YYYY-MM-DD"]] },
  ];
  // The column each form key writes, for the lock markers.
  const colOf = (k: string) => (k === "revenue" ? "estimated_monthly_sales" : k);
  const isLocked = (k: string) => Boolean(data?.locked_fields?.includes(colOf(k)));
  const [unlocking, setUnlocking] = useState<string | null>(null);
  async function unlock(k: string) {
    if (!data) return;
    setUnlocking(k); setSaveErr(null);
    const res = await unlockStoreField(data.domain, colOf(k));
    setUnlocking(null);
    if ("error" in res) { setSaveErr(res.error); return; }
    const fresh = await fetch(`/api/lead?domain=${encodeURIComponent(data.domain)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    setData(fresh && !fresh.error ? (fresh as LeadDetail) : { ...data, locked_fields: (data.locked_fields ?? []).filter((f) => f !== colOf(k)) });
  }
  const LockMark = ({ k }: { k: string }) => isLocked(k) ? (
    <button type="button" onClick={() => unlock(k)} disabled={unlocking === k}
      title="Set by hand, so the crawlers leave it alone. Click to hand it back to them."
      className="shrink-0 rounded bg-lilac/15 px-1.5 py-0.5 text-[10px] text-lilac transition hover:bg-lilac/25 disabled:opacity-50">
      {unlocking === k ? "unlocking…" : "locked · unlock"}
    </button>
  ) : null;
  type Form = Record<TextKey, string> & { published: boolean; plus: boolean; revenue: string; tagsText: string };
  const blankForm = (): Form => ({ ...(Object.fromEntries(TEXT_KEYS.map((k) => [k, ""])) as Record<TextKey, string>), published: false, plus: false, revenue: "", tagsText: "" });
  const [form, setForm] = useState<Form>(blankForm);
  // Which store the open form was filled from. Clicking another row swaps `domain` (and `data`)
  // but used to leave `editing` on with the PREVIOUS store's values in the form, so Save wrote
  // store A's name/country/revenue onto store B (outdoorphoto.co.za got el-clan.com's, 2026-11-18).
  const [formDomain, setFormDomain] = useState<string | null>(null);
  const [formFor, setFormFor] = useState(domain);
  if (formFor !== domain) {            // React's "reset state when a prop changes", done during render
    setFormFor(domain);
    setEditing(false); setForm(blankForm()); setFormDomain(null); setSaveErr(null);
  }
  const domainRef = useRef(domain);
  useEffect(() => { domainRef.current = domain; }, [domain]);

  function beginEdit() {
    if (!data) return;
    setFormDomain(data.domain);
    setForm({
      ...(Object.fromEntries(TEXT_KEYS.map((k) => {
        const v = data[k] as string | number | null;
        // launched_at arrives as an ISO timestamp from the JSON API; the form edits the date part.
        return [k, v == null ? "" : k === "launched_at" ? String(v).slice(0, 10) : String(v)];
      })) as Record<TextKey, string>),
      published: Boolean(data.published), plus: Boolean(data.plus), revenue: data.estimated_monthly_sales ?? "",
      tagsText: (data.tags ?? []).join(", "),
    });
    setSaveErr(null); setEditing(true);
  }
  async function save() {
    if (!data) return;
    // Belt and braces: never write a form onto a store it wasn't opened for.
    if (formDomain !== data.domain || domain !== data.domain) {
      setSaveErr(`This form was opened for ${formDomain ?? "another store"}. Close it and click Edit again.`);
      return;
    }
    setSaving(true); setSaveErr(null);
    const tags = form.tagsText.split(",").map((t) => t.trim()).filter(Boolean);
    const text = Object.fromEntries(TEXT_KEYS.map((k) => [k, form[k].trim() || null])) as Record<TextKey, string | null>;
    const patch: StorePatch = { ...text, published: form.published, plus: form.plus, estimated_monthly_sales: form.revenue || null, tags };
    const res = await updateStore(data.domain, patch);
    setSaving(false);
    if (domainRef.current !== data.domain) return;   // moved to another store while saving: don't paint this one over it
    if ("error" in res) { setSaveErr(res.error); return; }
    // A manual revenue drops the modeled price (see store-edit-action), so the read-only "Ballpark
    // revenue" row below has to go with it rather than keep showing the model's range.
    const revChanged = (patch.estimated_monthly_sales ?? null) !== (data.estimated_monthly_sales ?? null);
    // Re-read rather than patch locally: the server normalises (country upper-case, phone digits) and
    // stamps contact_source, and the drawer should show exactly what customers will now see.
    const fresh = await fetch(`/api/lead?domain=${encodeURIComponent(data.domain)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    setData(fresh && !fresh.error ? (fresh as LeadDetail) : ({ ...data, ...(revChanged ? { revenue_band: null, revenue_confidence: null, revenue_ballpark_usd: null } : {}), ...text, published: form.published, plus: form.plus, estimated_monthly_sales: patch.estimated_monthly_sales ?? null, tags } as LeadDetail));
    setEditing(false);
  }

  if (!domain) return null;
  // The band the figure in the edit form falls in. Nothing stores a band: the Explorer pill, the
  // revenue sort, the facet counts and the export all derive it from this one figure (revExpr /
  // bandSqlExpr), so the dropdown below is a view of the amount, not a second field.
  const typedLocal = Number(form.revenue);
  const formBand: RevenueBand = revenueBand(
    form.revenue.trim() === "" || !Number.isFinite(typedLocal)
      ? null
      : toUsd(typedLocal, data?.currency ?? null, data?.country ?? null),
  );
  const money = (v: string | null, ccy?: string | null) => (v != null ? `${ccy ? ccy + " " : ""}${Math.round(Number(v)).toLocaleString()}` : null);
  /** Renders whichever shape the column holds. ~70% of stored Instagram and Facebook values are
   *  full URLs, so the old `https://instagram.com/${handle}` concatenation produced
   *  `https://instagram.com/https://www.instagram.com/wayupsports` — a dead link labelled with the
   *  whole URL. lib/social.ts does the unwrapping; a value that names no profile (a post
   *  permalink, a Linktree) renders as nothing rather than as a broken link. */
  const social = (value: string | null, network: "instagram" | "facebook" | "tiktok", followers: number | null) => {
    const href = socialUrl(value, network);
    if (!href) return null;
    return <a href={href} target="_blank" rel="noopener noreferrer" className="text-cyan hover:underline">{socialLabel(value, network)}{followers ? ` · ${followers.toLocaleString()}` : ""}</a>;
  };

  const conf = (c: string | null) => c === "good" ? "text-mint" : c === "medium" ? "text-orange-soft" : "text-cream/40";
  // The Explorer floors the band it DISPLAYS for the curated cohorts (explorer.tsx -> floorBand), so a
  // top-100 store can list a band above the one its figure derives. The drawer is the stewardship
  // view and shows the real band, then names the listed one — otherwise clicking a row that reads
  // "R10m-R25m" opens a drawer reading "R1m-R2.5m" with nothing to explain the jump.
  const cohort = data?.tags?.includes("top-100") ? "top100" as const : data?.tags?.includes("top-500") ? "top500" as const : null;
  const listedBand = data?.revenue_band && cohort ? floorBand(data.revenue_band as RevenueBand, cohort) : null;
  const floored = listedBand && listedBand !== data?.revenue_band ? listedBand : null;
  const trend = (t: string | null) => t === "up" ? "text-mint" : t === "down" ? "text-orange" : "text-cyan";
  const handSet = data?.revenue_model === "manual" || !!data?.locked_fields?.includes("estimated_monthly_sales");
  const stats = data ? ([
    data.revenue_ballpark_usd != null && data.revenue_band && { label: "Ballpark revenue", accent: "mint", value: String(data.revenue_band),
      sub: (data.revenue_confidence || floored) ? <>
        {data.revenue_confidence && <span className={conf(data.revenue_confidence)}>{data.revenue_confidence} confidence</span>}
        {floored && <span className="text-cream/40">{data.revenue_confidence ? " · " : ""}listed as {floored}</span>}
      </> : undefined },
    // The imported vendor sales estimate often contradicts the traffic-based ballpark (Keedo:
    // R6k–R23k vs R195k), so customers get the ballpark; the estimate is an admin cross-check, or the
    // fallback when there's no ballpark at all. The vendor's figure is in DOLLARS whatever the store's
    // currency; only one we typed in ourselves is local.
    data.estimated_monthly_sales != null && (data.canEdit || data.revenue_ballpark_usd == null) && { label: "Monthly sales", accent: "cyan",
      value: money(data.estimated_monthly_sales, handSet ? data.currency : "US$")!,
      sub: handSet ? "set by us" : data.revenue_ballpark_usd != null ? "vendor estimate · admins only" : "vendor estimate" },
    data.crux_rank != null && { label: "Traffic", accent: "lilac", value: rankLabel(Number(data.crux_rank)),
      sub: <>{data.crux_trend && data.crux_trend !== "flat" && <span className={`mr-1.5 ${trend(data.crux_trend)}`}>{data.crux_trend === "up" ? "▲" : data.crux_trend === "down" ? "▼" : "●"} {data.crux_trend}</span>}{data.crux_rank_month ? `Chrome UX · ${monthLabel(String(data.crux_rank_month))}` : "Chrome UX"}</> },
    data.product_count != null && { label: "Products", accent: "orange", value: data.product_count.toLocaleString(),
      sub: data.avg_product_price != null ? `avg ${money(data.avg_product_price, data.currency)}` : undefined },
  ].filter(Boolean) as { label: string; value: string; sub?: React.ReactNode; accent: keyof typeof ACCENT }[]) : [];
  const email = data ? bestEmail(data) : null;
  const otherContacts = (data?.contacts ?? []).filter((c) => c.email && c.email !== email);
  // The badge describes the address on screen. contact_type can say "named" because a person was
  // found (LinkedIn, the web) while the only address is still info@, so prefer that address's own kind.
  const emailKind = (email && data?.contacts?.find((c) => c.email === email)?.kind) || data?.contact_type || null;
  const group = data?.group && data.group.others.length > 0 ? data.group : null;
  const stack = data ? normalizeTechStack(data) : [];
  const dnsTools = data?.dns ? dnsOnlyTools(stack, data.dns.tools) : [];
  // Not trading (checkout probe). A Shopify-frozen store is also what verify-liveness marks `dead`
  // (the same 402), so the header shows one badge for it, not "dead" and "frozen" side by side.
  const nt = data?.notTrading ? { ...data.notTrading, meta: NOT_TRADING[data.notTrading.reason] } : null;
  const showLive = !!data?.live_status && data.live_status !== "active" && !(data.live_status === "dead" && nt?.reason === "frozen");

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={data?.name || domain}>
      <div className="absolute inset-0 bg-black/55 backdrop-blur-[2px]" onClick={onClose} />
      <aside className="relative z-10 flex h-full w-full max-w-lg flex-col overflow-y-auto border-l border-cream/10 bg-ink-deep shadow-2xl">
        {/* Header — stays put while the cards scroll under it */}
        <header className="sticky top-0 z-10 border-b border-cream/[0.06] bg-ink-deep/95 px-5 pb-4 pt-[max(1.25rem,env(safe-area-inset-top))] backdrop-blur md:px-6">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                {data?.platform && <span className={`rounded px-1.5 py-0.5 font-medium ${platTone(data.platform)}`}>{platName(data.platform)}</span>}
                {/* A move is shown next to the platform, not buried in a detail row: the single most
                    useful thing about this store right now is that it just changed platform, which
                    means it is re-choosing payments, apps and agency. */}
                {data?.migrated_from && (
                  <span className="rounded bg-cyan/15 px-1.5 py-0.5 font-medium text-cyan">
                    ← {platName(data.migrated_from)}
                    {data.migrated_at ? ` · ${new Date(data.migrated_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}` : ""}
                  </span>
                )}
                {data?.plus && <span className="rounded bg-lilac/15 px-1.5 py-0.5 font-semibold text-lilac">⚡ Plus</span>}
                {data?.country && <span className="text-cream/55">{marketFlag(data.country)} {cleanMarket(data.country)}{data.city ? ` · ${data.city}` : ""}</span>}
                {showLive && <span className="rounded bg-orange/15 px-1.5 py-0.5 text-orange">{data!.live_status}</span>}
                {nt && (
                  <span title={`${nt.meta?.hint ?? nt.reason}${nt.observedAt ? ` · checkout probe, ${fmtDate(nt.observedAt)}` : ""}`}
                    className={`rounded px-1.5 py-0.5 ${nt.meta?.hard ? "bg-orange/15 text-orange" : "bg-cream/10 text-cream/55"}`}>
                    {nt.meta?.hard ? "Not trading · " : ""}{nt.meta?.label ?? nt.reason}
                  </span>
                )}
              </div>
              <h2 className="truncate font-display text-2xl font-bold tracking-tight text-cream">{data?.name || domain}</h2>
              <a href={`https://${domain}`} target="_blank" rel="noopener noreferrer" className="font-mono text-xs text-cream/45 transition hover:text-mint">{domain} ↗</a>
            </div>
            <div className="flex shrink-0 gap-2">
              {data?.canEdit && !editing && <button onClick={beginEdit} className="rounded-full border border-cyan/30 px-3 py-1 text-sm text-cyan/85 transition hover:bg-cyan/10">Edit</button>}
              <button onClick={onClose} aria-label="Close" className="rounded-full border border-cream/15 px-3 py-1 text-sm text-cream/60 transition hover:text-cream">Close</button>
            </div>
          </div>
        </header>

        <div className="space-y-3 px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-4 md:px-6">
          {loading && (
            <div className="space-y-3" aria-label="Loading">
              <div className="grid grid-cols-2 gap-2.5">{[0, 1, 2, 3].map((i) => <div key={i} className="h-[86px] animate-pulse rounded-2xl bg-cream/[0.04]" />)}</div>
              <div className="h-40 animate-pulse rounded-2xl bg-cream/[0.04]" />
            </div>
          )}
          {err && <p className="py-10 text-center text-sm text-orange">{err}</p>}

          {data && editing && (
            <div className="rounded-2xl border border-cyan/25 bg-gradient-to-b from-cyan/[0.06] to-transparent p-4">
              <h3 className="mb-3 font-display text-base text-cream">Edit store <span className="ml-1 font-mono text-[11px] text-cyan/80">admin</span></h3>
              <div className="space-y-2.5 text-sm">
                {FORM_GROUPS.map((g) => (
                  <fieldset key={g.title} className="space-y-2.5">
                    <legend className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-cyan/70">{g.title}</legend>
                    {g.fields.map(([k, label, hint]) => (
                      <label key={k} className="flex items-center gap-3">
                        <span className="w-28 shrink-0 text-xs text-cream/45">{label}</span>
                        <input value={form[k]} placeholder={hint} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
                          className="min-w-0 flex-1 rounded-lg border border-cream/15 bg-cream/[0.04] px-2.5 py-1.5 text-cream outline-none transition placeholder:text-cream/25 focus:border-cyan/60" />
                        <LockMark k={k} />
                      </label>
                    ))}
                  </fieldset>
                ))}
                {/* Pick a band instead of inventing a precise figure. Storing the band's MIDPOINT in the
                    store's currency is what makes this work with no new column: revenueBand() and
                    bandSqlExpr() re-derive exactly the band that was picked, so the pill, the revenue
                    sort, the facets and the CSV all agree. Picking a band fills the amount above;
                    typing an amount moves the band here. */}
                <label className="flex items-center gap-3">
                  <span className="w-28 shrink-0 text-xs text-cream/45">Revenue band</span>
                  <select
                    value={formBand}
                    onChange={(e) => {
                      const mid = bandMidpointLocal(e.target.value as RevenueBand, data.country, data.currency);
                      setForm((f) => ({ ...f, revenue: mid == null ? "" : String(mid) }));
                    }}
                    className="min-w-0 flex-1 rounded-lg border border-cream/15 bg-cream/[0.04] px-2.5 py-1.5 text-cream outline-none transition focus:border-cyan/60"
                  >
                    {REVENUE_BANDS.map((b) => (
                      <option key={b} value={b} className="bg-ink-deep">
                        {b === "New" ? "New \u2014 no revenue signal" : `${b} \u00b7 ${bandDisplay(b, data.country).usd}/mo`}
                      </option>
                    ))}
                  </select>
                  <LockMark k="revenue" />
                </label>
                <p className="text-[11px] leading-snug text-cream/35">
                  {formBand === "New"
                    ? "Saves no figure \u2014 the store reads as New until the pipeline prices it again."
                    : `Saves ${data.currency ? data.currency + " " : ""}${typedLocal.toLocaleString()}/mo${
                        typedLocal === bandMidpointLocal(formBand, data.country, data.currency) ? " (band midpoint)" : ""
                      }; bands as ${formBand}.`}
                </p>
                <label className="flex items-center gap-3">
                  <span className="w-28 shrink-0 text-xs text-cream/45">Shopify Plus</span>
                  <input type="checkbox" checked={form.plus} onChange={(e) => setForm((f) => ({ ...f, plus: e.target.checked }))} className="h-4 w-4 accent-cyan" />
                  <span className="text-xs text-cream/50">{form.plus ? "shows the PLUS badge" : "not Plus"}</span>
                  <LockMark k="plus" />
                </label>
                <label className="flex items-center gap-3">
                  <span className="w-28 shrink-0 text-xs text-cream/45">Published</span>
                  <input type="checkbox" checked={form.published} onChange={(e) => setForm((f) => ({ ...f, published: e.target.checked }))} className="h-4 w-4 accent-cyan" />
                  <span className="text-xs text-cream/50">{form.published ? "visible in customer dashboard" : "banked / hidden"}</span>
                  <LockMark k="published" />
                </label>
              </div>
              {saveErr && <p className="mt-2 text-xs text-orange">Couldn&apos;t save: {saveErr}</p>}
              <div className="mt-3 flex gap-2">
                <button onClick={save} disabled={saving} className="rounded-full bg-cyan px-4 py-1.5 text-sm font-semibold text-ink-deep transition hover:bg-cyan/90 disabled:opacity-50">{saving ? "Saving…" : "Save changes"}</button>
                <button onClick={() => setEditing(false)} disabled={saving} className="rounded-full border border-cream/15 px-4 py-1.5 text-sm text-cream/60 transition hover:text-cream">Cancel</button>
              </div>
              <p className="mt-2 text-[11px] text-cream/35">Shared data — this changes what every customer sees. Every field you change is logged and locked: the crawlers leave it as you set it until you click &ldquo;unlock&rdquo;. Lists take ; or , between items. Liveness isn&rsquo;t editable &mdash; use Published to hide a store.</p>
            </div>
          )}

          {data && (
            <>
              {data.tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {data.tags.map((t) => <span key={t} className="rounded-full bg-cyan/10 px-2 py-0.5 text-[11px] text-cyan/80">#{t}</span>)}
                </div>
              )}

              {stats.length > 0 && (
                <div className="grid grid-cols-2 gap-2.5">
                  {stats.map((st, i) => <div key={st.label} className={stats.length % 2 && i === stats.length - 1 ? "col-span-2" : ""}><Stat {...st} /></div>)}
                </div>
              )}

              {group && (
                <section className="rounded-2xl border border-cyan/20 bg-gradient-to-b from-cyan/[0.06] to-transparent p-4">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="flex items-center gap-2 font-display text-base text-cream">
                      <span className="grid h-6 w-6 place-items-center rounded-lg bg-cyan/15 text-xs text-cyan">✦</span> Same operator
                    </h3>
                    <span className="shrink-0 font-mono text-[11px] text-cream/40">{group.sites} stores</span>
                  </div>
                  <p className="mt-1.5 text-xs leading-snug text-cream/50">
                    {group.operatorDomain ? <>Looks run from <span className="font-mono text-cream/75">{group.operatorDomain}</span> — one conversation covers all of them.</> : <>These stores share contact details — likely one operator.</>}
                  </p>
                  <ul className="mt-3 space-y-1.5">
                    {group.others.map((m) => {
                      const inner = (
                        <>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-semibold text-cream">{m.name && m.name !== m.domain ? m.name : m.domain}</span>
                            <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-cream/45">
                              {m.name && m.name !== m.domain && <span className="font-mono">{m.domain}</span>}
                              {m.platform && <span className={`rounded px-1.5 py-px font-medium ${platTone(m.platform)}`}>{platName(m.platform)}</span>}
                              {m.country && <span>{marketFlag(m.country)}</span>}
                            </span>
                            {m.reasons.length > 0 && (
                              <span className="mt-1 flex flex-wrap gap-1">
                                {m.reasons.map((r) => <span key={r} className="rounded-full bg-cream/[0.06] px-1.5 py-px text-[10.5px] text-cream/55">{r}</span>)}
                              </span>
                            )}
                          </span>
                          {onOpen && <span className="shrink-0 font-mono text-cream/30 transition group-hover:translate-x-0.5 group-hover:text-cyan">→</span>}
                        </>
                      );
                      const cls = "group flex w-full items-center gap-3 rounded-xl border border-cream/10 bg-cream/[0.015] p-3 text-left transition";
                      return (
                        <li key={m.domain}>
                          {onOpen
                            ? <button type="button" onClick={() => onOpen(m.domain)} className={`${cls} hover:border-cyan/30 hover:bg-cream/[0.04]`}>{inner}</button>
                            : <div className={cls}>{inner}</div>}
                        </li>
                      );
                    })}
                  </ul>
                  <div className="mt-2 flex items-center justify-between gap-3">
                    {group.sites - 1 > group.others.length
                      ? <p className="font-mono text-[11px] text-cream/35">+{group.sites - 1 - group.others.length} more in this group</p>
                      : <span />}
                    {onShowGroup && (
                      <button type="button" onClick={() => onShowGroup(group.groupId, `${data.name || data.domain}'s group`)}
                        className="shrink-0 rounded-full border border-cyan/30 px-3 py-1 text-xs text-cyan transition hover:bg-cyan/10">
                        Show all {group.sites} in the list →
                      </button>
                    )}
                  </div>
                </section>
              )}

              <Card title="Contact" fields={[
                ["Quality", emailKind ? <ContactBadge type={emailKind} /> : null],
                ["Person", data.contact_name ? (
                  <span className="flex flex-col items-end">
                    <span>{data.contact_name}{data.contact_role ? ` · ${data.contact_role}` : ""}</span>
                    {data.contact_name_source && <span className="text-[11px] text-cream/35">{NAME_SOURCE_LABEL[data.contact_name_source] ?? data.contact_name_source}</span>}
                  </span>
                ) : null],
                ["Email", email ? <a href={`mailto:${email}`} className="font-mono text-[13px] text-cyan hover:underline">{email}</a> : null],
                // The rest of the ranked set: a generic best address often sits above a usable second one.
                ["Also found", otherContacts.length ? otherContacts.map((c) => (
                  <span key={c.email} className="block">
                    <a href={`mailto:${c.email}`} className="font-mono text-[13px] text-cream/70 hover:text-cyan">{c.email}</a>
                    <span className="ml-1.5 text-[11px] text-cream/35">{CONTACT_META[c.kind]?.label ?? c.kind}</span>
                  </span>
                )) : null],
                // A guess is never merged into "Email": it was inferred from the person's name, not published.
                ["Likely personal", data.contact_email_guess && data.contact_email_guess !== email && emailKind !== "named" ? (
                  <span className="flex flex-col items-end">
                    <span className="font-mono text-[13px] italic text-cream/60">{data.contact_email_guess}</span>
                    <span className="text-[11px] text-cream/35">{GUESS_LABEL[data.contact_guess_status ?? ""] ?? "pattern inferred · unverified, may not exist"}</span>
                  </span>
                ) : null],
                ["Deliverable", data.contact_mx_ok == null || !email ? null : data.contact_mx_ok
                  ? <span className="text-mint">yes{data.contact_mx_provider ? ` · ${data.contact_mx_provider}` : ""}</span>
                  : <span className="text-orange" title="The address's domain publishes no MX record, so mail to it bounces">no, will bounce</span>],
                ["Shared mailbox", (data.contact_shared_count ?? 1) > 1
                  ? <span className="text-orange/80" title="Another tracked store uses this address: an agency, head office or aggregator">also on {(data.contact_shared_count ?? 1) - 1} other store{(data.contact_shared_count ?? 1) - 1 === 1 ? "" : "s"}</span>
                  : null],
                // WhatsApp early: in SA it gets answered when email doesn't.
                ["WhatsApp", data.whatsapp ? <a href={waLink(data.whatsapp)} target="_blank" rel="noopener noreferrer" className="font-mono text-[13px] text-mint hover:underline">{data.whatsapp}</a> : null],
                ["Phone", data.contact_phone ? <span className="font-mono text-[13px]">{data.contact_phone}</span> : null],
                ["Contact form", data.contact_form_url ? <a href={data.contact_form_url} target="_blank" rel="noopener noreferrer" className="text-cyan hover:underline">open</a> : null],
                // Stored either as a full URL (company or person page) or as a bare company handle.
                // Through the same normaliser as the rest, so company/, in/ and a bare handle all
                // resolve the same way and a trailing slash or ?trk= cannot reach the label.
                ["LinkedIn", socialUrl(data.linkedin, "linkedin") ? (
                  <a href={socialUrl(data.linkedin, "linkedin")!}
                    target="_blank" rel="noopener noreferrer" className="text-cyan hover:underline">
                    {socialLabel(data.linkedin, "linkedin")}
                  </a>
                ) : null],
                ["Instagram", social(data.instagram, "instagram", data.instagram_followers)],
                ["Facebook", social(data.facebook, "facebook", data.facebook_followers)],
                ["TikTok", social(data.tiktok, "tiktok", null)],
              ]} />

              <Card title="Payments & shipping" fields={[
                ["Payments", chips(data.payments).length ? <Chips items={chips(data.payments)} tone="mint" /> : null],
                ["Shipping", chips(data.shipping_providers).length ? <Chips items={chips(data.shipping_providers)} tone="cyan" /> : null],
                ["Free shipping", data.free_shipping == null ? null : data.free_shipping ? "Yes" : "No"],
                ["Logistics apps", chips(data.logistics_apps).length ? <Chips items={chips(data.logistics_apps)} /> : null],
              ]} />

              <Card title="Store" fields={[
                ["Built by", data.builtBy ? (
                  <span className="flex items-center justify-end gap-1.5">
                    {data.builtBy.website
                      ? <a href={data.builtBy.website} target="_blank" rel="noopener noreferrer" className="text-cyan hover:underline">{data.builtBy.name}</a>
                      : <span className="text-cream/85">{data.builtBy.name}</span>}
                    <span className="text-[11px] text-cream/40">{builderSourceLabel(data.builtBy.source)}{!data.builtBy.confirmed ? " · unconfirmed" : ""}</span>
                  </span>
                ) : null],
                ["Category", data.category],
                ["Theme", data.theme],
                ["Activity", data.platform === "woocommerce" && data.activity_tier ? <TierBadge tier={data.activity_tier} score={data.activity_score} /> : null],
                [data.platform?.toLowerCase() === "magento" ? "Magento version" : "Woo version", data.platform === "woocommerce" || data.platform?.toLowerCase() === "magento" ? data.platform_version : null],
                ["Hosting", isOpenSource(data.platform) && data.hosting_provider ? `${data.hosting_provider}${data.hosting_asn ? ` · AS${data.hosting_asn}` : ""}` : null],
              ]} />

              {data.brands && data.brands.brands.length > 0 && (
                <Card title="Brands stocked">
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {data.brands.brands.map((b) => (
                      <a key={b.key} href={`/brands/${encodeURIComponent(b.key)}`}
                        title={b.source === "site" ? `Named on this store's homepage. Every store selling ${b.vendor}` : `Every store selling ${b.vendor}`}
                        className="inline-flex items-baseline gap-1 rounded-full border border-orange/20 bg-orange/[0.06] px-2 py-0.5 text-xs text-cream/80 transition hover:border-orange/50 hover:text-cream">
                        {b.vendor}{b.products > 0 && <span className="font-mono text-[10px] text-cream/40">{b.products}</span>}
                      </a>
                    ))}
                    {data.brands.total > data.brands.brands.length && (
                      <span className="px-1 py-0.5 font-mono text-[11px] text-cream/35">+{data.brands.total - data.brands.brands.length} more</span>
                    )}
                  </div>
                </Card>
              )}

              {(stack.length > 0 || dnsTools.length > 0) && (
                <Card title="Apps & tech">
                  <div className="space-y-1.5 pt-1">
                    {stack.length > 0 && <Chips items={stack} tone="lilac" start />}
                    {/* Outlined = seen only in the store's DNS (SPF, DKIM, verification records): a tool it
                        sends mail through or has an account with, which the page itself doesn't load. */}
                    {dnsTools.length > 0 && <Chips items={dnsTools} tone="outline" start title="Seen in the store's DNS records" />}
                    {dnsTools.length > 0 && <p className="text-[11px] text-cream/35">Outlined: seen in DNS records only</p>}
                  </div>
                </Card>
              )}

              <Card title="Email & domain" fields={[
                ["Email provider", data.dns?.emailProvider ? emailProviderLabel(data.dns.emailProvider, data.domain) : null],
                ["Verified accounts", data.dns?.verified.length ? <Chips items={data.dns.verified} tone="cyan" /> : null],
                ["DNS checked", data.dns && (data.dns.emailProvider || data.dns.verified.length) ? <span className="font-mono text-[13px]">{fmtDate(data.dns.checkedAt)}</span> : null],
              ]} />

              <Card title="Timeline" fields={[
                ["Launched", fmtLaunch(data.launched_at, data.launched_source)],
                ["First product", fmtDate(data.first_product_at)],
                ["Discovered", fmtDate(data.discovered_at)],
                ["First seen", fmtDate(data.first_seen)],
              ].map(([l, v]) => [l, v ? <span className="font-mono text-[13px]">{v}</span> : null] as Field)} />
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

/** CrUX ranks are log10 BUCKETS, not exact positions — label them "top N". */
function rankLabel(rank: number): string {
  if (rank >= 1_000_000) return "top 1M";
  if (rank >= 1_000) return `top ${rank / 1_000}k`;
  return `top ${rank}`;
}
/** "202608" -> "Aug '26" — the freshness of the RANKING, not of our record. */
function monthLabel(m: string): string {
  if (!/^\d{6}$/.test(m)) return m;
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[Number(m.slice(4, 6)) - 1] ?? m.slice(4, 6)} '${m.slice(2, 4)}`;
}
