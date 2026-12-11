// Which address a lane may save as imported_stores.email, for the lanes that write it without the
// contact crawl: ai-enrich (homepage HTML), render-enrich (rendered mailto: links) and
// import-storeleads (a vendor's address list). Each picks its candidates its own way, but every
// candidate passes importedEmail(), the same rule contact-enrich applies, so a vendor, placeholder
// or malformed address is skipped and the next candidate gets its turn.
// Always pass the store's domain as stored, path included: for selar.com/m/<seller> the host is the
// marketplace.
import { importedEmail, pathHosted } from "../contact-enrich.mjs";
import { revealEmails } from "./email-reveal.mjs";

const bare = (d) => String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
const onDomain = (email, storeDomain) => {
  const host = email.split("@")[1], sd = bare(storeDomain);
  return host === sd || host.endsWith("." + sd) || sd.endsWith("." + host);
};
// A malformed %-sequence throws; the raw text then fails the address check on its own.
const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

// Freemail on a homepage is the risky case: theme markup and footers carry other people's addresses
// (developer credits, the theme vendor), which is why the contact crawl only trusts freemail found on
// a contact/about page. Here it is accepted only when the mailbox names the store
// (luxeglow16@gmail.com on luxeglow.co.za), the commonest real pattern in KE/NG.
const HOMEPAGE_FREEMAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|icloud|aol|protonmail|proton|zoho|gmx|telkomsa|vodamail|mweb|iafrica|absamail)\./i;
const TLDISH = new Set(["com", "net", "org", "co", "za", "ke", "ng", "jp", "io", "biz", "info",
  "africa", "myshopify", "site", "app", "dev", "web", "www", "shop", "store", "online"]);
// Generic shop words: "shop" in shopgirl@gmail.com and shopnow.co.za is not a brand match.
const WEAK = new Set(["shop", "store", "online", "the", "and", "official", "africa", "mall", "market",
  "buy", "sales", "info", "hello", "home", "best", "new", "global", "world", "boutique", "fashion"]);

/** The store's brand as letters only, from every meaningful label: "luxe-glow.co.za" → luxeglow, luxe, glow. */
function brandStems(domain) {
  const out = new Set();
  for (const label of bare(domain).split(".")) {
    if (label.length < 3 || TLDISH.has(label)) continue;
    const flat = label.replace(/[^a-z]/g, "");
    if (flat.length >= 4 && !WEAK.has(flat)) out.add(flat);
    for (const p of label.split(/[-_]/)) { const q = p.replace(/[^a-z]/g, ""); if (q.length >= 4 && !WEAK.has(q)) out.add(q); }
  }
  return [...out];
}

/** A freemail mailbox that names the store. Containment only: a looser shared-letters rule matched
 *  strangers (beautyqueen@ on glowbeauty.co.za). */
export function brandMatches(local, storeDomain) {
  const l = String(local).toLowerCase().replace(/[^a-z]/g, "");
  if (l.length < 4) return false;
  return brandStems(storeDomain).some((b) => l.includes(b) || (b.includes(l) && l.length >= 5));
}

/** Homepage HTML → the store's address: own domain first, else a freemail mailbox that names the store.
 *  Within each, mailto: and JSON-LD before body text. Cloudflare-hidden and entity-encoded addresses
 *  are read too (email-reveal.mjs). Every candidate passes importedEmail(), the shared rule. */
export function homepageEmail(html, storeDomain) {
  if (pathHosted(storeDomain)) return null;   // the page fetched is the marketplace's homepage
  const text = revealEmails(html);
  const found = [...text.matchAll(/mailto:([^"'?]+)/gi), ...text.matchAll(/"email"\s*:\s*"([^"]+)"/gi),
    ...text.matchAll(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)];
  let free = null;
  for (const m of found) {
    const e = importedEmail(decode(m[1]), storeDomain);
    if (!e) continue;
    if (onDomain(e, storeDomain)) return e;
    if (!free && HOMEPAGE_FREEMAIL.test(e) && brandMatches(e.split("@")[0], storeDomain)) free = e;
  }
  return free;
}

// Read the address out of the href: merchants write "Email us: shop@gmail.com" or list two there.
const ADDRESS = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g;
const BIG_FREEMAIL = /@(gmail|yahoo|hotmail|outlook)\./;

/** mailto: targets from a rendered page → own domain first, then a company address, then freemail. */
export function renderedEmail(mailtos, storeDomain) {
  if (pathHosted(storeDomain)) return null;
  const ok = mailtos.flatMap((m) => decode(m).match(ADDRESS) ?? []).map((m) => importedEmail(m, storeDomain)).filter(Boolean);
  return ok.find((e) => onDomain(e, storeDomain)) ?? ok.find((e) => !BIG_FREEMAIL.test(e)) ?? ok[0] ?? null;
}

/** A vendor's separated address list → the first one that can be the merchant's. */
export function firstListedEmail(list, storeDomain, sep = ":") {
  for (const raw of String(list || "").split(sep)) {
    const e = importedEmail(raw, storeDomain);
    if (e) return e;
  }
  return null;
}
