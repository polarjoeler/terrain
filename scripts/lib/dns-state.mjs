/** Does a name resolve? Shared by the DNS liveness lanes, because each had its own copy of the same mistake:
 *  `catch {}` around the lookup, so a timeout on our side read as "this domain no longer exists" and counted
 *  toward (or, in dns-liveness and source-liveness, immediately wrote) `dead`.
 *
 *  Public DNS, not the machine's own resolver: Lucy's takes 4-5 s a name at this concurrency and gives up on
 *  about a third of them (measured 2026-12-01). */
import { Resolver } from "node:dns/promises";

const resolver = new Resolver({ timeout: 4000, tries: 2 });
resolver.setServers((process.env.LIVENESS_DNS || "8.8.8.8,1.1.1.1").split(","));

/** Only these say the NAME has no address. A timeout, SERVFAIL or refusal says our lookup failed. */
const NO_SUCH_NAME = new Set(["ENOTFOUND", "ENODATA"]);

/** → { ips, failed }. ips from the bare name, else www. `failed` = nothing found AND a lookup did not complete,
 *  so "no such name" was not shown. Callers must leave a `failed` store exactly as it was.
 *  `exact` asks about the name as given and never falls back to the other spelling. */
export async function resolveStore(domain, resolve4 = (h) => resolver.resolve4(h), { exact = false } = {}) {
  const bare = domain.replace(/^www\./, "");
  let failed = false;
  for (const h of exact ? [domain] : [bare, `www.${bare}`]) {
    try { const ips = await resolve4(h); if (ips.length) return { ips, failed: false }; }
    catch (e) { if (!NO_SUCH_NAME.has(e?.code)) failed = true; }
  }
  return { ips: [], failed };
}

export const onShopify = (ips) => ips.some((i) => i.startsWith("23.227.38."));

/** True when so many lookups failed that the fault is this machine's line, not the stores. */
export const dnsTrouble = (failed, total) => failed > 0.1 * total && failed > 20;
