/**
 * A small file that remembers which stores a lane failed to open, so a failed fetch is neither
 * written off as done nor picked again straight away. A store waits `waitHours` between tries, and
 * after `maxTries` the caller stamps it done and it leaves the file.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function retryLedger(file, { waitHours = 20, maxTries = 3, now = Date.now } = {}) {
  let m = {};
  try { if (existsSync(file)) m = JSON.parse(readFileSync(file, "utf8")); } catch { m = {}; }
  return {
    /** Stores still waiting their turn. */
    waiting: () => Object.keys(m).filter((d) => now() - m[d].at < waitHours * 3600e3),
    /** Note a failure. Returns true when the store has had its last try. */
    fail(d) {
      const n = (m[d]?.n ?? 0) + 1;
      if (n >= maxTries) { delete m[d]; return true; }
      m[d] = { n, at: now() };
      return false;
    },
    clear(d) { delete m[d]; },
    size: () => Object.keys(m).length,
    save() { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file + ".tmp", JSON.stringify(m)); renameSync(file + ".tmp", file); },
  };
}
