import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWaiting, saveWaiting, WAIT_MS } from "./throttle-wait.mjs";

const file = () => join(mkdtempSync(join(tmpdir(), "tw-")), "sub", "waiting.json");
const T = 1_800_000_000_000;

test("no file yet means nothing is waiting", () => assert.deepEqual(readWaiting(file(), T), {}));

test("a throttled store waits, then comes back", () => {
  const f = file();
  saveWaiting(f, ["keedo.co.za"], T);
  assert.deepEqual(Object.keys(readWaiting(f, T + WAIT_MS - 1)), ["keedo.co.za"]);
  assert.deepEqual(readWaiting(f, T + WAIT_MS), {});
});

test("a daily job retries the store the next day", () => {
  const f = file();
  saveWaiting(f, ["a.co.za"], T);
  assert.deepEqual(readWaiting(f, T + 24 * 3600e3 - 60e3), {});
});

test("a second run adds to the list, and expired stores drop out of the file", () => {
  const f = file();
  saveWaiting(f, ["old.co.za"], T);
  saveWaiting(f, ["b.co.za"], T + WAIT_MS - 10);
  assert.deepEqual(Object.keys(saveWaiting(f, ["c.co.za"], T + WAIT_MS + 10)).sort(), ["b.co.za", "c.co.za"]);
  assert.deepEqual(readdirSync(join(f, "..")), ["waiting.json"]);          // no temp file left behind
});

test("a broken file never blocks a run, and a clock that went backwards never parks a store", () => {
  const f = file();
  saveWaiting(f, ["a.co.za"], T);
  assert.deepEqual(readWaiting(f, T - 5000), {});
  for (const bad of ["{oops", "[1]", "null", '{"a.co.za":"x"}']) { writeFileSync(f, bad); assert.deepEqual(readWaiting(f, T), {}); }
});
