#!/usr/bin/env node
/** proxy-lane — the proxy fleet's traffic controller from the command line (rules: lib/proxy-lane.mjs).
 *
 *    node scripts/proxy-lane.mjs status
 *    node scripts/proxy-lane.mjs hold --job checkout-probe --slots 24 -- python checkout_probe.py …
 *
 *  `hold` is for programs that don't fetch through lib/proxy-fetch.mjs (the Python probes): it keeps --slots
 *  reserved while the command runs, so the jobs that can slow down make room. Exits with the command's code.
 */
import { spawn } from "node:child_process";
import { Lane, readJobs, TIERS } from "./lib/proxy-lane.mjs";

const args = process.argv.slice(2), cut = args.indexOf("--"), opts = cut < 0 ? args : args.slice(0, cut);
const arg = (k) => { const i = opts.indexOf(k); return i > -1 ? opts[i + 1] : undefined; };

if (opts[0] === "status") {
  const jobs = readJobs().sort((a, b) => a.tier - b.tier || a.since - b.since);
  if (!jobs.length) console.log("nothing is using the proxies");
  for (const j of jobs) console.log(`${j.tier} ${TIERS[j.tier].padEnd(23)} ${j.job.padEnd(24)} ${String(j.fixed ? j.want : j.inFlight).padStart(3)} in flight · allowed ${j.cap} of ${j.want} wanted · ${j.fixed ? "reserved" : `${j.perMin} answers/min · ${(j.refused * 100).toFixed(0)}% refused`} · ${Math.round((Date.now() - j.since) / 60000)} min`);
} else if (opts[0] === "hold" && arg("--job") && Number(arg("--slots")) > 0 && cut > -1 && args[cut + 1]) {
  let held = null;
  if (process.env.PROXY_LANE !== "off") { try { held = new Lane({ job: arg("--job"), fixed: Number(arg("--slots")) }); } catch (e) { console.error(`proxy lane unavailable (${e.message}): running without it`); } }
  const child = spawn(args[cut + 1], args.slice(cut + 2), { stdio: "inherit" });
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => child.kill(s));
  child.on("error", (e) => { held?.close(); console.error(`could not start ${args[cut + 1]}: ${e.message}`); process.exit(127); });
  child.on("exit", (code, sig) => { held?.close(); process.exit(code ?? (sig ? 143 : 1)); });
} else {
  console.error("usage: proxy-lane.mjs status | hold --job <name> --slots <n> -- <command…>");
  process.exit(2);
}
