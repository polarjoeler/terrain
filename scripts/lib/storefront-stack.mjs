/**
 * What a store runs, read from ONE homepage's HTML: theme, add-ons/plugins, third-party tech,
 * subscription tools, Shopify app signals, and the cleaned page text we bank for free re-mining.
 *
 * Shared by deep-enrich (its own homepage fetch) and contact-enrich (which fetches the same
 * homepage as the first page of every contact crawl). Before 2026-12-02 only deep-enrich read
 * the stack, so a store the contact crawl had already fetched was fetched AGAIN by the deep lane
 * — 26.5k visible-Africa Shopify stores at the time — and both lanes draw on the same per-IP
 * Shopify-edge budget. Reading the stack wherever the page is already in hand costs no request.
 *
 * Pure functions, no network, no DB.
 */
import { platformAddons } from "./platform-addons.mjs";

// WordPress/Woo theme + plugins live in asset paths. Works for any WP-based store.
export const wpTheme = (h) => { const m = h.match(/wp-content\/themes\/([a-z0-9_-]+)/i); return m ? m[1].toLowerCase() : null; };

// Shopify prints its theme on every storefront page:
//   Shopify.theme = {"name":"edgars-theme\/master","id":…,"schema_name":"Impulse","schema_version":"7.4.0",…}
// `schema_name` is the theme PRODUCT (Dawn, Impulse, Minimog) — what a lead buyer filters on.
// `name` is whatever the merchant called their copy ("Updated copy of Updated copy of Dawn"), used
// only when schema_name is missing and the name is a clean theme-name shape.
export function shopifyTheme(h) {
  const m = h.match(/Shopify\.theme\s*=\s*(\{[^}]*\})/);
  if (!m) return null;
  const field = (k) => (m[1].match(new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`)) || [])[1]?.replace(/\\\//g, "/").trim() || null;
  const schema = field("schema_name");
  if (schema) return schema.slice(0, 60);
  const name = field("name");
  return name && /^[A-Za-z][A-Za-z0-9 &'.-]{1,24}$/.test(name) ? name : null;
}

// Shopify app signals, two shapes:
//  - App embeds / theme app extensions load assets from
//      cdn.shopify.com/extensions/<extension-uuid>/<handle-or-version>/assets/…
//    The uuid is stable per app across every store that installs it; the handle is often (not
//    always) readable ("pushowl-365", "all-in-one-discount-70"). Trailing "-<build>" is stripped.
//  - ScriptTag apps are listed in the storefront's asyncLoad `var urls = [...]`, one URL per app,
//    usually on the vendor's own host (cdn.nfcube.com = Instafeed). Some are proxied through
//    cdn.shopify.com/proxy/<hash>/<vendor-host>/… — the vendor host is the part after the hash.
// Returned RAW ("embed:<uuid>:<handle>", "script:<host>") — naming them is a separate dictionary
// step, so a better dictionary can be re-applied later without refetching (fetch once, read forever).
// Measured 2026-12-02 on 14 top ZA Shopify stores: these signals number ~73% of the apps StoreLeads
// lists for the same stores; the rest load only on product/cart pages or have no storefront code.
const SCRIPT_HOST_SKIP = /(^|\.)(shopify\.com|shopifycdn\.net|shopifycloud\.com|shop\.app|myshopify\.com|googletagmanager\.com|google-analytics\.com|facebook\.net|cloudfront\.net)$/i;
export function shopifyAppSignals(h) {
  const src = h.replace(/\\\//g, "/");
  const embeds = new Map(); // uuid -> first readable handle ("" when only version folders were seen)
  for (const m of src.matchAll(/\/extensions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/"'\s]+)\//gi)) {
    const handle = /^\d+(\.\d+)*$/.test(m[2]) ? "" : m[2].toLowerCase().replace(/-\d+$/, "");
    const uuid = m[1].toLowerCase();
    if (!embeds.get(uuid)) embeds.set(uuid, handle);
  }
  const out = new Set([...embeds].map(([uuid, handle]) => `embed:${uuid}:${handle}`));
  const urls = (src.match(/var urls\s*=\s*\[([^\]]*)\]/) || [, ""])[1];
  for (const m of urls.matchAll(/(?:https?:)?\/\/([^/"\s]+)(\/[^"\s]*)?/gi)) { // protocol-relative too ("//cdn.shopify.com/proxy/…")
    let host = m[1].toLowerCase();
    if (host === "cdn.shopify.com" && m[2]?.startsWith("/proxy/")) host = (m[2].split("/")[3] || "").toLowerCase();
    if (host && !SCRIPT_HOST_SKIP.test(host)) out.add(`script:${host}`);
  }
  return [...out].sort();
}

// Add-on/module slugs — NOT WordPress-only. WP/Woo expose plugins under wp-content/plugins; PrestaShop
// and Drupal expose modules under /modules/<slug>/ (read only for those platforms — the path is too
// generic to trust blind). Third-party apps (Klaviyo, Gorgias, …) are caught cross-platform by TECH_FP
// into `technologies`, so every CMS gets its marketing/reviews/support stack regardless.
export function cmsPlugins(h, platform) {
  const out = new Set();
  for (const m of h.matchAll(/wp-content\/plugins\/([a-z0-9_-]+)/gi)) out.add(m[1].toLowerCase());
  const p = (platform || "").toLowerCase();
  if (p.includes("presta") || p.includes("drupal")) {
    for (const m of h.matchAll(/\/modules\/([a-z][a-z0-9_-]{2,40})\//gi)) out.add(m[1].toLowerCase());
  }
  return [...out];
}

// Generic third-party tech/app fingerprints (script hosts + vendor strings) — platform-agnostic.
export const TECH_FP = [
  [/klaviyo/i, "Klaviyo"], [/mailchimp|list-manage\.com/i, "Mailchimp"], [/omnisend/i, "Omnisend"],
  [/yotpo/i, "Yotpo"], [/judge\.?me|judgeme/i, "Judge.me"], [/\bloox\b/i, "Loox"], [/okendo/i, "Okendo"],
  [/gorgias/i, "Gorgias"], [/\btidio\b/i, "Tidio"], [/intercom/i, "Intercom"], [/zendesk/i, "Zendesk"],
  [/hotjar/i, "Hotjar"], [/googletagmanager|gtag\(/i, "Google Tag Manager"], [/connect\.facebook\.net|fbevents/i, "Meta Pixel"],
  [/elementor/i, "Elementor"], [/woocommerce/i, "WooCommerce"], [/cdn\.shopify\.com/i, "Shopify"],
  [/payfast/i, "PayFast"], [/yoco/i, "Yoco"], [/paystack/i, "Paystack"], [/peach\s*payments|peachpayments/i, "Peach Payments"],
];
export const techFingerprints = (h) => TECH_FP.filter(([re]) => re.test(h)).map(([, name]) => name);

// Subscription tech fingerprints (same vendors as derive/detect — a hit names the tool).
const SUB_FP = [
  [/woocommerce[-_]subscriptions/i, "Woo Subscriptions"], [/yith[-_]woocommerce[-_]subscription/i, "YITH Subscriptions"],
  [/\bsubscriptio\b|sumo[-_]?subscriptions?/i, "Woo Subscriptions"], [/appstle/i, "Appstle"],
  [/rechargecdn|rechargepayments|recharge[-_]subscription/i, "Recharge"], [/boldapps\.net|bold[-_]subscriptions?/i, "Bold"],
  [/skio\.com|skio[-_]subscription/i, "Skio"], [/loop[-_]subscriptions?/i, "Loop"], [/smartrr/i, "Smartrr"],
  [/sealsubscriptions|seal[-_]subscription/i, "Seal"], [/paywhirl/i, "PayWhirl"], [/ordergroove/i, "Ordergroove"],
];
const SUB_WORDS = /subscription box(es)?|subscribe (?:&|and) save|\bsubscription service\b|monthly (?:box|delivery|supply)|\bauto[-\s]?ship\b/i;
export function subTools(h) {
  const t = new Set(SUB_FP.filter(([re]) => re.test(h)).map(([, name]) => name));
  if (!t.size && SUB_WORDS.test(h)) t.add("Subscription (described)");
  return [...t];
}

// Cleaned visible text for the banked blob — strip scripts/styles/tags, collapse whitespace.
export function homepageText(h) {
  return h.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/gi, " ").replace(/\s+/g, " ").trim().slice(0, 6000);
}

export const union = (existing, found) => {
  const e = (existing || "").split(";").map((s) => s.trim()).filter(Boolean);
  return [...new Set([...e, ...found])];
};

/**
 * Everything one homepage says about the stack. `extraPlugins` lets a caller add add-ons it read
 * with a further request (deep-enrich's Odoo /website/info list).
 */
export function readStack(html, { platform = null, domain = "", extraPlugins = [] } = {}) {
  const addons = platformAddons(html, domain);
  return {
    theme: wpTheme(html) || shopifyTheme(html) || addons.theme || null,
    plugins: [...new Set([...cmsPlugins(html, platform), ...addons.plugins, ...extraPlugins])],
    tech: techFingerprints(html),
    subs: subTools(html),
    appSignals: shopifyAppSignals(html),
    text: homepageText(html),
  };
}

/**
 * Merge a reading into a store's current values. Non-destructive, as deep-enrich always was:
 * theme fills only when empty (never clobber an imported value), lists UNION with what is there.
 * app_signals is ours alone (no import writes it), so it is REPLACED: it is the latest reading.
 */
export function mergeStack(row, s) {
  return {
    theme: row.theme || s.theme || null,
    plugins: union(row.plugins, s.plugins),
    technologies: union(row.technologies, s.tech),
    subscription_tools: union(row.subscription_tools, s.subs),
    app_signals: s.appSignals,
    homepage_text: s.text || null,
  };
}

const joinOrNull = (a) => (a.length ? a.join(";") : null);
export { joinOrNull };
