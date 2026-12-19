// node --test scripts/lib/brand-mentions.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { compileBrands, matchBrands, gateEdges, BRANDS } from "./brand-mentions.mjs";

const C = compileBrands();
const names = (text, domain = "shop.co.za") => matchBrands(text, domain, C).map((h) => h.name);

test("a reseller's brand menu names several brands", () => {
  assert.deepEqual(names("Shop by brand: ASICS Nike adidas New Balance HOKA").sort(), ["Adidas", "Asics", "Hoka", "New Balance", "Nike"]);
});

test("payment boilerplate is not a brand", () => {
  assert.deepEqual(names("We accept Apple Pay, Google Pay and Samsung Pay"), []);
});

test("Marshall Islands in a country dropdown is not Marshall", () => {
  assert.deepEqual(names("Ship to: Malta, Marshall Islands, Mauritius"), []);
  assert.deepEqual(names("Marshall Major IV headphones"), ["Marshall"]);
});

test("ambiguous brands match case-sensitively: the fruit is not the brand", () => {
  assert.deepEqual(names("crisp green apple flavour"), []);
  assert.deepEqual(names("Apple iPhone 15 cases"), ["Apple"]);
});

test("the brand's own site is not its stockist", () => {
  assert.deepEqual(names("Shop Puma and Nike", "za.puma.com"), ["Nike"]);
});

test("the gate keeps multi-brand stores and drops lone mentions", () => {
  const stores = [
    { domain: "a.co.za", hits: [{ name: "Nike", snippet: "" }, { name: "Asics", snippet: "" }] },
    { domain: "b.co.za", hits: [{ name: "Nike", snippet: "" }] },
  ];
  assert.deepEqual(gateEdges(stores).kept.map((e) => `${e.domain}:${e.name}`), ["a.co.za:Nike", "a.co.za:Asics"]);
});

test("a noisy token (mostly lone mentions) needs a store naming >= 3 brands", () => {
  // Diesel: 10 lone mentions (the fuel), 2 in a pair, 1 in a trio → survival 3/13 < 40%.
  const lone = Array.from({ length: 10 }, (_, i) => ({ domain: `fuel${i}.co.za`, hits: [{ name: "Diesel", snippet: "" }] }));
  const stores = [...lone,
    { domain: "pair1.co.za", hits: [{ name: "Diesel", snippet: "" }, { name: "Nike", snippet: "" }] },
    { domain: "pair2.co.za", hits: [{ name: "Diesel", snippet: "" }, { name: "Nike", snippet: "" }] },
    { domain: "trio.co.za", hits: [{ name: "Diesel", snippet: "" }, { name: "Nike", snippet: "" }, { name: "Levi", snippet: "" }] }];
  const kept = gateEdges(stores).kept.filter((e) => e.name === "Diesel").map((e) => e.domain);
  assert.deepEqual(kept, ["trio.co.za"]);
});

test("every brand name compiles and the list has no duplicates", () => {
  assert.equal(new Set(BRANDS.map(([n]) => n.toLowerCase())).size, BRANDS.length);
  for (const c of C) assert.ok(c.re instanceof RegExp);
});

test("audit fixes: VW Polo Vivo, street names, flavours, the Defender Puma engine", () => {
  assert.deepEqual(names("2018 Volkswagen Polo Vivo 1.4"), []);
  assert.deepEqual(names("Vivo Y36 smartphone"), ["Vivo"]);
  assert.deepEqual(names("20 Stanley Avenue, Vereeniging"), []);
  assert.deepEqual(names("Paul Stanley of KISS"), []);
  assert.deepEqual(names("Stanley Classic 1L Flask"), ["Stanley"]);
  assert.deepEqual(names("Pre-rolls: Apple Jax, Moonstick"), []);
  assert.deepEqual(names("Defender/Puma Spare Parts"), []);
  assert.deepEqual(names("Polo shirts and VW Polo parts"), []);
});

test("the same long brand list on 3+ unrelated sites is spam and is dropped", () => {
  const list = ["Nike", "Adidas", "Puma", "Asics", "Hoka", "Crocs"].map((name) => ({ name, snippet: "" }));
  const stores = ["brewery.co.za", "recruit.com.ng", "flats.co.za"].map((domain) => ({ domain, hits: list }));
  stores.push({ domain: "realshoes.co.za", hits: list.slice(0, 4) });
  const { kept, templates } = gateEdges(stores);
  assert.equal(templates, 1);
  assert.deepEqual([...new Set(kept.map((e) => e.domain))], ["realshoes.co.za"]);
});

test("one business's subdomains sharing a list are not a template", () => {
  const list = ["Nike", "Adidas", "Puma", "Asics", "Hoka", "Crocs"].map((name) => ({ name, snippet: "" }));
  const stores = ["za.brand.com", "ke.brand.com", "ng.brand.com"].map((domain) => ({ domain, hits: list }));
  assert.equal(gateEdges(stores).templates, 0);
});

test("Pringle Bay (a town) is not Pringle", () => {
  assert.deepEqual(names("Jason, Pringle Bay: great experience"), []);
  assert.deepEqual(names("Pringle golf shirts"), ["Pringle"]);
});

test("HTML entities are decoded before matching and in the snippet", async () => {
  const h = matchBrands("Brands: Levi&#8217;s Jeans &amp; Nike", "x.co.za", C).find((x) => x.name === "Levi");
  assert.ok(h, "Levi matched");
  assert.ok(h.snippet.includes("Levi’s Jeans & Nike"));
});
