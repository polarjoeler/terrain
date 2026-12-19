// node --test scripts/lib/storefront-stack.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { shopifyTheme, shopifyAppSignals, readStack, mergeStack, mergeApps, resolveApps, folderKey, hostKey, isShopifyStorefront } from "./storefront-stack.mjs";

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

// ── App names (2026-12-08) ───────────────────────────────────────────────────────────────────────
// Shapes from eyahomeliving.co.za / baseus.co.za, fetched 2026-12-08.
const BLOCKS = `<!-- BEGIN app block: shopify://apps/judge-me-reviews/blocks/judgeme_core/61ccd3b1-a9f2-4160-9fe9-4fec8413e5d8 -->
<!-- BEGIN app block: shopify://apps/instafeed/blocks/head-block/c447db20-095d-4a10-9725-b5977662c9d5 -->
<script src="https://cdn.shopify.com/extensions/01a254ef-f932-73e4-9745-921a13f7bdef/judgeme-894/assets/a.js"></script>
<script src="https://cdn.shopify.com/extensions/01a2356a-2d1b-7d77-8268-ea75ffb5b09b/omnisend-66/assets/b.js"></script>
<script src="https://cdn.shopify.com/extensions/01a25279-4a4b-7f14-921d-fe7db370bff2/whatsapp-button-8-24/assets/c.js"></script>
<script src="https://cdn.shopify.com/extensions/01a25176-2c3d-72fe-bd8c-90471e5edd49/2026-12-07-17-03-01-UTC--9e892ba/assets/d.js"></script>`;

test("app blocks give the app's own handle", () => {
  const s = shopifyAppSignals(BLOCKS);
  assert.ok(s.includes("app:judge-me-reviews") && s.includes("app:instafeed"));
});

test("resolveApps: block handle and its folder land on one key; build numbers and version folders drop", () => {
  const keys = [...resolveApps(shopifyAppSignals(BLOCKS))].sort();
  assert.deepEqual(keys, ["instafeed", "judgeme", "omnisend", "whatsapp-button"]);
});

test("folderKey drops build labels and generic words, keeps readable names", () => {
  assert.equal(folderKey("labeler-5.2"), "labeler");
  assert.equal(folderKey("main-2e0bb87-b8"), null);
  assert.equal(folderKey("network-access-2026-11"), null);
  assert.equal(folderKey("version_adbd637c-2026-12-03_15h27m"), null);
  assert.equal(folderKey("v26.8.87"), null);
  assert.equal(folderKey("forms"), null);
  assert.equal(folderKey("direct-order-icon-59d0310"), null);
  assert.equal(folderKey("pagefly-ai-page-builder"), "pagefly");
  assert.equal(folderKey("kaching-bundles"), "kaching-bundles");
});

test("hostKey: exact host, whole-domain entry, unknown CDN hidden", () => {
  assert.equal(hostKey("cdn.nfcube.com"), "instafeed");
  assert.equal(hostKey("instafeed.nfcube.com"), "instafeed");
  assert.equal(hostKey("chimpstatic.com"), "mailchimp");
  assert.equal(hostKey("cdn.jsdelivr.net"), null);
});

test("mergeApps adds our keys as app-store links and never touches imported values", () => {
  const a = mergeApps("Frequently Bought Together|https://apps.shopify.com/judgeme", null, ["app:judge-me-reviews", "embed:x:omnisend"]);
  assert.equal(a.apps, "Frequently Bought Together;https://apps.shopify.com/judgeme;https://apps.shopify.com/omnisend");
  assert.deepEqual(a.added, ["omnisend"]);
  assert.deepEqual(a.wrote, ["wrote:omnisend"]); // judgeme was the import's, so it is not ours to remove
});

test("mergeApps removes an app we added once it is gone, and only that", () => {
  const first = mergeApps("Cartbite", null, ["embed:x:omnisend", "script:loox.io"]);
  const signals = ["embed:x:omnisend", "script:loox.io", ...first.wrote];
  const second = mergeApps(first.apps, signals.join(";"), ["embed:y:omnisend"]);
  assert.equal(second.apps, "Cartbite;https://apps.shopify.com/omnisend");
  assert.deepEqual(second.removed, ["loox"]);
  assert.deepEqual(second.wrote, ["wrote:omnisend"]);
});

test("mergeStack writes apps only for an open Shopify storefront read with its app columns", () => {
  const page = SHOPIFY_HEAD + BLOCKS;
  const row = { theme: null, plugins: null, technologies: null, subscription_tools: null, apps: null, app_signals: null };
  const m = mergeStack(row, readStack(page, { platform: "Shopify" }));
  assert.ok(m.apps.includes("apps.shopify.com/judgeme") && m.apps.includes("apps.shopify.com/instafeed"));
  assert.ok(m.app_signals.includes("wrote:judgeme"));
  // columns not selected → don't write apps
  assert.equal(mergeStack({ theme: null }, readStack(page, { platform: "Shopify" })).apps, undefined);
  // not Shopify → no apps
  assert.equal(mergeStack(row, readStack(page, { platform: "WooCommerce" })).apps, undefined);
});

test("a password or bot page keeps the apps we had", () => {
  assert.equal(isShopifyStorefront(`Shopify.theme = {"name":"Dawn"}; <body class="template-password">`), false);
  const row = { theme: null, apps: "https://apps.shopify.com/loox", app_signals: "script:loox.io;wrote:loox" };
  const m = mergeStack(row, readStack("<html>Checking your browser</html>", { platform: "Shopify" }));
  assert.equal(m.apps, undefined);
  assert.deepEqual(m.app_signals, ["script:loox.io", "wrote:loox"]);
});

test("a folder seen on only one or two stores (often a custom app named after the shop) stays hidden", () => {
  assert.equal(folderKey("maisonmasilya"), null);
  assert.equal(folderKey("meta-ext-2026-12"), null);
  assert.equal(folderKey("klaviyo-email-marketing"), "klaviyo");
});
