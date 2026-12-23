import { test } from "node:test";
import assert from "node:assert/strict";
import { openingSort } from "./opening-sort.ts";

test("best first by default, facets included", () => {
  assert.equal(openingSort(undefined), "score");
  assert.equal(openingSort({}), "score");
});
test("views about what's new stay newest first", () => {
  for (const v of [{ launched: "7d" }, { recency: "30d" }, { status: "dead" }, { migratedDays: 90 }, { checkedDays: 7 }]) assert.equal(openingSort(v), "new");
});
test("a list saved under the old default keeps it; a stored order always wins", () => {
  assert.equal(openingSort({}, true), "new");
  assert.equal(openingSort({ sort: "score" }, true), "score");
  assert.equal(openingSort({ sort: "sales", launched: "7d" }), "sales");
});
