// Shopify's own record of a shop: its /meta.json. The only honest answer to "which country is this shop in".
//
// A storefront page can't answer it. `Shopify.country` and the active currency are the VISITOR's: with
// Shopify Markets on, the same shop says ZA to one address and IN to another. Read through the proxy fleet
// they filed foreign shops as South African (33 of the 34 newest checked, 2026-12-23).

const ALIAS = { GB: "UK" };         // lib/countries.ts uses UK; GB rows fall into region "Other"
export const normCountry = (c) => {
  if (typeof c !== "string" || !/^[A-Za-z]{2}$/.test(c)) return null;
  const u = c.toUpperCase();
  return ALIAS[u] ?? u;
};

/** A /meta.json answer from fetchText → {shop} | {miss, transient?, throttled?}. */
export function readShopRecord(r) {
  if (!r) return { miss: "unreachable", transient: true };
  if (r.status === 429) return { miss: "blocked_429", throttled: true };
  if (r.status === 402) return { miss: "frozen_402" };          // merchant stopped paying
  if (r.status === 403) return { miss: "blocked_403" };
  if (r.status >= 500) return { miss: `http_${r.status}`, transient: true };
  if (r.status !== 200) return { miss: `http_${r.status}` };
  if (!String(r.contentType ?? "").toLowerCase().includes("json")) return { miss: "html_at_meta" }; // off Shopify
  try {
    const d = JSON.parse(r.text);
    return d && typeof d === "object" && d.id ? { shop: d } : { miss: "json_no_id" };
  } catch { return { miss: "bad_json" }; }
}

/** Ask a shop for its record. www. can hard-404 meta.json while the apex serves it; a transient failure
 *  gets one more try (a different proxy: `fetchMeta` picks at random) before it counts. */
export async function shopRecord(domain, fetchMeta) {
  const once = async (host) => readShopRecord(await fetchMeta(`https://${host}/meta.json`));
  let r = await once(domain);
  if (r.transient) r = await once(domain);
  if (r.shop || r.throttled || !/^www\./i.test(domain)) return r;
  const apex = await once(domain.slice(4));
  return apex.shop ? apex : r;
}

/** A page served by a Shopify storefront (not one that merely embeds a buy button). */
export const isShopifyPage = (html) => /\bShopify\.(shop|theme|country)\s*=/.test(String(html || ""));
