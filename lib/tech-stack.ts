/**
 * Canonical "what tech does this store run" — the one place that merges our three
 * provenance-split columns into a single deduped, display-ready stack.
 *
 *   apps          Shopify App Store installs, stored as raw apps.shopify.com/<slug> URLs
 *                 (often concatenated). SHOPIFY-ONLY — a non-Shopify store has none by
 *                 definition, so reading `apps` alone reads ~0% there. That emptiness is
 *                 not a coverage gap; it is the wrong column.
 *   technologies  cross-platform JS / vendor fingerprints (Klaviyo, Gorgias, Meta Pixel…),
 *                 already clean names, ';'-separated. Filled for ~56% Shopify / ~89% non-Shopify.
 *   plugins       add-ons read from the storefront's own markup, ';'-separated. Non-Shopify only:
 *                 WP/Woo/PrestaShop slugs (wp-content/plugins/<slug>, /modules/<slug>), OpenCart
 *                 extension slugs, Magento Vendor_Module names, and Wix / Odoo app names as shown.
 *
 * A non-Shopify store's entire stack lives in technologies+plugins. Any surface that reads
 * `apps` on its own (a drawer section, a facet, a coverage metric, an onboarding agent
 * querying the DB) will wrongly conclude the store has no apps. Read THIS instead.
 */

type TechRow = { apps?: string | null; technologies?: string | null; plugins?: string | null };

import { appList } from "./apps-canon.ts";

/** Plugin slugs that are navigation, not add-ons. */
const APP_SKIP = new Set(["partners", "collections", "browse", "categories", "stores"]);

const titleCase = (slug: string) =>
  slug.split(/[-_]/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

const split = (raw: string | null | undefined) =>
  (raw ?? "").split(";").map((s) => s.trim()).filter(Boolean);

/** apps column → clean app names. Both feeder forms (app-store links and listing names), via the
 *  one canonicaliser the customer table uses (lib/apps-canon.ts), so the drawer and the table agree.
 *  The old version kept the links and dropped every name once a row had a single link — which a row
 *  now does whenever the storefront reader adds an app to an imported list. */
export function appNames(raw: string | null | undefined): string[] {
  return appList(raw);
}

/** technologies column — already human names; pass through. */
export function techNames(raw: string | null | undefined): string[] {
  return split(raw);
}

/** Plugin slugs → readable names. Already-cased names pass through (Wix "Fera Reviews"); a Magento
 *  module keeps its vendor (Klevu_Search → "Klevu Search"). */
export function pluginNames(raw: string | null | undefined): string[] {
  return split(raw).filter((s) => s.length >= 3 && !APP_SKIP.has(s.toLowerCase()))
    .map((s) => (/[A-Z ]/.test(s) ? s.replace(/_/g, " ") : titleCase(s)));
}

/**
 * The store's whole stack as one deduped, display-ready list — apps, then cross-platform
 * tech, then plugins. Case/space/punctuation-insensitive de-dup so "WooCommerce" (tech) and
 * "woocommerce" (plugin) collapse to one chip.
 */
export function normalizeTechStack(row: TechRow): string[] {
  const seen = new Map<string, string>();
  for (const name of [...appNames(row.apps), ...techNames(row.technologies), ...pluginNames(row.plugins)]) {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (key && !seen.has(key)) seen.set(key, name);
  }
  return [...seen.values()];
}

export const hasTech = (row: TechRow): boolean => normalizeTechStack(row).length > 0;
