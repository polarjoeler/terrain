// node --test scripts/lib/name-read.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { READ_NO_NAME, nameSourceFor, modelGate } from "./name-read.mjs";

test("a named store keeps how the name was found", () => {
  assert.equal(nameSourceFor({ name: "Tim Lewis", source: "llm", read: true }), "llm");
  assert.equal(nameSourceFor({ name: "Tim Lewis", source: "jsonld", read: false }), "jsonld");
});

test("read-and-nobody-named is told apart from never-read", () => {
  assert.equal(nameSourceFor({ name: null, source: null, read: true }), READ_NO_NAME);
  assert.equal(nameSourceFor({ name: null, source: null, read: false }), null);
});

test("the gate closes after consecutive failures only, and reports it once", () => {
  const g = modelGate(3);
  g.fail(); g.fail(); g.ok();
  assert.equal(g.fail(), false);
  assert.equal(g.fail(), false);
  assert.equal(g.open, true);
  assert.equal(g.fail(), true);
  assert.equal(g.open, false);
  assert.equal(g.fail(), false);   // workers already in flight do not announce it again
  assert.equal(g.failed, 6);
});
