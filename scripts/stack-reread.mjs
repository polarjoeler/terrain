#!/usr/bin/env node
/**
 * stack-reread — read theme, apps, tools (and a missing email) off the homepages of live stores
 * whose stack we never kept.
 *
 * WHY: ai-enrich visits every live store once, but only began keeping the stack on 2026-12-08. By
 * then ~2.8M live stores outside Africa had been visited and stamped done with nothing saved, so no
 * lane would ever go back for them (measured 2026-12-21).
 *
 * WHAT: one homepage GET per store through the Webshare fleet (STORE_PROBE_PROXY_FILE, required),
 * read with the deep scan's own reader (lib/storefront-stack.mjs). No LLM, no other page.
 * Writes theme, plugins, technologies, subscription_tools, app_signals, apps, and email when the store
 * has none. It never touches ai_enriched_at or deep_enriched_at (those lanes own their clocks), and a
 * row another lane filled in the meantime is left alone. Title and meta description go to the results
 * file, so a later description pass needs no second fetch.
 *
 * Measured 2026-12-21, 1,500 random stores: 4.75/s at 16 in flight, 11.9/s at 40, no Shopify 429s,
 * ~50KB each on the wire.
 *
 * SAFETY: --max-gb is a hard stop on data used, summed across runs from the results file (the fleet's
 * monthly allowance is shared with the payments, catalogue and country lanes). It rests, then stops,
 * if Shopify starts answering 429 or the proxies stop answering (lib/fetch-guard.mjs).
 *
 *   node --max-old-space-size=4096 --env-file=.env.local scripts/stack-reread.mjs --build ~/stack-reread/list.tsv
 *   node --env-file=.env.local scripts/stack-reread.mjs --in ~/stack-reread/list.tsv [--conc 40] [--max-gb 100] [--limit N] [--dry]
 *
 * Resumable: rerun the same command. Results live beside the list as <list>.results.jsonl.
 */
import fs from "node:fs";
import readline from "node:readline";
import postgres from "postgres";
import { loadProxies, pickProxy, fetchText, closeAgents } from "./lib/proxy-fetch.mjs";
import { readStack, mergeStack, joinOrNull } from "./lib/storefront-stack.mjs";
import { homepageEmail } from "./lib/store-email.mjs";
import { fetchGuard } from "./lib/fetch-guard.mjs";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DRY = has("--dry");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const connect = (max) => postgres(process.env.DATABASE_URL, { prepare: false, max, idle_timeout: 30, connect_timeout: 30,
  connection: { statement_timeout: 120000, lock_timeout: 5000, idle_in_transaction_session_timeout: 120000 } });

/* ---- build: every live, published store with no stack, best first -------------------------------- */
async function build(out) {
  const sql = connect(1);
  const rows = [];
  let last = "";
  try {
    for (;;) {
      const [page] = await sql`
        WITH p AS (SELECT * FROM store_work WHERE domain > ${last} ORDER BY domain LIMIT 200000)
        SELECT max(domain) last, count(*)::int n,
          array_agg(domain || E'\t' || (CASE WHEN has_traffic THEN 1 ELSE 0 END) || E'\t' || coalesce(score, -1) || E'\t' || country)
            FILTER (WHERE published AND live AND NOT not_store AND NOT has_tech AND deep_at IS NULL AND domain !~ '/') due
          FROM p`;
      if (!page.n) break;
      for (const r of page.due ?? []) rows.push(r.split("\t"));
      last = page.last;
      process.stdout.write(`\r  ${rows.length.toLocaleString()} due · at ${last.slice(0, 40).padEnd(40)}`);
    }
  } finally { await sql.end({ timeout: 5 }); }
  // Stores with real traffic first, then by our priority score, then stores whose country we know.
  rows.sort((a, b) => b[1] - a[1] || b[2] - a[2] || (b[3] ? 1 : 0) - (a[3] ? 1 : 0));
  const ws = fs.createWriteStream(out);
  for (let k = 0; k < rows.length; k += 50000) ws.write(rows.slice(k, k + 50000).map((r) => r[0]).join("\n") + "\n");
  await new Promise((res, rej) => ws.end((e) => (e ? rej(e) : res())));
  console.log(`\n✓ ${rows.length.toLocaleString()} stores → ${out}`);
}

/* ---- run ------------------------------------------------------------------------------------------ */
const TLS_OVERHEAD = 6000;   // handshake + headers per request, not in wireBytes
const PAGE_BYTES = 1_500_000;
const REST_MS = 10 * 60_000;

async function run(IN) {
  const RESULTS = `${IN}.results.jsonl`;
  const CONC = Number(arg("--conc", 40));
  const LIMIT = Number(arg("--limit", 0));
  const MAX_BYTES = Number(arg("--max-gb", 100)) * 1e9;
  const pool = loadProxies();
  if (!pool.length) { console.error("STORE_PROBE_PROXY_FILE is empty or unset; this lane only runs through the fleet."); process.exit(2); }

  // Resume: a store is done once answered; one that never answered gets a second chance on a rerun.
  const done = new Set(), missed = new Set();
  let used = 0;
  if (fs.existsSync(RESULTS)) {
    for await (const line of readline.createInterface({ input: fs.createReadStream(RESULTS), crlfDelay: Infinity })) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      used += r.b || 0;
      if (r.v !== "net" || missed.has(r.d)) done.add(r.d); else missed.add(r.d);
    }
  }
  const sql = connect(3);
  const out = DRY ? null : fs.createWriteStream(RESULTS, { flags: "a" });
  const st = { seen: 0, ok: 0, found: 0, theme: 0, apps: 0, email: 0, closed: 0, net: 0, throttled: 0, skipped: 0, written: 0, failed: 0 };
  let stop = null, restUntil = 0;
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { stop ??= s; });
  if (used >= MAX_BYTES) stop = "data limit already reached";

  /* writes: batches of 100, one at a time; a store's verdict is recorded only once its row landed */
  let rows = [], lines = [], writing = Promise.resolve();
  const flush = () => (writing = writing.then(async () => {
    const b = rows, l = lines; rows = []; lines = [];
    if (DRY) return;
    if (b.length) {
      b.sort((x, y) => (x.domain < y.domain ? -1 : 1));
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await sql`
            UPDATE imported_stores i SET
              theme = x.theme, plugins = x.plugins, technologies = x.technologies,
              subscription_tools = x.subscription_tools, app_signals = x.app_signals,
              apps = CASE WHEN x.set_apps THEN x.apps ELSE i.apps END,
              email = coalesce(nullif(i.email, ''), x.email)
            FROM jsonb_to_recordset(${JSON.stringify(b)}::text::jsonb) AS x(domain text, theme text, plugins text,
              technologies text, subscription_tools text, app_signals text, apps text, set_apps boolean, email text)
            WHERE i.domain = x.domain
              -- a lane that read the store since we picked it has fresher values than our merge
              AND coalesce(i.technologies, '') = '' AND i.app_signals IS NULL AND i.deep_enriched_at IS NULL`;
          st.written += r.count;
          break;
        } catch (e) {
          if (attempt >= 8) { st.failed += b.length; stop ??= `database: ${e.message}`; return; }   // verdicts not recorded: retried next run
          console.log(`  ! write failed (${e.code || e.message}), retry ${attempt}/7`);
          await sleep(3000 * attempt);
        }
      }
    }
    if (l.length) out.write(l.join("\n") + "\n");
  }));

  /* reads: the list in order, current row values fetched 500 at a time */
  const lineIt = readline.createInterface({ input: fs.createReadStream(IN), crlfDelay: Infinity })[Symbol.asyncIterator]();
  let buf = [], taken = 0, listDone = false;
  const refill = async () => {
    while (!buf.length && !listDone) {
      const doms = [];
      while (doms.length < 500) {
        const { value, done: end } = await lineIt.next();
        if (end) { listDone = true; break; }
        if (value && !done.has(value)) doms.push(value);
      }
      if (!doms.length) break;
      const got = await sql`
        SELECT domain, platform, theme, plugins, technologies, subscription_tools, apps, app_signals,
               coalesce(contact_email, email, '') <> '' has_email, description IS NULL no_desc
          FROM imported_stores WHERE domain = ANY(${doms}) AND published
           AND coalesce(live_status, 'active') NOT IN ('dead', 'migrated')
           AND coalesce(technologies, '') = '' AND app_signals IS NULL AND deep_enriched_at IS NULL`;
      const by = new Map(got.map((r) => [r.domain, r]));
      st.skipped += doms.length - by.size;
      buf = doms.map((d) => by.get(d)).filter(Boolean);
    }
  };
  let reading = Promise.resolve();
  const take = () => (reading = reading.then(async () => {
    if (stop || (LIMIT && taken >= LIMIT)) return null;
    if (!buf.length) await refill();
    const r = buf.shift() ?? null;
    if (r) taken++;
    return r;
  }));

  const guard = fetchGuard();
  const t0 = Date.now();
  const report = () => {
    const s = (Date.now() - t0) / 1000;
    console.log(`  ${new Date().toISOString().slice(5, 16)} ${st.seen.toLocaleString()} · ${(st.seen / s).toFixed(1)}/s · opened ${st.ok} · found ${st.found} (theme ${st.theme}, apps ${st.apps}, email ${st.email}) · closed ${st.closed} · no answer ${st.net} · 429 ${st.throttled} · filled meanwhile ${st.skipped} · written ${st.written} · ${(used / 1e9).toFixed(2)}GB`);
  };
  const worker = async () => {
    for (;;) {
      while (!stop && Date.now() < restUntil) await sleep(2000);
      const row = await take();
      if (!row) return;
      const get = () => fetchText(`https://${row.domain}/`, { proxy: pickProxy(pool), timeoutMs: 15000, maxBytes: PAGE_BYTES });
      let bytes = TLS_OVERHEAD;
      let p = await get();
      if (!p) { bytes += TLS_OVERHEAD; p = await get(); }      // usually a dead proxy, not a dead store
      bytes += p?.wireBytes ?? 0;
      used += bytes; st.seen++;
      const status = p?.status ?? 0;
      const g = guard(status);
      if (g.act === "rest" && Date.now() >= restUntil) { restUntil = Date.now() + REST_MS; console.log(`  ! ${g.why}: resting 10 minutes`); }
      if (g.act === "stop") stop ??= `${g.why}, again after three rests`;
      if (used >= MAX_BYTES) stop ??= `data limit reached (${(used / 1e9).toFixed(1)}GB)`;

      const line = { d: row.domain, v: "net", b: bytes };
      if (!status) st.net++;
      else if (status === 429) { st.throttled++; lines.push(JSON.stringify({ v: "429", b: bytes })); continue; }  // no domain: retried next run
      else if (status !== 200) { st.closed++; line.v = String(status); }
      else {
        st.ok++;
        const s = readStack(p.text, { platform: row.platform, domain: row.domain });
        const m = mergeStack(row, s);
        const email = row.has_email ? null : homepageEmail(p.text, row.domain);
        const some = m.theme || m.plugins.length || m.technologies.length || m.subscription_tools.length || m.app_signals.length || email;
        line.v = some ? "ok" : "none";
        if (some) {
          st.found++;
          if (s.theme) st.theme++;
          if (m.appsAdded.length) st.apps++;
          if (email) st.email++;
          rows.push({ domain: row.domain, theme: m.theme, plugins: joinOrNull(m.plugins), technologies: joinOrNull(m.technologies),
            subscription_tools: joinOrNull(m.subscription_tools), app_signals: joinOrNull(m.app_signals),
            apps: m.apps ?? null, set_apps: m.apps !== undefined, email });
          if (DRY && st.found <= 25) console.log(`  ✓ ${row.domain} · ${m.theme ?? "-"} · ${joinOrNull(m.technologies) ?? "-"} · apps +${m.appsAdded.length} · ${email ? "email" : "-"}`);
        }
        if (row.no_desc) {
          const t = (p.text.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || "").trim().slice(0, 160);
          const md = (p.text.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i)?.[1] || "").trim().slice(0, 300);
          if (t) line.t = t;
          if (md) line.m = md;
        }
      }
      lines.push(JSON.stringify(line));
      if (rows.length >= 100 || lines.length >= 400) await flush();
      if (st.seen % 2000 === 0) report();
    }
  };
  console.log(`stack-reread: ${IN} · ${done.size.toLocaleString()} done · ${(used / 1e9).toFixed(2)}GB used of ${MAX_BYTES / 1e9}GB · ${CONC} in flight · ${pool.length} proxies${DRY ? " · DRY" : ""}`);
  try {
    await Promise.all(Array.from({ length: CONC }, worker));
    await flush();
  } finally {
    if (out) await new Promise((r) => out.end(r));
    closeAgents();
    await sql.end({ timeout: 5 });
  }
  report();
  console.log(stop ? `■ stopped: ${stop}` : "✓ list finished");
}

(has("--build") ? build(arg("--build")) : arg("--in") ? run(arg("--in")) : Promise.reject(new Error("--build <file> or --in <file>")))
  .then(() => process.exit(0), (e) => { console.error("stack-reread failed:", e.message); process.exit(1); });
