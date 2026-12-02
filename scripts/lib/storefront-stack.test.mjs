// node --test scripts/lib/storefront-stack.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { shopifyTheme, shopifyAppSignals, readStack, mergeStack } from "./storefront-stack.mjs";

// Shapes copied from live ZA storefronts on 2026-12-02 (trimmed).
const SHOPIFY_HEAD = `<script>Shopify.theme = {"name":"edgars-theme\\/master","id":196069687666,"schema_name":"Impulse","schema_version":"7.4.0","theme_store_id":null,"role":"main"};</script>
<script>(function(){function asyncLoad(){var urls = ["https:\\/\\/cdn.nfcube.com\\/instafeed-f16385f5.js?shop=edgars-sa.myshopify.com","\\/\\/cdn.shopify.com\\/proxy\\/250a86\\/static.pargo.co\\/widget.js?shop=x.myshopify.com","https:\\/\\/cdn.shopify.com\\/s\\/files\\/1\\/x.js"];}})();</script>
<script src="https://cdn.shopify.com/extensions/01a1f90e-685b-704b-8d29-c46ef3df05ec/pushowl-365/assets/pushowl-shopify.js"></script>
<link href="https://cdn.shopify.com/extensions/01a23508-1a2f-70c5-a3be-96808181b93d/judgeme-112/assets/judgeme.css">
<script src="https://cdn.shopify.com/extensions/01a2170b-10e9-751d-8d6c-f72831a98c3e/0.24.0/assets/app-loader.js"></script>
<script src="https://cdn.shopify.com/extensions/01a23508-1a2f-70c5-a3be-96808181b93d/judgeme-112/assets/widget.js"></script>
<script src="https://static.klaviyo.com/onsite/js/klaviyo.js?company_id=AbC"></script>`;

test("Shopify theme = schema_name (the theme product), not the merchant's copy name", () => {
  assert.equal(shopifyTheme(SHOPIFY_HEAD), "Impulse");
  assert.equal(shopifyTheme(`Shopify.theme = {"name":"Updated copy of Dawn","schema_name":"Dawn"}`), "Dawn");
});

test("Shopify theme falls back to a clean name only", () => {
  assert.equal(shopifyTheme(`Shopify.theme = {"name":"Horizon","id":1}`), "Horizon");
  assert.equal(shopifyTheme(`Shopify.theme = {"name":"Theme export  eyahomeliving-co-za-hw-pipeline-t...","id":1}`), null);
  assert.equal(shopifyTheme("<html>no theme</html>"), null);
});

test("app embeds: one per extension uuid, handle without build suffix, version folders give an empty handle", () => {
  const s = shopifyAppSignals(SHOPIFY_HEAD);
  assert.ok(s.includes("embed:01a1f90e-685b-704b-8d29-c46ef3df05ec:pushowl"));
  assert.ok(s.includes("embed:01a23508-1a2f-70c5-a3be-96808181b93d:judgeme"));
  assert.ok(s.includes("embed:01a2170b-10e9-751d-8d6c-f72831a98c3e:"));
  assert.equal(s.filter((x) => x.includes("01a23508")).length, 1);
});

test("ScriptTag apps from asyncLoad: vendor hosts kept, Shopify's own hosts dropped, proxied vendor unwrapped", () => {
  const s = shopifyAppSignals(SHOPIFY_HEAD);
  assert.ok(s.includes("script:cdn.nfcube.com"));
  assert.ok(s.includes("script:static.pargo.co"));
  assert.ok(!s.some((x) => x.includes("cdn.shopify.com")));
});

test("a later readable handle replaces an empty one for the same uuid", () => {
  const h = `/extensions/01a2170b-10e9-751d-8d6c-f72831a98c3e/0.24.0/assets/a.js /extensions/01a2170b-10e9-751d-8d6c-f72831a98c3e/wishlist-king-3/assets/b.js`;
  assert.deepEqual(shopifyAppSignals(h), ["embed:01a2170b-10e9-751d-8d6c-f72831a98c3e:wishlist-king"]);
});

test("readStack on a Shopify page: theme, tech, app signals, text", () => {
  const s = readStack(SHOPIFY_HEAD + "<p>Shop the sale</p>", { platform: "Shopify", domain: "edgars.co.za" });
  assert.equal(s.theme, "Impulse");
  assert.ok(s.tech.includes("Klaviyo") && s.tech.includes("Judge.me"));
  assert.equal(s.appSignals.length, 5);
  assert.match(s.text, /Shop the sale/);
});

test("readStack on WordPress keeps the WP theme and plugins", () => {
  const s = readStack(`<link href="/wp-content/themes/flatsome/style.css"><script src="/wp-content/plugins/woocommerce/x.js">`, { platform: "WooCommerce" });
  assert.equal(s.theme, "flatsome");
  assert.ok(s.plugins.includes("woocommerce"));
  assert.deepEqual(s.appSignals, []);
});

test("mergeStack never clobbers an imported theme and unions lists", () => {
  const s = readStack(SHOPIFY_HEAD, { platform: "Shopify" });
  const m = mergeStack({ theme: "Impulse (StoreLeads)", technologies: "Hotjar", plugins: null, subscription_tools: null }, s);
  assert.equal(m.theme, "Impulse (StoreLeads)");
  assert.ok(m.technologies.includes("Hotjar") && m.technologies.includes("Klaviyo"));
  assert.equal(m.app_signals.length, 5);
});
