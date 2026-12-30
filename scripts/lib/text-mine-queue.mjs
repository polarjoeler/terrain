// The search that picks which stores text-mine.mjs reads next, and the check that the job is still working.

const TEXT = "COALESCE(NULLIF(homepage_text,''), NULLIF(contact_text,''))";

/**
 * With countries, the sort is on an expression so Postgres looks the countries up in
 * idx_is_live_universe (~13s for all of Africa). On the bare column it walks
 * idx_is_textmine_queue, one list for the whole world, past millions of stores with no saved text:
 * that passed the 2-minute limit and failed nearly every run from 2026-12-09.
 * octet_length reads a text's stored size; length() has to load and unpack the text itself.
 */
export function queueSql(countries, limit) {
  for (const c of countries) if (!/^[A-Z]{2}$/.test(c)) throw new Error(`not a country code: ${c}`);
  return `SELECT domain, ${TEXT} AS text FROM imported_stores
    WHERE published AND (live_status IS NULL OR live_status NOT IN ('dead','migrated'))
      AND octet_length(${TEXT}) > 400 AND text_mined_at IS NULL
      ${countries.length ? `AND country = ANY(ARRAY[${countries.map((c) => `'${c}'`).join(",")}])` : ""}
    ORDER BY ${countries.length ? "(estimated_monthly_sales + 0)" : "estimated_monthly_sales"} DESC NULLS LAST
    LIMIT ${Number(limit)}`;
}

/**
 * Healthy = this machine's last run that read some stores, or found none left, was recent enough.
 * Runs that achieve nothing are recorded separately, so they can't pass for working ones.
 * Ages are in minutes, null = never. A run lasts up to 2h and the next starts 2h later, so 8h is
 * at least two misses.
 */
export function textMineHealth({ okAge, okNote, failAge, failNote }, limit = 60 * 8) {
  const ago = (m) => (m == null ? "never" : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`);
  const failing = failAge != null && (okAge == null || failAge < okAge);
  return { ok: okAge != null && okAge <= limit,
    detail: `last good run ${ago(okAge)} (limit ${limit / 60}h)`
      + (failing ? ` · ${(failNote ?? "failed").slice(0, 160)} (${ago(failAge)})` : okNote ? ` · ${okNote}` : "") };
}
