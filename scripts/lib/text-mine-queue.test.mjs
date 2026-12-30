import assert from "node:assert/strict";
import { test } from "node:test";
import { queueSql, textMineHealth } from "./text-mine-queue.mjs";

test("a country search can't fall back to walking the worldwide sales list", () => {
  const q = queueSql(["ZA", "KE"], 300);
  assert.match(q, /country = ANY\(ARRAY\['ZA','KE'\]\)/);
  assert.match(q, /ORDER BY \(estimated_monthly_sales \+ 0\) DESC/);
  assert.doesNotMatch(q, /[^_]length\(/);          // length() unpacks every text it checks
  assert.match(q, /LIMIT 300$/);
});
test("without countries there is no country filter", () => assert.doesNotMatch(queueSql([], 5), /country/));
test("anything but a country code is refused", () => assert.throws(() => queueSql(["ZA'"], 5), /not a country code/));

const WHY = "failed: canceling statement due to statement timeout";
test("a recent good run is healthy", () => {
  const r = textMineHealth({ okAge: 90, okNote: "done · 900 read", failAge: 60 * 30, failNote: WHY });
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.detail, /failed/);          // an old failure is not news
});
test("runs that keep failing alert, with the reason", () => {
  const r = textMineHealth({ okAge: 60 * 96, okNote: "done · 300 read", failAge: 30, failNote: WHY });
  assert.equal(r.ok, false);
  assert.match(r.detail, /last good run 96h ago .*canceling statement.*30m ago/);
});
test("one failed run right after good ones does not alert", () =>
  assert.equal(textMineHealth({ okAge: 130, failAge: 5, failNote: WHY }).ok, true));
test("a job that stopped running alerts", () => assert.equal(textMineHealth({ okAge: 60 * 9, okNote: "idle — queue empty" }).ok, false));
test("never run alerts", () => assert.equal(textMineHealth({ okAge: null }).ok, false));
