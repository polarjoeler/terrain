// node --test scripts/lib/dns-state.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { resolveStore, onShopify, dnsTrouble } from "./dns-state.mjs";

const err = (code) => Object.assign(new Error(code), { code });
const fake = (map) => async (h) => { const v = map[h]; if (v instanceof Error) throw v; return v; };

test("a name that does not exist is a miss", async () =>
  assert.deepEqual(await resolveStore("x.co.ke", fake({ "x.co.ke": err("ENOTFOUND"), "www.x.co.ke": err("ENODATA") })), { ips: [], failed: false }));
test("a timeout is not a miss", async () => {
  for (const code of ["ETIMEOUT", "ESERVFAIL", "EREFUSED", "ECONNREFUSED"])
    assert.equal((await resolveStore("x.co.ke", fake({ "x.co.ke": err(code), "www.x.co.ke": err("ENOTFOUND") }))).failed, true);
});
test("www answers when the bare name does not", async () =>
  assert.deepEqual(await resolveStore("www.x.co.ke", fake({ "x.co.ke": err("ETIMEOUT"), "www.x.co.ke": ["23.227.38.65"] })), { ips: ["23.227.38.65"], failed: false }));
test("Shopify's range, and the line check", () => {
  assert.equal(onShopify(["23.227.38.65"]), true); assert.equal(onShopify(["1.2.3.4"]), false);
  assert.equal(dnsTrouble(30, 100), true); assert.equal(dnsTrouble(5, 20), false);
});
