import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retryLedger } from "./retry-ledger.mjs";

test("waits between tries, gives up on the last, survives a restart", () => {
  const f = join(mkdtempSync(join(tmpdir(), "ledger-")), "l.json");
  let t = 1e12;
  const open = () => retryLedger(f, { waitHours: 20, maxTries: 3, now: () => t });
  let l = open();
  assert.equal(l.fail("a.com"), false);
  assert.deepEqual(l.waiting(), ["a.com"]);
  l.save(); l = open();
  assert.deepEqual(l.waiting(), ["a.com"]);
  t += 21 * 3600e3;
  assert.deepEqual(l.waiting(), []);
  assert.equal(l.fail("a.com"), false);
  t += 21 * 3600e3;
  assert.equal(l.fail("a.com"), true);
  assert.equal(l.size(), 0);
});
test("a store that opens is forgotten", () => {
  const l = retryLedger(join(tmpdir(), "none-" + Math.random() + ".json"));
  l.fail("b.com"); l.clear("b.com");
  assert.equal(l.size(), 0);
});
