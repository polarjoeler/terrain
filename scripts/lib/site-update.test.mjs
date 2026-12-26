import assert from "node:assert/strict";
import { test } from "node:test";
import { siteUpdate } from "./site-update.mjs";

const at = (s) => new Date(s).getTime();
const good = "[2026-12-26 01:30:12] published 90298 creators (was 86576)\n";

test("recent update is healthy, including a day with nothing to publish", () => {
  assert.equal(siteUpdate(good, at("2026-12-27T01:14:00")).ok, true);
  assert.equal(siteUpdate("[2026-12-26 01:30:12] no change (90298 creators) — nothing to publish\n", at("2026-12-26T02:14:00")).ok, true);
});
test("a missed run alerts and says the job has not run", () => {
  const r = siteUpdate(good, at("2026-12-27T03:14:00"));
  assert.equal(r.ok, false);
  assert.match(r.detail, /26h ago .*has not run since/);
});
test("a failing run alerts with its last message, and does not count as an update", () => {
  const r = siteUpdate(`${good}[2026-12-27 01:30:09] ABORT: new snapshot 10 < 98% of committed 90298 — not publishing\n`, at("2026-12-27T03:14:00"));
  assert.equal(r.ok, false);
  assert.match(r.detail, /it last said: .*ABORT: new snapshot 10/);
});
test("a later success clears it", () => {
  assert.equal(siteUpdate(`${good}fatal: unable to access\n[2026-12-27 04:00:00] published 90400 creators (was 90298)\n`, at("2026-12-27T04:14:00")).ok, true);
});
test("missing or empty log alerts", () => {
  assert.equal(siteUpdate("").ok, false);
  assert.equal(siteUpdate(undefined).ok, false);
});
