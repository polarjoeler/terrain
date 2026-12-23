import { test } from "node:test";
import assert from "node:assert/strict";
import { ladderFrom, priced, ZA_LADDER, BUCKETS } from "./revenue-ladder.mjs";

test("each bucket takes the figure most of its stores carry", () => {
  const l = ladderFrom([
    { bucket: 50000, usd: "316", n: 480 }, { bucket: 50000, usd: "287", n: 68 },
    { bucket: 10000, usd: "1793", n: 47 }, { bucket: 10000, usd: "316", n: 19 },
    { bucket: null, usd: "221", n: 3188 },
  ]);
  assert.equal(l[50000], 316);
  assert.equal(l[10000], 1793);
  assert.equal(l.un, 221);
});

test("an empty bucket takes the next one down, and a better rank never lowers a figure", () => {
  const l = ladderFrom([{ bucket: 5000, usd: 100, n: 9 }, { bucket: 50000, usd: 400, n: 9 }, { bucket: null, usd: 50, n: 9 }]);
  assert.deepEqual(l, { un: 50, 1000000: 50, 500000: 50, 100000: 50, 50000: 400, 10000: 400, 5000: 400, 1000: 400 });
  assert.deepEqual(ladderFrom([]), {});
});

test("the ZA ladder covers every bucket and writes what the model wrote", () => {
  for (const b of [...BUCKETS, "un"]) assert.ok(ZA_LADDER[b] > 0);
  assert.deepEqual(priced("ZA", "un", 683), { usd: 683, low: 342, high: 1366, zar: 11283, band: "R6k-R23k", confidence: "low" });
  assert.equal(priced("ZA", 1000, 704046).confidence, "good");
  assert.deepEqual(priced("KE", 10000, 1793), { usd: 1793, low: 897, high: 3586, zar: null, band: "$1k-$4k", confidence: "low" });
});
