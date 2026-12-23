#!/usr/bin/env node
/** fill-basics — a name and an email for leads found before ai-enrich kept them (lib/store-basics.mjs).
 *
 *  Discovery stores the domain as the name, and until 2026-12-23 nothing replaced it, so 59% of ZA leads
 *  had no real name. New stores are now filled by ai-enrich on arrival; this is the one-off for the rest.
 *  Picks live, published stores whose name is blank or just the domain, plus Shopify stores with no email,
 *  newest first. 1–4 small pages each, through the proxy fleet named in STORE_PROBE_PROXY_FILE.
 *
 *    STORE_PROBE_PROXY_FILE=… node --env-file=.env.local scripts/fill-basics.mjs --dry --limit 200
 *    STORE_PROBE_PROXY_FILE=… node --env-file=.env.local scripts/fill-basics.mjs [--country ZA,KE,NG] [--conc 30] [--max-gb 15]
 *
 *  Resumable: every store it got an answer from is in --results, and is skipped next time. It only ever
 *  replaces a stand-in name and a blank email; hand-edited fields are locked by the table's own trigger.
 */
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { storeBasics, isStandInName } from "./lib/store-basics.mjs";
import { loadProxies, pickProxy, fetchText, closeAgents } from "./lib/proxy-fetch.mjs";
import { fetchGuard } from "./lib/fetch-guard.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const DRY = process.argv.includes("--dry");
const COUNTRIES = arg("--country", "ZA,KE,NG").toUpperCase().split(",");
const LIMIT = Number(arg("--limit", 0)) || null;
const CONC = Number(arg("--conc", 30));
const MAX_BYTES = Number(arg("--max-gb", 15)) * 1e9;
const RESULTS = arg("--results", "logs/fill-basics.jsonl");
const REST_MS = 10 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const host = (d) => d.toLowerCase().replace(/^www\./, "").replace(/\/.*$/, "");

async function main() {
  const pool = loadProxies();
  if (!pool.length) throw new Error("no proxies: set STORE_PROBE_PROXY_FILE (this many pages must not go out on a home line)");
  const done = new Set();
  if (fs.existsSync(RESULTS)) for (const l of fs.readFileSync(RESULTS, "utf8").split("\n")) { try { done.add(JSON.parse(l).d); } catch { /* half-written last line */ } }
  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 2, idle_timeout: 20, connection: { statement_timeout: 120000, lock_timeout: 5000 } });
  try {
    const all = await sql`
      SELECT domain, platform, name, coalesce(contact_email, email, '') <> '' AS has_email FROM imported_stores
      WHERE published AND country = ANY(${COUNTRIES}) AND activity_tier IS DISTINCT FROM 'not_a_store'
        AND coalesce(live_status, 'active') = 'active'
        AND (lower(btrim(coalesce(name, ''))) IN ('', lower(domain), 'www.' || lower(domain))
             OR (platform = 'Shopify' AND coalesce(contact_email, email, '') = ''))
      ORDER BY created_at DESC, domain`;
    const rows = all.filter((r) => !done.has(r.domain)).slice(0, LIMIT ?? undefined);
    console.log(`fill-basics: ${rows.length.toLocaleString()} of ${all.length.toLocaleString()} to do (${COUNTRIES}) · ${CONC} in flight · ${pool.length} proxies${DRY ? " · DRY" : ""}`);
    if (!DRY) fs.mkdirSync(path.dirname(RESULTS), { recursive: true });
    const out = DRY ? null : fs.createWriteStream(RESULTS, { flags: "a" });

    let next = 0, bytes = 0, stop = null, restUntil = 0, reqs = 0;
    const st = { seen: 0, opened: 0, named: 0, emailed: 0, throttled: 0, written: 0 };
    let batch = [], lines = [], writing = Promise.resolve();
    const flush = () => (writing = writing.then(async () => {
      const b = batch, l = lines; batch = []; lines = [];
      if (DRY) return;
      if (b.length) {
        b.sort((x, y) => (x.domain < y.domain ? -1 : 1));
        for (let attempt = 1; ; attempt++) {
          try {
            const r = await sql`
              UPDATE imported_stores i SET
                name = CASE WHEN x.name IS NOT NULL AND lower(btrim(coalesce(i.name, ''))) IN ('', lower(i.domain), 'www.' || lower(i.domain)) THEN x.name ELSE i.name END,
                email = coalesce(nullif(i.email, ''), x.email)
              FROM jsonb_to_recordset(${JSON.stringify(b)}::text::jsonb) AS x(domain text, name text, email text)
              WHERE i.domain = x.domain`;
            st.written += r.count; break;
          } catch (e) {
            if (attempt >= 8) { stop ??= `database: ${e.message}`; return; }   // not recorded as done: retried next run
            await sleep(3000 * attempt);
          }
        }
      }
      if (l.length) out.write(l.join("\n") + "\n");
    }));

    const guard = fetchGuard(), t0 = Date.now();
    const report = () => console.log(`  ${new Date().toISOString().slice(5, 16)} ${st.seen.toLocaleString()} · ${(st.seen / ((Date.now() - t0) / 1000)).toFixed(1)}/s · opened ${st.opened} · names ${st.named} · emails ${st.emailed} · 429 ${st.throttled} · written ${st.written} · ${(bytes / 1e9).toFixed(2)}GB in ${reqs} pages`);
    const worker = async () => {
      while (!stop && next < rows.length) {
        while (!stop && Date.now() < restUntil) await sleep(2000);
        const row = rows[next++];
        if (!row) return;
        let limited = false;
        const get = async (url) => {
          for (let i = 0; i < 2; i++) {   // a null is usually a dead proxy
            const r = await fetchText(url, { proxy: pickProxy(pool), timeoutMs: 15000, maxBytes: 1_500_000 });
            reqs++;
            if (r) { bytes += r.wireBytes ?? 0; if (r.status === 429) limited = true; return r; }
          }
          return null;
        };
        const home = await get(`https://${host(row.domain)}/`);
        const g = guard(home?.status ?? 0);
        if (g.act === "rest" && Date.now() >= restUntil) { restUntil = Date.now() + REST_MS; console.log(`  ! ${g.why}: resting 10 minutes`); }
        if (g.act === "stop") stop ??= `${g.why}, again after three rests`;
        if (bytes >= MAX_BYTES) stop ??= "data limit reached";
        st.seen++;
        let found = { name: null, email: null };
        if (home?.status === 200) {
          st.opened++;
          found = await storeBasics({ domain: row.domain, platform: row.platform, html: home.text, get, needName: isStandInName(row.name, row.domain), needEmail: !row.has_email });
        }
        if (limited) st.throttled++;
        if (found.name) st.named++;
        if (found.email) st.emailed++;
        if (found.name || found.email) batch.push({ domain: row.domain, ...found });
        if (DRY && st.seen <= 40) console.log(`  ${row.domain} · ${home?.status ?? "no answer"} · ${found.name ?? "-"} · ${found.email ?? "-"}`);
        if (home && home.status !== 429 && home.status < 500 && !limited) lines.push(JSON.stringify({ d: row.domain, s: home.status, n: found.name, e: !!found.email }));
        if (batch.length >= 100 || lines.length >= 400) await flush();
        if (st.seen % 1000 === 0) report();
      }
    };
    await Promise.all(Array.from({ length: CONC }, worker));
    await flush();
    if (out) await new Promise((r) => out.end(r));
    report();
    console.log(stop ? `■ stopped: ${stop}` : "✓ finished");
  } finally { closeAgents(); await sql.end({ timeout: 5 }); }
}
main().then(() => process.exit(0), (e) => { console.error("fill-basics failed:", e.message); process.exit(1); });
