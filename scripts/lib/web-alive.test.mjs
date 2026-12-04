// node --test scripts/lib/web-alive.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { batchHealth, judgeHome, missesNeeded, mixBatches, RELOOKS } from "./web-alive.mjs";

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

test("no such name or a refused connection is gone; a timeout or bad certificate needs a third look", () => {
  for (const error of ["ENOTFOUND", "ECONNREFUSED"]) assert.equal(judgeHome({ error }).state, "gone");
  for (const error of ["TimeoutError", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"])
    assert.equal(judgeHome({ error }).state, "broken", error);
});
test("our own failed lookup says nothing about the site", () => assert.equal(judgeHome({ error: "EAI_AGAIN" }).state, "unknown"));

const failed = (r) => r.miss > 0;
test("sites that failed before are spread out, and nothing is dropped", () => {
  const rows = [...Array(90)].map((_, i) => ({ id: i, miss: 1 })).concat([...Array(400)].map((_, i) => ({ id: 1000 + i, miss: 0 })));
  const batches = mixBatches(rows, failed, 100);
  assert.equal(new Set(batches.flat().map((r) => r.id)).size, 490);
  for (const b of batches) { assert.ok(b.length <= 100); assert.ok(b.filter(failed).length <= RELOOKS); }
});
test("repeat failures alone never look like our outage; ordinary sites going silent do", () => {
  const b = (againDown, freshDown) => [...[...Array(30)].map((_, i) => ({ miss: 1, got: i < againDown ? { error: "ENOTFOUND" } : {} })),
    ...[...Array(70)].map((_, i) => ({ miss: 0, got: i < freshDown ? { error: "TimeoutError" } : {} }))];
  assert.equal(batchHealth(b(30, 2), failed), "ok");
  assert.equal(batchHealth(b(0, 40), failed), "outage");
  assert.equal(batchHealth(b(30, 0).slice(0, 40), failed), "too_few");
});
