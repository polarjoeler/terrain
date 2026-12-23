import { test } from "node:test";
import assert from "node:assert/strict";
import { normCountry, readShopRecord, shopRecord, isShopifyPage } from "./shop-record.mjs";

const ok = (o) => ({ status: 200, contentType: "application/json; charset=utf-8", text: JSON.stringify(o) });

test("countries are two letters, upper case, GB as UK", () => {
  assert.equal(normCountry("za"), "ZA");
  assert.equal(normCountry("GB"), "UK");
  for (const bad of [null, "", "ZAF", 7, "Z1"]) assert.equal(normCountry(bad), null);
});
test("only a real shop record counts", () => {
  assert.equal(readShopRecord(ok({ id: 1, country: "BR" })).shop.country, "BR");
  assert.equal(readShopRecord(ok({ country: "BR" })).miss, "json_no_id");
  assert.equal(readShopRecord({ status: 200, contentType: "text/html", text: "<html>" }).miss, "html_at_meta");
  assert.equal(readShopRecord({ status: 402 }).miss, "frozen_402");
  assert.equal(readShopRecord({ status: 429 }).throttled, true);
  assert.equal(readShopRecord(null).transient, true);
});
test("retries a silent host once, falls back from www to the apex, and stops on a 429", async () => {
  const seen = [];
  const from = (answers) => async (u) => { seen.push(u); return answers.shift() ?? null; };
  assert.equal((await shopRecord("a.com", from([null, ok({ id: 1, country: "US" })]))).shop.country, "US");
  assert.equal((await shopRecord("www.b.com", from([{ status: 404 }, ok({ id: 2, country: "ZA" })]))).shop.country, "ZA");
  assert.equal(seen.at(-1), "https://b.com/meta.json");
  seen.length = 0;
  assert.equal((await shopRecord("www.c.com", from([{ status: 429 }]))).throttled, true);
  assert.equal(seen.length, 1);
});
test("a buy button on someone else's site is not a Shopify page", () => {
  assert.equal(isShopifyPage(`<script>Shopify.shop = "x.myshopify.com";</script>`), true);
  assert.equal(isShopifyPage(`<script src="https://sdks.shopifycdn.com/buy-button/latest/buy-button.js"></script>`), false);
});
