// The revenue figures the ballpark model has already settled on, so new stores can be given the same ones.
//
// revenue-ballpark.mjs FITS the model: it re-derives every bucket's figure from the store counts of the day.
// Re-running it to price new stores would move everyone: ZA's level is a fixed share of the national market
// divided over our stores, so the more stores we find, the lower each one's figure. Between deliberate
// refits the figures are therefore frozen: a new store gets the figure its peers (same country, same CrUX
// traffic bucket) already carry.

export const MODEL = "ballpark_v6";
export const ZAR_PER_USD = 16.52;
export const BAND_K = 2;
export const BUCKETS = [1000, 5000, 10000, 50000, 100000, 500000, 1000000];
// Platforms that actually indicate a shop. Bare WordPress / Webflow are excluded deliberately.
export const COMMERCE = ["Shopify", "WooCommerce", "Magento", "PrestaShop", "BigCommerce", "Wix",
  "Squarespace", "Ecwid", "Shopware", "OpenCart", "storesjp", "colorme", "BASE", "makeshop",
  "EC-CUBE", "Cafe24", "Odoo", "adobe_commerce", "shopstar"];

// ZA's anchor-calibrated ladder as the last fit applied it (USD a month). A refit must update it.
export const ZA_LADDER = { 1000: 704046, 5000: 125477, 10000: 58662, 50000: 18226, 100000: 5156, 500000: 3669, 1000000: 3669, un: 683 };

export const fmtZ = (v) => (v >= 1e6 ? `R${+(v / 1e6).toFixed(v / 1e6 < 10 ? 1 : 0)}m` : `R${Math.round(v / 1e3)}k`);
const fmtD = (v) => `$${Math.round(v / 1000)}k`;

/** The figure each bucket's stores carry most often, from rows {bucket, usd, n} (bucket null = unranked).
 *  A bucket nobody is priced in takes the next one down: too low rather than invented. A better rank never
 *  gets a smaller figure than a worse one. */
export function ladderFrom(rows) {
  const best = {};
  for (const r of rows) {
    const b = r.bucket ?? "un";
    if (Number(r.usd) > 0 && (!best[b] || r.n > best[b].n)) best[b] = { usd: Number(r.usd), n: r.n };
  }
  const out = {};
  let below = 0;
  for (const b of ["un", ...[...BUCKETS].reverse()]) {
    const v = Math.max(best[b]?.usd ?? 0, below);
    if (v) out[b] = below = v;
  }
  return out;
}

/** The revenue columns for one store priced at `usd` a month. */
export function priced(country, bucket, usd) {
  const za = country === "ZA", zar = usd * ZAR_PER_USD;
  return {
    usd, low: Math.round(usd / BAND_K), high: Math.round(usd * BAND_K), zar: za ? Math.round(zar) : null,
    band: za ? `${fmtZ(zar / BAND_K)}-${fmtZ(zar * BAND_K)}` : `${fmtD(usd / BAND_K)}-${fmtD(usd * BAND_K)}`,
    confidence: !za ? "low" : bucket === 1000 ? "good" : bucket === 5000 || bucket === 10000 ? "medium" : "low",
  };
}
