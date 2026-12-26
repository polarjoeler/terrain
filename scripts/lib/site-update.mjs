// Is Current's daily site update (current.africa) still going out? It runs on Rex as com.current.publish and logs one line
// per outcome, stamped in Rex's local time: "[2026-12-27 01:30:12] published 90,298 creators ..." or "no change ...".
// Returns { ok, detail }. Daily job, so 25.5h covers the clock change and its own retries.
export function siteUpdate(log, now = Date.now(), limitH = 25.5) {
  const lines = (log ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const stamp = (l) => new Date(l.slice(1, 20).replace(" ", "T")).getTime();
  const good = lines.findLast((l) => /^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] (published|no change)\b/.test(l));
  if (!good) return { ok: false, detail: "no successful update on record" };
  const ageH = (now - stamp(good)) / 3.6e6;
  const ok = ageH <= limitH;
  const last = lines.at(-1);
  return { ok, detail: `last good update ${ageH < 1 ? `${Math.round(ageH * 60)}m` : `${Math.round(ageH)}h`} ago (limit ${limitH}h)`
    + (ok ? "" : last === good ? " · the job has not run since" : ` · it last said: ${last.slice(0, 160)}`) };
}
