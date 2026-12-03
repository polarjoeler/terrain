// Which address a lane may save as imported_stores.email, for the lanes that write it without the
// contact crawl: ai-enrich (homepage HTML), render-enrich (rendered mailto: links) and
// import-storeleads (a vendor's address list). Each picks its candidates its own way, but every
// candidate passes importedEmail(), the same rule contact-enrich applies, so a vendor, placeholder
// or malformed address is skipped and the next candidate gets its turn.
// Always pass the store's domain as stored, path included: for selar.com/m/<seller> the host is the
// marketplace.
import { importedEmail, pathHosted } from "../contact-enrich.mjs";

const bare = (d) => String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
const onDomain = (email, storeDomain) => {
  const host = email.split("@")[1], sd = bare(storeDomain);
  return host === sd || host.endsWith("." + sd) || sd.endsWith("." + host);
};
// A malformed %-sequence throws; the raw text then fails the address check on its own.
const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

/** Homepage HTML → the first address on the store's own domain, mailto: links before body text. */
export function homepageEmail(html, storeDomain) {
  if (pathHosted(storeDomain)) return null;   // the page fetched is the marketplace's homepage
  const found = [...html.matchAll(/mailto:([^"'?]+)/gi), ...html.matchAll(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)];
  for (const m of found) {
    const e = importedEmail(decode(m[1]), storeDomain);
    if (e && onDomain(e, storeDomain)) return e;
  }
  return null;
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
