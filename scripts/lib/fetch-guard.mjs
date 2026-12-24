/**
 * When should a long crawl rest, or stop? Watches the last WINDOW answers for two kinds of trouble:
 *   · Shopify saying 429 → we are going too fast. Rest, and stop altogether if it keeps happening.
 *     The answer is always to slow down, never to change how a request looks.
 *   · most fetches getting no answer at all → our side is broken (proxy plan used up, line down).
 *     Going on would write good stores off as unreachable.
 * Pure: feed it answers, it returns "ok", "rest" or "stop".
 */
export function fetchGuard({ window = 300, max429 = 0.05, maxNet = 0.6, rests = 3 } = {}) {
  let seen = 0, throttled = 0, net = 0, strikes = 0;
  return (status) => {
    seen++;
    if (status === 429) throttled++;
    if (!status) net++;
    if (seen < window) return { act: "ok" };
    const r429 = throttled / seen, rNet = net / seen;
    seen = throttled = net = 0;
    if (r429 <= max429 && rNet <= maxNet) { strikes = 0; return { act: "ok" }; }
    strikes++;
    const why = r429 > max429 ? `${Math.round(r429 * 100)}% rate-limited` : `${Math.round(rNet * 100)}% got no answer`;
    return { act: strikes > rests ? "stop" : "rest", why };
  };
}

/**
 * For a job where being refused is normal: stop only once going on is nearly pointless, over 80% of the
 * last 100 STORES refused or silent (pass 429 for either, 200 for any answer). Count stores, not requests,
 * because a refused store is asked several times. catalog-enrich, December 2026: its main step loses 45%
 * of stores and is worth finishing; its fingerprint step lost 80-92%.
 */
export const futileGuard = () => fetchGuard({ window: 100, max429: 0.8, rests: 0 });
