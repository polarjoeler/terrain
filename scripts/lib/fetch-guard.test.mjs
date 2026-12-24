import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchGuard, futileGuard } from "./fetch-guard.mjs";

const run = (g, n, status) => { let last; for (let i = 0; i < n; i++) last = g(status(i)); return last; };

test("a normal mix keeps going", () => {
  const g = fetchGuard({ window: 100 });
  assert.equal(run(g, 100, (i) => (i % 10 === 0 ? 0 : i % 50 === 1 ? 429 : 200)).act, "ok");
});
test("too many 429s rests, then stops when it keeps happening", () => {
  const g = fetchGuard({ window: 100, rests: 2 });
  const bad = (i) => (i % 10 === 0 ? 429 : 200);
  assert.equal(run(g, 100, bad).act, "rest");
  assert.equal(run(g, 100, bad).act, "rest");
  assert.equal(run(g, 100, bad).act, "stop");
});
test("a clean window clears the strikes", () => {
  const g = fetchGuard({ window: 100, rests: 1 });
  assert.equal(run(g, 100, () => 429).act, "rest");
  assert.equal(run(g, 100, () => 200).act, "ok");
  assert.equal(run(g, 100, () => 429).act, "rest");
});
test("no answers at all is our side, not theirs", () => {
  const r = run(fetchGuard({ window: 100 }), 100, () => 0);
  assert.equal(r.act, "rest"); assert.match(r.why, /no answer/);
});

test("futileGuard lets a job that is often refused go on, and stops one that nearly always is", () => {
  const run = (refused) => { const g = futileGuard(); for (let n = 1; n <= 500; n++) if (g((n * 37) % 100 < refused ? 429 : 200).act === "stop") return n; return null; };
  assert.equal(run(45), null);   // catalog-enrich's main step
  assert.equal(run(75), null);
  assert.equal(run(92), 100);    // its fingerprint step
});
