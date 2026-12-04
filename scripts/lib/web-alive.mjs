/** Is the site behind a non-Shopify lead still there? Read from one homepage answer. Pure, no network.
 *
 *  Non-Shopify liveness was DNS only (focus-liveness): a domain that still resolves is "active" even when the
 *  page is a hosting company's "Account Suspended" or has answered 500 for months. Sampled 2026-12-03, 900
 *  random visible non-Shopify leads: clearly gone = 1% ZA, 3% KE, 3% NG. */

import { pageState, platformHomeRedirect } from "./storefront-gateways.mjs";

/** Text only a registrar's, reseller's or host's own page carries. Trusted only on a near-empty page: a real
 *  shop can mention "domain for sale" in a blog post, but then it has thousands of words around it. */
const PARKED = /(?:this )?domain (?:name )?(?:is|may be) (?:for sale|parked|available)|buy this domain|domain (?:has|name has) expired|renew (?:your|this) domain|account (?:has been )?suspended|website (?:is )?(?:currently )?(?:suspended|disabled)|this site has been suspended|contact your hosting provider|parked free|sedoparking|parkingcrew|hugedomains|bodis\.com|cgi-sys\/(?:suspendedpage|defaultwebpage)|apache is functioning normally|welcome to nginx|the store doesn.t exist/i;

export function visibleText(html) {
  return String(html ?? "").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
}

/** Failures that say the name or the server is really not there. Everything else (a timeout, a reset, a lapsed or
 *  mismatched certificate) is also what a slow or neglected shop looks like: on 2026-12-04, 3 of 23 sites that
 *  failed from Rex were open shops when read from Lucy's line. */
const NOT_THERE = /^(?:ENOTFOUND|ECONNREFUSED)$/;
/** Our resolver failing to answer. Says nothing about the site. */
const OUR_LOOKUP = /^(?:EAI_AGAIN|EAI_FAIL|ESERVFAIL|ETIMEOUT|EREFUSED)$/;

/** { status, html, url, domain } of the final answer, or { error } when nothing answered at all.
 *  The final URL matters: a lapsed ShopStar shop answers 200 with a "Coming soon" page at /suspended, and some
 *  platforms send a closed shop to their own marketing homepage.
 *  → { state, why }:  alive | unknown (a wall: says nothing either way) | gone (strong) | broken (may recover) */
export function judgeHome({ status = null, html = "", error = null, url = "", domain = "" }) {
  if (error) return { state: OUR_LOOKUP.test(error) ? "unknown" : NOT_THERE.test(error) ? "gone" : "broken", why: error };
  if (/\/suspended(\/|\?|$)|\/cgi-sys\/suspendedpage|\/account-?suspended/i.test(url)) return { state: "gone", why: "sent to a suspended page" };
  if (domain && platformHomeRedirect(domain, url)) return { state: "gone", why: "sent to the platform's own homepage" };
  const text = visibleText(html);
  // Checked before the status: a suspended account is served as 200, 403 and 503 alike.
  if (text.length < 2500 && PARKED.test(`${html.slice(0, 60000)}`)) return { state: "gone", why: "parked or suspended" };
  if ([401, 403, 405, 406, 409, 418, 429, 451].includes(status)) return { state: "unknown", why: `HTTP ${status}` };
  if (status === 402) return { state: "broken", why: "HTTP 402" };
  if (status === 404 || status === 410) return { state: "broken", why: `HTTP ${status}` };
  if (status >= 500) return { state: "broken", why: `HTTP ${status}` };
  if (pageState({ status, url, text: html }) === "holding") return { state: "unknown", why: "coming soon page" };
  if (domain && url && !sameSite(domain, url)) return { state: "unknown", why: "sends visitors to another site" };
  return { state: "alive", why: `HTTP ${status}` };
}

const bare = (h) => h.toLowerCase().replace(/^www\./, "");
function sameSite(domain, url) {
  let host; try { host = bare(new URL(url).hostname); } catch { return true; }
  const own = bare(domain);
  return host === own || host.endsWith(`.${own}`) || own.endsWith(`.${host}`);
}

/** Consecutive misses before `dead`. No such name, a refused connection or a registrar's page needs the two every
 *  other lane uses. A timeout, a bad certificate, a server error or a missing homepage needs three: shops do come
 *  back from those. */
export const missesNeeded = (state) => (state === "gone" ? 2 : 3);
/** Days between two looks at a failing site, so one outage can't supply both misses. */
export const RETRY_DAYS = 5;

/** One batch = at most RELOOKS sites that failed before, the rest from the ordinary queue. The outage check reads
 *  only the ordinary ones: sites that failed last time mostly fail again, and a batch full of them would look like
 *  our own line going down, stop the run, and come back first in the queue every time after. */
export const RELOOKS = 30;
export function mixBatches(rows, failedBefore, size = 100) {
  const again = rows.filter(failedBefore), fresh = rows.filter((r) => !failedBefore(r)), out = [];
  while (fresh.length || again.length) {
    const b = again.splice(0, Math.min(RELOOKS, size));
    out.push([...b, ...fresh.splice(0, size - b.length)]);
  }
  return out;
}
/** Can this batch be trusted? Needs enough ordinary sites to tell, and most of them must have answered.
 *  → "ok" | "outage" (stop: it is our line) | "too_few" (can't tell, so no failure counts) */
export function batchHealth(batch, failedBefore, maxSilent = 0.2) {
  const fresh = batch.filter((r) => !failedBefore(r));
  if (fresh.length < 20) return "too_few";
  return fresh.filter((r) => r.got.error).length > maxSilent * fresh.length ? "outage" : "ok";
}
