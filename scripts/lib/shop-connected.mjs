/** Is there still a shop behind a name that points at Shopify?
 *
 *  When a merchant closes a shop, or disconnects its domain, the DNS usually stays as it was. Shopify then has
 *  no certificate for the name and refuses the secure connection, so every https lane sees plain silence: the
 *  same thing a slow proxy or a timeout looks like. Plain http tells them apart. A name with no shop behind it
 *  gets a 409 carrying "error code: 1001"; an open shop redirects to https.
 *
 *  Measured 2026-12-04 through the proxies: 0 of 150 open shops were refused, against about 140 of 150 leads
 *  that meta-liveness had only ever recorded as "unreachable". A handful of the refused ones still redirect on
 *  plain http. Those have a certificate fault, not a closed shop, which is why the 409 is required. */
import { onShopify, resolveStore } from "./dns-state.mjs";

const TRIES = 3;

/** One host over plain http → "refused" (no shop here) | "answers" | null (we did not get a reading).
 *  `get(url)` resolves to { status, text } or null. 407 is our own proxy turning us away, so it is no reading. */
async function plain(host, get) {
  for (let i = 0; i < TRIES; i++) {
    const r = await get(`http://${host}/`);
    if (!r || r.status === 407 || r.status === 429 || r.status >= 500) continue;
    return r.status === 409 && /\b1001\b/.test(r.text ?? "") ? "refused" : "answers";
  }
  return null;
}

const twinOf = (host) => (/^www\./i.test(host) ? host.slice(4) : `www.${host}`);

/** For a host that was silent over https and points at Shopify:
 *    "not_connected" — no shop on this name, nor on its www/bare twin
 *    "open_at_twin"  — no shop on this name, but the twin answers (the shop is open, we hold the wrong spelling)
 *    null            — not shown either way; treat it as ordinary silence */
export async function shopConnection(host, get, lookup = twinDns) {
  if (await plain(host, get) !== "refused") return null;
  const twin = twinOf(host);
  const dns = await lookup(twin);
  if (dns === "gone") return "not_connected";
  if (dns === "off_shopify") return "open_at_twin";
  if (dns !== "shopify") return null;
  const t = await plain(twin, get);
  return t === "refused" ? "not_connected" : t === "answers" ? "open_at_twin" : null;
}

async function twinDns(host) {
  const { ips, failed } = await resolveStore(host, undefined, { exact: true });
  if (!ips.length) return failed ? "unknown" : "gone";
  return onShopify(ips) ? "shopify" : "off_shopify";
}
