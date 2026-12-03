// node --test scripts/lib/web-alive.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { judgeHome, missesNeeded } from "./web-alive.mjs";

const shop = `<title>Shop</title><body>${"Fresh coffee beans roasted in Nairobi, add to cart. ".repeat(80)}</body>`;

test("a normal homepage is alive", () => assert.equal(judgeHome({ status: 200, html: shop }).state, "alive"));
test("a suspended account served as 200 is gone", () =>
  assert.equal(judgeHome({ status: 200, html: "<title>Account Suspended</title><h1>This account has been suspended.</h1><p>Contact your hosting provider</p>" }).state, "gone"));
test("a parked domain is gone", () => assert.equal(judgeHome({ status: 200, html: "<title>x.co.ke</title>This domain is for sale" }).state, "gone"));
test("a real shop that mentions a domain for sale is alive", () =>
  assert.equal(judgeHome({ status: 200, html: shop + "<p>Our old domain is for sale</p>" }).state, "alive"));
test("a bot wall or throttle says nothing", () => {
  for (const status of [403, 409, 429]) assert.equal(judgeHome({ status, html: "<title>Just a moment...</title>" }).state, "unknown");
});
test("server errors and 404s are broken and need three looks; silence needs two", () => {
  assert.equal(judgeHome({ status: 500, html: "WordPress › Error" }).state, "broken");
  assert.equal(judgeHome({ status: 404, html: "404 Not Found" }).state, "broken");
  assert.equal(missesNeeded("broken"), 3);
  assert.equal(missesNeeded(judgeHome({ error: "ENOTFOUND" }).state), 2);
});
test("a near-empty page with no host wording is alive (a JavaScript storefront looks like this)", () =>
  assert.equal(judgeHome({ status: 200, html: "<div id=app></div><script src=app.js></script>" }).state, "alive"));

test("a lapsed ShopStar shop (200 at /suspended, titled Coming soon) is gone", () =>
  assert.equal(judgeHome({ status: 200, html: "<title>Coming soon</title>", domain: "babyaandco.co.za", url: "https://babyaandco.co.za/suspended" }).state, "gone"));
test("a closed shop sent to its platform's homepage is gone", () =>
  assert.equal(judgeHome({ status: 200, html: shop, domain: "heartworks.shopstar.co.za", url: "https://www.shopstar.co.za/" }).state, "gone"));
test("coming soon, or a redirect to another site, says nothing either way", () => {
  assert.equal(judgeHome({ status: 200, html: "<title>Coming Soon</title>", domain: "x.co.ke", url: "https://x.co.ke/" }).state, "unknown");
  assert.equal(judgeHome({ status: 200, html: shop, domain: "x.co.ke", url: "https://elsewhere.com/" }).state, "unknown");
  assert.equal(judgeHome({ status: 200, html: shop, domain: "x.co.ke", url: "https://shop.x.co.ke/" }).state, "alive");
});
