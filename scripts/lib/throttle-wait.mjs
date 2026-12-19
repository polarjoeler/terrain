// Which stores this machine was throttled on lately, so the next run asks for others first.
//
// A throttled store is left unstamped in the database on purpose (it was never asked), which puts it
// straight back at the head of a biggest-first queue. Ten of those in a row trip the stop rule before
// anything is scanned. The wait is kept in a file per machine, not in the database, because a throttle
// is about this machine's address: the other machine may well get an answer.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";

/** Under a day on purpose: a job that runs at the same time daily then retries the store next day. */
export const WAIT_MS = 20 * 3600e3;

/** { domain: time throttled }, keeping only stores still waiting. A missing or broken file is an empty list. */
export function readWaiting(path, now = Date.now()) {
  let saved;
  try { saved = JSON.parse(readFileSync(path, "utf8")); } catch { return {}; }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(Object.entries(saved).filter(([, at]) => Number.isFinite(at) && at <= now && now - at < WAIT_MS));
}

/** Adds this run's throttled stores. Re-reads first, so another run that finished meanwhile is kept. */
export function saveWaiting(path, domains, now = Date.now()) {
  const all = { ...readWaiting(path, now), ...Object.fromEntries(domains.map((d) => [d, now])) };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all));
  renameSync(tmp, path);
  return all;
}
