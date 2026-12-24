// The traffic controller for the proxy fleet: who may use how much of it, right now.
//
// About fifteen jobs share one list of 100 proxies, each on its own timetable. Nothing decided between them,
// so a worldwide backlog could crowd out African leads and push everyone into rate limits (2026-12-24: a
// re-read and a country check together were refused within four minutes). Now each job has a priority, more
// important work takes its share first, and the rest use what is left.
//
// No server and no database: every job on this machine keeps one small file in DIR saying who it is and how
// much it wants, reads the others' every TICK_MS, and works out its own share by the same rule. A job that
// dies stops updating its file and is ignored after STALE_MS. fetchText (proxy-fetch.mjs) asks here before
// each proxied request, so a job needs no code of its own; it only needs a line in JOBS.
//
//   node scripts/proxy-lane.mjs status                 who is using the fleet now
//   PROXY_LANE=off · PROXY_SLOTS=48 · PROXY_TIER=1-4   switch off · total in flight · override a job's priority
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TIERS = { 1: "African leads correct", 2: "African leads complete", 3: "fresh and new stores", 4: "worldwide backlog" };
// Script name → priority. A script that isn't here gets 4: a new job has to claim its place.
export const JOBS = {
  "country-enrich": 1, "other-cms-payments": 1, "checkout-probe": 1, "checkout-watch": 1, "checkout-browser": 1,
  "fill-basics": 2, "contact-enrich": 2, "ai-enrich": 2,
  "meta-identify": 3, "meta-liveness": 3, "identity-enrich": 3, "catalog-enrich": 3, "sitemap-fp": 3,
  "lookalike-scan": 3, "other-cms-date": 3, "wix-store-audit": 3, "promo-scan": 3,
  "stack-reread": 4, "homepage-email-backfill": 4,
};
export const tierOf = (job, env = process.env.PROXY_TIER) => (TIERS[env] ? Number(env) : JOBS[job] ?? 4);

// 40 in flight ran all night at 0.3% refused; 40 + 16 was refused 6% of the time within minutes.
const SLOTS = Math.max(4, Number(process.env.PROXY_SLOTS) || 48);
const DIR = process.env.PROXY_LANE_DIR || path.join(os.homedir(), ".terrain-proxy-lane");
const TICK_MS = 2000, STALE_MS = 15_000, WANT_MS = 10_000, RATE_MS = 60_000, MIN_ANSWERS = 20, MIN_SLOWED = 5;
const LIMITED = 0.05, BADLY = 0.2;

/** Split `slots` between jobs [{id, tier, want, fixed}]. Everyone alive gets one, so nothing stalls for good;
 *  after that a more important tier is filled before the next, evenly within a tier. `fixed` jobs (the Python
 *  probes) can't be slowed, so theirs comes off the top. */
export function allocate(jobs, slots) {
  const got = new Map();
  let left = slots;
  for (const j of jobs) if (j.fixed) { got.set(j.id, j.want); left -= j.want; }
  const open = jobs.filter((j) => !j.fixed).sort((a, b) => a.tier - b.tier || (a.id < b.id ? -1 : 1));
  for (const j of open) { got.set(j.id, 1); left--; }
  for (const t of Object.keys(TIERS).map(Number)) {
    const tier = open.filter((j) => j.tier === t);
    for (let gave = true; gave && left > 0;) {
      gave = false;
      for (const j of tier) if (left > 0 && got.get(j.id) < j.want) { got.set(j.id, got.get(j.id) + 1); left--; gave = true; }
    }
  }
  return got;
}

/** This job's share once rate limits are counted: slow down when we are being refused, and step right back
 *  when something more important is too. Only when BOTH are: some jobs are refused at any speed for what they
 *  ask (catalog-enrich, 70-90% on every run), and holding back a job that isn't refused doesn't help them. The answer to a 429 is always fewer requests, never different ones. */
export function shareFor(id, jobs, slots) {
  const me = jobs.find((j) => j.id === id), share = allocate(jobs, slots).get(id) ?? 1;
  if (!me || me.fixed) return share;
  if ((me.refused ?? 0) > LIMITED && jobs.some((j) => j.tier < me.tier && (j.refused ?? 0) > LIMITED)) return 1;
  const by = (me.refused ?? 0) > BADLY ? 4 : (me.refused ?? 0) > LIMITED ? 2 : 1;
  return Math.max(1, Math.floor(share / by));
}

/** Every job seen in the last STALE_MS. */
export function readJobs(dir = DIR, now = Date.now()) {
  const out = [];
  let names = []; try { names = fs.readdirSync(dir); } catch { return out; }
  for (const f of names) {
    if (!/^[\w-]+-\d+\.json$/.test(f)) continue;
    try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); if (now - j.beat < STALE_MS) out.push(j); } catch { /* being replaced */ }
  }
  return out;
}

export class Lane {
  constructor({ job, tier = tierOf(job), dir = DIR, slots = SLOTS, fixed = 0, now = Date.now, pid = process.pid }) {
    Object.assign(this, { job, tier, dir, slots, fixed, now, id: `${job}-${pid}` });
    this.file = path.join(dir, `${this.id}.json`);
    this.inFlight = 0; this.queue = []; this.peaks = []; this.answers = []; this.cap = 1; this.since = now();
    fs.mkdirSync(dir, { recursive: true });
    this.sweep();
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS); this.timer.unref();
  }
  /** Files of jobs that were killed before they could remove their own. */
  sweep() {
    for (const f of fs.readdirSync(this.dir)) {
      if (!/^[\w-]+-\d+\.json(\.tmp)?$/.test(f)) continue;
      const p = path.join(this.dir, f);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.unlinkSync(p); } catch { /* another job got there first */ }
    }
  }
  note() { this.peaks.push([this.now(), this.inFlight + this.queue.length]); }
  tick() {
    const t = this.now();
    this.note();
    this.peaks = this.peaks.filter(([at]) => t - at < WANT_MS);
    this.answers = this.answers.filter(([at]) => t - at < RATE_MS);
    // Once slowed there are fewer answers to go on; needing 20 would forget the refusals and speed up again.
    const n = this.answers.length, refused = n >= (this.refused > LIMITED ? MIN_SLOWED : MIN_ANSWERS) ? this.answers.filter(([, bad]) => bad).length / n : 0;
    this.refused = refused;
    const me = { id: this.id, job: this.job, tier: this.tier, fixed: !!this.fixed, beat: t, since: this.since, refused: Number(refused.toFixed(3)),
      want: this.fixed || Math.max(1, ...this.peaks.map(([, w]) => w)), inFlight: this.inFlight, perMin: n };
    try {
      this.cap = shareFor(this.id, [...readJobs(this.dir, t).filter((j) => j.id !== this.id), me], this.slots);
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ ...me, cap: this.cap }));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch { this.cap = Math.max(1, this.slots >> 2); }   // can't coordinate (disk full?): carry on, gently
    this.drain();
  }
  drain() { while (this.queue.length && this.inFlight < this.cap) { this.inFlight++; this.queue.shift()(); } }
  /** Wait for a turn. Resolves to release(status), which must be called once the answer is in. */
  async take() {
    await new Promise((go) => { this.queue.push(go); this.note(); this.drain(); });
    return (status) => { this.inFlight--; if (status) this.answers.push([this.now(), status === 429]); this.drain(); };
  }
  close() { clearInterval(this.timer); try { fs.unlinkSync(this.file); } catch { /* never written */ } }
}

let mine;
/** This process's lane, joined on its first proxied request. null = switched off. */
export function lane() {
  if (mine !== undefined) return mine;
  if (process.env.PROXY_LANE === "off") return (mine = null);
  const job = process.env.PROXY_JOB || path.basename(process.argv[1] ?? "adhoc").replace(/\.\w+$/, "").replace(/[^\w-]/g, "_");
  try { mine = new Lane({ job }); } catch (e) { console.error(`proxy lane unavailable (${e.message}): running without it`); return (mine = null); }
  process.once("exit", () => mine.close());
  return mine;
}
