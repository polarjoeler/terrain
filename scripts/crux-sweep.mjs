/**
 * crux-sweep — find the world's stores we don't hold, from every CrUX country list.
 *
 * Measured 2026-11-18: the union of all 238 CrUX country lists is 13.56M sites, about 3.5M of them
 * stores (Woo ~1.9M, Shopify ~840k, then PrestaShop/Ecwid/Squarespace/Wix/Magento/OpenCart). We
 * held 85% of the Shopify ones but only 7% of the Woo and 2% of everything else. ingest-ranked.mjs
 * already does this for one market at a time; this is the same classifier over every market at
 * once, built to run for days on one machine.
 *
 * Two steps:
 *
 *   --build   Read every country list in a directory (cc.csv.gz, or cc/<month>.csv.gz), keep each
 *             site's best rank, drop what imported_stores already holds and the obvious non-stores
 *             (gov/edu/adult/global blocklist), and write a TSV of candidates: Africa first, then
 *             best rank. Country comes from evidence crux-country.mjs already trusts:
 *               a country-code domain              → that country      country_source 'cctld'
 *               clearly best-ranked in ONE list    → that country      'crux-home'
 *               tied at the top across lists       → none              'crux-global'
 *
 *   (run)     For each candidate: DNS first, free and outside every rate budget. A site in a hosted
 *             commerce platform's own range (Shopify's 23.227.38.0/24, BigCommerce, Ecwid, YouCan…,
 *             the shared table in lib/hosted-platforms.json) is a store on that platform: no page is
 *             fetched. That keeps Shopify's edge off this machine's IP entirely. A site that doesn't
 *             resolve is dead. Everything else gets ONE homepage GET (capped at 128KB, our normal UA,
 *             no retries past one redirect chain) through lib/storefront-classify.mjs.
 *
 * The page that proved a store is a store also says what it runs, so theme, add-ons, tools and an email
 * are saved from it (up to the 128KB we read). Before 2026-12-21 they were thrown away.
 *
 * Stores land published=false, source='crux-sweep', with crux_rank and the country above, exactly
 * like every bulk import. confirm-other-cms treats 'crux-sweep' like 'crux-ranked' (country and
 * platform need evidence before anything publishes), and WooCommerce rows flow into woo-checkout,
 * which reads their gateways and currency. Non-stores are NOT written to the database: every verdict
 * goes to a local JSONL results file, which is also the resume point. Keep it for next month's delta.
 *
 *   node --max-old-space-size=8192 --env-file=.env.local scripts/crux-sweep.mjs --build ~/crux/202609 --month 202609 --out ~/crux/candidates.tsv
 *   node --env-file=.env.local scripts/crux-sweep.mjs --in ~/crux/candidates.tsv --results ~/crux/results.jsonl --month 202609 [--concurrency 48] [--limit N] [--dry]
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import readline from "node:readline";
import { createGunzip } from "node:zlib";
import { Resolver } from "node:dns/promises";
import postgres from "postgres";
import { fetchText, closeAgents } from "./lib/proxy-fetch.mjs";
import { classify, nonStoreDomain } from "./lib/storefront-classify.mjs";
import { loadHostedPlatforms, matchHosted } from "./lib/hosted-platforms.mjs";
import { readStack, mergeStack, joinOrNull } from "./lib/storefront-stack.mjs";
import { homepageEmail } from "./lib/store-email.mjs";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const MONTH = arg("--month", "202609");
const DRY = has("--dry");

const AFRICA = new Set("DZ AO BJ BW BF BI CV CM CF TD KM CG CD CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW".split(" "));
// Country-code endings sold as generic names — not evidence of where a site is (same list as crux-country.mjs).
const VANITY = new Set("io co me tv ai cc ws fm gg to sh ly so la st gl vc ag nu tk ml ga cf gq gs su ac im eu asia".split(" "));
const ccOf = (host) => {
  const tld = host.slice(host.lastIndexOf(".") + 1);
  if (tld.length !== 2 || VANITY.has(tld)) return null;
  return tld === "uk" ? "GB" : tld.toUpperCase();
};
/** "https://www.Shop.co.za:443" → { domain: "shop.co.za", origin: "https://www.shop.co.za" } */
const parseOrigin = (o) => {
  const m = /^(https?):\/\/([^/:]+)/i.exec(o.trim());
  if (!m) return null;
  const host = m[2].toLowerCase().replace(/\.$/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || !host.includes(".")) return null;
  return { domain: host.replace(/^www\./, ""), origin: `${m[1].toLowerCase()}://${host}` };
};

/* ---- build ---------------------------------------------------------------------------------- */
async function build() {
  const dir = arg("--build");
  const out = arg("--out", path.join(dir, "candidates.tsv"));
  const files = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && /^[a-z]{2}\.csv\.gz$/.test(e.name)) files.push([e.name.slice(0, 2).toUpperCase(), path.join(dir, e.name)]);
    else if (e.isDirectory() && /^[a-z]{2}$/.test(e.name) && fs.existsSync(path.join(dir, e.name, `${MONTH}.csv.gz`))) files.push([e.name.toUpperCase(), path.join(dir, e.name, `${MONTH}.csv.gz`)]);
  }
  if (!files.length) throw new Error(`no cc.csv.gz country lists in ${dir}`);
  // 13.5M sites: a Map to an index plus typed arrays, not an object per site.
  //
  // Where a site is "from" can't be read off the raw rank: CrUX ranks are buckets (1k, 5k, 10k, 50k…)
  // and a small country's whole list is a few thousand sites, so pluto.tv sits in São Tomé's top
  // 1,000 but only America's top 5,000. Each rank is read relative to its list's size instead, and a
  // country is kept only when the site places at least twice as high there as in any other list.
  const idx = new Map();
  const origins = [];
  const CAP = 16_000_000;
  const rel1 = new Float32Array(CAP).fill(2), rel2 = new Float32Array(CAP).fill(2);
  const bestRank = new Int32Array(CAP), bestCc = new Uint16Array(CAP);
  const ccs = files.map(([cc]) => cc);
  for (const [k, [, file]] of files.entries()) {
    const rows = [];
    const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) {
      const c = line.lastIndexOf(",");
      const rank = Number(line.slice(c + 1));
      if (rank) rows.push([line.slice(0, c), rank]);       // skips the header
    }
    const size = rows.length;
    for (const [o, rank] of rows) {
      const p = parseOrigin(o);
      if (!p) continue;
      let i = idx.get(p.domain);
      if (i === undefined) { i = origins.length; idx.set(p.domain, i); origins.push(p.origin); }
      const rel = Math.min(1, rank / size);
      if (rel < rel1[i]) {
        if (bestCc[i] !== k || rel1[i] === 2) rel2[i] = rel1[i];
        rel1[i] = rel; bestCc[i] = k; bestRank[i] = rank; origins[i] = p.origin;
      } else if (rel < rel2[i] && bestCc[i] !== k) rel2[i] = rel;
    }
    if ((k + 1) % 40 === 0) console.log(`  ${k + 1}/${files.length} lists · ${idx.size.toLocaleString()} sites`);
  }
  console.log(`union: ${idx.size.toLocaleString()} sites across ${files.length} lists`);

  const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1, connection: { statement_timeout: 120000 } });
  let held = 0, last = "";
  try {
    for (;;) {
      const rows = await sql`SELECT domain FROM imported_stores WHERE domain > ${last} ORDER BY domain LIMIT 100000`;
      if (!rows.length) break;
      for (const r of rows) if (idx.delete(String(r.domain).toLowerCase().replace(/^www\./, ""))) held++;
      last = rows[rows.length - 1].domain;
    }
  } finally { await sql.end({ timeout: 5 }); }

  const outRows = [];
  let blocked = 0;
  for (const [domain, i] of idx) {
    if (nonStoreDomain(domain)) { blocked++; continue; }
    const tld = ccOf(domain);
    const [cc, src] = tld ? [tld, "cctld"] : rel1[i] * 2 <= rel2[i] ? [ccs[bestCc[i]], "crux-home"] : ["", "crux-global"];
    outRows.push([domain, origins[i], bestRank[i], cc, src]);
  }
  outRows.sort((a, b) => (AFRICA.has(b[3]) - AFRICA.has(a[3])) || a[2] - b[2]);
  // Streamed: millions of rows run past V8's maximum string length as one join.
  const ws = fs.createWriteStream(out);
  for (let k = 0; k < outRows.length; k += 50000) ws.write(outRows.slice(k, k + 50000).map((r) => r.join("\t")).join("\n") + "\n");
  await new Promise((res, rej) => ws.end((e) => (e ? rej(e) : res())));
  const africa = outRows.filter((r) => AFRICA.has(r[3])).length;
  console.log(`✓ ${outRows.length.toLocaleString()} candidates → ${out}  (already held ${held.toLocaleString()} · blocklisted ${blocked.toLocaleString()} · Africa ${africa.toLocaleString()} first)`);
}

/** What the homepage says the store runs, as column values. All null for a store named by DNS alone. */
export function stackOf(html, platform, domain) {
  const none = { theme: null, plugins: null, tech: null, subs: null, signals: null, apps: null, email: null };
  if (!html) return none;
  const m = mergeStack({ apps: null, app_signals: null }, readStack(html, { platform, domain }));
  return { theme: m.theme, plugins: joinOrNull(m.plugins), tech: joinOrNull(m.technologies), subs: joinOrNull(m.subscription_tools),
    signals: joinOrNull(m.app_signals), apps: m.apps ?? null, email: homepageEmail(html, domain) };
}

/* ---- sweep ---------------------------------------------------------------------------------- */
async function sweep() {
  const IN = arg("--in");
  const RESULTS = arg("--results", IN.replace(/\.tsv$/, "") + ".results.jsonl");
  const CONC = Number(arg("--concurrency", 48));
  const LIMIT = Number(arg("--limit", 0));
  const MAX_BYTES = Number(arg("--max-bytes", 131072));
  const table = loadHostedPlatforms();

  // A site counts as done once it has a verdict. "unreachable" only counts the second time: Lucy's
  // Rain line drops out now and then (one 3,000-site test lost half its fetches, the next lost 6%),
  // so a single miss is retried on the next pass instead of being written off.
  const done = new Set(), missedOnce = new Set();
  if (fs.existsSync(RESULTS)) {
    const rl = readline.createInterface({ input: fs.createReadStream(RESULTS), crlfDelay: Infinity });
    for await (const line of rl) {
      const m = /"d":"([^"]+)","v":"([a-z_]+)"/.exec(line);
      if (!m) continue;
      if (m[2] !== "unreachable" || missedOnce.has(m[1])) done.add(m[1]); else missedOnce.add(m[1]);
    }
  }
  const sql = DRY ? null : postgres(process.env.DATABASE_URL, { prepare: false, max: 2, idle_timeout: 30, connect_timeout: 30,
    connection: { statement_timeout: 60000, lock_timeout: 10000 } });
  const resOut = DRY ? null : fs.createWriteStream(RESULTS, { flags: "a" });

  const st = { seen: 0, dead: 0, dnsStore: 0, store: 0, custom: 0, notStore: 0, closed: 0, net: 0, throttled: 0, written: 0, bytes: 0 };
  const byPlat = new Map();
  const pending = [];   // stores waiting for the batched insert
  let lines = [];       // verdicts read since the last insert — written to the results file only once it lands
  const flush = async () => {
    const b = pending.splice(0), l = lines; lines = [];
    if (DRY) return;
    if (b.length) {
      const col = (k) => b.map((x) => x[k]);
      // A dropped line also drops the DB connection: wait it out instead of losing the run.
      const insert = () => sql`
        INSERT INTO imported_stores (domain, country, country_source, platform, hosting_provider, published, source, crux_rank, crux_rank_month, payments,
                                     theme, plugins, technologies, subscription_tools, app_signals, apps, email, discovered_at)
        SELECT d, nullif(c, ''), cs, p, nullif(h, ''), false, 'crux-sweep', r, ${MONTH}, nullif(pay, ''),
               theme, plugins, tech, subs, signals, apps, email, now()
          FROM unnest(${col("domain")}::text[], ${col("cc")}::text[], ${col("csrc")}::text[], ${col("platform")}::text[],
                      ${col("host")}::text[], ${col("rank")}::int[], ${col("pay")}::text[],
                      ${col("theme")}::text[], ${col("plugins")}::text[], ${col("tech")}::text[], ${col("subs")}::text[],
                      ${col("signals")}::text[], ${col("apps")}::text[], ${col("email")}::text[])
            AS t(d, c, cs, p, h, r, pay, theme, plugins, tech, subs, signals, apps, email)
        ON CONFLICT (domain) DO NOTHING`;
      let r;
      for (let attempt = 1; ; attempt++) {
        try { r = await insert(); break; }
        catch (e) {
          if (attempt >= 20) throw e;
          console.log(`  ! insert failed (${e.code || e.message}); retry ${attempt}/20 in 30s`);
          await new Promise((res) => setTimeout(res, 30_000));
        }
      }
      st.written += r.count;
    }
    if (l.length) resOut.write(l.join("\n") + "\n");
  };
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { if (!stopping) { stopping = true; console.log(`\n${sig}: finishing in-flight sites and writing results…`); } });

  // Stream the candidate file instead of holding millions of rows. Two passes: fresh sites first,
  // then the first-strike "unreachable" pool. That pool (~308k by 12-01) genuinely fails ~45% of the
  // time (403/429/timeouts); taken first, it tripped the adaptive backoff down to 2 workers and the
  // sweep sat on it for days before reaching a single new site.
  const open = () => readline.createInterface({ input: fs.createReadStream(IN), crlfDelay: Infinity })[Symbol.asyncIterator]();
  let it = open(), pass = 1;
  let taken = 0;
  const next = async () => {
    for (;;) {
      if (stopping || (LIMIT && taken >= LIMIT)) return null;
      const { value, done: end } = await it.next();
      if (end) {
        if (pass === 1 && missedOnce.size) {
          pass = 2; it = open();
          console.log(`  fresh pass done: retrying ${missedOnce.size.toLocaleString()} first-strike unreachable sites`);
          continue;
        }
        return null;
      }
      const [domain, origin, rank, cc, csrc] = value.split("\t");
      if (!domain || done.has(domain)) continue;
      if (pass === 1 ? missedOnce.has(domain) : !missedOnce.has(domain)) continue;
      taken++;
      return { domain, origin, rank: Number(rank), cc, csrc };
    }
  };
  let reading = Promise.resolve();
  const take = () => (reading = reading.then(next));      // one reader at a time

  const t0 = Date.now();
  const record = (c, v, extra = {}) => { lines.push(JSON.stringify({ d: c.domain, v, ...extra })); };
  const keep = (c, platform, how, pay = "", host = "", html = "") => {
    pending.push({ domain: c.domain, cc: c.cc, csrc: c.csrc, platform, host, rank: c.rank, pay, ...stackOf(html, platform, c.domain) });
    byPlat.set(platform, (byPlat.get(platform) || 0) + 1);
    if (DRY && pending.length <= 60) console.log(`  ✓ ${c.domain.padEnd(38)} ${platform.padEnd(14)} ${how}  ${c.cc || "-"} (${c.csrc}) rank ${c.rank}`);
  };

  // A healthy sample of the web fails ~10-20% of fetches. Far more than that means our line is
  // choking (11-19: 48 parallel fetches took Lucy's Rain line from 6% to 73% failures, and 78% of
  // those "unreachable" sites loaded fine at low load). So the parallelism adapts: halve it and
  // rest 30s when >35% of the last 200 fetches fail, add one worker back per clean window (<20%).
  const recent = [];
  let active = Math.min(CONC, 8), pauseUntil = 0, backoffs = 0, exhausted = false;
  const noteFetch = (failed) => {
    recent.push(failed ? 1 : 0);
    if (recent.length < 200) return;
    const rate = recent.reduce((a, b) => a + b, 0) / recent.length;
    recent.length = 0;
    if (rate > 0.35) {
      active = Math.max(2, Math.floor(active / 2)); pauseUntil = Date.now() + 30_000; backoffs++;
      console.log(`  ! ${(rate * 100).toFixed(0)}% of last 200 fetches failed: down to ${active} workers, resting 30s (backoff ${backoffs})`);
    } else if (rate < 0.2 && active < CONC) active++;
  };
  const worker = async (w) => {
    const dns = new Resolver({ timeout: 3000, tries: 2 });
    dns.setServers(w % 2 ? ["1.1.1.1", "8.8.8.8"] : ["8.8.8.8", "1.1.1.1"]);
    // Fetch through the same public resolver: the system one (router or Tailscale) takes 4-5s per fresh
    // name at this parallelism and getaddrinfo gives up, so ~35% of live sites read as unreachable (12-01).
    const lookup = (h, o, cb) => { dns.resolve4(h).then((a) => a.length ? (o && o.all ? cb(null, a.map((x) => ({ address: x, family: 4 }))) : cb(null, a[0], 4)) : cb(Object.assign(new Error("ENOTFOUND " + h), { code: "ENOTFOUND" })), cb); };
    for (;;) {
      while (!exhausted && !stopping && (Date.now() < pauseUntil || w >= active)) await new Promise((r) => setTimeout(r, 2000));
      const c = await take();
      if (!c) { exhausted = true; break; }
      const host = new URL(c.origin).hostname;
      const [ips, cnames] = await Promise.all([
        dns.resolve4(host).catch((e) => (e.code === "ENOTFOUND" || e.code === "ENODATA" ? [] : null)),
        dns.resolveCname(host).catch(() => []),
      ]);
      st.seen++;
      const hosted = ips ? matchHosted(table, host, cnames, ips) : null;
      if (ips && !ips.length && !cnames.length) { st.dead++; record(c, "dead"); }
      else if (hosted?.kind === "commerce") {
        // A store on that platform, named by DNS alone (the evidence confirm-other-cms looks for).
        st.dnsStore++; keep(c, hosted.name, "dns", "", hosted.name); record(c, "store", { p: hosted.name, how: "dns" });
      } else {
        const r = await fetchText(c.origin + "/", { timeoutMs: 12000, maxBytes: MAX_BYTES, redirects: 3, lookup });
        noteFetch(!r);
        if (!r) { st.net++; record(c, "unreachable"); }
        else if (r.status === 429) { st.throttled++; }      // not recorded: next run retries it
        else if (r.status >= 400) { st.closed++; record(c, "closed", { s: r.status }); }
        else {
          st.bytes += r.text.length;
          const v = classify(r.text);
          if (v.verdict === "store" || v.verdict === "custom") {
            v.verdict === "custom" ? st.custom++ : st.store++;
            // A builder named by DNS stays the platform's evidence for confirm-other-cms.
            keep(c, v.platform, "http", v.gateways.join("; "), hosted && hosted.name === v.platform ? hosted.name : "", r.text);
            record(c, v.verdict, { p: v.platform });
          } else { st.notStore++; record(c, "not_store", hosted ? { p: hosted.name } : {}); }
        }
      }
      if (pending.length >= 100 || lines.length >= 1000) await flush();
      if (st.seen % 2000 === 0) {
        const s = (Date.now() - t0) / 1000;
        console.log(`  ${st.seen.toLocaleString()} · ${(st.seen / s).toFixed(1)}/s · stores: dns ${st.dnsStore} · http ${st.store} · custom ${st.custom} | not_store ${st.notStore} · dead ${st.dead} · closed ${st.closed} · unreachable ${st.net} · 429 ${st.throttled} · written ${st.written} · ${active} workers · ${(st.bytes / 1e9).toFixed(2)}GB`);
      }
    }
  };
  console.log(`crux-sweep: ${IN} · ${done.size.toLocaleString()} already done · concurrency ${CONC} · DIRECT · ≤${Math.round(MAX_BYTES / 1024)}KB/page${DRY ? " · DRY" : ""}`);
  try {
    await Promise.all(Array.from({ length: CONC }, (_, w) => worker(w)));
    await flush();
  } finally {
    resOut?.end();
    closeAgents();
    await sql?.end({ timeout: 5 });
  }
  const s = (Date.now() - t0) / 1000;
  console.log(`\n✓ ${stopping ? "Stopped" : "Done"}${DRY ? " (dry, nothing written)" : ""}. ${st.seen.toLocaleString()} sites in ${Math.round(s)}s (${(st.seen / s).toFixed(1)}/s) · stores ${st.dnsStore + st.store + st.custom} (dns ${st.dnsStore}, http ${st.store}, custom ${st.custom}) · not_store ${st.notStore} · dead ${st.dead} · closed ${st.closed} · unreachable ${st.net} · 429 ${st.throttled} · ${st.written} rows inserted`);
  console.log("by platform:", [...byPlat.entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p}=${n}`).join(", ") || "(none)");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) (has("--build") ? build() : sweep()).catch((e) => { console.error("crux-sweep failed:", e.message); process.exit(1); });
