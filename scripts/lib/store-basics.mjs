// What a new store says about itself: its name, and an address the merchant published. Used by ai-enrich,
// which already has every new store's homepage open, and by fill-basics.mjs for the stores found earlier.
//
// Why (2026-12-23, ZA/KE/NG Shopify stores found in the last 30 days): 9,602 of 9,629 had been opened by
// ai-enrich, 2 had a name other than their domain, and 14% had an email. On 134 such stores that opened,
// the page's own name tag or /meta.json named 129, and the two policy pages below took stores with any
// email from 15 to about 90. No policy page was refused; /pages/contact was (14 of 125), so it isn't read.
import { homepageEmail, brandMatches } from "./store-email.mjs";
import { importedEmail, pageText, pathHosted } from "../contact-enrich.mjs";
import { revealEmails } from "./email-reveal.mjs";

const bare = (d) => String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");

const NAMED = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", eacute: "é", reg: "®", trade: "™" };
const decode = (s) => {
  let out = String(s);
  for (let i = 0; i < 2; i++) {   // WordPress double-encodes: &amp;#8217;
    out = out.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (all, hex, dec, word) => {
      if (word) return NAMED[word.toLowerCase()] ?? all;
      const n = parseInt(hex ?? dec, hex ? 16 : 10);
      return n > 31 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : " ";
    });
  }
  return out;
};

// What a store is called before anyone names it, and what an error or parking page is called.
const NOT_A_NAME = /^(mi tienda|ma boutique|mon magasin|minha loja|mein (shop|laden)|il mio negozio|mijn winkel|my (online )?(store|shop|site|website|wordpress( site| website| blog)?|blog)( \d+)?|(online )?(store|shop|home|homepage|home ?page|index|welcome|website|site|blog|wordpress|shopify|woocommerce|wix|site title|untitled|default|test|demo|coming soon|opening soon|under construction|just a moment\.*|attention required!?.*|access denied|forbidden|(404 )?(page )?not found|error|loading\.*|null|undefined))$/i;

/** A usable display name, or null: decoded, one line, not a placeholder, not just the domain again. */
export function cleanName(raw, domain) {
  const n = decode(raw ?? "").replace(/\s+/g, " ").trim();
  if (n.length < 2 || n.length > 80 || !/[\p{L}\p{N}]/u.test(n) || /[<>{}]|https?:\/\//i.test(n)) return null;
  if (NOT_A_NAME.test(n)) return null;
  const d = bare(domain);
  return [d, `www.${d}`].includes(n.toLowerCase()) ? null : n;
}

const attr = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))?.slice(1).find((v) => v !== undefined);

const ORG = /^(WebSite|Organization|OnlineStore|Store|LocalBusiness|Corporation|[A-Z][A-Za-z]*Store)$/;
/** The site's or business's own name in its JSON-LD: WordPress SEO plugins publish it without og:site_name. */
function ldName(html, domain) {
  for (const m of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let j; try { j = JSON.parse(m[1]); } catch { continue; }
    for (const n of [j].flat().flatMap((x) => [x, ...[x?.["@graph"] ?? []].flat()])) {
      if (![n?.["@type"]].flat().some((t) => ORG.test(t))) continue;
      const name = typeof n.name === "string" ? cleanName(n.name, domain) : null;
      if (name) return name;
    }
  }
  return null;
}

/** The name the page gives itself: its og:site_name tag, else its JSON-LD. Shopify themes and the WordPress
 *  SEO plugins fill these with the store's own name; <title> isn't used, because it is usually a slogan
 *  ("Buy shoes online | …"). */
export function pageName(html, domain) {
  if (pathHosted(domain)) return null;   // selar.com/m/<seller>: the page names the marketplace
  for (const [tag] of String(html || "").matchAll(/<meta\b[^>]*>/gi)) {
    if ((attr(tag, "property") ?? attr(tag, "name"))?.toLowerCase() === "og:site_name") {
      const n = cleanName(attr(tag, "content"), domain);
      if (n) return n;
    }
  }
  return ldName(String(html || ""), domain);
}

/** Shopify's /meta.json carries the shop's name as the merchant typed it. */
export function metaJsonName(text, domain) {
  try { return cleanName(JSON.parse(text)?.name, domain); } catch { return null; }
}

// Privacy policies also print other people's addresses: the regulator to complain to, and the template's.
const NOT_THE_MERCHANT = /@(?:[a-z0-9-]+\.)*(?:inforegulator\.org\.za|justice\.gov\.za|odpc\.go\.ke|ndpc\.gov\.ng|nitda\.gov\.ng|ico\.org\.uk|shopify\.com|gdpr[a-z-]*\.[a-z.]+|termly\.io|iubenda\.com|google\.com|facebook\.com|meta\.com)$|^(?:popia|paia)?complaints@/i;
const FREEMAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|icloud|aol|protonmail|proton|zoho|gmx|telkomsa|vodamail|mweb|iafrica|absamail)\./i;

/** The merchant's address on their own policy page: the store's domain first, then freemail that names the
 *  store, then a company address, then other freemail. A policy page is the merchant's own statement of who
 *  to write to, so unlike the homepage it is trusted for freemail that doesn't name the store. */
export function policyEmail(html, domain) {
  if (pathHosted(domain)) return null;
  // Tags become spaces first: "a@b.co.za</a><br>Phone" otherwise reads as a@b.co.zaphone.
  const found = [];
  for (const [raw] of pageText(revealEmails(String(html || ""))).matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g)) {
    const e = importedEmail(raw.replace(/^[.\-]+/, ""), domain);
    if (e && !NOT_THE_MERCHANT.test(e) && !found.includes(e)) found.push(e);
  }
  const d = bare(domain), on = (e) => { const h = e.split("@")[1]; return h === d || h.endsWith(`.${d}`) || d.endsWith(`.${h}`); };
  return found.find(on) ?? found.find((e) => FREEMAIL.test(e) && brandMatches(e.split("@")[0], domain))
    ?? found.find((e) => !FREEMAIL.test(e)) ?? found[0] ?? null;
}

const isShopify = (platform, html) => /^shopify$/i.test(platform || "") || (!platform && /cdn\.shopify\.com|Shopify\.theme/.test(html));

/** Name and email for one store whose homepage is already open. `get(url)` → {status, text} | null.
 *  `needName` / `needEmail`: only ask for what is missing. At most 1 + 2 extra requests, Shopify only. */
export async function storeBasics({ domain, platform, html, get, needName = true, needEmail = true }) {
  const host = bare(domain);
  let name = needName ? pageName(html, domain) : null;
  let email = needEmail ? homepageEmail(html, domain) : null;
  if (!isShopify(platform, html) || pathHosted(domain)) return { name, email };
  if (needName && !name) {
    const r = await get(`https://${host}/meta.json`);
    if (r?.status === 200) name = metaJsonName(r.text, domain);
  }
  for (const p of ["privacy-policy", "contact-information"]) {
    if (!needEmail || email) break;
    const r = await get(`https://${host}/policies/${p}`);
    if (r?.status === 429) break;
    if (r?.status === 200) email = policyEmail(r.text, domain);
  }
  return { name, email };
}

/** True while a stored name is only a stand-in, so a real one may replace it. */
export const isStandInName = (name, domain) => {
  const n = String(name ?? "").trim().toLowerCase(), d = bare(domain);
  return !n || n === d || n === `www.${d}`;
};
