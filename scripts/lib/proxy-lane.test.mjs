import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { allocate, shareFor, tierOf, readJobs, Lane, JOBS } from "./proxy-lane.mjs";

const j = (id, tier, want, x = {}) => ({ id, tier, want, ...x });
const split = (jobs, slots) => Object.fromEntries(allocate(jobs, slots));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lane-"));

test("alone, a job gets all it wants, up to the total", () => {
  assert.deepEqual(split([j("a", 4, 40)], 48), { a: 40 });
  assert.deepEqual(split([j("a", 4, 90)], 48), { a: 48 });
});
test("more important work is filled first; the rest share what is left, never less than one", () => {
  assert.deepEqual(split([j("world", 4, 40), j("country", 1, 16)], 48), { country: 16, world: 32 });
  assert.deepEqual(split([j("world", 4, 40), j("country", 1, 60)], 48), { country: 47, world: 1 });
  assert.deepEqual(split([j("a", 3, 24), j("b", 3, 24), j("c", 3, 4)], 24), { a: 10, b: 10, c: 4 });
});
test("jobs that can't be slowed are taken off the top, even past the total", () => {
  assert.deepEqual(split([j("py", 1, 24, { fixed: true }), j("a", 2, 40)], 48), { py: 24, a: 24 });
  assert.deepEqual(split([j("py", 1, 60, { fixed: true }), j("a", 2, 40)], 48), { py: 60, a: 1 });
});
test("a refused job slows down; less important ones step right back only if they are refused too", () => {
  assert.equal(shareFor("a", [j("a", 2, 20, { refused: 0.06 })], 48), 10);
  assert.equal(shareFor("a", [j("a", 2, 20, { refused: 0.5 })], 48), 5);
  assert.equal(shareFor("w", [j("w", 4, 20, { refused: 0.06 }), j("a", 2, 20, { refused: 0.06 })], 48), 1);
  assert.equal(shareFor("w", [j("w", 4, 40), j("catalogue", 3, 4, { refused: 0.87 })], 48), 40);
  assert.equal(shareFor("a", [j("w", 4, 20, { refused: 0.5 }), j("a", 2, 20)], 48), 20);
});
test("unknown scripts come last; PROXY_TIER overrides", () => {
  assert.equal(tierOf("something-new", undefined), 4);
  assert.equal(tierOf("country-enrich", undefined), 1);
  assert.equal(tierOf("ai-enrich", "4"), 4);
  assert.equal(tierOf("ai-enrich", "9"), JOBS["ai-enrich"]);
});
test("two jobs share through their files, and a dead one is forgotten", async () => {
  const dir = tmp(); let t = 1_000_000; const now = () => t;
  const world = new Lane({ job: "stack-reread", dir, slots: 10, now, pid: 1 });
  const turns = []; for (let i = 0; i < 20; i++) turns.push(world.take());
  world.tick();
  assert.equal(world.inFlight, 10);
  const country = new Lane({ job: "country-enrich", dir, slots: 10, now, pid: 2 });
  for (let i = 0; i < 8; i++) country.take();
  country.tick(); world.tick();
  assert.equal(country.inFlight, 8);
  assert.equal(world.cap, 2);
  for (const r of await Promise.all(turns.slice(0, 9))) r(200);   // finished turns aren't refilled past the new share
  assert.equal(world.inFlight, 2);
  clearInterval(country.timer); t += 16_000;                      // country-enrich crashed: no more updates
  world.tick();
  assert.equal(world.cap, 10);
  world.close(); assert.equal(readJobs(dir, t).length, 0);
  fs.rmSync(dir, { recursive: true });
});
test("files left by killed jobs are cleared after a day, and nothing else is touched", () => {
  const dir = tmp(), old = new Date(Date.now() - 2 * 864e5);
  for (const f of ["promo-scan-77.json", "notes.txt"]) { fs.writeFileSync(path.join(dir, f), "{}"); fs.utimesSync(path.join(dir, f), old, old); }
  new Lane({ job: "fill-basics", dir, pid: 4 }).close();
  assert.deepEqual(fs.readdirSync(dir), ["notes.txt"]);
  fs.rmSync(dir, { recursive: true });
});
test("one 429 among a few answers is noise; a run of them is not", async () => {
  const dir = tmp(), l = new Lane({ job: "fill-basics", dir, slots: 48, pid: 3 });
  const go = async (n, status) => { for (let i = 0; i < n; i++) (await l.take())(status); };
  await go(5, 429); l.tick(); assert.equal(readJobs(dir)[0].refused, 0);
  await go(45, 200); l.tick(); assert.equal(readJobs(dir)[0].refused, 0.1);
  l.close(); fs.rmSync(dir, { recursive: true });
});
test("a slowed job doesn't forget it was refused just because it now gets few answers", async () => {
  const dir = tmp(); let t = 1_000_000; const l = new Lane({ job: "stack-reread", dir, slots: 48, now: () => t, pid: 5 });
  const go = async (n, status) => { for (let i = 0; i < n; i++) (await l.take())(status); };
  await go(20, 429); l.tick(); assert.equal(l.refused, 1);
  t += 61_000; await go(8, 429); l.tick(); assert.equal(l.refused, 1);
  t += 61_000; await go(8, 200); l.tick(); assert.equal(l.refused, 0);
  l.close(); fs.rmSync(dir, { recursive: true });
});
test("hold reserves slots while a command runs, passes its exit code on, then lets go", () => {
  const dir = tmp(), cli = new URL("../proxy-lane.mjs", import.meta.url).pathname;
  const r = spawnSync(process.execPath, [cli, "hold", "--job", "checkout-probe", "--slots", "24", "--", process.execPath, cli, "status"],
    { env: { ...process.env, PROXY_LANE_DIR: dir, PROXY_LANE: "" }, encoding: "utf8" });
  assert.match(r.stdout, /checkout-probe\s+24 in flight .* reserved/);
  assert.equal(readJobs(dir).length, 0);
  assert.equal(spawnSync(process.execPath, [cli, "hold", "--job", "x", "--slots", "1", "--", process.execPath, "-e", "process.exit(7)"], { env: { ...process.env, PROXY_LANE_DIR: dir } }).status, 7);
  fs.rmSync(dir, { recursive: true });
});
