// node --test scripts/lib/name-read.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { READ_NO_NAME, READ_ALL_NO_NAME, SECOND_PASS_FROM, nameSourceFor, modelGate, MODEL_READS, readForName, rulesMayName } from "./name-read.mjs";

const LONG = "x ".repeat(MODEL_READS);   // two parts and a bit

test("a named store keeps how the name was found", () => {
  assert.equal(nameSourceFor({ name: "Tim Lewis", source: "llm", text: "Tim Lewis", readTo: 9 }), "llm");
  assert.equal(nameSourceFor({ name: "Tim Lewis", source: "jsonld", text: "", readTo: 0 }), "jsonld");
});

test("a nameless store says how much of it was read", () => {
  assert.equal(nameSourceFor({ name: null, text: LONG, readTo: LONG.length }), READ_ALL_NO_NAME);
  assert.equal(nameSourceFor({ name: null, text: LONG, readTo: MODEL_READS }), READ_NO_NAME);
  assert.equal(nameSourceFor({ name: null, text: LONG, readTo: 0 }), null);
});

const reader = (names) => { const seen = []; return { seen, ask: async (t) => { seen.push(t); const n = names.shift(); if (n instanceof Error) throw n; return { name: n, role: "owner" }; } }; };
const accept = (n) => (n && n !== "Selah Digital" ? n : null);

test("the whole text is read, and reading stops at the first usable name", async () => {
  let r = reader([null, null, null]);
  assert.deepEqual(await readForName({ text: LONG, ask: r.ask, accept }), { name: null, role: null, readTo: LONG.length, calls: 3 });
  assert.equal(r.seen[0].slice(-100), r.seen[1].slice(0, 100));   // the parts overlap
  r = reader(["Selah Digital", "Cindy Coetzee", "Someone Else"]);
  const g = await readForName({ text: LONG, ask: r.ask, accept });
  assert.equal(g.name, "Cindy Coetzee"); assert.equal(g.calls, 2);
  r = reader([null]);
  assert.equal((await readForName({ text: "short", ask: r.ask, accept })).readTo, 5);
});

test("a second pass skips what was read, and costs nothing on short text", async () => {
  const r = reader(["Cindy Coetzee"]);
  const deep = "a".repeat(SECOND_PASS_FROM) + "b".repeat(1000);
  await readForName({ text: deep, ask: r.ask, accept, from: SECOND_PASS_FROM });
  assert.equal(r.seen[0], "b".repeat(1000));
  assert.deepEqual(await readForName({ text: "short", ask: r.ask, accept, from: SECOND_PASS_FROM }), { name: null, role: null, readTo: 5, calls: 0 });
});

test("a model that fails part way leaves the store marked as part read", async () => {
  const r = reader([null, new Error("gone")]);
  const g = await readForName({ text: LONG, ask: r.ask, accept });
  assert.equal(g.error.message, "gone"); assert.equal(g.readTo, MODEL_READS);
  assert.equal(nameSourceFor({ name: null, text: LONG, readTo: g.readTo }), READ_NO_NAME);
  const f = await readForName({ text: LONG, ask: reader([new Error("gone")]).ask, accept });
  assert.equal(nameSourceFor({ name: null, text: LONG, readTo: f.readTo }), null);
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

test("the text rules cannot overrule the model on text it has read", () => {
  const top = "Eat In Italian Created by Selah Digital © 2026";
  assert.equal(rulesMayName({ name: "Selah Digital", text: top, readTo: top.length }), false);
  assert.equal(rulesMayName({ name: "Selah Digital", text: top, readTo: 0 }), true);
  const deep = "x ".repeat(MODEL_READS) + "Our story. House of Troy was started by Cindy Coetzee";
  assert.equal(rulesMayName({ name: "Cindy Coetzee", text: deep, readTo: MODEL_READS }), true);
  assert.equal(rulesMayName({ name: "Cindy Coetzee", text: deep, readTo: deep.length }), false);
  assert.equal(rulesMayName({ name: null, text: deep, readTo: deep.length }), false);
});
