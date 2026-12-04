import { test } from "node:test";
import assert from "node:assert/strict";
import { shopConnection } from "./shop-connected.mjs";

const NO_SHOP = { status: 409, text: "error code: 1001" };
const OPEN = { status: 301, text: "" };
/** pages: { host: answer | [answers in turn] } */
const web = (pages) => async (url) => {
  const p = pages[new URL(url).hostname];
  return Array.isArray(p) ? (p.length > 1 ? p.shift() : p[0]) : p ?? null;
};
const dns = (v) => async () => v;

test("closed: no shop on the name and no twin address", async () => {
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": NO_SHOP }), dns("gone")), "not_connected");
});
test("closed: neither spelling has a shop", async () => {
  assert.equal(await shopConnection("www.a.co.za", web({ "a.co.za": NO_SHOP, "www.a.co.za": NO_SHOP }), dns("shopify")), "not_connected");
});
test("the twin answers, so the shop is open", async () => {
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": NO_SHOP, "www.a.co.za": OPEN }), dns("shopify")), "open_at_twin");
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": NO_SHOP }), dns("off_shopify")), "open_at_twin");
});
test("a certificate fault on an open shop is not a closure", async () => {
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": OPEN }), dns("gone")), null);
});
test("a 409 that is not Shopify's 'no shop here' is not a closure", async () => {
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": { status: 409, text: "conflict" } }), dns("gone")), null);
});
test("our own proxy refusing, or silence, proves nothing", async () => {
  for (const r of [null, { status: 407, text: "" }, { status: 429, text: "" }, { status: 502, text: "" }])
    assert.equal(await shopConnection("a.co.za", web({ "a.co.za": r }), dns("gone")), null);
});
test("a bad proxy on the first try is retried", async () => {
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": [{ status: 407, text: "" }, null, NO_SHOP] }), dns("gone")), "not_connected");
});
test("twin not readable → not shown", async () => {
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": NO_SHOP }), dns("unknown")), null);
  assert.equal(await shopConnection("a.co.za", web({ "a.co.za": NO_SHOP, "www.a.co.za": null }), dns("shopify")), null);
});
