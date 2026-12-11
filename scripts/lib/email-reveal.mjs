// Addresses a page hides from a plain text scan, written back into the HTML as plain text so every
// extractor (contact-enrich's crawl, ai-enrich's homepage read) sees them with its own rules.
//
// - Cloudflare Email Address Obfuscation: `data-cfemail="…"` and `/cdn-cgi/l/email-protection#…`.
//   Common on WordPress/Woo behind Cloudflare; the visible text is "[email protected]". In the
//   2026-11-18 backfill sample it was 5 of the 7 addresses found (e.g. orders@leroymerlin.co.za).
// - HTML-entity-encoded `@` and `.` in body copy: info&#64;shop&#46;co.za.
// - JSON-LD `"email": "mailto:…"`: the mailto: prefix is stripped so the text scan reads it.
//
// Pure string work, no network. Appending (rather than replacing in place) keeps document order for
// the plain addresses and never breaks markup a later step still parses.

/** Cloudflare's scheme: hex string, the first byte is the XOR key for the rest. */
export function decodeCfEmail(hex) {
  if (!/^[0-9a-f]{4,}$/i.test(hex || "") || hex.length % 2) return null;
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return /^[^@\s<>"']+@[^@\s<>"']+\.[a-z]{2,24}$/i.test(out) ? out : null;
}

/** Every Cloudflare-hidden address on the page, decoded, in document order. */
export function cfEmails(html) {
  const out = [];
  for (const m of String(html || "").matchAll(/data-cfemail=["']([0-9a-f]+)["']|email-protection#([0-9a-f]+)/gi)) {
    const e = decodeCfEmail(m[1] || m[2]);
    if (e && !out.includes(e)) out.push(e);
  }
  return out;
}

/** The page with entity-encoded addresses made literal and Cloudflare-hidden ones appended as mailto: links. */
export function revealEmails(html) {
  const s = String(html || "");
  const plain = s
    .replace(/&#0*64;|&#x0*40;|&commat;/gi, "@")
    .replace(/&#0*46;|&#x0*2e;|&period;/gi, ".")
    .replace(/"email"\s*:\s*"mailto:/gi, '"email":"');
  const hidden = cfEmails(s);
  return hidden.length ? `${plain}\n${hidden.map((e) => `<a href="mailto:${e}">`).join("")}` : plain;
}
